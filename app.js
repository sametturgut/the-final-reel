import { OSCAR_FILMS, DECADES } from './data/oscars.js';

const STORAGE_KEY = 'the_final_reel_prod_v1';
const FILM_BY_ID = new Map(OSCAR_FILMS.map((f) => [f.id, f]));

/* ==========================================================================
   Local User Preferences & Per-Round Ballot Cache
   (Live multiplayer data is hydrated from /api/state on Cloudflare Pages!)
   ========================================================================== */
function getTodayUtcDate() {
  return new Date().toISOString().slice(0, 10);
}

function loadUserCache() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    return JSON.parse(raw) || {};
  } catch {
    return {};
  }
}

function saveUserCache(patch) {
  try {
    const next = { ...loadUserCache(), ...patch };
    localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    // ignore storage quota errors
  }
}

function createVoterUuid() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

const cached = loadUserCache();
const todayUtc = getTodayUtcDate();
const voterId =
  typeof cached.voterId === 'string' && /^[0-9a-f-]{36}$/i.test(cached.voterId)
    ? cached.voterId
    : createVoterUuid();
if (cached.voterId !== voterId) {
  saveUserCache({ voterId });
}

let state = {
  voterId,
  theme: cached.theme || 'dark',
  round: cached.round || 1,
  roundDate: cached.roundDate || todayUtc,
  cuttingRoom: [],
  underFireIds: [],
  todayBallots: 0,
  notes: [],
  recentPulse: [],
  championId: null,
  // User's own picks for the active round (synced strictly to server round number)
  todaySave: cached.todaySave || null,
  todayCut: cached.todayCut || null,
  lastSeenRevealRound: cached.lastSeenRevealRound || 0,
  shownShareForRound: cached.shownShareForRound || 0,
  ballotHistory: Array.isArray(cached.ballotHistory) ? cached.ballotHistory : [],
  applaudedIds: Array.isArray(cached.applaudedIds) ? cached.applaudedIds : [],
  isLiveBackend: false
};

let activeTab = 'wall';
let statusFilter = 'all';
let decadeFilter = 'all';
let sortMode = 'chrono-desc';
let densityMode = 'gallery';
let notesSortMode = 'top';
let screeningFilmId = null;
let pickerMode = 'save'; // 'save' | 'cut'
let pickerCandidateId = null;
let isSubmitting = false;
let lastMidnightSyncUtc = null;
let lastSyncTimestamp = 0;
let toastTimer = null;
let confettiRaf = null;
const canvasImageCache = new Map();

function isCoarsePointer() {
  return (
    (typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches) ||
    window.innerWidth <= 768
  );
}

function syncBodyModalLock() {
  const anyOpen = [
    els.screeningModal,
    els.pickerModal,
    els.envelopeModal,
    els.championModal,
    els.reelModal,
    els.shareModal
  ].some((m) => m && !m.classList.contains('hidden'));
  document.body.style.overflow = anyOpen ? 'hidden' : '';
}

function upsertBallotHistory(roundNum, dateUtc, saveId, cutId) {
  if (!roundNum || (!saveId && !cutId)) return;
  const list = Array.isArray(state.ballotHistory) ? [...state.ballotHistory] : [];
  const idx = list.findIndex((item) => item.round === roundNum);
  if (idx >= 0) {
    list[idx] = {
      round: roundNum,
      dateUtc: dateUtc || list[idx].dateUtc || getTodayUtcDate(),
      saveId: saveId || list[idx].saveId || null,
      cutId: cutId || list[idx].cutId || null
    };
  } else {
    list.push({
      round: roundNum,
      dateUtc: dateUtc || getTodayUtcDate(),
      saveId: saveId || null,
      cutId: cutId || null
    });
  }
  list.sort((a, b) => a.round - b.round);
  state.ballotHistory = list.slice(-98);
}

// Retroactively seed any existing current-round vote into ballotHistory
if (state.todaySave || state.todayCut) {
  upsertBallotHistory(state.round, state.roundDate, state.todaySave, state.todayCut);
}

function fmtNum(n) {
  return new Intl.NumberFormat('en-US').format(Math.round(n));
}

function fmtShortK(n) {
  const abs = Math.abs(n);
  if (abs >= 1000000) return `${(abs / 1000000).toFixed(2)}M`;
  if (abs >= 1000) return `${(abs / 1000).toFixed(1)}k`;
  return String(Math.round(abs));
}

function fmtNetShort(net) {
  if (net > 0) return `+${fmtShortK(net)}`;
  if (net < 0) return `-${fmtShortK(net)}`;
  return '0';
}

function fmtNetFull(net) {
  if (net > 0) return `Net +${fmtNum(net)} cuts`;
  if (net < 0) return `Net -${fmtNum(Math.abs(net))} shielded`;
  return 'Net 0';
}

function getCutMap() {
  const m = new Map();
  for (const g of state.cuttingRoom) m.set(g.filmId, g);
  return m;
}

function getAliveFilms() {
  const cut = getCutMap();
  return OSCAR_FILMS.filter((f) => !cut.has(f.id));
}

function escapeHtml(str) {
  return String(str)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function persistLocalBallots() {
  saveUserCache({
    voterId: state.voterId,
    theme: state.theme,
    round: state.round,
    roundDate: state.roundDate,
    todaySave: state.todaySave,
    todayCut: state.todayCut,
    lastSeenRevealRound: state.lastSeenRevealRound,
    shownShareForRound: state.shownShareForRound,
    ballotHistory: state.ballotHistory,
    applaudedIds: state.applaudedIds.slice(-150),
    localNotes: state.notes.filter((n) => n.isUser).slice(0, 10),
    localBallots: state.isLiveBackend ? undefined : state.todayBallots
  });
}

// Hydrate local-only notes if running purely statically (before Cloudflare D1 is attached)
if (cached.roundDate === todayUtc && Array.isArray(cached.localNotes)) {
  state.notes = cached.localNotes;
  state.todayBallots = cached.localBallots || 0;
}

/* ==========================================================================
   DOM References
   ========================================================================== */
const els = {
  html: document.documentElement,
  navCountdown: document.getElementById('nav-countdown'),
  tabWallBadge: document.getElementById('tab-wall-badge'),
  tabArchiveBadge: document.getElementById('tab-archive-badge'),
  btnMyReel: document.getElementById('btn-my-reel'),
  navStreakIcon: document.getElementById('nav-streak-icon'),
  navStreakCount: document.getElementById('nav-streak-count'),
  btnTheme: document.getElementById('btn-theme'),

  heroDayPill: document.getElementById('hero-day-pill'),
  meterAlive: document.getElementById('meter-alive'),
  meterBallots: document.getElementById('meter-ballots'),
  meterFill: document.getElementById('meter-fill'),
  btnOpenShieldPicker: document.getElementById('btn-open-shield-picker'),
  btnOpenCutPicker: document.getElementById('btn-open-cut-picker'),
  heroSpotlight: document.getElementById('hero-spotlight'),
  finaleStage: document.getElementById('finale-stage'),

  viewWall: document.getElementById('view-wall'),
  viewArchive: document.getElementById('view-archive'),
  viewBackstage: document.getElementById('view-backstage'),

  filmSearch: document.getElementById('film-search'),
  searchClear: document.getElementById('search-clear'),
  searchDropdown: document.getElementById('search-dropdown'),
  segAll: document.getElementById('seg-all'),
  segAlive: document.getElementById('seg-alive'),
  segOut: document.getElementById('seg-out'),
  sortSelect: document.getElementById('sort-select'),
  btnRandomFilm: document.getElementById('btn-random-film'),
  decadeStrip: document.getElementById('decade-strip'),
  underFireBanner: document.getElementById('under-fire-banner'),
  posterWall: document.getElementById('poster-wall'),

  archiveLatest: document.getElementById('archive-latest'),
  decadeLeague: document.getElementById('decade-league'),
  archiveCount: document.getElementById('archive-count'),
  cuttingRoomPosters: document.getElementById('cutting-room-posters'),
  commentsWall: document.getElementById('comments-wall'),
  liveStreamList: document.getElementById('live-stream-list'),

  dockSaveSlot: document.getElementById('dock-save-slot'),
  dockSaveThumb: document.getElementById('dock-save-thumb'),
  dockSaveTitle: document.getElementById('dock-save-title'),
  dockCutSlot: document.getElementById('dock-cut-slot'),
  dockCutThumb: document.getElementById('dock-cut-thumb'),
  dockCutTitle: document.getElementById('dock-cut-title'),
  dockStatusPill: document.getElementById('dock-status-pill'),
  dockShareBtn: document.getElementById('dock-share-btn'),

  screeningModal: document.getElementById('screening-modal'),
  scrAmbient: document.getElementById('scr-ambient'),
  scrPrev: document.getElementById('scr-prev'),
  scrNext: document.getElementById('scr-next'),
  scrPos: document.getElementById('scr-pos'),
  scrClose: document.getElementById('scr-close'),
  scrPosterFrame: document.getElementById('scr-poster-frame'),
  scrPosterImg: document.getElementById('scr-poster-img'),
  scrCutStamp: document.getElementById('scr-cut-stamp'),
  scrCeremony: document.getElementById('scr-ceremony'),
  scrYear: document.getElementById('scr-year'),
  scrGenre: document.getElementById('scr-genre'),
  scrOscars: document.getElementById('scr-oscars'),
  scrDangerChip: document.getElementById('scr-danger-chip'),
  scrTitle: document.getElementById('scr-title'),
  scrDirector: document.getElementById('scr-director'),
  scrTrailerLink: document.getElementById('scr-trailer-link'),
  scrLbxdLink: document.getElementById('scr-lbxd-link'),
  scrNote: document.getElementById('scr-note'),
  scrAlivePanel: document.getElementById('scr-alive-panel'),
  scrReasonBox: document.getElementById('scr-reason-box'),
  scrReasonLabel: document.getElementById('scr-reason-label'),
  scrReasonField: document.getElementById('scr-reason-field'),
  scrReasonInput: document.getElementById('scr-reason-input'),
  scrReasonCount: document.getElementById('scr-reason-count'),
  scrSaveBtn: document.getElementById('scr-save-btn'),
  scrCutBtn: document.getElementById('scr-cut-btn'),
  scrOutPanel: document.getElementById('scr-out-panel'),
  scrOutDay: document.getElementById('scr-out-day'),
  scrOutNet: document.getElementById('scr-out-net'),
  scrTugBars: document.getElementById('scr-tug-bars'),

  pickerModal: document.getElementById('picker-modal'),
  pickerClose: document.getElementById('picker-close'),
  pickerKicker: document.getElementById('picker-kicker'),
  pickerHeading: document.getElementById('picker-heading'),
  pickerDesc: document.getElementById('picker-desc'),
  pickerInput: document.getElementById('picker-input'),
  pickerList: document.getElementById('picker-list'),
  pickerChosenCard: document.getElementById('picker-chosen-card'),
  btnSealPicker: document.getElementById('btn-seal-picker'),

  envelopeModal: document.getElementById('envelope-modal'),
  envDayBadge: document.getElementById('env-day-badge'),
  envelopeShell: document.getElementById('envelope-shell'),
  envPosterImg: document.getElementById('env-poster-img'),
  envHeadline: document.getElementById('env-headline'),
  envSubline: document.getElementById('env-subline'),
  envShieldWinner: document.getElementById('env-shield-winner'),
  envPersonal: document.getElementById('env-personal'),
  envTop5List: document.getElementById('env-top5-list'),
  envMeta: document.getElementById('env-meta'),
  btnEnvContinue: document.getElementById('btn-env-continue'),

  championModal: document.getElementById('champion-modal'),
  champClose: document.getElementById('champ-close'),
  confettiCanvas: document.getElementById('confetti-canvas'),
  champPosterImg: document.getElementById('champ-poster-img'),
  champTitle: document.getElementById('champ-title'),
  champMeta: document.getElementById('champ-meta'),
  champNote: document.getElementById('champ-note'),
  champFinal2: document.getElementById('champ-final2'),
  btnCopyShare: document.getElementById('btn-copy-share'),

  reelModal: document.getElementById('reel-modal'),
  reelClose: document.getElementById('reel-close'),
  statStreak: document.getElementById('stat-streak'),
  statRounds: document.getElementById('stat-rounds'),
  statShields: document.getElementById('stat-shields'),
  statCuts: document.getElementById('stat-cuts'),
  reelHistoryList: document.getElementById('reel-history-list'),

  shareModal: document.getElementById('share-modal'),
  shareClose: document.getElementById('share-close'),
  shareCardCanvas: document.getElementById('share-card-canvas'),
  btnShareNative: document.getElementById('btn-share-native'),
  btnShareDownload: document.getElementById('btn-share-download'),
  btnShareCopyText: document.getElementById('btn-share-copy-text'),

  toast: document.getElementById('toast')
};

function showToast(msg) {
  els.toast.textContent = msg;
  els.toast.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => els.toast.classList.add('hidden'), 3200);
}

/* ==========================================================================
   Live Cloudflare Pages Functions API Sync (/api/state & /api/ballot)
   ========================================================================== */
async function syncLiveState(forceFresh = false) {
  try {
    const res = await fetch('/api/state', {
      headers: { Accept: 'application/json' },
      cache: forceFresh ? 'no-store' : 'default'
    });
    if (!res.ok) return;
    const data = await res.json();
    if (!data || typeof data.round !== 'number') return;

    state.isLiveBackend = true;
    lastSyncTimestamp = Date.now();
    const cachedNow = loadUserCache();
    const roundChanged = typeof cachedNow.round === 'number' && cachedNow.round !== data.round;
    const prevRoundVotes = roundChanged
      ? { round: cachedNow.round, save: cachedNow.todaySave || null, cut: cachedNow.todayCut || null }
      : null;
    if (prevRoundVotes && (prevRoundVotes.save || prevRoundVotes.cut)) {
      upsertBallotHistory(prevRoundVotes.round, cachedNow.roundDate, prevRoundVotes.save, prevRoundVotes.cut);
    }

    state.round = data.round;
    state.roundDate = data.roundDate || getTodayUtcDate();
    state.championId = data.championId || null;
    state.underFireIds = Array.isArray(data.underFireIds) ? data.underFireIds : [];
    state.cuttingRoom = Array.isArray(data.cuttingRoom) ? data.cuttingRoom : [];

    // Clear previous round's local ballot markers ONLY when server round number actually advances
    if (roundChanged) {
      state.todaySave = null;
      state.todayCut = null;
      state.todayBallots = Number(data.todayBallots || 0);
      state.notes = Array.isArray(data.notes) ? data.notes : [];
      state.recentPulse = Array.isArray(data.recentPulse) ? data.recentPulse : [];
    } else {
      // Promote matching server note to isUser: true so authors get real server IDs & live applause counts!
      state.todayBallots = Math.max(state.todayBallots, Number(data.todayBallots || 0));
      const serverNotes = Array.isArray(data.notes) ? data.notes : [];
      const userNotes = state.notes.filter((n) => n.isUser);
      const matchedUserKeys = new Set();
      const mergedServer = serverNotes.map((sn) => {
        const isOwn = userNotes.some(
          (un) => un.stance === sn.stance && un.filmId === sn.filmId && un.text === sn.text
        );
        if (isOwn) {
          matchedUserKeys.add(`${sn.stance}:${sn.filmId}:${sn.text}`);
          return { ...sn, isUser: true };
        }
        return sn;
      });
      const pendingLocalOnly = userNotes.filter(
        (un) => !matchedUserKeys.has(`${un.stance}:${un.filmId}:${un.text}`) && String(un.id).startsWith('user-')
      );
      state.notes = [...pendingLocalOnly, ...mergedServer].slice(0, 40);
      if (Array.isArray(data.recentPulse) && data.recentPulse.length >= state.recentPulse.length) {
        state.recentPulse = data.recentPulse;
      }
    }

    // Show daily Envelope Reveal automatically once whenever a new round's cut arrives!
    const latest = state.cuttingRoom[state.cuttingRoom.length - 1];
    if (latest && latest.day > state.lastSeenRevealRound) {
      state.lastSeenRevealRound = latest.day;
      persistLocalBallots();
      renderAll();
      openEnvelopeModal(latest, prevRoundVotes);
      return;
    }

    persistLocalBallots();
    renderAll();
  } catch {
    // Running statically (e.g., local preview without D1) — stay cleanly in Round 1 local mode
  }
}

async function submitBallot(stance, filmId, noteText = '') {
  if (isSubmitting || state.championId) return false;
  if (stance === 'save' && (state.todaySave || state.todayCut === filmId)) return false;
  if (stance === 'cut' && (state.todayCut || state.todaySave === filmId)) return false;

  const film = FILM_BY_ID.get(filmId);
  if (!film) return false;

  isSubmitting = true;
  try {
    if (state.isLiveBackend) {
      const res = await fetch('/api/ballot', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ stance, filmId, note: noteText, voterId: state.voterId })
      });
      const payload = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (res.status === 409 && payload.existingFilmId && FILM_BY_ID.has(payload.existingFilmId)) {
          if (stance === 'save') state.todaySave = payload.existingFilmId;
          else state.todayCut = payload.existingFilmId;
          upsertBallotHistory(state.round, state.roundDate, state.todaySave, state.todayCut);
          persistLocalBallots();
          renderAll();
        }
        showToast(payload.error || 'Could not record ballot. Please try again.');
        return false;
      }
    }

    if (stance === 'save') state.todaySave = filmId;
    else state.todayCut = filmId;

    upsertBallotHistory(state.round, state.roundDate, state.todaySave, state.todayCut);
    state.todayBallots += 1;
    const nowTs = Date.now();

    if (noteText) {
      state.notes.unshift({
        id: `user-${nowTs}`,
        stance,
        filmId,
        text: noteText,
        applause: 0,
        isUser: true,
        createdAt: nowTs
      });
    }

    state.recentPulse.unshift({
      stance,
      filmId,
      createdAt: nowTs
    });

    const completedBothNow = Boolean(state.todaySave && state.todayCut) && state.shownShareForRound !== state.round;
    if (completedBothNow) {
      state.shownShareForRound = state.round;
    }

    persistLocalBallots();
    renderAll();
    showToast(
      stance === 'save'
        ? `🛡️ Save Shield activated for "${film.title}"!`
        : `✂️ Cut Ballot sealed for "${film.title}"!`
    );

    if (completedBothNow) {
      setTimeout(() => {
        closeScreeningModal();
        closePickerModal();
        openShareModal();
      }, 480);
    }
    return true;
  } finally {
    isSubmitting = false;
  }
}

/* ==========================================================================
   Real-Time UTC Midnight Countdown (00:00 UTC)
   ========================================================================== */
function updateUtcCountdown() {
  if (state.championId) {
    els.navCountdown.textContent = 'FINAL';
    return;
  }
  const now = new Date();
  const nextMidnightUtc = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 0, 0, 0);
  const diffSec = Math.max(0, Math.floor((nextMidnightUtc - now.getTime()) / 1000));
  const h = String(Math.floor(diffSec / 3600)).padStart(2, '0');
  const m = String(Math.floor((diffSec % 3600) / 60)).padStart(2, '0');
  const s = String(diffSec % 60).padStart(2, '0');
  els.navCountdown.textContent = `${h}:${m}:${s}`;

  // When UTC midnight strikes, immediately bypass browser cache once to trigger reveal!
  const currentUtcDay = now.toISOString().slice(0, 10);
  if ((diffSec === 0 || currentUtcDay > state.roundDate) && state.isLiveBackend && lastMidnightSyncUtc !== currentUtcDay) {
    lastMidnightSyncUtc = currentUtcDay;
    setTimeout(() => syncLiveState(true), 1200);
  }
}

/* ==========================================================================
   Rendering Functions
   ========================================================================== */
function applyTheme() {
  els.html.setAttribute('data-theme', state.theme);
  els.btnTheme.textContent = state.theme === 'dark' ? '☀' : '☾';
}

function renderHeroAndChrome() {
  const alive = getAliveFilms();
  const outCount = state.cuttingRoom.length;
  const pctDone = Math.min(100, Math.round((outCount / 97) * 100));

  els.tabWallBadge.textContent = String(alive.length);
  els.tabArchiveBadge.textContent = String(outCount);
  els.meterAlive.textContent = String(alive.length);
  els.meterBallots.textContent = fmtNum(state.todayBallots);
  els.meterFill.style.width = `${Math.max(2, pctDone)}%`;

  if (state.championId) {
    els.heroDayPill.textContent = 'FINALE · CHAMPION CROWNED';
    els.btnOpenShieldPicker.disabled = true;
    els.btnOpenCutPicker.disabled = true;
    els.btnOpenShieldPicker.textContent = '🏆 Season Complete';
    els.btnOpenCutPicker.textContent = '🏆 Champion Crowned';
  } else {
    els.heroDayPill.textContent = `ROUND ${String(state.round).padStart(2, '0')} / 97`;
    els.btnOpenShieldPicker.disabled = false;
    els.btnOpenCutPicker.disabled = false;
    const savedFilm = state.todaySave ? FILM_BY_ID.get(state.todaySave) : null;
    const cutFilm = state.todayCut ? FILM_BY_ID.get(state.todayCut) : null;
    els.btnOpenShieldPicker.textContent = savedFilm ? `🛡️ Guarded: ${savedFilm.title}` : '🛡️ Pick Save Shield';
    els.btnOpenCutPicker.textContent = cutFilm ? `✂️ Cut: ${cutFilm.title}` : '✂️ Pick a Film to Cut';
  }

  els.segAll.textContent = `All (${OSCAR_FILMS.length})`;
  els.segAlive.textContent = `On Reel (${alive.length})`;
  els.segOut.textContent = `Cut (${outCount})`;
  document.querySelectorAll('.seg-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.status === statusFilter);
  });

  // Hero Right Spotlight Card
  if (state.championId) {
    const champ = FILM_BY_ID.get(state.championId);
    els.heroSpotlight.innerHTML = `
      <div class="spot-row">
        <div class="spot-poster"><img src="${champ.poster}" alt="${escapeHtml(champ.title)}" /></div>
        <div>
          <div class="spot-kicker is-gold">🏆 ULTIMATE WINNER</div>
          <h3 class="spot-title">${escapeHtml(champ.title)}</h3>
          <p class="spot-meta">${champ.year} · ${escapeHtml(champ.director)}</p>
          <div class="spot-actions">
            <button type="button" class="spot-link" id="spot-open-champ">Open Coronation</button>
          </div>
        </div>
      </div>
    `;
    document.getElementById('spot-open-champ')?.addEventListener('click', openChampionModal);
  } else if (state.cuttingRoom.length > 0) {
    const latest = state.cuttingRoom[state.cuttingRoom.length - 1];
    const cutFilm = FILM_BY_ID.get(latest.filmId);
    const shieldFilm = latest.mostSavedId ? FILM_BY_ID.get(latest.mostSavedId) : null;
    els.heroSpotlight.innerHTML = `
      <div class="spot-row">
        <div class="spot-poster is-out"><img src="${cutFilm.poster}" alt="${escapeHtml(cutFilm.title)}" /></div>
        <div>
          <div class="spot-kicker">LAST CUT · ROUND ${latest.day}</div>
          <h3 class="spot-title">${escapeHtml(cutFilm.title)}</h3>
          <p class="spot-meta">${cutFilm.year} · ${fmtNetFull(latest.top5?.[0]?.netScore ?? 0)}</p>
          <div class="spot-actions">
            <button type="button" class="spot-link" id="spot-replay-env">✉ Replay Envelope</button>
            <button type="button" class="spot-link" id="spot-report-btn">Report</button>
          </div>
        </div>
      </div>
      ${
        shieldFilm
          ? `
        <div class="spot-divider"></div>
        <div class="spot-mini-row" style="cursor:pointer" id="spot-shield-jump">
          <img class="spot-mini-poster" src="${shieldFilm.poster}" alt="${escapeHtml(shieldFilm.title)}" />
          <div>
            <div class="spot-kicker is-gold" style="margin-bottom:2px">🛡️ MOST PROTECTED</div>
            <div style="font-size:13.5px;font-weight:700">${escapeHtml(shieldFilm.title)}</div>
            <div style="font-size:11px;color:var(--ink-muted)">${fmtNum(latest.mostSavedShields)} save shields</div>
          </div>
        </div>`
          : ''
      }
    `;
    document.getElementById('spot-replay-env')?.addEventListener('click', () => openEnvelopeModal(latest));
    document.getElementById('spot-report-btn')?.addEventListener('click', () => openScreeningModal(cutFilm.id));
    document.getElementById('spot-shield-jump')?.addEventListener('click', () => openScreeningModal(shieldFilm.id));
  } else {
    // Round 1 Clean Onboarding Card (What Launch Day 1 visitors see!)
    els.heroSpotlight.innerHTML = `
      <div class="howto-card">
        <div class="howto-kicker mono">HOW IT WORKS · ROUND 01 OPEN</div>
        <div class="howto-steps">
          <div class="howto-row">
            <span class="howto-num mono">01</span>
            <div><strong>🛡️ Guard 1 Masterpiece</strong>Raise a Save Shield to offset elimination votes.</div>
          </div>
          <div class="howto-row">
            <span class="howto-num mono">02</span>
            <div><strong>✂️ Cut 1 Contender</strong>Send one film toward the Cutting Room Floor.</div>
          </div>
          <div class="howto-row">
            <span class="howto-num mono">03</span>
            <div><strong>✉ Midnight UTC Reveal</strong>One film leaves every 24h until 1 Ultimate Winner remains.</div>
          </div>
        </div>
      </div>
    `;
  }

  // Grand Finale Face-Off Stage (Final 2 Duel)
  if (!state.championId && alive.length === 2) {
    const [f1, f2] = alive;
    els.finaleStage.classList.remove('hidden');
    els.finaleStage.innerHTML = `
      <div class="finale-kicker">GRAND FINALE · FINAL 2 SHOWDOWN</div>
      <h2 class="finale-title">Two Cinema Titans Remain From 98 — Which One Do You Guard?</h2>
      <div class="finale-duel">
        <div class="duel-contender" data-duel="${f1.id}">
          <div class="duel-poster"><img src="${f1.poster}" alt="${escapeHtml(f1.title)}" /></div>
          <div class="duel-name">${escapeHtml(f1.title)}</div>
          <div class="duel-year">${f1.year} · ${escapeHtml(f1.director)}</div>
        </div>
        <div class="duel-vs">VS</div>
        <div class="duel-contender" data-duel="${f2.id}">
          <div class="duel-poster"><img src="${f2.poster}" alt="${escapeHtml(f2.title)}" /></div>
          <div class="duel-name">${escapeHtml(f2.title)}</div>
          <div class="duel-year">${f2.year} · ${escapeHtml(f2.director)}</div>
        </div>
      </div>
    `;
    els.finaleStage.querySelectorAll('[data-duel]').forEach((el) => {
      el.addEventListener('click', () => openScreeningModal(el.dataset.duel));
    });
  } else {
    els.finaleStage.classList.add('hidden');
  }
}

function renderDecadeStrip() {
  els.decadeStrip.innerHTML = '';
  const allBtn = document.createElement('button');
  allBtn.type = 'button';
  allBtn.className = `decade-pill${decadeFilter === 'all' ? ' active' : ''}`;
  allBtn.textContent = 'All Eras';
  allBtn.addEventListener('click', () => {
    decadeFilter = 'all';
    renderDecadeStrip();
    renderPosterWall();
  });
  els.decadeStrip.appendChild(allBtn);

  for (const dec of DECADES) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `decade-pill${decadeFilter === dec.id ? ' active' : ''}`;
    btn.textContent = dec.label;
    btn.addEventListener('click', () => {
      decadeFilter = dec.id;
      renderDecadeStrip();
      renderPosterWall();
    });
    els.decadeStrip.appendChild(btn);
  }
}

function getFilteredSortedFilms() {
  const cutMap = getCutMap();
  const list = OSCAR_FILMS.filter((f) => {
    const isOut = cutMap.has(f.id);
    if (statusFilter === 'alive' && isOut) return false;
    if (statusFilter === 'out' && !isOut) return false;
    if (decadeFilter !== 'all' && f.decade !== decadeFilter) return false;
    return true;
  });

  if (sortMode === 'chrono-desc') list.sort((a, b) => b.ceremony - a.ceremony);
  else if (sortMode === 'chrono-asc') list.sort((a, b) => a.ceremony - b.ceremony);
  else if (sortMode === 'oscars-desc') list.sort((a, b) => b.oscars - a.oscars || b.ceremony - a.ceremony);
  else if (sortMode === 'heat-desc') list.sort((a, b) => b.heat - a.heat);
  return list;
}

function renderUnderFireBanner() {
  if (!els.underFireBanner) return;
  const cutMap = getCutMap();
  const endangered = (state.underFireIds || [])
    .filter((id) => !cutMap.has(id) && FILM_BY_ID.has(id))
    .map((id) => FILM_BY_ID.get(id));

  if (state.championId || endangered.length === 0) {
    els.underFireBanner.classList.add('hidden');
    els.underFireBanner.innerHTML = '';
    return;
  }

  els.underFireBanner.classList.remove('hidden');
  els.underFireBanner.innerHTML = `
    <span class="uf-label">🔥 UNDER FIRE TODAY</span>
    <span class="uf-sub">Facing heavy cut pressure (alphabetical):</span>
    <div class="uf-chips">
      ${endangered
        .map(
          (f) => `
        <button type="button" class="uf-chip" data-uf-pick="${f.id}">
          <img src="${f.poster}" alt="" decoding="async" />
          <span>${escapeHtml(f.title)}</span>
        </button>`
        )
        .join('')}
    </div>
  `;

  els.underFireBanner.querySelectorAll('[data-uf-pick]').forEach((btn) => {
    btn.addEventListener('click', () => openScreeningModal(btn.dataset.ufPick));
  });
}

function renderPosterWall() {
  const cutMap = getCutMap();
  const underFireSet = new Set(state.underFireIds || []);
  const films = getFilteredSortedFilms();

  els.posterWall.className = `poster-wall density-${densityMode}`;
  els.posterWall.innerHTML = '';

  if (films.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.innerHTML = `
      <div class="empty-state-icon" aria-hidden="true">🎞️</div>
      <h3 class="empty-state-title">No films match these filters</h3>
      <p class="empty-state-sub">No Best Picture winners match the selected status and era combination.</p>
      <button type="button" class="btn-gold" id="btn-clear-filters">Reset Filters</button>
    `;
    els.posterWall.appendChild(empty);
    document.getElementById('btn-clear-filters')?.addEventListener('click', () => {
      statusFilter = 'all';
      decadeFilter = 'all';
      renderAll();
    });
    return;
  }

  const frag = document.createDocumentFragment();
  films.forEach((film, idx) => {
    const cut = cutMap.get(film.id);
    const isOut = Boolean(cut);
    const isCutVote = state.todayCut === film.id;
    const isGuarded = state.todaySave === film.id;
    const isChamp = state.championId === film.id;
    const isUnderFire = !isOut && !isChamp && underFireSet.has(film.id);

    const card = document.createElement('button');
    card.type = 'button';
    card.className = 'poster-card';
    card.dataset.filmId = film.id;
    if (isOut) card.classList.add('is-out');
    if (isCutVote) card.classList.add('is-voted');
    if (isGuarded) card.classList.add('is-guessed');
    if (isChamp) card.classList.add('is-champion');
    if (isUnderFire) card.classList.add('is-under-fire');

    let overlayHtml = '';
    if (isChamp) overlayHtml = `<div class="poster-ribbon ribbon-champ">🏆 ULTIMATE WINNER</div>`;
    else if (isOut) overlayHtml = `<div class="poster-cut-stamp">CUT · R${cut.day}</div>`;
    else if (isCutVote) overlayHtml = `<div class="poster-ribbon ribbon-voted">✂️ YOUR CUT</div>`;
    else if (isGuarded) overlayHtml = `<div class="poster-ribbon ribbon-guessed">🛡️ YOUR SHIELD</div>`;
    else if (isUnderFire) overlayHtml = `<div class="poster-ribbon ribbon-danger">🔥 UNDER FIRE</div>`;

    const oscarWord = film.oscars === 1 ? 'Oscar' : 'Oscars';
    const imgAttrs =
      idx < 4
        ? 'loading="eager" fetchpriority="high" decoding="async"'
        : 'loading="lazy" decoding="async"';

    card.innerHTML = `
      <div class="poster-media">
        <img src="${film.poster}" alt="${escapeHtml(film.title)} (${film.year}) theatrical poster" ${imgAttrs} />
        <div class="poster-badges">
          <span class="p-chip mono">${film.year}</span>
          <span class="p-chip p-chip-gold" title="Won ${film.oscars} Academy ${oscarWord}">🏆 ${film.oscars}<span class="p-chip-word"> ${oscarWord}</span></span>
        </div>
        ${overlayHtml}
        <div class="poster-hover-cta">${isOut ? 'View Cutting Report' : 'Inspect · Save / Cut'}</div>
      </div>
      <div class="poster-foot">
        <div class="poster-title">${escapeHtml(film.title)}</div>
        <div class="poster-sub">#${film.ceremony} · ${escapeHtml(film.director)}</div>
      </div>
    `;

    card.addEventListener('click', () => openScreeningModal(film.id));
    frag.appendChild(card);
  });
  els.posterWall.appendChild(frag);
}

function renderTop5TugHtml(record) {
  const maxRef = Math.max(...record.top5.map((x) => Math.max(x.cutVotes, x.netScore)), 1);
  return record.top5
    .map((item, idx) => {
      const f = FILM_BY_ID.get(item.filmId);
      const barMetric = item.netScore > 0 ? item.netScore : item.cutVotes;
      const pct = Math.max(8, Math.min(100, Math.round((barMetric / maxRef) * 100)));
      return `
        <div class="top5-row${idx === 0 ? ' is-first' : ''}">
          <img class="top5-thumb" src="${f ? f.poster : ''}" alt="${f ? escapeHtml(f.title) : ''}" />
          <div class="top5-body">
            <div class="top5-head">
              <span>${idx + 1}. ${f ? escapeHtml(f.title) : item.filmId}</span>
              <span class="top5-votes mono">${fmtNetShort(item.netScore)}</span>
            </div>
            <div class="top5-track"><div class="top5-fill" style="width:${pct}%"></div></div>
            <div class="top5-origins">✂️ ${fmtNum(item.cutVotes)} cuts · 🛡️ ${fmtNum(item.saveShields)} shields</div>
          </div>
        </div>
      `;
    })
    .join('');
}

function renderArchiveView() {
  const latest = state.cuttingRoom[state.cuttingRoom.length - 1];
  const cutMap = getCutMap();
  els.archiveCount.textContent = `${state.cuttingRoom.length} / 97`;

  if (!latest) {
    els.archiveLatest.innerHTML = `
      <h2 class="section-title" style="font-size:20px;">Round 1 Is Open</h2>
      <p class="section-sub">All 98 Best Picture winners are still on the reel. The very first film hits the Cutting Room Floor at <strong>00:00 UTC</strong>.</p>
    `;
    els.cuttingRoomPosters.innerHTML = `
      <div class="empty-state">
        <div class="empty-state-icon" aria-hidden="true">✂️</div>
        <h3 class="empty-state-title">The Cutting Room Floor is empty</h3>
        <p class="empty-state-sub">Cast your Save Shield and Cut Ballot before midnight UTC to decide the first cut of the season.</p>
      </div>
    `;
  } else {
    const outFilm = FILM_BY_ID.get(latest.filmId);
    els.archiveLatest.innerHTML = `
      <div class="section-head">
        <h2 class="section-title">Round ${latest.day} Envelope Result</h2>
        <button type="button" class="spot-link" id="arch-replay-btn">✉ Replay Envelope</button>
      </div>
      <div class="spot-row" style="margin-bottom:14px;">
        <div class="spot-poster is-out"><img src="${outFilm.poster}" alt="${escapeHtml(outFilm.title)}" /></div>
        <div>
          <div class="spot-kicker">Cut in Round ${latest.day}</div>
          <h3 class="spot-title">${escapeHtml(outFilm.title)}</h3>
          <p class="spot-meta">${outFilm.year} · ${escapeHtml(outFilm.director)}</p>
        </div>
      </div>
      <div>${renderTop5TugHtml(latest)}</div>
      <p class="section-sub" style="margin-top:12px;">${fmtNum(latest.totalBallots)} total cut ballots &amp; save shields cast</p>
    `;
    document.getElementById('arch-replay-btn')?.addEventListener('click', () => openEnvelopeModal(latest));

    els.cuttingRoomPosters.innerHTML = '';
    const frag = document.createDocumentFragment();
    for (const entry of [...state.cuttingRoom].reverse()) {
      const f = FILM_BY_ID.get(entry.filmId);
      if (!f) continue;
      const card = document.createElement('button');
      card.type = 'button';
      card.className = 'poster-card is-out';
      const topRec = entry.top5?.[0] || { netScore: 0, cutVotes: 0, saveShields: 0 };
      card.innerHTML = `
        <div class="poster-media">
          <img src="${f.poster}" alt="${escapeHtml(f.title)}" loading="lazy" />
          <div class="poster-badges">
            <span class="p-chip mono">${f.year}</span>
            <span class="p-chip mono">Net ${fmtNetShort(topRec.netScore)}</span>
          </div>
          <div class="poster-cut-stamp">CUT · R${entry.day}</div>
        </div>
        <div class="poster-foot">
          <div class="poster-title">${escapeHtml(f.title)}</div>
          <div class="poster-sub">✂️ ${fmtShortK(topRec.cutVotes)} cuts · 🛡️ ${fmtShortK(topRec.saveShields)} shields</div>
        </div>
      `;
      card.addEventListener('click', () => openScreeningModal(f.id));
      frag.appendChild(card);
    }
    els.cuttingRoomPosters.appendChild(frag);
  }

  // Decade Survival Standings
  const leagueStats = DECADES.map((dec) => {
    const all = OSCAR_FILMS.filter((f) => f.decade === dec.id);
    const alive = all.filter((f) => !cutMap.has(f.id)).length;
    const pct = Math.round((alive / all.length) * 100);
    return { dec, alive, total: all.length, pct };
  }).sort((a, b) => b.pct - a.pct || b.alive - a.alive);

  els.decadeLeague.innerHTML = `
    <div class="section-head" style="margin-bottom:12px;">
      <div>
        <h2 class="section-title" style="font-size:20px;">Decade Survival Standings</h2>
        <p class="section-sub">Which era of cinema holds the strongest lineup?</p>
      </div>
    </div>
    <div class="decade-league-list">
      ${leagueStats
        .map(
          (row) => `
        <div class="league-row">
          <div class="league-top">
            <span>${row.dec.label}</span>
            <span class="mono" style="color:${row.pct === 100 ? 'var(--gold)' : 'var(--ink-muted)'}">${row.alive}/${row.total} alive · ${row.pct}%</span>
          </div>
          <div class="league-track"><div class="league-fill" style="width:${row.pct}%"></div></div>
        </div>
      `
        )
        .join('')}
    </div>
  `;
}

function formatAgo(ts) {
  const sec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (sec < 10) return 'just now';
  if (sec < 60) return `${sec}s ago`;
  const mins = Math.floor(sec / 60);
  if (mins < 60) return `${mins}m ago`;
  return `${Math.floor(mins / 60)}h ago`;
}

async function toggleNoteApplause(noteId) {
  const target = state.notes.find((n) => n.id === noteId);
  if (!target) return;

  const already = state.applaudedIds.includes(noteId);
  if (already) {
    state.applaudedIds = state.applaudedIds.filter((id) => id !== noteId);
    target.applause = Math.max(0, Number(target.applause || 0) - 1);
  } else {
    state.applaudedIds.push(noteId);
    target.applause = Number(target.applause || 0) + 1;
  }
  persistLocalBallots();
  renderBackstageView();

  if (state.isLiveBackend && /^n-\d+$/.test(noteId)) {
    try {
      const res = await fetch('/api/applaud', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ noteId, voterId: state.voterId })
      });
      if (res.ok) {
        const data = await res.json();
        target.applause = Number(data.applause || 0);
        if (data.applauded && !state.applaudedIds.includes(noteId)) {
          state.applaudedIds.push(noteId);
        } else if (!data.applauded) {
          state.applaudedIds = state.applaudedIds.filter((id) => id !== noteId);
        }
        persistLocalBallots();
        renderBackstageView();
      }
    } catch {
      // keep optimistic applause cleanly
    }
  }
}

function renderBackstageView() {
  document.querySelectorAll('[data-notes-sort]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.notesSort === notesSortMode);
  });

  if (state.notes.length === 0) {
    els.commentsWall.innerHTML = `
      <div class="empty-state" style="min-height:180px;">
        <div class="empty-state-icon" aria-hidden="true">📝</div>
        <h3 class="empty-state-title">No critic notes yet in Round ${state.round}</h3>
        <p class="empty-state-sub">Click any film poster and add an optional note when you cast your Save Shield or Cut Ballot.</p>
      </div>
    `;
  } else {
    const applaudedSet = new Set(state.applaudedIds);
    const sorted = [...state.notes].sort((a, b) => {
      if (notesSortMode === 'top') {
        const diff = Number(b.applause || 0) - Number(a.applause || 0);
        if (diff !== 0) return diff;
      }
      return Number(b.createdAt || 0) - Number(a.createdAt || 0);
    });

    els.commentsWall.innerHTML = sorted
      .slice(0, 40)
      .map((c) => {
        const f = FILM_BY_ID.get(c.filmId);
        const isApplauded = applaudedSet.has(c.id);
        const count = Number(c.applause || 0);
        const stanceHtml =
          c.stance === 'save'
            ? `<span class="stance-badge stance-save">🛡️ SAVE</span>`
            : `<span class="stance-badge stance-cut">✂️ CUT</span>`;
        return `
          <article class="comment-card${c.isUser ? ' is-user' : ''}">
            <img class="comment-poster" data-inspect="${c.filmId}" src="${f ? f.poster : ''}" alt="${f ? escapeHtml(f.title) : ''}" loading="lazy" decoding="async" />
            <div class="comment-body">
              <div class="comment-meta">
                ${c.isUser ? `<span class="you-pill">YOU</span>` : ''}
                ${stanceHtml}
                <strong style="color:${c.stance === 'save' ? 'var(--gold)' : 'var(--crimson)'}">${f ? escapeHtml(f.title) : c.filmId}</strong> · ${formatAgo(c.createdAt)}
              </div>
              <p class="comment-text">${escapeHtml(c.text)}</p>
              <div class="comment-actions">
                <button type="button" class="applaud-btn${isApplauded ? ' is-applauded' : ''}" data-applaud="${escapeHtml(c.id)}" aria-pressed="${isApplauded}">
                  <span>👏</span>
                  <span class="mono">${count > 0 ? fmtNum(count) : 'Applaud'}</span>
                </button>
              </div>
            </div>
          </article>
        `;
      })
      .join('');

    els.commentsWall.querySelectorAll('[data-inspect]').forEach((img) => {
      img.addEventListener('click', () => openScreeningModal(img.dataset.inspect));
    });
    els.commentsWall.querySelectorAll('[data-applaud]').forEach((btn) => {
      btn.addEventListener('click', () => toggleNoteApplause(btn.dataset.applaud));
    });
  }

  if (state.recentPulse.length === 0) {
    els.liveStreamList.innerHTML = `
      <li class="stream-item" style="justify-content:center; color:var(--ink-muted); padding:20px;">
        Waiting for today's first ballots...
      </li>
    `;
  } else {
    els.liveStreamList.innerHTML = state.recentPulse
      .slice(0, 18)
      .map((item) => {
        const f = FILM_BY_ID.get(item.filmId);
        const msg =
          item.stance === 'save'
            ? `A cinephile raised a Save Shield for <span style="color:var(--gold);font-weight:700">${f ? escapeHtml(f.title) : item.filmId}</span>`
            : `A cinephile cast a Cut Ballot for <span class="stream-target">${f ? escapeHtml(f.title) : item.filmId}</span>`;
        return `
          <li class="stream-item">
            <img class="stream-thumb" src="${f ? f.poster : ''}" alt="" />
            <div>
              <div>${item.stance === 'save' ? '🛡️ ' : '✂️ '}${msg}</div>
              <div class="stream-time">${formatAgo(item.createdAt)}</div>
            </div>
          </li>
        `;
      })
      .join('');
  }
}

function renderBallotDock() {
  const sFilm = state.todaySave ? FILM_BY_ID.get(state.todaySave) : null;
  const cFilm = state.todayCut ? FILM_BY_ID.get(state.todayCut) : null;

  if (sFilm) {
    els.dockSaveThumb.className = 'ballot-thumb';
    els.dockSaveThumb.innerHTML = `<img src="${sFilm.poster}" alt="${escapeHtml(sFilm.title)}" />`;
    els.dockSaveTitle.textContent = sFilm.title;
  } else {
    els.dockSaveThumb.className = 'ballot-thumb ballot-thumb-gold';
    els.dockSaveThumb.textContent = '🛡️';
    els.dockSaveTitle.textContent = 'Guard a film →';
  }

  if (cFilm) {
    els.dockCutThumb.className = 'ballot-thumb';
    els.dockCutThumb.innerHTML = `<img src="${cFilm.poster}" alt="${escapeHtml(cFilm.title)}" />`;
    els.dockCutTitle.textContent = cFilm.title;
  } else {
    els.dockCutThumb.className = 'ballot-thumb ballot-thumb-empty';
    els.dockCutThumb.textContent = '✂️';
    els.dockCutTitle.textContent = 'Pick a cut →';
  }

  const castCount = (sFilm ? 1 : 0) + (cFilm ? 1 : 0);
  els.dockStatusPill.classList.toggle('is-complete', castCount === 2);
  els.dockStatusPill.textContent = castCount === 2 ? '✓ 2/2 Sealed' : `${castCount}/2 Cast`;
  els.dockShareBtn.classList.toggle('is-ready', castCount === 2);
}

function computeReelStats() {
  const cutByRound = new Map(state.cuttingRoom.map((c) => [c.day, c.filmId]));
  const entries = (state.ballotHistory || []).filter((e) => e && (e.saveId || e.cutId));
  const roundSet = new Set(entries.map((e) => e.round));

  let streak = 0;
  let cursor = roundSet.has(state.round)
    ? state.round
    : roundSet.has(state.round - 1)
    ? state.round - 1
    : 0;
  while (cursor >= 1 && roundSet.has(cursor)) {
    streak += 1;
    cursor -= 1;
  }

  let shieldsHeld = 0;
  let cutHits = 0;
  for (const e of entries) {
    if (!cutByRound.has(e.round)) continue;
    const eliminatedId = cutByRound.get(e.round);
    if (e.saveId && e.saveId !== eliminatedId) shieldsHeld += 1;
    if (e.cutId && e.cutId === eliminatedId) cutHits += 1;
  }

  return {
    streak,
    rounds: entries.length,
    shieldsHeld,
    cutHits,
    entries,
    cutByRound
  };
}

function renderNavStreak() {
  if (!els.btnMyReel) return;
  const stats = computeReelStats();
  els.navStreakIcon.textContent = stats.streak > 0 ? '🔥' : '🎞️';
  els.navStreakCount.textContent = String(stats.streak || stats.rounds);
  els.btnMyReel.classList.toggle('has-streak', stats.streak > 0);
}

function renderAll() {
  applyTheme();
  renderNavStreak();
  renderHeroAndChrome();
  renderDecadeStrip();
  renderUnderFireBanner();
  renderPosterWall();
  renderArchiveView();
  renderBackstageView();
  renderBallotDock();
  if (screeningFilmId) renderScreeningModal();
}

/* ==========================================================================
   Tabs & Search
   ========================================================================== */
function switchTab(tab) {
  activeTab = tab;
  document.querySelectorAll('.nav-tab').forEach((btn) => {
    const isAct = btn.dataset.tab === tab;
    btn.classList.toggle('active', isAct);
    btn.setAttribute('aria-selected', String(isAct));
  });
  els.viewWall.classList.toggle('hidden', tab !== 'wall');
  els.viewArchive.classList.toggle('hidden', tab !== 'archive');
  els.viewBackstage.classList.toggle('hidden', tab !== 'backstage');
}

function handleSearchInput() {
  const q = els.filmSearch.value.trim().toLowerCase();
  els.searchClear.classList.toggle('hidden', q.length === 0);
  if (!q) {
    els.searchDropdown.classList.add('hidden');
    return;
  }

  const cutMap = getCutMap();
  const hits = OSCAR_FILMS.filter(
    (f) =>
      f.title.toLowerCase().includes(q) ||
      f.director.toLowerCase().includes(q) ||
      f.year.includes(q) ||
      String(f.ceremonyYear).includes(q)
  ).slice(0, 10);

  if (hits.length === 0) {
    if (q.length >= 2) {
      els.searchDropdown.innerHTML = `
        <div class="search-empty-note">
          No Best Picture winner matches <strong>"${escapeHtml(els.filmSearch.value.trim())}"</strong> — yes, the Academy snubbed plenty of classics!
        </div>
      `;
      els.searchDropdown.classList.remove('hidden');
    } else {
      els.searchDropdown.classList.add('hidden');
    }
    return;
  }

  els.searchDropdown.innerHTML = hits
    .map((f) => {
      const cut = cutMap.get(f.id);
      const oscarWord = f.oscars === 1 ? 'Oscar' : 'Oscars';
      return `
        <button type="button" class="search-item${cut ? ' is-out' : ''}" data-pick="${f.id}">
          <img class="search-thumb" src="${f.poster}" alt="" />
          <div class="search-item-info">
            <div class="search-item-title">${escapeHtml(f.title)}</div>
            <div class="search-item-meta">${f.year} · ${escapeHtml(f.director)} · 🏆 ${f.oscars} ${oscarWord}</div>
          </div>
          ${cut ? `<span class="search-tag-out">CUT · R${cut.day}</span>` : `<span class="search-item-meta mono">#${f.ceremony}</span>`}
        </button>
      `;
    })
    .join('');

  els.searchDropdown.querySelectorAll('[data-pick]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.dataset.pick;
      els.filmSearch.value = '';
      els.searchClear.classList.add('hidden');
      els.searchDropdown.classList.add('hidden');
      openScreeningModal(id);
    });
  });
  els.searchDropdown.classList.remove('hidden');
}

/* ==========================================================================
   Modal 1: Widescreen Screening Room
   ========================================================================== */
function openScreeningModal(filmId) {
  screeningFilmId = filmId;
  els.scrReasonInput.value = '';
  els.scrReasonCount.textContent = '0/120';
  renderScreeningModal();
  els.screeningModal.classList.remove('hidden');
  els.screeningModal.querySelector('.modal-card')?.scrollTo(0, 0);
  syncBodyModalLock();
}

function closeScreeningModal() {
  screeningFilmId = null;
  els.screeningModal.classList.add('hidden');
  syncBodyModalLock();
}

function getScreeningNavList() {
  const filtered = getFilteredSortedFilms();
  if (filtered.some((f) => f.id === screeningFilmId)) return filtered;
  return OSCAR_FILMS;
}

function stepScreeningFilm(delta) {
  if (!screeningFilmId) return;
  const navList = getScreeningNavList();
  if (navList.length <= 1) return;
  const idx = navList.findIndex((f) => f.id === screeningFilmId);
  const nextIdx = ((idx < 0 ? 0 : idx) + delta + navList.length) % navList.length;
  screeningFilmId = navList[nextIdx].id;
  els.scrReasonInput.value = '';
  els.scrReasonCount.textContent = '0/120';
  renderScreeningModal();
}

function renderScreeningModal() {
  const film = FILM_BY_ID.get(screeningFilmId);
  if (!film) return;

  const navList = getScreeningNavList();
  const navIdx = navList.findIndex((f) => f.id === film.id);
  if (els.scrPos) {
    els.scrPos.textContent = `${navIdx >= 0 ? navIdx + 1 : 1} / ${navList.length}`;
  }

  const cut = getCutMap().get(film.id);
  const isUnderFire = !cut && !state.championId && (state.underFireIds || []).includes(film.id);

  els.scrAmbient.style.backgroundImage = `url('${film.poster}')`;
  els.scrPosterImg.src = film.poster;
  els.scrPosterImg.alt = `${film.title} (${film.year}) theatrical poster`;
  els.scrPosterFrame.classList.toggle('is-out', Boolean(cut));
  els.scrCutStamp.classList.toggle('hidden', !cut);
  if (cut) els.scrCutStamp.textContent = `CUT · R${cut.day}`;

  els.scrCeremony.textContent = `#${film.ceremony} AWARDS`;
  els.scrYear.textContent = `${film.year} (${film.ceremonyYear})`;
  els.scrGenre.textContent = film.genre;
  els.scrOscars.textContent = `🏆 ${film.oscars} Oscar${film.oscars === 1 ? '' : 's'}`;
  els.scrDangerChip?.classList.toggle('hidden', !isUnderFire);
  els.scrTitle.textContent = film.title;
  els.scrDirector.textContent = `Directed by ${film.director}`;

  if (els.scrTrailerLink) {
    els.scrTrailerLink.href = `https://www.youtube.com/results?search_query=${encodeURIComponent(
      `${film.title} ${film.ceremonyYear} official trailer`
    )}`;
  }
  if (els.scrLbxdLink) {
    els.scrLbxdLink.href = `https://letterboxd.com/search/${encodeURIComponent(film.title)}/`;
  }

  els.scrNote.textContent = film.note;

  if (cut) {
    els.scrAlivePanel.classList.add('hidden');
    els.scrOutPanel.classList.remove('hidden');
    const rec = cut.top5?.[0] || { cutVotes: 1, saveShields: 0, netScore: 1 };
    const total = Math.max(1, rec.cutVotes + rec.saveShields);
    const cutPct = Math.round((rec.cutVotes / total) * 100);
    const savePct = 100 - cutPct;

    els.scrOutDay.textContent = `Cut in Round ${cut.day}`;
    els.scrOutNet.textContent = fmtNetFull(rec.netScore);
    els.scrTugBars.innerHTML = `
      <div class="tug-row">
        <span style="color:var(--crimson)">✂️ Cut Ballots: ${fmtNum(rec.cutVotes)} (${cutPct}%)</span>
        <span style="color:var(--gold)">🛡️ Save Shields: ${fmtNum(rec.saveShields)} (${savePct}%)</span>
      </div>
      <div class="tug-bar-split">
        <div class="tug-bar-cut" style="width:${cutPct}%"></div>
        <div class="tug-bar-save" style="width:${savePct}%"></div>
      </div>
    `;
  } else {
    els.scrOutPanel.classList.add('hidden');
    els.scrAlivePanel.classList.remove('hidden');

    const savedThis = state.todaySave === film.id;
    const cutThis = state.todayCut === film.id;
    const hasSave = Boolean(state.todaySave);
    const hasCut = Boolean(state.todayCut);
    const canSaveThis = !state.championId && !hasSave && !cutThis;
    const canCutThis = !state.championId && !hasCut && !savedThis;

    // Show optional Critic Note inline (never auto-focused) whenever at least 1 vote action is available
    els.scrReasonBox.classList.toggle('hidden', !canSaveThis && !canCutThis);

    if (state.championId) {
      els.scrSaveBtn.disabled = true;
      els.scrSaveBtn.textContent = '🏆 ULTIMATE WINNER';
    } else if (savedThis) {
      els.scrSaveBtn.disabled = true;
      els.scrSaveBtn.textContent = '🛡️ Guarded Today ✓';
    } else if (cutThis) {
      els.scrSaveBtn.disabled = true;
      els.scrSaveBtn.textContent = "Can't Guard Your Cut Film";
    } else if (hasSave) {
      els.scrSaveBtn.disabled = true;
      els.scrSaveBtn.textContent = 'Daily Shield Used';
    } else {
      els.scrSaveBtn.disabled = false;
      els.scrSaveBtn.textContent = '🛡️ Guard with Save Shield';
    }

    els.scrCutBtn.classList.remove('is-armed');
    if (state.championId) {
      els.scrCutBtn.disabled = true;
      els.scrCutBtn.textContent = 'FINALE COMPLETE';
    } else if (cutThis) {
      els.scrCutBtn.disabled = true;
      els.scrCutBtn.textContent = '✂️ Cut Ballot Cast ✓';
    } else if (savedThis) {
      els.scrCutBtn.disabled = true;
      els.scrCutBtn.textContent = "Can't Cut Your Guarded Film";
    } else if (hasCut) {
      els.scrCutBtn.disabled = true;
      els.scrCutBtn.textContent = 'Daily Cut Cast';
    } else {
      els.scrCutBtn.disabled = false;
      els.scrCutBtn.textContent = '✂️ Send to Cutting Room';
    }
  }
}

async function handleScreeningAction(stance) {
  if (!screeningFilmId || state.championId) return;
  if (stance === 'save' && (state.todaySave || state.todayCut === screeningFilmId)) return;
  if (stance === 'cut' && (state.todayCut || state.todaySave === screeningFilmId)) return;

  const noteText = els.scrReasonInput.value.trim();
  const ok = await submitBallot(stance, screeningFilmId, noteText);
  if (ok) {
    els.scrReasonInput.blur();
    els.scrReasonInput.value = '';
    els.scrReasonCount.textContent = '0/120';
    renderScreeningModal();
  }
}

/* ==========================================================================
   Modal 2: Dual-Mode Quick Picker (Save Shield OR Cut Ballot)
   ========================================================================== */
function openPickerModal(mode) {
  if (state.championId) return;
  if (mode === 'save' && state.todaySave) {
    openScreeningModal(state.todaySave);
    return;
  }
  if (mode === 'cut' && state.todayCut) {
    openScreeningModal(state.todayCut);
    return;
  }
  pickerMode = mode;
  pickerCandidateId = null;

  if (mode === 'save') {
    els.pickerKicker.textContent = '🛡️ DAILY SAVE SHIELD';
    els.pickerKicker.style.color = 'var(--gold)';
    els.pickerHeading.textContent = 'Which Masterpiece Will You Protect Today?';
    els.pickerDesc.textContent = 'Your Save Shield offsets elimination votes. The most-guarded film earns the "Shield of the Day" spotlight.';
    els.pickerInput.placeholder = 'Search a Best Picture winner to guard...';
    els.btnSealPicker.className = 'btn-gold btn-full';
    els.btnSealPicker.textContent = '🛡️ Activate Save Shield';
  } else {
    els.pickerKicker.textContent = '✂️ DAILY CUT BALLOT';
    els.pickerKicker.style.color = 'var(--crimson)';
    els.pickerHeading.textContent = 'Which Film Hits the Cutting Room Floor?';
    els.pickerDesc.textContent = 'Cast your secret Cut Ballot. At 00:00 UTC, the film with the highest Cuts − Shields net score leaves the reel.';
    els.pickerInput.placeholder = 'Search a Best Picture winner to cut...';
    els.btnSealPicker.className = 'btn-crimson btn-full';
    els.btnSealPicker.textContent = '✂️ Seal Cut Ballot';
  }

  els.pickerInput.value = '';
  renderPickerList('');
  renderPickerChosen();
  els.pickerModal.classList.remove('hidden');
  els.pickerModal.querySelector('.modal-card')?.scrollTo(0, 0);
  syncBodyModalLock();
  if (!isCoarsePointer()) {
    setTimeout(() => els.pickerInput.focus(), 40);
  }
}

function closePickerModal() {
  els.pickerModal.classList.add('hidden');
  syncBodyModalLock();
}

function renderPickerChosen() {
  const f = pickerCandidateId ? FILM_BY_ID.get(pickerCandidateId) : null;
  if (f) {
    const icon = pickerMode === 'save' ? '🛡️' : '✂️';
    els.pickerChosenCard.innerHTML = `
      <img src="${f.poster}" alt="" />
      <div>
        <strong>${icon} ${escapeHtml(f.title)}</strong>
        <div class="search-item-meta">${f.year} · ${escapeHtml(f.director)} · 🏆 ${f.oscars} Oscar${f.oscars === 1 ? '' : 's'}</div>
      </div>
    `;
    els.pickerChosenCard.classList.remove('hidden');
    els.btnSealPicker.disabled = false;
  } else {
    els.pickerChosenCard.classList.add('hidden');
    els.btnSealPicker.disabled = true;
  }
}

function renderPickerList(query) {
  const q = query.trim().toLowerCase();
  const excludedId = pickerMode === 'save' ? state.todayCut : state.todaySave;
  const alive = getAliveFilms().filter((f) => f.id !== excludedId);
  const list = (q
    ? alive.filter((f) => f.title.toLowerCase().includes(q) || f.year.includes(q) || f.director.toLowerCase().includes(q))
    : alive.slice().sort((a, b) => (pickerMode === 'save' ? a.heat - b.heat : b.heat - a.heat))
  ).slice(0, 12);

  els.pickerList.innerHTML = list
    .map(
      (f) => `
      <button type="button" class="search-item" data-ppick="${f.id}">
        <img class="search-thumb" src="${f.poster}" alt="" />
        <div class="search-item-info">
          <div class="search-item-title">${escapeHtml(f.title)}</div>
          <div class="search-item-meta">${f.year} · ${escapeHtml(f.director)}</div>
        </div>
        <span class="search-item-meta">🏆 ${f.oscars} ${f.oscars === 1 ? 'Oscar' : 'Oscars'}</span>
      </button>
    `
    )
    .join('');

  els.pickerList.querySelectorAll('[data-ppick]').forEach((btn) => {
    btn.addEventListener('click', () => {
      pickerCandidateId = btn.dataset.ppick;
      renderPickerChosen();
      els.btnSealPicker.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    });
  });
}

/* ==========================================================================
   Modal 3: Daily Envelope Reveal Ceremony
   ========================================================================== */
function openEnvelopeModal(record, prevRoundVotes = null) {
  const outFilm = FILM_BY_ID.get(record.filmId);
  if (!outFilm) return;

  els.envDayBadge.textContent = `ROUND ${String(record.day).padStart(2, '0')} · ENVELOPE OPENED`;
  els.envPosterImg.src = outFilm.poster;
  els.envPosterImg.alt = `${outFilm.title} poster`;
  els.envHeadline.textContent = outFilm.title;
  els.envSubline.textContent = `${outFilm.year} · #${outFilm.ceremony} · ${outFilm.director}`;

  els.envelopeShell.classList.remove('is-open');
  void els.envelopeShell.offsetWidth;
  els.envelopeShell.classList.add('is-open');

  const savedWinner = record.mostSavedId ? FILM_BY_ID.get(record.mostSavedId) : null;
  if (savedWinner) {
    els.envShieldWinner.classList.remove('hidden');
    els.envShieldWinner.innerHTML = `
      <img src="${savedWinner.poster}" alt="${escapeHtml(savedWinner.title)}" />
      <div>
        <strong style="color:var(--gold)">🛡️ Shield of the Day: ${escapeHtml(savedWinner.title)}</strong>
        <div style="color:var(--ink-muted)">Protected by ${fmtNum(record.mostSavedShields)} cinephile shields!</div>
      </div>
    `;
  } else {
    els.envShieldWinner.classList.add('hidden');
  }

  if (prevRoundVotes && prevRoundVotes.round === record.day && (prevRoundVotes.save || prevRoundVotes.cut)) {
    els.envPersonal.classList.remove('hidden');
    if (prevRoundVotes.cut === record.filmId) {
      els.envPersonal.textContent = `🎯 Direct Hit! Your Cut Ballot helped eliminate ${outFilm.title}.`;
    } else if (prevRoundVotes.save === record.filmId) {
      els.envPersonal.textContent = `💔 Overwhelmed! Despite your Save Shield, ${outFilm.title} was cut.`;
    } else if (prevRoundVotes.save && FILM_BY_ID.has(prevRoundVotes.save)) {
      els.envPersonal.textContent = `🛡️ Shield Held! ${FILM_BY_ID.get(prevRoundVotes.save).title} survived into Round ${state.round}.`;
    } else {
      els.envPersonal.classList.add('hidden');
    }
  } else {
    els.envPersonal.classList.add('hidden');
  }
  els.envTop5List.innerHTML = renderTop5TugHtml(record);
  els.envMeta.textContent = `${fmtNum(record.totalBallots)} total cut ballots & save shields cast`;
  els.btnEnvContinue.textContent = state.championId ? 'Crown Ultimate Winner 🏆' : `Enter Round ${state.round}`;

  els.envelopeModal.classList.remove('hidden');
  els.envelopeModal.querySelector('.modal-card')?.scrollTo(0, 0);
  syncBodyModalLock();
}

function closeEnvelopeModal() {
  els.envelopeModal.classList.add('hidden');
  syncBodyModalLock();
  if (state.championId) openChampionModal();
}

/* ==========================================================================
   Modal 4: Ultimate Winner Coronation
   ========================================================================== */
function openChampionModal() {
  const champ = FILM_BY_ID.get(state.championId);
  if (!champ) return;

  els.champPosterImg.src = champ.poster;
  els.champPosterImg.alt = `${champ.title} poster`;
  els.champTitle.textContent = champ.title;
  els.champMeta.textContent = `${champ.year} (${champ.ceremonyYear}) · #${champ.ceremony} · ${champ.director} · 🏆 ${champ.oscars} Oscar${champ.oscars === 1 ? '' : 's'}`;
  els.champNote.textContent = champ.note;

  const finalCut = state.cuttingRoom[state.cuttingRoom.length - 1];
  const runnerUp = finalCut ? FILM_BY_ID.get(finalCut.filmId) : null;
  if (runnerUp && finalCut) {
    const margin = Number(finalCut.top5?.[0]?.netScore ?? 0);
    els.champFinal2.innerHTML = `
      <div style="font-weight:800; color:var(--gold); margin-bottom:4px;">Grand Finale Showdown (Final 2)</div>
      <div><strong>${escapeHtml(champ.title)}</strong> outlasted <strong>${escapeHtml(runnerUp.title)}</strong> (Net ${fmtNum(margin)} cut margin) in Round ${finalCut.day} to claim the <strong>Ultimate Winner</strong> crown!</div>
    `;
  } else {
    els.champFinal2.innerHTML = '';
  }

  els.championModal.classList.remove('hidden');
  els.championModal.querySelector('.modal-card')?.scrollTo(0, 0);
  syncBodyModalLock();
  startConfetti();
}

function closeChampionModal() {
  els.championModal.classList.add('hidden');
  syncBodyModalLock();
  stopConfetti();
}

function startConfetti() {
  stopConfetti();
  const canvas = els.confettiCanvas;
  const ctx = canvas.getContext('2d');
  canvas.width = window.innerWidth;
  canvas.height = window.innerHeight;
  const colors = ['#f5db8f', '#e5bf65', '#c49234', '#e03c4b', '#ffffff'];
  const pieces = Array.from({ length: 130 }, () => ({
    x: Math.random() * canvas.width,
    y: Math.random() * -canvas.height,
    w: 6 + Math.random() * 8,
    h: 4 + Math.random() * 5,
    vy: 2 + Math.random() * 3.4,
    vx: Math.random() * 2 - 1,
    rot: Math.random() * Math.PI * 2,
    vrot: (Math.random() - 0.5) * 0.14,
    color: colors[Math.floor(Math.random() * colors.length)]
  }));

  function frame() {
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    for (const p of pieces) {
      p.y += p.vy;
      p.x += p.vx;
      p.rot += p.vrot;
      if (p.y > canvas.height + 20) {
        p.y = -20;
        p.x = Math.random() * canvas.width;
      }
      ctx.save();
      ctx.translate(p.x, p.y);
      ctx.rotate(p.rot);
      ctx.fillStyle = p.color;
      ctx.fillRect(-p.w / 2, -p.h / 2, p.w, p.h);
      ctx.restore();
    }
    confettiRaf = requestAnimationFrame(frame);
  }
  confettiRaf = requestAnimationFrame(frame);
}

function stopConfetti() {
  if (confettiRaf) {
    cancelAnimationFrame(confettiRaf);
    confettiRaf = null;
  }
}

/* ==========================================================================
   Modal 5 ("My Reel" Record) & Modal 6 (Canvas 1080×1350 PNG Share Studio)
   ========================================================================== */
function openReelModal() {
  const stats = computeReelStats();
  els.statStreak.textContent = String(stats.streak);
  els.statRounds.textContent = String(stats.rounds);
  els.statShields.textContent = String(stats.shieldsHeld);
  els.statCuts.textContent = String(stats.cutHits);

  if (stats.entries.length === 0) {
    els.reelHistoryList.innerHTML = `
      <div class="empty-state" style="min-height:130px;padding:18px;">
        <div class="empty-state-icon" aria-hidden="true">🎬</div>
        <h3 class="empty-state-title" style="font-size:16px;">No ballots cast yet</h3>
        <p class="empty-state-sub">Cast a Save Shield and Cut Ballot today to start your daily cinema streak!</p>
      </div>
    `;
  } else {
    els.reelHistoryList.innerHTML = [...stats.entries]
      .reverse()
      .map((entry) => {
        const sf = entry.saveId ? FILM_BY_ID.get(entry.saveId) : null;
        const cf = entry.cutId ? FILM_BY_ID.get(entry.cutId) : null;
        const eliminatedId = stats.cutByRound.get(entry.round);
        const resolved = stats.cutByRound.has(entry.round);

        let saveTag = '';
        if (sf && resolved) {
          saveTag =
            eliminatedId === sf.id
              ? `<span class="reel-tag reel-tag-lost">Cut 💔</span>`
              : `<span class="reel-tag reel-tag-ok">Survived ✓</span>`;
        }
        let cutTag = '';
        if (cf && resolved) {
          cutTag =
            eliminatedId === cf.id
              ? `<span class="reel-tag reel-tag-hit">Eliminated 🎯</span>`
              : '';
        }

        return `
          <div class="reel-row">
            <div class="reel-row-head">
              <span class="mono">ROUND ${String(entry.round).padStart(2, '0')}</span>
              <span style="color:var(--ink-muted);font-weight:600;">${resolved ? 'Completed' : 'Live Round'}</span>
            </div>
            <div class="reel-row-picks">
              <div>🛡️ Save: <strong>${sf ? escapeHtml(sf.title) : '—'}</strong>${saveTag}</div>
              <div>✂️ Cut: <strong>${cf ? escapeHtml(cf.title) : '—'}</strong>${cutTag}</div>
            </div>
          </div>
        `;
      })
      .join('');
  }

  els.reelModal.classList.remove('hidden');
  els.reelModal.querySelector('.modal-card')?.scrollTo(0, 0);
  syncBodyModalLock();
}

function closeReelModal() {
  els.reelModal.classList.add('hidden');
  syncBodyModalLock();
}

function getBallotShareText() {
  const aliveCount = getAliveFilms().length;
  const sf = state.todaySave ? FILM_BY_ID.get(state.todaySave) : null;
  const cf = state.todayCut ? FILM_BY_ID.get(state.todayCut) : null;
  const hostUrl = window.location.origin.startsWith('http://localhost')
    ? 'https://thefinalreel.pages.dev'
    : window.location.origin;
  return `🎬 THE FINAL REEL · Round ${state.round} (${aliveCount}/98 Best Picture winners left)\n🛡️ My Save Shield: ${sf ? `${sf.title} (${sf.year})` : 'Not picked yet'}\n✂️ My Cut Ballot: ${cf ? `${cf.title} (${cf.year})` : 'Not cast yet'}\n🏆 Vote daily before 00:00 UTC → ${hostUrl}`;
}

function loadCanvasImage(src) {
  if (canvasImageCache.has(src)) return Promise.resolve(canvasImageCache.get(src));
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      canvasImageCache.set(src, img);
      resolve(img);
    };
    img.onerror = () => resolve(null);
    img.src = src;
  });
}

function drawRoundedRectPath(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + r);
  ctx.lineTo(x + w, y + h - r);
  ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
  ctx.lineTo(x + r, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}

function drawWrappedCenterText(ctx, text, cx, startY, maxWidth, lineHeight, maxLines = 2) {
  const words = String(text || '').split(/\s+/);
  const lines = [];
  let line = '';
  for (const word of words) {
    const test = line ? `${line} ${word}` : word;
    if (ctx.measureText(test).width > maxWidth && line) {
      lines.push(line);
      line = word;
      if (lines.length === maxLines - 1) break;
    } else {
      line = test;
    }
  }
  const consumed = lines.join(' ').split(/\s+/).filter(Boolean).length;
  const remainder = words.slice(consumed).join(' ');
  if (remainder) {
    let last = remainder;
    while (ctx.measureText(last).width > maxWidth && last.length > 3) {
      last = `${last.slice(0, -4).trim()}…`;
    }
    lines.push(last);
  } else if (line) {
    lines.push(line);
  }
  lines.slice(0, maxLines).forEach((ln, i) => {
    ctx.fillText(ln, cx, startY + i * lineHeight);
  });
}

function drawImageCover(ctx, img, x, y, w, h) {
  const iw = img.naturalWidth || img.width || w;
  const ih = img.naturalHeight || img.height || h;
  const scale = Math.max(w / iw, h / ih);
  const sw = w / scale;
  const sh = h / scale;
  const sx = (iw - sw) / 2;
  const sy = (ih - sh) / 2;
  ctx.drawImage(img, sx, sy, sw, sh, x, y, w, h);
}

async function drawBallotCardCanvas() {
  const canvas = els.shareCardCanvas;
  if (!canvas) return;
  if (document.fonts && document.fonts.ready) {
    await Promise.race([document.fonts.ready, new Promise((r) => setTimeout(r, 380))]);
  }
  const ctx = canvas.getContext('2d');
  const W = 1080;
  const H = 1350;

  // Obsidian Cinema Backdrop
  const bgGrad = ctx.createRadialGradient(W / 2, 220, 60, W / 2, H / 2, 950);
  bgGrad.addColorStop(0, '#1c1626');
  bgGrad.addColorStop(0.55, '#0d0b13');
  bgGrad.addColorStop(1, '#07060a');
  ctx.fillStyle = bgGrad;
  ctx.fillRect(0, 0, W, H);

  // Outer Gold Frame
  drawRoundedRectPath(ctx, 28, 28, W - 56, H - 56, 34);
  ctx.strokeStyle = 'rgba(229, 191, 101, 0.48)';
  ctx.lineWidth = 3;
  ctx.stroke();

  const aliveCount = getAliveFilms().length;
  const stats = computeReelStats();

  // Top Kicker Pill
  ctx.textAlign = 'center';
  ctx.fillStyle = '#e5bf65';
  ctx.font = '800 24px "JetBrains Mono", monospace';
  const streakTxt = stats.streak > 0 ? `  ·  🔥 ${stats.streak} ROUND STREAK` : '';
  ctx.fillText(`ROUND ${String(state.round).padStart(2, '0')} / 97  ·  ${aliveCount} FILMS LEFT${streakTxt}`, W / 2, 104);

  // Brand Title
  ctx.fillStyle = '#f8f3e8';
  ctx.font = '800 66px "Playfair Display", Georgia, serif';
  ctx.fillText('THE FINAL REEL', W / 2, 178);

  ctx.fillStyle = '#b3ab9e';
  ctx.font = '600 24px "Plus Jakarta Sans", sans-serif';
  ctx.fillText('98 Years of Best Picture Winners (1927–2026) · Only One Survives', W / 2, 222);

  const sf = state.todaySave ? FILM_BY_ID.get(state.todaySave) : null;
  const cf = state.todayCut ? FILM_BY_ID.get(state.todayCut) : null;
  const [sImg, cImg] = await Promise.all([
    sf ? loadCanvasImage(sf.poster) : Promise.resolve(null),
    cf ? loadCanvasImage(cf.poster) : Promise.resolve(null)
  ]);

  const slots = [
    {
      x: 78,
      label: '🛡️ MY SAVE SHIELD',
      accent: '#e5bf65',
      tint: 'rgba(229, 191, 101, 0.14)',
      film: sf,
      img: sImg,
      emptyText: 'No Save Shield Picked'
    },
    {
      x: 572,
      label: '✂️ MY CUT BALLOT',
      accent: '#e03c4b',
      tint: 'rgba(224, 60, 75, 0.15)',
      film: cf,
      img: cImg,
      emptyText: 'No Cut Ballot Cast'
    }
  ];

  for (const slot of slots) {
    const pw = 430;
    const ph = 645;
    const py = 326;
    const cx = slot.x + pw / 2;

    // Header Badge above poster
    drawRoundedRectPath(ctx, slot.x + 35, 266, pw - 70, 44, 22);
    ctx.fillStyle = slot.tint;
    ctx.fill();
    ctx.strokeStyle = slot.accent;
    ctx.lineWidth = 2;
    ctx.stroke();

    ctx.fillStyle = slot.accent;
    ctx.font = '800 22px "Plus Jakarta Sans", sans-serif';
    ctx.fillText(slot.label, cx, 296);

    // Poster Card Shadow & Clip
    ctx.save();
    ctx.shadowColor = 'rgba(0, 0, 0, 0.65)';
    ctx.shadowBlur = 32;
    ctx.shadowOffsetY = 14;
    drawRoundedRectPath(ctx, slot.x, py, pw, ph, 22);
    ctx.fillStyle = '#15121d';
    ctx.fill();
    ctx.restore();

    ctx.save();
    drawRoundedRectPath(ctx, slot.x, py, pw, ph, 22);
    ctx.clip();
    if (slot.img) {
      drawImageCover(ctx, slot.img, slot.x, py, pw, ph);
    } else {
      ctx.fillStyle = '#14111c';
      ctx.fillRect(slot.x, py, pw, ph);
      ctx.fillStyle = slot.accent;
      ctx.font = '800 110px "Playfair Display", Georgia, serif';
      ctx.fillText('?', cx, py + ph / 2 + 18);
      ctx.fillStyle = '#8e8699';
      ctx.font = '700 24px "Plus Jakarta Sans", sans-serif';
      ctx.fillText(slot.emptyText, cx, py + ph / 2 + 82);
    }
    ctx.restore();

    drawRoundedRectPath(ctx, slot.x, py, pw, ph, 22);
    ctx.strokeStyle = slot.accent;
    ctx.lineWidth = 4;
    ctx.stroke();

    // Caption Below Poster
    if (slot.film) {
      ctx.fillStyle = '#f8f3e8';
      ctx.font = '700 32px "Playfair Display", Georgia, serif';
      drawWrappedCenterText(ctx, slot.film.title, cx, py + ph + 48, pw - 12, 38, 2);

      ctx.fillStyle = slot.accent;
      ctx.font = '700 21px "Plus Jakarta Sans", sans-serif';
      const oscWord = slot.film.oscars === 1 ? 'Oscar' : 'Oscars';
      ctx.fillText(`${slot.film.year} · #${slot.film.ceremony} · 🏆 ${slot.film.oscars} ${oscWord}`, cx, py + ph + 124);
    } else {
      ctx.fillStyle = '#7e778a';
      ctx.font = '700 28px "Playfair Display", Georgia, serif';
      ctx.fillText('Slot Open Today', cx, py + ph + 54);
    }
  }

  // Footer CTA Pill
  drawRoundedRectPath(ctx, 130, 1170, W - 260, 112, 26);
  ctx.fillStyle = 'rgba(229, 191, 101, 0.1)';
  ctx.fill();
  ctx.strokeStyle = 'rgba(229, 191, 101, 0.42)';
  ctx.lineWidth = 2;
  ctx.stroke();

  ctx.fillStyle = '#c8c0b3';
  ctx.font = '600 22px "Plus Jakarta Sans", sans-serif';
  ctx.fillText('Cast your daily Save Shield & Cut Ballot before 00:00 UTC', W / 2, 1214);

  const hostLabel = window.location.hostname === 'localhost' ? 'thefinalreel.pages.dev' : window.location.host;
  ctx.fillStyle = '#e5bf65';
  ctx.font = '800 30px "JetBrains Mono", monospace';
  ctx.fillText(hostLabel, W / 2, 1258);
}

async function openShareModal() {
  els.shareModal.classList.remove('hidden');
  els.shareModal.querySelector('.modal-card')?.scrollTo(0, 0);
  syncBodyModalLock();
  await drawBallotCardCanvas();
}

function closeShareModal() {
  els.shareModal.classList.add('hidden');
  syncBodyModalLock();
}

function canvasToPngBlob(canvas) {
  return new Promise((resolve) => canvas.toBlob((b) => resolve(b), 'image/png'));
}

async function downloadBallotCardPng() {
  await drawBallotCardCanvas();
  const blob = await canvasToPngBlob(els.shareCardCanvas);
  if (!blob) return;
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `the-final-reel-round-${state.round}.png`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
  showToast('Ballot poster card saved as PNG!');
}

async function shareNativeBallotCard() {
  await drawBallotCardCanvas();
  const text = getBallotShareText();
  const blob = await canvasToPngBlob(els.shareCardCanvas);

  if (blob && typeof File === 'function' && typeof navigator.canShare === 'function') {
    const file = new File([blob], `the-final-reel-round-${state.round}.png`, { type: 'image/png' });
    if (navigator.canShare({ files: [file] })) {
      try {
        await navigator.share({ files: [file], text });
        return;
      } catch (err) {
        if (err && err.name === 'AbortError') return;
      }
    }
  }

  if (isCoarsePointer() && typeof navigator.share === 'function') {
    try {
      await navigator.share({ text });
      return;
    } catch (err) {
      if (err && err.name === 'AbortError') return;
    }
  }

  // Desktop fallback: save crisp PNG + copy text caption simultaneously!
  await downloadBallotCardPng();
  try {
    await navigator.clipboard.writeText(text);
    showToast('PNG downloaded & tweet caption copied!');
  } catch {
    // download toast already shown
  }
}

async function copyBallotTextOnly() {
  const text = getBallotShareText();
  try {
    await navigator.clipboard.writeText(text);
    showToast('Shareable ballot text copied to clipboard!');
  } catch {
    showToast(text);
  }
}

async function copyChampionShare() {
  const champ = FILM_BY_ID.get(state.championId);
  if (!champ) return;
  const finalCut = state.cuttingRoom[state.cuttingRoom.length - 1];
  const runnerUp = finalCut ? FILM_BY_ID.get(finalCut.filmId) : null;
  const text = `🏆 THE FINAL REEL — Ultimate Best Picture Survivor (1927–2026)\n98 Best Picture Winners Entered. 1 Legend Survived!\n\n🥇 Ultimate Winner: ${champ.title} (${champ.year})\n🥈 Runner-Up: ${runnerUp ? `${runnerUp.title} (${runnerUp.year})` : '-'}`;

  try {
    await navigator.clipboard.writeText(text);
    showToast('Final result copied to clipboard!');
  } catch {
    showToast(text);
  }
}

/* ==========================================================================
   Event Wiring
   ========================================================================== */
function bindEvents() {
  document.querySelectorAll('.nav-tab').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  els.btnTheme.addEventListener('click', () => {
    state.theme = state.theme === 'dark' ? 'light' : 'dark';
    persistLocalBallots();
    applyTheme();
  });

  els.dockShareBtn.addEventListener('click', openShareModal);
  els.btnMyReel?.addEventListener('click', openReelModal);
  els.reelClose?.addEventListener('click', closeReelModal);
  els.shareClose?.addEventListener('click', closeShareModal);
  els.btnShareNative?.addEventListener('click', shareNativeBallotCard);
  els.btnShareDownload?.addEventListener('click', downloadBallotCardPng);
  els.btnShareCopyText?.addEventListener('click', copyBallotTextOnly);

  els.btnOpenShieldPicker.addEventListener('click', () => openPickerModal('save'));
  els.btnOpenCutPicker.addEventListener('click', () => openPickerModal('cut'));
  els.dockSaveSlot.addEventListener('click', () => {
    if (state.todaySave) openScreeningModal(state.todaySave);
    else openPickerModal('save');
  });
  els.dockCutSlot.addEventListener('click', () => {
    if (state.todayCut) openScreeningModal(state.todayCut);
    else openPickerModal('cut');
  });
  els.pickerClose.addEventListener('click', closePickerModal);
  els.pickerInput.addEventListener('input', () => renderPickerList(els.pickerInput.value));
  els.btnSealPicker.addEventListener('click', async () => {
    if (!pickerCandidateId) return;
    const ok = await submitBallot(pickerMode, pickerCandidateId, '');
    if (ok) closePickerModal();
  });

  els.filmSearch.addEventListener('input', handleSearchInput);
  els.filmSearch.addEventListener('focus', handleSearchInput);
  els.searchClear.addEventListener('click', () => {
    els.filmSearch.value = '';
    els.searchClear.classList.add('hidden');
    els.searchDropdown.classList.add('hidden');
    els.filmSearch.focus();
  });
  document.addEventListener('click', (e) => {
    if (!e.target.closest('.search-wrap')) els.searchDropdown.classList.add('hidden');
  });

  document.querySelectorAll('.seg-btn[data-status]').forEach((btn) => {
    btn.addEventListener('click', () => {
      statusFilter = btn.dataset.status;
      renderHeroAndChrome();
      renderPosterWall();
    });
  });

  document.querySelectorAll('[data-notes-sort]').forEach((btn) => {
    btn.addEventListener('click', () => {
      notesSortMode = btn.dataset.notesSort;
      renderBackstageView();
    });
  });

  els.sortSelect.addEventListener('change', () => {
    sortMode = els.sortSelect.value;
    renderPosterWall();
  });

  els.btnRandomFilm?.addEventListener('click', () => {
    const pool = getAliveFilms().filter((f) => f.id !== screeningFilmId);
    const list = pool.length > 0 ? pool : OSCAR_FILMS;
    const pick = list[Math.floor(Math.random() * list.length)];
    if (pick) openScreeningModal(pick.id);
  });

  document.querySelectorAll('.density-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      densityMode = btn.dataset.density;
      document.querySelectorAll('.density-btn').forEach((b) => b.classList.toggle('active', b === btn));
      renderPosterWall();
    });
  });

  els.scrClose.addEventListener('click', closeScreeningModal);
  els.scrPrev?.addEventListener('click', () => stepScreeningFilm(-1));
  els.scrNext?.addEventListener('click', () => stepScreeningFilm(1));
  els.scrSaveBtn.addEventListener('click', () => handleScreeningAction('save'));
  els.scrCutBtn.addEventListener('click', () => handleScreeningAction('cut'));
  els.scrReasonInput.addEventListener('input', () => {
    els.scrReasonCount.textContent = `${els.scrReasonInput.value.length}/120`;
  });

  // Mobile horizontal swipe inside Screening Room to browse Prev / Next film
  let touchStartX = 0;
  let touchStartY = 0;
  els.screeningModal.addEventListener(
    'touchstart',
    (e) => {
      if (!e.touches[0] || e.target.tagName === 'INPUT') return;
      touchStartX = e.touches[0].clientX;
      touchStartY = e.touches[0].clientY;
    },
    { passive: true }
  );
  els.screeningModal.addEventListener(
    'touchend',
    (e) => {
      if (!touchStartX || !e.changedTouches[0] || e.target.tagName === 'INPUT') return;
      const dx = e.changedTouches[0].clientX - touchStartX;
      const dy = e.changedTouches[0].clientY - touchStartY;
      touchStartX = 0;
      touchStartY = 0;
      if (Math.abs(dx) > 58 && Math.abs(dx) > Math.abs(dy) * 1.7) {
        stepScreeningFilm(dx < 0 ? 1 : -1);
      }
    },
    { passive: true }
  );

  els.btnEnvContinue.addEventListener('click', closeEnvelopeModal);
  els.champClose.addEventListener('click', closeChampionModal);
  els.btnCopyShare.addEventListener('click', copyChampionShare);

  [els.screeningModal, els.pickerModal, els.championModal, els.reelModal, els.shareModal].forEach((m) => {
    if (!m) return;
    m.addEventListener('click', (e) => {
      if (e.target === m) {
        if (m === els.screeningModal) closeScreeningModal();
        else if (m === els.championModal) closeChampionModal();
        else if (m === els.reelModal) closeReelModal();
        else if (m === els.shareModal) closeShareModal();
        else closePickerModal();
      }
    });
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      closeScreeningModal();
      closePickerModal();
      closeChampionModal();
      closeReelModal();
      closeShareModal();
      if (!els.envelopeModal.classList.contains('hidden')) closeEnvelopeModal();
    } else if (
      !els.screeningModal.classList.contains('hidden') &&
      document.activeElement.tagName !== 'INPUT' &&
      (e.key === 'ArrowLeft' || e.key === 'ArrowRight')
    ) {
      e.preventDefault();
      stepScreeningFilm(e.key === 'ArrowRight' ? 1 : -1);
    } else if (e.key === '/' && document.activeElement.tagName !== 'INPUT') {
      e.preventDefault();
      els.filmSearch.focus();
    }
  });
}

/* ==========================================================================
   Boot
   ========================================================================== */
bindEvents();
renderAll();
updateUtcCountdown();
syncLiveState(false);
setInterval(updateUtcCountdown, 1000);
setInterval(() => {
  if (state.isLiveBackend) syncLiveState(false);
}, 25000);

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    updateUtcCountdown();
    if (state.isLiveBackend && Date.now() - lastSyncTimestamp > 12000) {
      syncLiveState(false);
    }
  }
});
