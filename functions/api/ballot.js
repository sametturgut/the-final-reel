import { VALID_FILM_SET, ensureSeasonAndRollover, getTodayUtc, sha256Hex } from '../../data/server-shared.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_BALLOTS_PER_IP_PER_ROUND = 25; // CGNAT/Wi-Fi friendly while stopping single-IP bot floods

export async function onRequestPost(context) {
  const { request, env } = context;
  if (!env.DB) {
    return Response.json({ error: 'D1 database binding "DB" is not configured yet.' }, { status: 503 });
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: 'Invalid JSON payload' }, { status: 400 });
  }

  const filmId = String(body?.filmId || '');
  const stance = String(body?.stance || '');
  const rawVoterId = String(body?.voterId || '').trim();
  const rawNote = String(body?.note || '')
    .replace(/[\u0000-\u001F\u007F]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim()
    .slice(0, 120);

  // Block spam/phishing URLs in public Critics' Log notes
  if (rawNote && /(https?:\/\/|www\.|\b[a-z0-9-]+\.(com|net|org|io|xyz|gg|ru|ly|co|me|app|dev|link)\b)/i.test(rawNote)) {
    return Response.json({ error: "Links are not allowed in Critics' Log notes." }, { status: 400 });
  }
  const note = rawNote;

  if (!VALID_FILM_SET.has(filmId)) {
    return Response.json({ error: 'Unknown film ID' }, { status: 400 });
  }
  if (stance !== 'save' && stance !== 'cut') {
    return Response.json({ error: 'Invalid stance' }, { status: 400 });
  }

  const season = await ensureSeasonAndRollover(env.DB);
  if (season.champion_film_id) {
    return Response.json({ error: 'Season has already concluded.' }, { status: 409 });
  }

  // Verify film is not already on the Cutting Room Floor
  const alreadyCut = await env.DB.prepare(
    'SELECT id FROM cutting_room WHERE season_id = ? AND cut_film_id = ?'
  )
    .bind(season.id, filmId)
    .first();
  if (alreadyCut) {
    return Response.json({ error: 'This film has already been cut.' }, { status: 409 });
  }

  // Privacy-preserving daily hashes:
  // - voterHash identifies an individual browser/device so mobile CGNAT & household Wi-Fi users don't block each other
  // - ipHash enforces a per-IP round ceiling to prevent automated script/bot ballot stuffing
  const ip = request.headers.get('CF-Connecting-IP') || 'anon';
  const salt = env.BALLOT_SALT || 'the-final-reel-default-salt';
  const voterIdentity = UUID_RE.test(rawVoterId) ? `uid:${rawVoterId.toLowerCase()}` : `ip:${ip}`;

  const [voterHash, ipHash] = await Promise.all([
    sha256Hex(`${voterIdentity}:${salt}:${season.id}:${season.current_round}`),
    sha256Hex(`ip:${ip}:${salt}:${season.id}:${season.current_round}`)
  ]);

  // Anti-abuse ceiling per shared IP per round
  const ipUsage = await env.DB.prepare(
    'SELECT COUNT(*) AS cnt FROM ballots WHERE season_id = ? AND round_num = ? AND ip_hash = ? AND stance = ?'
  )
    .bind(season.id, season.current_round, ipHash, stance)
    .first();
  if (Number(ipUsage?.cnt || 0) >= MAX_BALLOTS_PER_IP_PER_ROUND) {
    return Response.json(
      { error: 'Too many ballots submitted from this network today. Please try again next round.' },
      { status: 429 }
    );
  }

  // Block saving and cutting the exact same film in the same round
  const opposite = await env.DB.prepare(
    'SELECT id FROM ballots WHERE season_id = ? AND round_num = ? AND voter_hash = ? AND film_id = ? AND stance != ?'
  )
    .bind(season.id, season.current_round, voterHash, filmId, stance)
    .first();
  if (opposite) {
    return Response.json({ error: 'You cannot guard and cut the same film in one round.' }, { status: 409 });
  }

  const insert = await env.DB.prepare(
    `INSERT OR IGNORE INTO ballots (season_id, round_num, voter_hash, ip_hash, stance, film_id, note)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(season.id, season.current_round, voterHash, ipHash, stance, filmId, note || null)
    .run();

  if (!insert.meta || insert.meta.changes === 0) {
    const existing = await env.DB.prepare(
      'SELECT film_id FROM ballots WHERE season_id = ? AND round_num = ? AND voter_hash = ? AND stance = ?'
    )
    .bind(season.id, season.current_round, voterHash, stance)
    .first();

    return Response.json(
      {
        error: stance === 'save' ? 'You already used your Save Shield today.' : 'You already cast your Cut Ballot today.',
        existingFilmId: existing?.film_id || null
      },
      { status: 409 }
    );
  }

  // Purge local edge cache for /api/state so a page reload immediately reflects the newly cast ballot
  const cache = typeof caches !== 'undefined' && caches.default ? caches.default : null;
  if (cache) {
    const url = new URL(request.url);
    const cacheKey = new Request(`${url.origin}/api/state?utc=${getTodayUtc()}`, { method: 'GET' });
    if (typeof context.waitUntil === 'function') {
      context.waitUntil(cache.delete(cacheKey));
    } else {
      await cache.delete(cacheKey);
    }
  }

  return Response.json({ ok: true, round: Number(season.current_round) });
}
