import { ensureApplauseSchema, purgeStateEdgeCache, sha256Hex } from '../../data/server-shared.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_APPLAUSE_PER_IP_PER_NOTE = 15; // Allows shared Wi-Fi / CGNAT while blocking single-IP bot inflation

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

  const rawNoteId = String(body?.noteId || '').trim();
  const match = /^n-(\d+)$/.exec(rawNoteId);
  if (!match) {
    return Response.json({ error: 'Invalid note ID' }, { status: 400 });
  }
  const ballotId = Number(match[1]);
  if (!Number.isSafeInteger(ballotId) || ballotId <= 0) {
    return Response.json({ error: 'Invalid ballot ID' }, { status: 400 });
  }

  await ensureApplauseSchema(env.DB);

  // Verify target ballot actually exists and has a note
  const ballot = await env.DB.prepare(
    "SELECT id FROM ballots WHERE id = ? AND note IS NOT NULL AND TRIM(note) != ''"
  )
    .bind(ballotId)
    .first();
  if (!ballot) {
    return Response.json({ error: 'Critic note not found' }, { status: 404 });
  }

  const rawVoterId = String(body?.voterId || '').trim();
  const ip = request.headers.get('CF-Connecting-IP') || 'anon';
  const salt = env.BALLOT_SALT || 'the-final-reel-default-salt';
  const voterIdentity = UUID_RE.test(rawVoterId) ? `uid:${rawVoterId.toLowerCase()}` : `ip:${ip}`;

  const [voterHash, ipHash] = await Promise.all([
    sha256Hex(`applaud:${voterIdentity}:${salt}`),
    sha256Hex(`applaud-ip:${ip}:${salt}`)
  ]);

  // Toggle applause: if already applauded, remove; otherwise check IP cap and insert
  const existing = await env.DB.prepare(
    'SELECT 1 AS hit FROM note_applause WHERE ballot_id = ? AND voter_hash = ?'
  )
    .bind(ballotId, voterHash)
    .first();

  let applauded = false;
  if (existing) {
    await env.DB.prepare('DELETE FROM note_applause WHERE ballot_id = ? AND voter_hash = ?')
      .bind(ballotId, voterHash)
      .run();
    applauded = false;
  } else {
    const ipUsage = await env.DB.prepare(
      'SELECT COUNT(*) AS cnt FROM note_applause WHERE ballot_id = ? AND ip_hash = ?'
    )
      .bind(ballotId, ipHash)
      .first();
    if (Number(ipUsage?.cnt || 0) >= MAX_APPLAUSE_PER_IP_PER_NOTE) {
      return Response.json({ error: 'Applause limit reached for this network.' }, { status: 429 });
    }

    await env.DB.prepare('INSERT OR IGNORE INTO note_applause (ballot_id, voter_hash, ip_hash) VALUES (?, ?, ?)')
      .bind(ballotId, voterHash, ipHash)
      .run();
    applauded = true;
  }

  const totalRow = await env.DB.prepare('SELECT COUNT(*) AS cnt FROM note_applause WHERE ballot_id = ?')
    .bind(ballotId)
    .first();

  await purgeStateEdgeCache(context);

  return Response.json({
    ok: true,
    noteId: rawNoteId,
    applauded,
    applause: Number(totalRow?.cnt || 0)
  });
}
