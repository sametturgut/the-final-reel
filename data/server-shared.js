// Shared Cloudflare Pages Functions helpers: valid film catalog, auto-migrations & atomic 00:00 UTC rollover

export const ALL_FILM_IDS = [
  'wings','the-broadway-melody','all-quiet-on-the-western-front','cimarron','grand-hotel','cavalcade',
  'it-happened-one-night','mutiny-on-the-bounty','the-great-ziegfeld','the-life-of-emile-zola',
  'you-cant-take-it-with-you','gone-with-the-wind','rebecca','how-green-was-my-valley','mrs-miniver',
  'casablanca','going-my-way','the-lost-weekend','the-best-years-of-our-lives','gentlemans-agreement',
  'hamlet','all-the-kings-men','all-about-eve','an-american-in-paris','the-greatest-show-on-earth',
  'from-here-to-eternity','on-the-waterfront','marty','around-the-world-in-80-days',
  'the-bridge-on-the-river-kwai','gigi','ben-hur','the-apartment','west-side-story','lawrence-of-arabia',
  'tom-jones','my-fair-lady','the-sound-of-music','a-man-for-all-seasons','in-the-heat-of-the-night',
  'oliver','midnight-cowboy','patton','the-french-connection','the-godfather','the-sting',
  'the-godfather-part-ii','one-flew-over-the-cuckoos-nest','rocky','annie-hall','the-deer-hunter',
  'kramer-vs-kramer','ordinary-people','chariots-of-fire','gandhi','terms-of-endearment','amadeus',
  'out-of-africa','platoon','the-last-emperor','rain-man','driving-miss-daisy','dances-with-wolves',
  'the-silence-of-the-lambs','unforgiven','schindlers-list','forrest-gump','braveheart',
  'the-english-patient','titanic','shakespeare-in-love','american-beauty','gladiator','a-beautiful-mind',
  'chicago','return-of-the-king','million-dollar-baby','crash','the-departed','no-country-for-old-men',
  'slumdog-millionaire','the-hurt-locker','the-kings-speech','the-artist','argo','12-years-a-slave',
  'birdman','spotlight','moonlight','the-shape-of-water','green-book','parasite','nomadland','coda',
  'everything-everywhere-all-at-once','oppenheimer','anora','one-battle-after-another'
];

export const VALID_FILM_SET = new Set(ALL_FILM_IDS);

let applauseSchemaReady = false;

export function getTodayUtc() {
  return new Date().toISOString().slice(0, 10);
}

export async function sha256Hex(input) {
  const bytes = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function purgeStateEdgeCache(context) {
  const cache = typeof caches !== 'undefined' && caches.default ? caches.default : null;
  if (!cache || !context?.request) return;
  const url = new URL(context.request.url);
  const cacheKey = new Request(`${url.origin}/api/state?utc=${getTodayUtc()}`, { method: 'GET' });
  if (typeof context.waitUntil === 'function') {
    context.waitUntil(cache.delete(cacheKey));
  } else {
    await cache.delete(cacheKey);
  }
}

export async function ensureApplauseSchema(db) {
  if (applauseSchemaReady) return;
  await db.batch([
    db.prepare(
      `CREATE TABLE IF NOT EXISTS note_applause (
         ballot_id INTEGER NOT NULL,
         voter_hash TEXT NOT NULL,
         ip_hash TEXT,
         created_at TEXT NOT NULL DEFAULT (datetime('now')),
         PRIMARY KEY (ballot_id, voter_hash)
       )`
    ),
    db.prepare('CREATE INDEX IF NOT EXISTS idx_applause_ballot ON note_applause (ballot_id)')
  ]);
  try {
    await db.prepare('ALTER TABLE note_applause ADD COLUMN ip_hash TEXT').run();
  } catch {
    // Column already exists
  }
  await db
    .prepare('CREATE INDEX IF NOT EXISTS idx_applause_ip ON note_applause (ballot_id, ip_hash)')
    .run();
  applauseSchemaReady = true;
}

export async function ensureSeasonAndRollover(db) {
  await ensureApplauseSchema(db);
  const todayUtc = getTodayUtc();

  let season = await db.prepare('SELECT * FROM seasons ORDER BY id DESC LIMIT 1').first();
  if (!season) {
    await db
      .prepare('INSERT INTO seasons (current_round, round_date) VALUES (1, ?)')
      .bind(todayUtc)
      .run();
    season = await db.prepare('SELECT * FROM seasons ORDER BY id DESC LIMIT 1').first();
    return season;
  }

  // Automatic midnight UTC rollover when the calendar date advances
  if (!season.champion_film_id && season.round_date < todayUtc) {
    const eliminatedRows = await db
      .prepare('SELECT cut_film_id FROM cutting_room WHERE season_id = ?')
      .bind(season.id)
      .all();
    const cutSet = new Set((eliminatedRows.results || []).map((r) => r.cut_film_id));

    // Deterministic tie-breaking: highest netScore -> highest cutVotes -> fewest saveShields -> canonical film_id
    const tally = await db
      .prepare(
        `SELECT
           film_id,
           SUM(CASE WHEN stance = 'cut' THEN 1 ELSE 0 END) AS cutVotes,
           SUM(CASE WHEN stance = 'save' THEN 1 ELSE 0 END) AS saveShields,
           (SUM(CASE WHEN stance = 'cut' THEN 1 ELSE 0 END) - SUM(CASE WHEN stance = 'save' THEN 1 ELSE 0 END)) AS netScore
         FROM ballots
         WHERE season_id = ? AND round_num = ?
         GROUP BY film_id
         ORDER BY netScore DESC, cutVotes DESC, saveShields ASC, film_id ASC`
      )
      .bind(season.id, season.current_round)
      .all();

    // Only surviving films that actually received >= 1 Cut Ballot are eligible to be cut
    const aliveTallies = (tally.results || []).filter(
      (r) => !cutSet.has(r.film_id) && Number(r.cutVotes || 0) > 0
    );

    if (aliveTallies.length > 0) {
      const top5 = aliveTallies.slice(0, 5).map((r) => ({
        filmId: r.film_id,
        cutVotes: Number(r.cutVotes || 0),
        saveShields: Number(r.saveShields || 0),
        netScore: Number(r.netScore || 0)
      }));
      const cutFilmId = top5[0].filmId;

      const [mostSaved, totalRow] = await Promise.all([
        db
          .prepare(
            `SELECT film_id, COUNT(*) AS shields, MIN(id) AS firstId
             FROM ballots
             WHERE season_id = ? AND round_num = ? AND stance = 'save' AND film_id != ?
             GROUP BY film_id
             ORDER BY shields DESC, firstId ASC
             LIMIT 1`
          )
          .bind(season.id, season.current_round, cutFilmId)
          .first(),
        db
          .prepare('SELECT COUNT(*) AS total FROM ballots WHERE season_id = ? AND round_num = ?')
          .bind(season.id, season.current_round)
          .first()
      ]);

      cutSet.add(cutFilmId);
      const remaining = ALL_FILM_IDS.filter((id) => !cutSet.has(id));
      const nextChampion = remaining.length === 1 ? remaining[0] : null;
      const nextRound = nextChampion ? Number(season.current_round) : Number(season.current_round) + 1;

      // Single atomic SQLite batch transaction: record elimination + advance round with zero gap
      await db.batch([
        db
          .prepare(
            `INSERT OR IGNORE INTO cutting_room
              (season_id, round_num, cut_film_id, most_saved_film_id, most_saved_shields, total_ballots, top5_json)
             VALUES (?, ?, ?, ?, ?, ?, ?)`
          )
          .bind(
            season.id,
            season.current_round,
            cutFilmId,
            mostSaved?.film_id || null,
            Number(mostSaved?.shields || 0),
            Number(totalRow?.total || 0),
            JSON.stringify(top5)
          ),
        db
          .prepare(
            `UPDATE seasons
             SET round_date = ?, current_round = ?, champion_film_id = ?
             WHERE id = ? AND round_date = ?`
          )
          .bind(todayUtc, nextRound, nextChampion, season.id, season.round_date)
      ]);
    } else {
      // Quiet day with zero Cut Ballots -> advance round_date cleanly without cutting a random film
      await db
        .prepare('UPDATE seasons SET round_date = ? WHERE id = ? AND round_date = ?')
        .bind(todayUtc, season.id, season.round_date)
        .run();
    }

    season = await db.prepare('SELECT * FROM seasons ORDER BY id DESC LIMIT 1').first();
  }

  return season;
}
