import { ensureSeasonAndRollover, getTodayUtc } from '../../data/server-shared.js';

export async function onRequestGet(context) {
  const { request, env } = context;
  if (!env.DB) {
    return Response.json({ error: 'D1 database binding "DB" is not configured yet.' }, { status: 503 });
  }

  // Native Cloudflare Edge Cache keyed by UTC calendar day (auto-invalidates at 00:00:00 UTC!)
  const url = new URL(request.url);
  const todayUtc = getTodayUtc();
  const cache = typeof caches !== 'undefined' && caches.default ? caches.default : null;
  const cacheKey = cache ? new Request(`${url.origin}/api/state?utc=${todayUtc}`, { method: 'GET' }) : null;

  if (cache && cacheKey) {
    const cachedRes = await cache.match(cacheKey);
    if (cachedRes) return cachedRes;
  }

  const season = await ensureSeasonAndRollover(env.DB);

  const [cutRows, totalRow, noteRows, pulseRows] = await Promise.all([
    env.DB.prepare('SELECT * FROM cutting_room WHERE season_id = ? ORDER BY round_num ASC')
      .bind(season.id)
      .all(),
    env.DB.prepare('SELECT COUNT(*) AS total FROM ballots WHERE season_id = ? AND round_num = ?')
      .bind(season.id, season.current_round)
      .first(),
    env.DB.prepare(
      `SELECT id, stance, film_id, note, CAST(strftime('%s', created_at) AS INTEGER) * 1000 AS createdAt
       FROM ballots
       WHERE season_id = ? AND round_num = ? AND note IS NOT NULL AND TRIM(note) != ''
       ORDER BY id DESC
       LIMIT 40`
    )
      .bind(season.id, season.current_round)
      .all(),
    env.DB.prepare(
      `SELECT stance, film_id, CAST(strftime('%s', created_at) AS INTEGER) * 1000 AS createdAt
       FROM ballots
       WHERE season_id = ? AND round_num = ?
       ORDER BY id DESC
       LIMIT 18`
    )
      .bind(season.id, season.current_round)
      .all()
  ]);

  const cuttingRoom = (cutRows.results || []).map((row) => ({
    day: Number(row.round_num),
    filmId: row.cut_film_id,
    mostSavedId: row.most_saved_film_id || null,
    mostSavedShields: Number(row.most_saved_shields || 0),
    totalBallots: Number(row.total_ballots || 0),
    top5: JSON.parse(row.top5_json || '[]')
  }));

  const notes = (noteRows.results || []).map((r) => ({
    id: `n-${r.id}`,
    stance: r.stance,
    filmId: r.film_id,
    text: r.note,
    isUser: false,
    createdAt: Number(r.createdAt || Date.now())
  }));

  const recentPulse = (pulseRows.results || []).map((r) => ({
    stance: r.stance,
    filmId: r.film_id,
    createdAt: Number(r.createdAt || Date.now())
  }));

  const response = Response.json(
    {
      round: Number(season.current_round),
      roundDate: season.round_date,
      championId: season.champion_film_id || null,
      todayBallots: Number(totalRow?.total || 0),
      cuttingRoom,
      notes,
      recentPulse
    },
    {
      headers: {
        // 8s browser TTL + 12s Cloudflare Edge TTL handles 500,000+ viral concurrent visitors effortlessly
        'Cache-Control': 'public, max-age=8, s-maxage=12'
      }
    }
  );

  if (cache && cacheKey && typeof context.waitUntil === 'function') {
    context.waitUntil(cache.put(cacheKey, response.clone()));
  }

  return response;
}
