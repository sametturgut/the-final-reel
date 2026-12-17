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

  const [cutRows, totalRow, noteRows, pulseRows, heatRows] = await Promise.all([
    env.DB.prepare('SELECT * FROM cutting_room WHERE season_id = ? ORDER BY round_num ASC')
      .bind(season.id)
      .all(),
    env.DB.prepare('SELECT COUNT(*) AS total FROM ballots WHERE season_id = ? AND round_num = ?')
      .bind(season.id, season.current_round)
      .first(),
    env.DB.prepare(
      `SELECT
         b.id,
         b.stance,
         b.film_id,
         b.note,
         CAST(strftime('%s', b.created_at) AS INTEGER) * 1000 AS createdAt,
         (SELECT COUNT(*) FROM note_applause na WHERE na.ballot_id = b.id) AS applause
       FROM ballots b
       WHERE b.season_id = ? AND b.round_num = ? AND b.note IS NOT NULL AND TRIM(b.note) != ''
       ORDER BY b.id DESC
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
      .all(),
    // Anonymous "Under Fire" signal: top 3 targeted films with positive net cut pressure (sorted alphabetically so #1 isn't spoiled!)
    env.DB.prepare(
      `SELECT
         film_id,
         SUM(CASE WHEN stance = 'cut' THEN 1 ELSE 0 END) AS cutVotes,
         (SUM(CASE WHEN stance = 'cut' THEN 1 ELSE 0 END) - SUM(CASE WHEN stance = 'save' THEN 1 ELSE 0 END)) AS netScore
       FROM ballots
       WHERE season_id = ? AND round_num = ?
       GROUP BY film_id
       HAVING cutVotes > 0 AND netScore > 0
       ORDER BY netScore DESC, cutVotes DESC, film_id ASC
       LIMIT 5`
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

  const cutSet = new Set(cuttingRoom.map((c) => c.filmId));
  const underFireIds = season.champion_film_id
    ? []
    : (heatRows.results || [])
        .map((r) => r.film_id)
        .filter((id) => !cutSet.has(id))
        .slice(0, 3)
        .sort(); // Alphabetical order hides which of the 3 is #1 while sparking urgent saves!

  const notes = (noteRows.results || []).map((r) => ({
    id: `n-${r.id}`,
    stance: r.stance,
    filmId: r.film_id,
    text: r.note,
    applause: Number(r.applause || 0),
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
      underFireIds,
      cuttingRoom,
      notes,
      recentPulse
    },
    {
      headers: {
        'Cache-Control': 'public, max-age=8, s-maxage=12'
      }
    }
  );

  if (cache && cacheKey && typeof context.waitUntil === 'function') {
    context.waitUntil(cache.put(cacheKey, response.clone()));
  }

  return response;
}
