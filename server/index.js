const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const multer = require('multer');
const db = require('./db');
const elo = require('./elo');
const { ACHIEVEMENTS, computeAchievements } = require('./achievements');
const { computeHallOfFame, computeSeasonFame } = require('./halloffame');
const season = require('./season');

// Snapshot which achievements each player has earned (for before/after diffing
// so the bot can shout out newly-unlocked achievements when a game is logged).
// Snapshot each achievement's COUNT per player (not just earned/not), so repeatables
// re-announce every time they tick up (e.g. Sole Winner ×2, ×3), while one-timers
// still fire exactly once (0 → 1).
function snapshotEarned(ids) {
  const m = {};
  for (const pid of ids) {
    const counts = {};
    for (const a of computeAchievements(db, pid)) counts[a.key] = a.count;
    m[pid] = counts;
  }
  return m;
}
function unlocksSince(ids, pre) {
  const out = [];
  for (const pid of ids) {
    const before = pre[pid] || {};
    const newly = computeAchievements(db, pid).filter(a => a.earned && a.count > (before[a.key] || 0));
    if (newly.length) {
      const name = db.prepare('SELECT name FROM players WHERE id = ?').get(pid)?.name;
      out.push({ player_id: pid, name, newly: newly.map(a => ({ glyph: a.glyph, icon: a.icon, title: a.title, count: a.count })) });
    }
  }
  return out;
}

// Pools hidden from the pool list, standings, crowns and Apex (history is kept).
const _archivedStmt = db.prepare('SELECT pool_key FROM archived_pools');
function archivedPools() { return new Set(_archivedStmt.all().map(r => r.pool_key)); }

// Current #1 (King of the Hill) of a pool, or null.
function topOfPool(poolKey) {
  return db.prepare('SELECT player_id FROM elo_current WHERE pool_key = ? ORDER BY rating DESC LIMIT 1').get(poolKey)?.player_id ?? null;
}

// Current SEASON #1 of a pool, or null — parallel to topOfPool but over the
// monthly season_elo_current ladder.
function topOfSeasonPool(poolKey, seasonId) {
  return db.prepare('SELECT player_id FROM season_elo_current WHERE season = ? AND pool_key = ? ORDER BY rating DESC LIMIT 1').get(seasonId, poolKey)?.player_id ?? null;
}

// Snapshot each player's DISPLAY rating (their best across pools — the same value
// that drives the KING admin title) BEFORE a recompute, so the bot can announce a
// genuine rank-up by diffing before vs after. Returns { [playerId]: rating|null }.
const _bestRatingStmt = db.prepare(
  'SELECT MAX(rating) AS r FROM elo_current WHERE player_id = ? AND pool_key NOT IN (SELECT pool_key FROM archived_pools)'
);
function snapshotRatings(pids) {
  const out = {};
  for (const id of pids) out[id] = _bestRatingStmt.get(id)?.r ?? null;
  return out;
}

// Pools below this many games don't confer KING (keep this in sync with the
// bot's CROWN_MIN_GAMES).
const CROWN_MIN_GAMES = 5;

// After a recompute, announce any pool whose #1 changed and return the extra
// player ids whose crown status needs a title refresh.
function handleCrownChanges(poolKeys, prevLeaders) {
  const refresh = new Set();
  const archived = archivedPools();
  for (const pk of poolKeys) {
    if (archived.has(pk)) continue; // archived pools never confer / announce a crown
    const games = db.prepare(
      `SELECT COUNT(*) n FROM games WHERE pool_key = ? AND (deleted_at IS NULL OR deleted_at = '')`
    ).get(pk).n;
    if (games < CROWN_MIN_GAMES) continue;
    const now = topOfPool(pk);
    if (now && now !== prevLeaders[pk]) {
      botApi?.announceDethrone(pk, prevLeaders[pk], now);
      if (prevLeaders[pk]) refresh.add(prevLeaders[pk]);
      refresh.add(now);
    }
  }
  return refresh;
}

// Parallel to handleCrownChanges but for the SEASON ladder: announce any pool
// whose season #1 changed (gated per-pool by season games), return extra ids to
// refresh. A season crown can change even when the all-time crown doesn't, and
// vice-versa, so both run.
function handleSeasonCrownChanges(poolKeys, prevSeasonLeaders = {}) {
  const refresh = new Set();
  const archived = archivedPools();
  const seasonId = season.currentSeason(db).id;
  for (const pk of poolKeys) {
    if (archived.has(pk)) continue;
    if (season.poolSeasonGames(db, seasonId, pk) < CROWN_MIN_GAMES) continue;
    const now = topOfSeasonPool(pk, seasonId);
    if (now && now !== prevSeasonLeaders[pk]) {
      botApi?.announceSeasonCrown(pk, prevSeasonLeaders[pk], now);
      if (prevSeasonLeaders[pk]) refresh.add(prevSeasonLeaders[pk]);
      refresh.add(now);
    }
  }
  return refresh;
}

// ── Unified post-game effects ──────────────────────────────────────────────────
// Snapshot the standings/achievements BEFORE any mutation + recompute, then apply
// the SAME effects afterward for EVERY path — web create / batch / edit / delete
// AND bot logging: crown changes (dethrone), rank UP *and* DOWN + KING-title
// refresh, and newly-earned achievements. This is why it no longer matters where a
// game is keyed in, and why edits/deletes now announce promotions/demotions/awards.
function captureBefore(poolKeys, playerIds) {
  const seasonId = season.currentSeason(db).id;
  return {
    prevLeaders: Object.fromEntries(poolKeys.map(pk => [pk, topOfPool(pk)])),
    prevSeasonLeaders: Object.fromEntries(poolKeys.map(pk => [pk, topOfSeasonPool(pk, seasonId)])),
    prevRatings: snapshotRatings(playerIds),
    preEarned: snapshotEarned(playerIds),
  };
}

function applyEffects(before, { poolKeys = [], playerIds = [], broadcastGameIds = [] } = {}) {
  const crownRefresh = handleCrownChanges(poolKeys, before.prevLeaders);
  const seasonCrownRefresh = handleSeasonCrownChanges(poolKeys, before.prevSeasonLeaders);
  botApi?.updateRankTitles([...new Set([...playerIds, ...crownRefresh, ...seasonCrownRefresh])], before.prevRatings);
  for (const gid of broadcastGameIds) botApi?.postGameBroadcast(gid);
  botApi?.announceMilestones(playerIds, unlocksSince(playerIds, before.preEarned));
  snapshotDb();
}

const app = express();
const PORT = process.env.PORT || 3333;
const SERVER_STARTED_AT = new Date().toISOString();

// Uploads directory — inside the Railway volume so it persists across redeploys
const DATA_DIR = process.env.TRACKER_DB
  ? path.dirname(process.env.TRACKER_DB)
  : path.join(__dirname, '..', 'data');
const UPLOADS_DIR = path.join(DATA_DIR, 'uploads');
fs.mkdirSync(UPLOADS_DIR, { recursive: true });

// Rolling on-write backups: every game log/edit/delete funnels through
// applyEffects, which calls snapshotDb() to copy the whole DB into data/backups,
// keeping the newest 14. VACUUM INTO is a consistent snapshot even with the live
// WAL. Best-effort: a backup failure must never break the request.
const BACKUP_DIR = path.join(DATA_DIR, 'backups');
function snapshotDb() {
  try {
    fs.mkdirSync(BACKUP_DIR, { recursive: true });
    const ts = new Date().toISOString().replace(/[:.]/g, '-');
    const dest = path.join(BACKUP_DIR, `tracker-${ts}.db`);
    db.exec(`VACUUM INTO '${dest.replace(/'/g, "''")}'`);
    const files = fs.readdirSync(BACKUP_DIR)
      .filter(f => /^tracker-.*\.db$/.test(f)).sort();
    for (const f of files.slice(0, -14)) {
      try { fs.unlinkSync(path.join(BACKUP_DIR, f)); } catch (e) {}
    }
  } catch (err) {
    console.error('snapshotDb failed:', err.message);
  }
}

const avatarStorage = multer.diskStorage({
  destination: UPLOADS_DIR,
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase() || '.jpg';
    cb(null, `avatar_${req.params.id}_${Date.now()}${ext}`);
  },
});
const AVATAR_MAX_MB = 25;
const uploadAvatar = multer({
  storage: avatarStorage,
  limits: { fileSize: AVATAR_MAX_MB * 1024 * 1024 }, // generous — modern phone photos run 6-12MB+
  fileFilter: (_req, file, cb) => {
    if (file.mimetype.startsWith('image/')) cb(null, true);
    else cb(new Error('Images only'));
  },
});
// Wrap multer so its errors (too large / wrong type) return a clear JSON message
// instead of bubbling up as a generic 500 HTML page.
function avatarUpload(req, res, next) {
  uploadAvatar.single('avatar')(req, res, (err) => {
    if (err) {
      const msg = err.code === 'LIMIT_FILE_SIZE'
        ? `Image too large — please use one under ${AVATAR_MAX_MB}MB.`
        : (err.message || 'Upload failed');
      return res.status(400).json({ error: msg });
    }
    next();
  });
}

app.use(cors());
app.use(express.json({ limit: '10mb' }));
app.use('/uploads', express.static(UPLOADS_DIR)); // generous limit so restore uploads fit

// Lightweight request log for /api and /bot (not static assets), so keep-warm
// pings and webhook deliveries are visible in the service log for debugging.
app.use((req, res, next) => {
  if (req.path.startsWith('/api') || req.path.startsWith('/bot')) {
    const p = req.path.startsWith('/bot/') ? '/bot/***' : req.path;
    console.log(`[req] ${new Date().toISOString()} ${req.method} ${p}`);
  }
  next();
});

// Admin guard: destructive / bot-spam endpoints require a shared secret when
// ADMIN_TOKEN is set (it is on the public Fly Sprite; unset locally -> open).
// Send it as the 'x-admin-token' header or ?admin_token= query param. Normal
// player/game CRUD stays open so the website keeps working.
function requireAdmin(req, res, next) {
  const need = process.env.ADMIN_TOKEN;
  if (!need) return next();
  const got = req.get('x-admin-token') || req.query.admin_token;
  if (got === need) return next();
  return res.status(403).json({ error: 'admin token required' });
}
app.use('/api/admin', requireAdmin);

// ─── Helpers ─────────────────────────────────────────────────────────────────

// Greedy settlement: match each loser's debt to winners in turn. Always produces
// integer transfers that reconcile exactly (total losses === total wins).
function deriveTransfers(seats) {
  const winners = seats.filter(s => s.chips > 0).map(s => ({ id: s.player_id, remaining: s.chips }));
  const losers = seats.filter(s => s.chips < 0).map(s => ({ id: s.player_id, remaining: -s.chips }));
  const transfers = [];
  let wi = 0;
  for (const l of losers) {
    while (l.remaining > 0 && wi < winners.length) {
      const w = winners[wi];
      const amt = Math.min(l.remaining, w.remaining);
      if (amt > 0) transfers.push({ from_player_id: l.id, to_player_id: w.id, amount: amt });
      l.remaining -= amt;
      w.remaining -= amt;
      if (w.remaining === 0) wi += 1;
    }
  }
  return transfers;
}

function parseModes(raw) {
  try {
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr : [raw];
  } catch {
    return raw ? [raw] : [];
  }
}

// Pool key for a stored game row (whose `modes` is the raw JSON string).
function poolKeyForRow(row) {
  return elo.poolKey(parseModes(row.modes), row.min_tai, row.max_tai);
}

// Strict pool scoping — a mode-SET + tai bounds is its own universe (the central
// invariant). ?pool= omitted / 'all' → null → the SQL clause is a no-op, but the
// UI always sends a concrete pool; stats NEVER merge across pools.
function poolParam(req) {
  const p = req.query.pool;
  return p && p !== 'all' ? String(p) : null;
}
const POOL_SQL = `(@pool IS NULL OR g.pool_key = @pool)`;

// Validate + normalize a game payload (shared by create and update). Returns
// { error } on failure or { data } with everything ready to persist.
function prepareGame(body) {
  const { date, modes, rounds, min_tai, max_tai, base_chips, rating_multiplier, duration_minutes, notes, seats, transfers } = body;

  if (!date || !seats || seats.length !== 4) {
    return { error: 'date and exactly 4 seats required' };
  }
  if (!Array.isArray(modes) || modes.length === 0) {
    return { error: 'at least one mode required' };
  }
  if (new Set(seats.map(s => s.player_id)).size !== 4) {
    return { error: 'all 4 players must be distinct' };
  }

  const normSeats = seats.map(s => ({ ...s, chips: parseInt(s.chips) || 0 }));
  if (normSeats.reduce((sum, s) => sum + s.chips, 0) !== 0) {
    return { error: 'Chips must sum to 0' };
  }

  const finalTransfers = Array.isArray(transfers) && transfers.length
    ? transfers.map(t => ({
        from_player_id: t.from_player_id, to_player_id: t.to_player_id, amount: parseInt(t.amount) || 0,
      })).filter(t => t.amount > 0)
    : deriveTransfers(normSeats);

  const minTai = min_tai ?? 0;
  const maxTai = max_tai ?? 5;

  return {
    data: {
      date,
      modes,
      numRounds: Math.max(1, parseInt(rounds) || 4),
      min_tai: minTai,
      max_tai: maxTai,
      pool_key: elo.poolKey(modes, minTai, maxTai),
      base_chips: base_chips != null ? parseInt(base_chips) : null,
      rating_multiplier: rating_multiplier != null ? parseFloat(rating_multiplier) : 1,
      duration_minutes: duration_minutes || null,
      notes: notes || null,
      normSeats,
      finalTransfers,
    },
  };
}

// Write a game's seats + transfer ledger. Caller is responsible for the games
// row itself and for wrapping this in a transaction.
function writeSeatsTransfers(gameId, data) {
  const seatStmt = db.prepare('INSERT INTO game_seats (game_id, player_id, seat, chips) VALUES (?, ?, ?, ?)');
  for (const s of data.normSeats) seatStmt.run(gameId, s.player_id, s.seat, s.chips);
  const trStmt = db.prepare('INSERT INTO transfers (game_id, from_player_id, to_player_id, amount) VALUES (?, ?, ?, ?)');
  for (const t of data.finalTransfers) trStmt.run(gameId, t.from_player_id, t.to_player_id, t.amount);
}

// ─── ELO recompute engine ─────────────────────────────────────────────────────
// Ratings are DERIVED — any game create/edit/delete triggers a full replay of
// the affected pool(s). See docs/ELO-AND-STATS-DESIGN.md §4.

function loadEloConfig() {
  const cfg = {};
  for (const r of db.prepare('SELECT key, value FROM elo_config').all()) cfg[r.key] = r.value;
  return cfg;
}

const _gamesMetaStmt = db.prepare(
  'SELECT id, date, created_at, modes, min_tai, max_tai, rounds, pool_key, base_chips, rating_multiplier FROM games ORDER BY date ASC, created_at ASC, id ASC'
);
const _seatsForGame = db.prepare('SELECT player_id, seat, chips FROM game_seats WHERE game_id = ?');
const _transfersForGame = db.prepare('SELECT from_player_id, to_player_id, amount FROM transfers WHERE game_id = ?');

// All games in a pool, in stable timeline order, shaped for the ELO engine.
function loadPoolGames(poolKey) {
  return _gamesMetaStmt.all()
    .filter(g => (g.pool_key || poolKeyForRow(g)) === poolKey)
    .map(g => ({
      id: g.id,
      winds: g.rounds,
      base_chips: g.base_chips,
      rating_multiplier: g.rating_multiplier ?? 1,
      seats: _seatsForGame.all(g.id),
      transfers: _transfersForGame.all(g.id),
    }));
}

const _delCurrent = db.prepare('DELETE FROM elo_current WHERE pool_key = ?');
const _delHistory = db.prepare('DELETE FROM elo_history WHERE pool_key = ?');
const _insCurrent = db.prepare(
  'INSERT INTO elo_current (pool_key, player_id, rating, games_played, peak_rating, last_delta) VALUES (?, ?, ?, ?, ?, ?)'
);
const _insHistory = db.prepare(
  'INSERT INTO elo_history (game_id, pool_key, player_id, seq, rating_before, rating_after, delta, chips, winds) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
);

// Replace a pool's derived rating rows in one transaction.
const recomputePool = db.transaction((poolKey) => {
  const cfg = loadEloConfig();
  const { current, history } = elo.computePoolTimeline(loadPoolGames(poolKey), cfg);
  _delCurrent.run(poolKey);
  _delHistory.run(poolKey);
  for (const c of current) {
    _insCurrent.run(poolKey, c.player_id, c.rating, c.games_played, c.peak_rating, c.last_delta);
  }
  for (const h of history) {
    _insHistory.run(h.game_id, poolKey, h.player_id, h.seq, h.rating_before, h.rating_after, h.delta, h.chips, h.winds);
  }
});

function allPoolKeys() {
  const set = new Set();
  for (const g of _gamesMetaStmt.all()) set.add(g.pool_key || poolKeyForRow(g));
  return [...set];
}

// Self-heal games.pool_key for any row that is missing or stale (e.g. after a
// schema migration or a hand-edited DB). Cheap, idempotent, runs at startup.
const _setPoolKey = db.prepare('UPDATE games SET pool_key = ? WHERE id = ?');
const backfillPoolKeys = db.transaction(() => {
  for (const g of _gamesMetaStmt.all()) {
    const want = poolKeyForRow(g);
    if (g.pool_key !== want) _setPoolKey.run(want, g.id);
  }
});

// Full backfill — recompute every pool from scratch (idempotent). Run at startup
// so existing games get rated and config changes (e.g. chip_scale) take effect.
function recomputeAllPools() {
  for (const key of allPoolKeys()) recomputePool(key);
}

// ─── Season recompute (parallel to all-time) ──────────────────────────────────
// A season is a month-long ladder over a subset of a pool's games (see season.js).
// Same engine + the rubber-band, written to the season_elo_* tables.
const _delSeasonCurrent = db.prepare('DELETE FROM season_elo_current WHERE season = ? AND pool_key = ?');
const _delSeasonHistory = db.prepare('DELETE FROM season_elo_history WHERE season = ? AND pool_key = ?');
const _insSeasonCurrent = db.prepare(
  'INSERT INTO season_elo_current (season, pool_key, player_id, rating, games_played, peak_rating, last_delta) VALUES (?, ?, ?, ?, ?, ?, ?)'
);
const _insSeasonHistory = db.prepare(
  'INSERT INTO season_elo_history (season, game_id, pool_key, player_id, seq, rating_before, rating_after, delta, chips, winds) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
);

function loadPoolSeasonGames(poolKey, seasonId, cut) {
  return _gamesMetaStmt.all()
    .filter(g => (g.pool_key || poolKeyForRow(g)) === poolKey && season.seasonOf(g.date, cut).id === seasonId)
    .map(g => ({
      id: g.id, winds: g.rounds, base_chips: g.base_chips,
      rating_multiplier: g.rating_multiplier ?? 1,
      seats: _seatsForGame.all(g.id), transfers: _transfersForGame.all(g.id),
    }));
}

const recomputePoolSeason = db.transaction((poolKey, seasonId, cut) => {
  // Season 1 is the genesis era (all pre-cutover history) — it mirrors all-time, so
  // NO rubber-band. The competitive rubber-band applies only to the fresh monthly
  // seasons (Season 2+), where compressing a single month keeps the race tight.
  const cfg = { ...loadEloConfig() };
  if (seasonId !== season.SEASON1) cfg.rubberBand = elo.SEASON_RUBBER_BAND;
  const { current, history } = elo.computePoolTimeline(loadPoolSeasonGames(poolKey, seasonId, cut), cfg);
  _delSeasonCurrent.run(seasonId, poolKey);
  _delSeasonHistory.run(seasonId, poolKey);
  for (const c of current) _insSeasonCurrent.run(seasonId, poolKey, c.player_id, c.rating, c.games_played, c.peak_rating, c.last_delta);
  for (const h of history) _insSeasonHistory.run(seasonId, h.game_id, poolKey, h.player_id, h.seq, h.rating_before, h.rating_after, h.delta, h.chips, h.winds);
});

// Recompute the season a given game date falls into, for one pool.
function recomputeSeasonForDate(poolKey, dateStr) {
  recomputePoolSeason(poolKey, season.seasonOf(dateStr, season.cutover(db)).id, season.cutover(db));
}

// Recompute every (pool, season) pair that has games. Cheap; runs at startup.
function recomputeAllSeasons() {
  // Full wipe first — clears any orphaned/legacy rows (e.g. from the earlier
  // game_id/pool_key column swap) that a per-pool DELETE keyed on pool_key can't
  // find. The loop below rebuilds every live pool·season from scratch.
  db.prepare('DELETE FROM season_elo_current').run();
  db.prepare('DELETE FROM season_elo_history').run();
  const cut = season.cutover(db);
  const pairs = new Set();
  for (const g of _gamesMetaStmt.all()) {
    pairs.add(`${g.pool_key || poolKeyForRow(g)} ${season.seasonOf(g.date, cut).id}`);
  }
  for (const pair of pairs) {
    const [pk, sid] = pair.split(' ');
    recomputePoolSeason(pk, sid, cut);
  }
}

// ─── Players ────────────────────────────────────────────────────────────────

app.get('/api/players', (req, res) => {
  try {
    res.json(db.prepare('SELECT * FROM players ORDER BY name').all());
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/players', (req, res) => {
  try {
    const { name, color } = req.body;
    if (!name || !color) return res.status(400).json({ error: 'name and color required' });
    const existing = db.prepare('SELECT id FROM players WHERE LOWER(name) = LOWER(?)').get(name.trim());
    if (existing) return res.status(400).json({ error: `A player named "${name.trim()}" already exists.` });
    const result = db.prepare('INSERT INTO players (name, color) VALUES (?, ?)').run(name.trim(), color);
    res.json(db.prepare('SELECT * FROM players WHERE id = ?').get(result.lastInsertRowid));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/players/:id', (req, res) => {
  try {
    const { name, color } = req.body;
    const existing = db.prepare('SELECT id FROM players WHERE LOWER(name) = LOWER(?) AND id != ?').get(name.trim(), req.params.id);
    if (existing) return res.status(400).json({ error: `A player named "${name.trim()}" already exists.` });
    db.prepare('UPDATE players SET name = ?, color = ? WHERE id = ?').run(name.trim(), color, req.params.id);
    const player = db.prepare('SELECT * FROM players WHERE id = ?').get(req.params.id);
    if (!player) return res.status(404).json({ error: 'Player not found' });
    res.json(player);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/players/:id', (req, res) => {
  try {
    const player = db.prepare('SELECT * FROM players WHERE id = ?').get(req.params.id);
    if (!player) return res.status(404).json({ error: 'Player not found' });
    const gameCount = db.prepare('SELECT COUNT(*) AS n FROM game_seats WHERE player_id = ?').get(req.params.id).n;
    if (gameCount > 0) {
      return res.status(400).json({ error: `Cannot delete ${player.name} — they have ${gameCount} recorded game${gameCount === 1 ? '' : 's'}. Delete those games first.` });
    }
    db.prepare('DELETE FROM players WHERE id = ?').run(req.params.id);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── Pools (the global universe switcher) ─────────────────────────────────────

// Distinct rating universes (mode-set + tai), with game + player counts. This
// replaces the retired loose per-mode filter — a game belongs to exactly ONE
// pool (its sorted mode-set + tai), never counted under each mode separately.
app.get('/api/pools', (_req, res) => {
  try {
    const gameCounts = {};
    for (const g of _gamesMetaStmt.all()) {
      const k = g.pool_key || poolKeyForRow(g);
      gameCounts[k] = (gameCounts[k] || 0) + 1;
    }
    const playerCounts = {};
    for (const r of db.prepare('SELECT pool_key, COUNT(*) AS n FROM elo_current GROUP BY pool_key').all()) {
      playerCounts[r.pool_key] = r.n;
    }
    const archived = archivedPools();
    const pools = Object.keys(gameCounts)
      .filter(k => !archived.has(k)) // archived pools are hidden (history is kept)
      .map(k => ({ pool_key: k, label: elo.poolLabel(k), games: gameCounts[k], players: playerCounts[k] || 0 }))
      .sort((a, b) => b.games - a.games || a.label.localeCompare(b.label));
    res.json(pools);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Hall of Fame — cross-mode all-time records (same source as the bot's /halloffame).
app.get('/api/halloffame', (_req, res) => {
  try {
    res.json(computeHallOfFame(db, elo));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Every achievement with the list of players who've earned it (for the catalog).
app.get('/api/achievements/holders', (_req, res) => {
  try {
    const players = db.prepare('SELECT id, name, color FROM players').all();
    const byKey = {};
    for (const a of ACHIEVEMENTS) byKey[a.key] = { ...a, holders: [] };
    for (const p of players) {
      for (const a of computeAchievements(db, p.id)) {
        if (a.earned && byKey[a.key]) byKey[a.key].holders.push({ player_id: p.id, name: p.name, color: p.color, count: a.count, first: a.first });
      }
    }
    for (const k in byKey) byKey[k].holders.sort((x, y) => y.count - x.count || x.name.localeCompare(y.name));
    res.json({ achievements: Object.values(byKey) });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ─── Seasons ──────────────────────────────────────────────────────────────────
// Resolve the requested season id, defaulting to the current one.
function resolveSeason(req) {
  const cur = season.currentSeason(db);
  const id = req.query.season || cur.id;
  return { id, num: season.seasonNum(id, season.cutover(db)), current: id === cur.id };
}

app.get('/api/seasons', (_req, res) => {
  try {
    res.json({ seasons: season.listSeasons(db), current: season.currentSeason(db) });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Deployed build marker — lets a deploy be verified (which commit is actually
// live) rather than guessed, since Railway can keep the old instance serving
// while the new one builds.
app.get('/api/version', (_req, res) => {
  res.json({
    commit: process.env.RAILWAY_GIT_COMMIT_SHA || 'unknown',
    startedAt: SERVER_STARTED_AT,
    botRunning: !!botApi,
  });
});

// Admin ops driven over HTTP — these use the Telegram SEND side only (set title,
// post message), which works even if the bot's polling (receive side) is wedged.
// Re-apply everyone's admin tag; returns the real per-player Telegram errors.
app.get('/api/admin/fixtags', async (_req, res) => {
  if (!botApi?.fixTags) return res.status(503).json({ error: 'bot not running' });
  try { res.json(await botApi.fixTags()); }
  catch (err) { res.status(500).json({ error: err.message }); }
});
// Force the end-of-season ceremony to (re-)post. ?force=1 ignores the marker.
app.get('/api/admin/finalize-seasons', async (req, res) => {
  if (!botApi?.finalizeSeasons) return res.status(503).json({ error: 'bot not running' });
  try { res.json(await botApi.finalizeSeasons({ force: req.query.force === '1' })); }
  catch (err) { res.status(500).json({ error: err.message }); }
});
// Announce the CURRENT king of each qualifying pool (no game needed) — used to
// (re)crown after a silent change (e.g. a secret game or a recompute that moved
// the #1 without running applyEffects). ?ladder=season|alltime|both (default
// both); ?pool=<pool_key> to limit to one pool. Posts the "is the new KING"
// form and returns what it announced. Announcements only; titles are fixtags'.
app.get('/api/admin/announce-crowns', (req, res) => {
  if (!botApi?.announceDethrone || !botApi?.announceSeasonCrown) return res.status(503).json({ error: 'bot not running' });
  try {
    const ladder = req.query.ladder || 'both';
    const onlyPool = req.query.pool || null;
    const archived = archivedPools();
    const seasonId = season.currentSeason(db).id;
    const pools = (onlyPool ? [onlyPool] : allPoolKeys()).filter(pk => !archived.has(pk));
    const posted = { alltime: [], season: [] };
    for (const pk of pools) {
      if (ladder === 'both' || ladder === 'alltime') {
        const games = db.prepare(`SELECT COUNT(*) n FROM games WHERE pool_key = ? AND (deleted_at IS NULL OR deleted_at = '')`).get(pk).n;
        const king = games >= CROWN_MIN_GAMES ? topOfPool(pk) : null;
        if (king) { botApi.announceDethrone(pk, null, king); posted.alltime.push({ pool: pk, king }); }
      }
      if (ladder === 'both' || ladder === 'season') {
        const king = season.poolSeasonGames(db, seasonId, pk) >= CROWN_MIN_GAMES ? topOfSeasonPool(pk, seasonId) : null;
        if (king) { botApi.announceSeasonCrown(pk, null, king); posted.season.push({ pool: pk, king }); }
      }
    }
    res.json({ ok: true, posted });
  } catch (err) { res.status(500).json({ error: err.message }); }
});
// Announce a legendary 十三幺 / Thirteen Orphans for a player (?player=<name>).
app.get('/api/admin/announce-13yao', (req, res) => {
  if (!botApi?.announce13yao) return res.status(503).json({ error: 'bot not running' });
  const name = req.query.player;
  if (!name) return res.status(400).json({ error: 'player query param required' });
  try {
    const r = botApi.announce13yao(name);
    res.status(r.ok ? 200 : 400).json(r);
  } catch (err) { res.status(500).json({ error: err.message }); }
});
// Polling/receive-side health: isPolling, last polling error, webhook info.
app.get('/api/admin/bot-health', async (_req, res) => {
  if (!botApi?.health) return res.status(503).json({ error: 'bot not running' });
  try { res.json(await botApi.health()); }
  catch (err) { res.status(500).json({ error: err.message }); }
});

// Standings for every non-archived pool this season, plus kings + champion.
app.get('/api/season/standings', (req, res) => {
  try {
    const s = resolveSeason(req);
    const pools = season.seasonPools(db, s.id).map(pk => ({
      pool_key: pk, label: elo.poolLabel(pk), standings: season.seasonStandings(db, s.id, pk),
    }));
    const { kings, champion } = season.seasonKingsAndChampion(db, s.id, 5);
    res.json({ season: s, pools, kings, champion });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/api/season/player/:id', (req, res) => {
  try {
    const s = resolveSeason(req);
    const stats = season.seasonPlayerStats(db, s.id, Number(req.params.id));
    res.json({ season: s, ...stats, pools: stats.pools.map(p => ({ ...p, label: elo.poolLabel(p.pool_key) })) });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/api/season/fame', (req, res) => {
  try {
    const s = resolveSeason(req);
    res.json({ season: s, ...computeSeasonFame(db, elo, s.id) });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Season-scoped mirrors of /api/elo/{leaderboard,player,race} for the charts.
app.get('/api/season/leaderboard', (req, res) => {
  try {
    const pool = req.query.pool;
    if (!pool || pool === 'all') return res.status(400).json({ error: 'pool query param required' });
    const s = resolveSeason(req);
    const rows = db.prepare(`
      SELECT sc.player_id, p.name, p.color, sc.rating, sc.peak_rating, sc.games_played, sc.last_delta,
        COALESCE(SUM(sh.chips), 0) AS total_chips, COALESCE(SUM(sh.winds), 0) AS total_winds,
        SUM(CASE WHEN sh.chips > 0 THEN 1 ELSE 0 END) AS wins,
        SUM(CASE WHEN sh.chips < 0 THEN 1 ELSE 0 END) AS losses
      FROM season_elo_current sc JOIN players p ON p.id = sc.player_id
      LEFT JOIN season_elo_history sh ON sh.season = sc.season AND sh.player_id = sc.player_id AND sh.pool_key = sc.pool_key
      WHERE sc.season = @s AND sc.pool_key = @pool
      GROUP BY sc.player_id ORDER BY sc.rating DESC
    `).all({ s: s.id, pool });
    for (const r of rows) {
      r.rating = Math.round(r.rating); r.peak_rating = Math.round(r.peak_rating); r.last_delta = Math.round(r.last_delta);
      r.chips_per_wind = r.total_winds ? +(r.total_chips / r.total_winds).toFixed(2) : 0;
    }
    res.json(rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/api/season/elo-player/:id', (req, res) => {
  try {
    const id = Number(req.params.id);
    const pool = req.query.pool;
    const player = db.prepare('SELECT id, name, color FROM players WHERE id = ?').get(id);
    if (!player) return res.status(404).json({ error: 'Player not found' });
    if (!pool || pool === 'all') return res.status(400).json({ error: 'pool query param required' });
    const s = resolveSeason(req);
    const cur = db.prepare('SELECT rating, peak_rating, games_played, last_delta FROM season_elo_current WHERE season = ? AND pool_key = ? AND player_id = ?').get(s.id, pool, id);
    const ranked = db.prepare('SELECT player_id FROM season_elo_current WHERE season = ? AND pool_key = ? ORDER BY rating DESC').all(s.id, pool);
    const rank = ranked.findIndex(r => r.player_id === id) + 1;
    const timeline = db.prepare(`
      SELECT sh.seq, sh.game_id, g.date, sh.rating_before, sh.rating_after, sh.delta, sh.chips, sh.winds
      FROM season_elo_history sh JOIN games g ON g.id = sh.game_id
      WHERE sh.season = @s AND sh.pool_key = @pool AND sh.player_id = @id ORDER BY sh.seq ASC
    `).all({ s: s.id, pool, id }).map(t => ({ ...t, rating_before: Math.round(t.rating_before), rating_after: Math.round(t.rating_after), delta: Math.round(t.delta) }));
    res.json({
      player, pool_key: pool, season: s,
      rating: cur ? Math.round(cur.rating) : null,
      peak_rating: cur ? Math.round(cur.peak_rating) : null,
      games_played: cur ? cur.games_played : 0,
      last_delta: cur ? Math.round(cur.last_delta) : null,
      rank: rank || null, pool_players: ranked.length, timeline,
    });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/api/season/race', (req, res) => {
  try {
    const pool = req.query.pool;
    if (!pool || pool === 'all') return res.status(400).json({ error: 'pool query param required' });
    const s = resolveSeason(req);
    const players = db.prepare(`
      SELECT sc.player_id, p.name, p.color, sc.rating, sc.peak_rating, sc.games_played
      FROM season_elo_current sc JOIN players p ON p.id = sc.player_id
      WHERE sc.season = ? AND sc.pool_key = ? ORDER BY sc.rating DESC
    `).all(s.id, pool).map(r => ({ ...r, rating: Math.round(r.rating), peak_rating: Math.round(r.peak_rating) }));
    const rows = db.prepare(`
      SELECT sh.seq, sh.game_id, g.date, sh.player_id, sh.rating_after
      FROM season_elo_history sh JOIN games g ON g.id = sh.game_id
      WHERE sh.season = ? AND sh.pool_key = ? ORDER BY sh.seq ASC, sh.player_id ASC
    `).all(s.id, pool);
    const steps = []; const last = {}; let cur = null;
    for (const r of rows) {
      if (!cur || r.seq !== cur.seq) { if (cur) steps.push(cur); cur = { seq: r.seq, date: r.date, ...last }; }
      last[r.player_id] = Math.round(r.rating_after); cur[r.player_id] = Math.round(r.rating_after);
    }
    if (cur) steps.push(cur);
    res.json({ players, steps });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ─── Games ───────────────────────────────────────────────────────────────────

app.get('/api/games', (req, res) => {
  try {
    const pool = poolParam(req);
    const games = db.prepare(`
      SELECT
        g.id, g.date, g.modes, g.rounds, g.min_tai, g.max_tai, g.pool_key, g.duration_minutes, g.notes, g.created_at,
        json_group_array(json_object(
          'id', gs.id, 'player_id', gs.player_id, 'player_name', p.name,
          'player_color', p.color, 'seat', gs.seat, 'chips', gs.chips
        )) as seats
      FROM games g
      JOIN game_seats gs ON gs.game_id = g.id
      JOIN players p ON p.id = gs.player_id
      WHERE ${POOL_SQL}
      GROUP BY g.id
      ORDER BY g.date DESC, g.created_at DESC
    `).all({ pool });

    const transferStmt = db.prepare(`
      SELECT t.from_player_id, t.to_player_id, t.amount, pf.name as from_name, pt.name as to_name
      FROM transfers t
      JOIN players pf ON pf.id = t.from_player_id
      JOIN players pt ON pt.id = t.to_player_id
      WHERE t.game_id = ?
    `);
    const eloStmt = db.prepare('SELECT player_id, delta, rating_after FROM elo_history WHERE game_id = ?');

    res.json(games.map(g => {
      const seats = JSON.parse(g.seats);
      const eloBy = {};
      for (const e of eloStmt.all(g.id)) eloBy[e.player_id] = e;
      for (const s of seats) {
        const e = eloBy[s.player_id];
        s.elo_delta = e ? Math.round(e.delta) : null;
        s.elo_after = e ? Math.round(e.rating_after) : null;
      }
      return { ...g, modes: parseModes(g.modes), seats, transfers: transferStmt.all(g.id) };
    }));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/games', (req, res) => {
  try {
    const { error, data } = prepareGame(req.body);
    if (error) return res.status(400).json({ error });

    const insertGame = db.transaction(() => {
      const result = db.prepare(
        'INSERT INTO games (date, modes, rounds, min_tai, max_tai, pool_key, base_chips, rating_multiplier, duration_minutes, notes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
      ).run(data.date, JSON.stringify(data.modes), data.numRounds, data.min_tai, data.max_tai, data.pool_key, data.base_chips, data.rating_multiplier, data.duration_minutes, data.notes);
      const gameId = result.lastInsertRowid;
      writeSeatsTransfers(gameId, data);
      return gameId;
    });

    const seatedIds = data.normSeats.map(s => s.player_id);
    // "Secret game" — logged and fully rated, but zero Telegram noise: no game
    // broadcast, rank-change messages, dethrone notices, milestones or tag
    // refresh. Ratings/chips still move; public tags quietly catch up on the
    // next normal game.
    const secret = !!req.body.secret;
    const before = secret ? null : captureBefore([data.pool_key], seatedIds);
    const gameId = insertGame();
    recomputePool(data.pool_key);
    recomputeSeasonForDate(data.pool_key, data.date);
    if (!secret) applyEffects(before, { poolKeys: [data.pool_key], playerIds: seatedIds, broadcastGameIds: [gameId] });
    const game = db.prepare('SELECT * FROM games WHERE id = ?').get(gameId);
    res.json({ ...game, modes: parseModes(game.modes) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Batch create — one real-life sitting split into segments, each its own ruleset
// (e.g. 3 winds guo_san+8_fei then 2 winds vanilla). Each segment is a separate
// game in its own pool (the mode-set invariant); they're just entered together.
// All-or-nothing: validate every segment, insert in one transaction, then
// recompute each affected pool once.
app.post('/api/games/batch', (req, res) => {
  try {
    const list = req.body && req.body.games;
    if (!Array.isArray(list) || list.length === 0) {
      return res.status(400).json({ error: 'games array required' });
    }
    const prepared = [];
    for (let i = 0; i < list.length; i++) {
      const { error, data } = prepareGame(list[i]);
      if (error) return res.status(400).json({ error: `Segment ${i + 1}: ${error}` });
      prepared.push(data);
    }

    const insertAll = db.transaction(() => {
      const stmt = db.prepare(
        'INSERT INTO games (date, modes, rounds, min_tai, max_tai, pool_key, base_chips, rating_multiplier, duration_minutes, notes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
      );
      const ids = [];
      for (const data of prepared) {
        const result = stmt.run(data.date, JSON.stringify(data.modes), data.numRounds, data.min_tai, data.max_tai, data.pool_key, data.base_chips, data.rating_multiplier, data.duration_minutes, data.notes);
        writeSeatsTransfers(result.lastInsertRowid, data);
        ids.push(result.lastInsertRowid);
      }
      return ids;
    });

    const allPlayerIds = [...new Set(prepared.flatMap(d => d.normSeats.map(s => s.player_id)))];
    const affectedPools = [...new Set(prepared.map(d => d.pool_key))];
    const secret = !!req.body.secret; // silent-but-counted (see POST /api/games)
    const before = secret ? null : captureBefore(affectedPools, allPlayerIds);
    const ids = insertAll();
    for (const pk of affectedPools) recomputePool(pk);
    for (const d of prepared) recomputeSeasonForDate(d.pool_key, d.date);
    if (!secret) applyEffects(before, { poolKeys: affectedPools, playerIds: allPlayerIds, broadcastGameIds: ids });
    res.json({ ids, count: ids.length });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Single game with its seats + transfer ledger — used to prefill the edit form.
app.get('/api/games/:id', (req, res) => {
  try {
    const id = Number(req.params.id);
    const g = db.prepare('SELECT * FROM games WHERE id = ?').get(id);
    if (!g) return res.status(404).json({ error: 'Game not found' });

    const seats = db.prepare(`
      SELECT gs.id, gs.player_id, p.name as player_name, p.color as player_color, gs.seat, gs.chips
      FROM game_seats gs JOIN players p ON p.id = gs.player_id
      WHERE gs.game_id = ?
    `).all(id);

    const transfers = db.prepare(`
      SELECT t.from_player_id, t.to_player_id, t.amount, pf.name as from_name, pt.name as to_name
      FROM transfers t
      JOIN players pf ON pf.id = t.from_player_id
      JOIN players pt ON pt.id = t.to_player_id
      WHERE t.game_id = ?
    `).all(id);

    res.json({ ...g, modes: parseModes(g.modes), seats, transfers });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/games/:id', (req, res) => {
  try {
    const id = Number(req.params.id);
    const existing = db.prepare('SELECT id, date, modes, min_tai, max_tai, pool_key FROM games WHERE id = ?').get(id);
    if (!existing) return res.status(404).json({ error: 'Game not found' });

    const { error, data } = prepareGame(req.body);
    if (error) return res.status(400).json({ error });

    const oldPool = existing.pool_key || poolKeyForRow(existing);
    const newPool = data.pool_key;
    // Snapshot BEFORE the edit — the union of players/pools it touches (old seats
    // may differ from new) — so we can announce any promotion/demotion/crown/award.
    const affectedPools = [...new Set([oldPool, newPool])];
    const affectedPlayers = [...new Set([
      ...db.prepare('SELECT player_id FROM game_seats WHERE game_id = ?').all(id).map(r => r.player_id),
      ...data.normSeats.map(s => s.player_id),
    ])];
    const before = captureBefore(affectedPools, affectedPlayers);

    const updateGame = db.transaction(() => {
      db.prepare(
        'UPDATE games SET date = ?, modes = ?, rounds = ?, min_tai = ?, max_tai = ?, pool_key = ?, base_chips = ?, rating_multiplier = ?, duration_minutes = ?, notes = ? WHERE id = ?'
      ).run(data.date, JSON.stringify(data.modes), data.numRounds, data.min_tai, data.max_tai, data.pool_key, data.base_chips, data.rating_multiplier, data.duration_minutes, data.notes, id);
      // Replace seats + transfers wholesale — simpler and always consistent.
      db.prepare('DELETE FROM game_seats WHERE game_id = ?').run(id);
      db.prepare('DELETE FROM transfers WHERE game_id = ?').run(id);
      writeSeatsTransfers(id, data);
    });

    updateGame();
    // A mode-set / tai edit moves the game between pools — recompute both.
    // Order matters: recompute the OLD pool FIRST so its DELETE clears this
    // game's stale elo_history rows (PK is game_id+player_id) before the new
    // pool tries to insert them, and so the old pool's standings are cleared.
    if (oldPool !== newPool) recomputePool(oldPool);
    recomputePool(newPool);
    // Season ladders too — an edit can move the game across pools AND/OR across a
    // month/cutover boundary, so recompute the old and new (pool, season) pairs.
    const _cut = season.cutover(db);
    const oldSid = season.seasonOf(existing.date, _cut).id;
    const newSid = season.seasonOf(data.date, _cut).id;
    recomputePoolSeason(oldPool, oldSid, _cut);
    if (newPool !== oldPool || newSid !== oldSid) recomputePoolSeason(newPool, newSid, _cut);
    // broadcastGameIds re-posts the game to the logs feed: postGameBroadcast now
    // deletes the stale "Logged" message and posts the corrected "Updated" one,
    // alongside the usual promotion/demotion/crown/award announcements.
    applyEffects(before, { poolKeys: affectedPools, playerIds: affectedPlayers, broadcastGameIds: [id] });
    const game = db.prepare('SELECT * FROM games WHERE id = ?').get(id);
    res.json({ ...game, modes: parseModes(game.modes) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/games/:id', (req, res) => {
  try {
    const row = db.prepare('SELECT date, modes, min_tai, max_tai, pool_key FROM games WHERE id = ?').get(req.params.id);
    const pool = row ? (row.pool_key || poolKeyForRow(row)) : null;
    // Capture players + standings BEFORE the delete (the CASCADE removes the seats).
    const players = pool ? db.prepare('SELECT player_id FROM game_seats WHERE game_id = ?').all(req.params.id).map(r => r.player_id) : [];
    const before = pool ? captureBefore([pool], players) : null;
    const result = db.prepare('DELETE FROM games WHERE id = ?').run(req.params.id);
    if (result.changes === 0) return res.status(404).json({ error: 'Game not found' });
    // ON DELETE CASCADE cleared this game's elo_history rows; replay the pool so
    // every subsequent rating reflects the removal, then announce any resulting
    // demotion / crown change (a removed game can drop someone below a threshold).
    if (pool) {
      recomputePool(pool);
      recomputeSeasonForDate(pool, row.date);
      applyEffects(before, { poolKeys: [pool], playerIds: players });
    }
    // Remove the game's log post from the feed too, so a deleted game doesn't
    // leave a stale entry behind.
    botApi?.deleteGameBroadcast(Number(req.params.id));
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── Stats (STRICTLY per pool via @pool) ──────────────────────────────────────

// League-wide per-day activity for the overall heatmap (games logged per day).
app.get('/api/stats/activity', (req, res) => {
  try {
    const rows = db.prepare(`
      SELECT date, COUNT(*) as games
      FROM games
      WHERE (deleted_at IS NULL OR deleted_at = '')
      GROUP BY date ORDER BY date ASC
    `).all();
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/stats/leaderboard', (req, res) => {
  try {
    const pool = poolParam(req);
    const rows = db.prepare(`
      SELECT
        p.id, p.name, p.color,
        COUNT(DISTINCT gs.game_id) as games_played,
        COALESCE(SUM(gs.chips), 0) as total_chips,
        COALESCE(SUM(g.rounds), 0) as total_winds,
        SUM(CASE WHEN gs.chips > 0 THEN 1 ELSE 0 END) as wins,
        SUM(CASE WHEN gs.chips < 0 THEN 1 ELSE 0 END) as losses,
        ROUND(AVG(gs.chips), 2) as avg_chips
      FROM players p
      JOIN game_seats gs ON gs.player_id = p.id
      JOIN games g ON g.id = gs.game_id
      WHERE ${POOL_SQL}
      GROUP BY p.id
      ORDER BY total_chips DESC
    `).all({ pool });
    // Chips per wind — the great equalizer across sessions of different length.
    for (const r of rows) {
      r.chips_per_wind = r.total_winds ? +(r.total_chips / r.total_winds).toFixed(2) : 0;
    }
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/stats/player/:id', (req, res) => {
  try {
    const id = Number(req.params.id);
    const pool = poolParam(req);
    const player = db.prepare('SELECT id, name, color, avatar FROM players WHERE id = ?').get(id);
    if (!player) return res.status(404).json({ error: 'Player not found' });

    const agg = db.prepare(`
      SELECT
        COUNT(DISTINCT gs.game_id) as games_played,
        COALESCE(SUM(gs.chips), 0) as total_chips,
        COALESCE(SUM(g.rounds), 0) as total_winds,
        SUM(CASE WHEN gs.chips > 0 THEN 1 ELSE 0 END) as wins,
        SUM(CASE WHEN gs.chips < 0 THEN 1 ELSE 0 END) as losses,
        MAX(gs.chips) as best_game,
        MIN(gs.chips) as worst_game,
        ROUND(AVG(gs.chips), 2) as avg_chips,
        ROUND(AVG(g.duration_minutes), 0) as avg_duration,
        SUM(CASE WHEN g.duration_minutes IS NOT NULL THEN 1 ELSE 0 END) as timed_games
      FROM game_seats gs
      JOIN games g ON g.id = gs.game_id
      WHERE gs.player_id = @id AND ${POOL_SQL}
    `).get({ id, pool });
    agg.chips_per_wind = agg.total_winds ? +(agg.total_chips / agg.total_winds).toFixed(2) : 0;

    // Which pools (universes) this player has played, and how they do in each —
    // a cross-pool overview (this is the ONLY place we look across pools, and it
    // never merges their numbers).
    const poolRows = db.prepare(`
      SELECT g.pool_key, gs.chips
      FROM game_seats gs JOIN games g ON g.id = gs.game_id
      WHERE gs.player_id = ?
    `).all(id);
    const poolAgg = {};
    for (const row of poolRows) {
      const k = row.pool_key;
      if (!poolAgg[k]) poolAgg[k] = { pool_key: k, label: elo.poolLabel(k), games: 0, wins: 0, losses: 0, total_chips: 0 };
      const a = poolAgg[k];
      a.games += 1;
      a.total_chips += row.chips;
      if (row.chips > 0) a.wins += 1;
      else if (row.chips < 0) a.losses += 1;
    }
    const byPool = Object.values(poolAgg)
      .map(m => ({ ...m, win_rate: m.games ? +((m.wins / m.games) * 100).toFixed(1) : 0 }))
      .sort((a, b) => b.games - a.games);

    // Cumulative chip history within the selected pool, baseline 0 first.
    const history = db.prepare(`
      SELECT g.date, g.id, gs.chips
      FROM game_seats gs JOIN games g ON g.id = gs.game_id
      WHERE gs.player_id = @id AND ${POOL_SQL}
      ORDER BY g.date ASC, g.created_at ASC
    `).all({ id, pool });
    let cumulative = 0;
    const cumulativeHistory = [{ date: 'Start', label: 'Start', chips: 0, cumulative: 0 }];
    history.forEach((row, i) => {
      cumulative += row.chips;
      cumulativeHistory.push({ date: row.date, label: `${row.date}`, seq: i + 1, chips: row.chips, cumulative });
    });

    // Opponents within the selected pool, pairwise chips from the ledger.
    const opponents = db.prepare(`
      SELECT p.id, p.name, p.color, COUNT(DISTINCT gs.game_id) as games_together
      FROM game_seats gs_me
      JOIN games g ON g.id = gs_me.game_id
      JOIN game_seats gs ON gs.game_id = gs_me.game_id AND gs.player_id != @id
      JOIN players p ON p.id = gs.player_id
      WHERE gs_me.player_id = @id AND ${POOL_SQL}
      GROUP BY p.id
      ORDER BY games_together DESC
    `).all({ id, pool });

    const flowStmt = db.prepare(`
      SELECT COALESCE(SUM(t.amount), 0) as s
      FROM transfers t JOIN games g ON g.id = t.game_id
      WHERE t.from_player_id = @from AND t.to_player_id = @to AND ${POOL_SQL}
    `);
    for (const opp of opponents) {
      const paid = flowStmt.get({ from: id, to: opp.id, pool }).s;
      const received = flowStmt.get({ from: opp.id, to: id, pool }).s;
      opp.my_chips = received - paid;
    }

    const recentGames = db.prepare(`
      SELECT gs.chips FROM game_seats gs
      JOIN games g ON g.id = gs.game_id
      WHERE gs.player_id = ? AND (g.deleted_at IS NULL OR g.deleted_at = '')
      ORDER BY g.date DESC, g.created_at DESC, g.id DESC
      LIMIT 50
    `).all(id);
    let winStreak = 0;
    for (const g of recentGames) {
      if (g.chips > 0) winStreak++;
      else break;
    }

    // Seat / wind win-rate — how the player does from each table position.
    const SEAT_LABELS = { dong: '东 East', nan: '南 South', xi: '西 West', bei: '北 North' };
    const seatRows = db.prepare(`
      SELECT gs.seat,
        COUNT(*) as games,
        SUM(CASE WHEN gs.chips > 0 THEN 1 ELSE 0 END) as wins,
        COALESCE(SUM(gs.chips), 0) as net
      FROM game_seats gs JOIN games g ON g.id = gs.game_id
      WHERE gs.player_id = @id AND ${POOL_SQL}
      GROUP BY gs.seat
    `).all({ id, pool });
    const seatMap = Object.fromEntries(seatRows.map(r => [r.seat, r]));
    const seatStats = ['dong', 'nan', 'xi', 'bei'].map(s => {
      const r = seatMap[s] || { games: 0, wins: 0, net: 0 };
      return {
        seat: s, label: SEAT_LABELS[s], games: r.games, wins: r.wins, net: r.net,
        win_rate: r.games ? +((r.wins / r.games) * 100).toFixed(1) : 0,
      };
    });

    // Per-day activity for a calendar heatmap.
    const calendar = db.prepare(`
      SELECT g.date, COUNT(*) as games, COALESCE(SUM(gs.chips), 0) as net
      FROM game_seats gs JOIN games g ON g.id = gs.game_id
      WHERE gs.player_id = @id AND ${POOL_SQL}
      GROUP BY g.date ORDER BY g.date ASC
    `).all({ id, pool });

    // Full games list (most recent first) for the History tab.
    const SEAT_SHORT = { dong: '东', nan: '南', xi: '西', bei: '北' };
    const games = db.prepare(`
      SELECT g.id, g.date, g.pool_key, g.modes, g.rounds, gs.seat, gs.chips
      FROM game_seats gs JOIN games g ON g.id = gs.game_id
      WHERE gs.player_id = @id AND ${POOL_SQL} AND (g.deleted_at IS NULL OR g.deleted_at = '')
      ORDER BY g.date DESC, g.created_at DESC, g.id DESC
    `).all({ id, pool }).map(g => ({
      id: g.id,
      date: g.date,
      pool_label: elo.poolLabel(g.pool_key),
      winds: g.rounds,
      seat: g.seat,
      seat_glyph: SEAT_SHORT[g.seat] || g.seat,
      chips: g.chips,
    }));

    res.json({ ...player, ...agg, winStreak, byPool, cumulativeHistory, opponents, seatStats, calendar, games });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/stats/h2h/:id1/:id2', (req, res) => {
  try {
    const id1 = Number(req.params.id1);
    const id2 = Number(req.params.id2);
    const pool = poolParam(req);

    const games = db.prepare(`
      SELECT g.id, g.date, g.modes, g.min_tai, g.max_tai, g.pool_key,
        json_group_array(json_object(
          'player_id', gs.player_id, 'player_name', p.name,
          'player_color', p.color, 'seat', gs.seat, 'chips', gs.chips
        )) as seats
      FROM games g
      JOIN game_seats gs ON gs.game_id = g.id
      JOIN players p ON p.id = gs.player_id
      WHERE ${POOL_SQL} AND g.id IN (
        SELECT gs1.game_id FROM game_seats gs1
        JOIN game_seats gs2 ON gs2.game_id = gs1.game_id
        WHERE gs1.player_id = @id1 AND gs2.player_id = @id2
      )
      GROUP BY g.id
      ORDER BY g.date DESC
    `).all({ id1, id2, pool });

    const flowStmt = db.prepare(`SELECT COALESCE(SUM(amount),0) as s FROM transfers WHERE game_id = ? AND from_player_id = ? AND to_player_id = ?`);
    let p1Net = 0;
    const parsed = games.map(g => {
      const p1toP2 = flowStmt.get(g.id, id1, id2).s;
      const p2toP1 = flowStmt.get(g.id, id2, id1).s;
      const p1vsP2 = p2toP1 - p1toP2;
      p1Net += p1vsP2;
      return { ...g, modes: parseModes(g.modes), seats: JSON.parse(g.seats), p1vsP2 };
    });

    res.json({
      games: parsed,
      p1Chips: p1Net,
      p2Chips: -p1Net,
      p1Wins: parsed.filter(g => g.p1vsP2 > 0).length,
      p2Wins: parsed.filter(g => g.p1vsP2 < 0).length,
      gamesCount: parsed.length,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/stats/history', (req, res) => {
  try {
    const pool = poolParam(req);
    const players = db.prepare('SELECT * FROM players ORDER BY name').all();

    const allSeats = db.prepare(`
      SELECT gs.player_id, g.date, gs.chips
      FROM game_seats gs JOIN games g ON g.id = gs.game_id
      WHERE ${POOL_SQL}
      ORDER BY g.date ASC, g.created_at ASC, g.id ASC
    `).all({ pool });

    const dateMap = {};
    const cumulative = {};
    for (const p of players) cumulative[p.id] = 0;
    for (const row of allSeats) {
      cumulative[row.player_id] = (cumulative[row.player_id] || 0) + row.chips;
      if (!dateMap[row.date]) dateMap[row.date] = {};
      dateMap[row.date][row.player_id] = cumulative[row.player_id];
    }

    const dates = Object.keys(dateMap).sort();
    const baseline = { date: 'Start' };
    for (const p of players) baseline[p.id] = 0;
    const result = [baseline];
    const running = {};
    for (const p of players) running[p.id] = 0;
    for (const date of dates) {
      const point = { date };
      for (const p of players) {
        if (dateMap[date][p.id] !== undefined) running[p.id] = dateMap[date][p.id];
        point[p.id] = running[p.id];
      }
      result.push(point);
    }

    res.json({ players, history: result });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── ELO ratings (all derived / read-only) ────────────────────────────────────

// Per-pool leaderboard, ranked by rating. Chip stats come from the pool's own
// history rows (per-wind normalized).
app.get('/api/elo/leaderboard', (req, res) => {
  try {
    const pool = req.query.pool;
    if (!pool || pool === 'all') return res.status(400).json({ error: 'pool query param required' });
    const rows = db.prepare(`
      SELECT ec.player_id, p.name, p.color, ec.rating, ec.peak_rating, ec.games_played, ec.last_delta,
        COALESCE(SUM(eh.chips), 0) AS total_chips,
        COALESCE(SUM(eh.winds), 0) AS total_winds,
        SUM(CASE WHEN eh.chips > 0 THEN 1 ELSE 0 END) AS wins,
        SUM(CASE WHEN eh.chips < 0 THEN 1 ELSE 0 END) AS losses
      FROM elo_current ec
      JOIN players p ON p.id = ec.player_id
      LEFT JOIN elo_history eh ON eh.player_id = ec.player_id AND eh.pool_key = ec.pool_key
      WHERE ec.pool_key = @pool
      GROUP BY ec.player_id
      ORDER BY ec.rating DESC
    `).all({ pool });
    for (const r of rows) {
      // Ratings + deltas are shown as integers (chess.com style). Full precision
      // stays in the DB so replay/conservation is exact; we only round on the way out.
      r.rating = Math.round(r.rating);
      r.peak_rating = Math.round(r.peak_rating);
      r.last_delta = Math.round(r.last_delta);
      r.chips_per_wind = r.total_winds ? +(r.total_chips / r.total_winds).toFixed(2) : 0;
    }
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// One player's standing + Elo-over-time timeline within a pool.
app.get('/api/elo/player/:id', (req, res) => {
  try {
    const id = Number(req.params.id);
    const pool = req.query.pool;
    const player = db.prepare('SELECT id, name, color FROM players WHERE id = ?').get(id);
    if (!player) return res.status(404).json({ error: 'Player not found' });
    if (!pool || pool === 'all') return res.status(400).json({ error: 'pool query param required' });

    const cur = db.prepare(
      'SELECT rating, peak_rating, games_played, last_delta FROM elo_current WHERE pool_key = ? AND player_id = ?'
    ).get(pool, id);

    const ranked = db.prepare(
      'SELECT player_id FROM elo_current WHERE pool_key = ? ORDER BY rating DESC'
    ).all(pool);
    const rank = ranked.findIndex(r => r.player_id === id) + 1; // 0 → not in pool

    const timeline = db.prepare(`
      SELECT eh.seq, eh.game_id, g.date, eh.rating_before, eh.rating_after, eh.delta, eh.chips, eh.winds
      FROM elo_history eh JOIN games g ON g.id = eh.game_id
      WHERE eh.pool_key = @pool AND eh.player_id = @id
      ORDER BY eh.seq ASC
    `).all({ pool, id }).map(t => ({
      ...t,
      rating_before: Math.round(t.rating_before),
      rating_after: Math.round(t.rating_after),
      delta: Math.round(t.delta),
    }));

    res.json({
      player,
      pool_key: pool,
      rating: cur ? Math.round(cur.rating) : null,
      peak_rating: cur ? Math.round(cur.peak_rating) : null,
      games_played: cur ? cur.games_played : 0,
      last_delta: cur ? Math.round(cur.last_delta) : null,
      rank: rank || null,
      pool_players: ranked.length,
      timeline,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Pool-wide rating "race": every player's rating trajectory over the pool
// timeline, merged into one row per game with carry-forward so each line is
// continuous once the player has joined. Feeds the multi-line race chart.
app.get('/api/elo/race', (req, res) => {
  try {
    const pool = req.query.pool;
    if (!pool || pool === 'all') return res.status(400).json({ error: 'pool query param required' });

    const players = db.prepare(`
      SELECT ec.player_id, p.name, p.color, ec.rating, ec.peak_rating, ec.games_played
      FROM elo_current ec JOIN players p ON p.id = ec.player_id
      WHERE ec.pool_key = ? ORDER BY ec.rating DESC
    `).all(pool).map(r => ({ ...r, rating: Math.round(r.rating), peak_rating: Math.round(r.peak_rating) }));

    const rows = db.prepare(`
      SELECT eh.seq, eh.game_id, g.date, eh.player_id, eh.rating_after
      FROM elo_history eh JOIN games g ON g.id = eh.game_id
      WHERE eh.pool_key = ? ORDER BY eh.seq ASC, eh.player_id ASC
    `).all(pool);

    const steps = [];
    const last = {};
    let cur = null;
    for (const r of rows) {
      if (!cur || r.seq !== cur.seq) {
        if (cur) steps.push(cur);
        cur = { seq: r.seq, date: r.date, ...last }; // carry everyone forward
      }
      last[r.player_id] = Math.round(r.rating_after);
      cur[r.player_id] = Math.round(r.rating_after);
    }
    if (cur) steps.push(cur);

    res.json({ players, steps });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Luck vs skill for one player in a pool. For every game they played we compute
// the pre-game expected score (avg pairwise Elo win-share vs that exact field)
// and the actual score (chip placement → rank score). The running gap between
// actual and expected is "luck": results above what the ratings predicted.
app.get('/api/elo/luck/:id', (req, res) => {
  try {
    const id = Number(req.params.id);
    const pool = req.query.pool;
    if (!pool || pool === 'all') return res.status(400).json({ error: 'pool query param required' });

    const mine = db.prepare(`
      SELECT eh.seq, eh.game_id, g.date, eh.rating_before, eh.chips, eh.winds, eh.delta
      FROM elo_history eh JOIN games g ON g.id = eh.game_id
      WHERE eh.pool_key = @pool AND eh.player_id = @id
      ORDER BY eh.seq ASC
    `).all({ pool, id });

    const fieldStmt = db.prepare(
      'SELECT player_id, rating_before, chips FROM elo_history WHERE game_id = ? AND pool_key = ?'
    );

    let cumE = 0, cumA = 0;
    const games = mine.map(g => {
      const field = fieldStmt.all(g.game_id, pool);
      const Ri = g.rating_before;

      // Expected: average pairwise Elo win probability vs each opponent's pre-game rating.
      let E = 0, n = 0;
      for (const o of field) {
        if (o.player_id === id) continue;
        E += 1 / (1 + Math.pow(10, (o.rating_before - Ri) / 400));
        n++;
      }
      E = n ? E / n : 0.5;

      // Actual: chip placement → rank score (ties share the averaged score).
      const sorted = [...field].sort((a, b) => b.chips - a.chips);
      const scoreById = {};
      let i = 0;
      while (i < sorted.length) {
        let j = i;
        while (j < sorted.length && sorted[j].chips === sorted[i].chips) j++;
        const avg = elo.RANK_SCORES.slice(i, j).reduce((a, b) => a + b, 0) / (j - i);
        for (let k = i; k < j; k++) scoreById[sorted[k].player_id] = avg;
        i = j;
      }
      const actual = scoreById[id] ?? 0;

      cumE += E; cumA += actual;
      return {
        seq: g.seq, date: g.date, chips: g.chips, winds: g.winds,
        chips_per_wind: g.winds ? +(g.chips / g.winds).toFixed(2) : g.chips,
        rating_before: Math.round(Ri),
        expected: +E.toFixed(3), actual: +actual.toFixed(3),
        cum_expected: +cumE.toFixed(2), cum_actual: +cumA.toFixed(2),
        delta: Math.round(g.delta),
      };
    });

    const recent = games.slice(-5);
    const recentLuck = recent.reduce((s, x) => s + (x.actual - x.expected), 0);
    res.json({
      games,
      expected_score: +cumE.toFixed(2),
      actual_score: +cumA.toFixed(2),
      luck: +(cumA - cumE).toFixed(2),
      recent_luck: +recentLuck.toFixed(2),
      games_played: games.length,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── Backup / restore (off-machine safety net) ────────────────────────────────

// Full portable snapshot of the log (the source of truth — ratings replay from
// it, so they are NOT exported). Original ids are preserved so references hold.
app.get('/api/backup', (_req, res) => {
  try {
    const players = db.prepare('SELECT id, name, color, avatar, telegram_user_id, created_at FROM players ORDER BY id').all();
    const gameRows = db.prepare('SELECT * FROM games ORDER BY id').all();
    const games = gameRows.map(g => ({
      id: g.id,
      date: g.date,
      modes: parseModes(g.modes),
      rounds: g.rounds,
      min_tai: g.min_tai,
      max_tai: g.max_tai,
      base_chips: g.base_chips,
      rating_multiplier: g.rating_multiplier,
      duration_minutes: g.duration_minutes,
      notes: g.notes,
      deleted_at: g.deleted_at,
      created_at: g.created_at,
      seats: db.prepare('SELECT player_id, seat, chips FROM game_seats WHERE game_id = ? ORDER BY id').all(g.id),
      transfers: db.prepare('SELECT from_player_id, to_player_id, amount FROM transfers WHERE game_id = ? ORDER BY id').all(g.id),
    }));
    res.json({
      app: 'mahjong-tracker',
      version: 2,
      exported_at: new Date().toISOString(),
      players,
      games,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Replace ALL data with a backup snapshot. Destructive by design (the client
// confirms first). Preserves ids; recomputes every pool afterward.
app.post('/api/restore', requireAdmin, (req, res) => {
  try {
    const body = req.body || {};
    if (body.app !== 'mahjong-tracker' || !Array.isArray(body.players) || !Array.isArray(body.games)) {
      return res.status(400).json({ error: 'Not a valid Mahjong Tracker backup file' });
    }

    const restore = db.transaction(() => {
      // Wipe (CASCADE clears seats/transfers/elo rows tied to games/players).
      db.prepare('DELETE FROM elo_history').run();
      db.prepare('DELETE FROM elo_current').run();
      db.prepare('DELETE FROM transfers').run();
      db.prepare('DELETE FROM game_seats').run();
      db.prepare('DELETE FROM games').run();
      db.prepare('DELETE FROM players').run();

      const insPlayer = db.prepare('INSERT INTO players (id, name, color, avatar, telegram_user_id, created_at) VALUES (?, ?, ?, ?, ?, COALESCE(?, datetime(\'now\')))');
      for (const p of body.players) insPlayer.run(p.id, p.name, p.color || '#f59e0b', p.avatar ?? null, p.telegram_user_id ?? null, p.created_at || null);

      const insGame = db.prepare(
        'INSERT INTO games (id, date, modes, rounds, min_tai, max_tai, pool_key, base_chips, rating_multiplier, duration_minutes, notes, deleted_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, datetime(\'now\')))'
      );
      const insSeat = db.prepare('INSERT INTO game_seats (game_id, player_id, seat, chips) VALUES (?, ?, ?, ?)');
      const insTr = db.prepare('INSERT INTO transfers (game_id, from_player_id, to_player_id, amount) VALUES (?, ?, ?, ?)');
      for (const g of body.games) {
        const modes = Array.isArray(g.modes) ? g.modes : parseModes(g.modes);
        const minTai = g.min_tai ?? 0;
        const maxTai = g.max_tai ?? 5;
        insGame.run(
          g.id, g.date, JSON.stringify(modes), g.rounds ?? 4, minTai, maxTai,
          elo.poolKey(modes, minTai, maxTai), g.base_chips ?? null, g.rating_multiplier ?? 1,
          g.duration_minutes ?? null, g.notes ?? null, g.deleted_at ?? null, g.created_at || null,
        );
        for (const s of g.seats || []) insSeat.run(g.id, s.player_id, s.seat, s.chips);
        for (const t of g.transfers || []) insTr.run(g.id, t.from_player_id, t.to_player_id, t.amount);
      }
    });

    restore();
    recomputeAllPools();
    recomputeAllSeasons();
    res.json({
      success: true,
      players: db.prepare('SELECT COUNT(*) AS n FROM players').get().n,
      games: db.prepare('SELECT COUNT(*) AS n FROM games').get().n,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── Avatar upload ───────────────────────────────────────────────────────────

app.post('/api/players/:id/avatar', avatarUpload, (req, res) => {
  try {
    const player = db.prepare('SELECT * FROM players WHERE id = ?').get(req.params.id);
    if (!player) return res.status(404).json({ error: 'Player not found' });
    if (!req.file) return res.status(400).json({ error: 'No file uploaded' });

    // Delete old avatar file if it exists
    if (player.avatar) {
      const old = path.join(UPLOADS_DIR, path.basename(player.avatar));
      fs.unlink(old, () => {});
    }

    const avatarUrl = `/uploads/${req.file.filename}`;
    db.prepare('UPDATE players SET avatar = ? WHERE id = ?').run(avatarUrl, req.params.id);
    res.json({ avatar: avatarUrl });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/players/:id/avatar', (req, res) => {
  try {
    const player = db.prepare('SELECT avatar FROM players WHERE id = ?').get(req.params.id);
    if (!player) return res.status(404).json({ error: 'Player not found' });
    if (player.avatar) {
      const file = path.join(UPLOADS_DIR, path.basename(player.avatar));
      fs.unlink(file, () => {});
    }
    db.prepare('UPDATE players SET avatar = NULL WHERE id = ?').run(req.params.id);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── Achievements ─────────────────────────────────────────────────────────────

// Achievements are computed live from the game log (see server/achievements.js),
// so there is no award step to run on game create/edit/delete and no table to
// keep in sync — the endpoint is always correct by construction.
app.get('/api/players/:id/achievements', (req, res) => {
  try {
    // `unlocked` mirrors `earned` for backward compatibility with older clients.
    res.json(computeAchievements(db, req.params.id).map(a => ({ ...a, unlocked: a.earned })));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── Game reactions ───────────────────────────────────────────────────────────

const ALLOWED_REACTIONS = ['🔥', '💀', '😤', '🤌', '👑', '💸', '😭', '🎰'];

app.get('/api/games/:id/reactions', (req, res) => {
  try {
    const rows = db.prepare(
      `SELECT emoji, COUNT(*) as count FROM game_reactions WHERE game_id = ? GROUP BY emoji`
    ).all(req.params.id);
    // Also return which reactors reacted, so client can check its own token
    const detail = db.prepare(
      `SELECT emoji, reactor FROM game_reactions WHERE game_id = ?`
    ).all(req.params.id);
    res.json({ counts: rows, detail });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/games/:id/reactions', (req, res) => {
  try {
    const { emoji, reactor } = req.body;
    if (!ALLOWED_REACTIONS.includes(emoji)) return res.status(400).json({ error: 'Invalid emoji' });
    if (!reactor || reactor.length > 64) return res.status(400).json({ error: 'reactor required' });
    db.prepare(
      `INSERT OR IGNORE INTO game_reactions (game_id, emoji, reactor) VALUES (?, ?, ?)`
    ).run(req.params.id, emoji, reactor);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/games/:id/reactions', (req, res) => {
  try {
    const { emoji, reactor } = req.body;
    db.prepare(
      `DELETE FROM game_reactions WHERE game_id = ? AND emoji = ? AND reactor = ?`
    ).run(req.params.id, emoji, reactor);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── Static site serving ─────────────────────────────────────────────────────
// Serve the built client whenever a build exists — NOT gated on NODE_ENV. The
// prod image always contains client/dist, so the website is served no matter how
// the container is started (Docker CMD vs `npm start`). Gating on NODE_ENV meant
// a missing/dropped env var silently left the server API-only: /api/* (and the
// healthcheck) worked, so the deploy looked healthy, while every fresh page load
// got "Cannot GET /". In dev the folder is absent, so this is a no-op and the
// Vite dev server handles the UI.
const clientDist = path.join(__dirname, '..', 'client', 'dist');
if (fs.existsSync(path.join(clientDist, 'index.html'))) {
  app.use(express.static(clientDist));
  app.get('*', (_req, res) => res.sendFile(path.join(clientDist, 'index.html')));
}

// Self-heal pool keys, then backfill all pool ratings before serving (idempotent).
try {
  backfillPoolKeys();
  recomputeAllPools();
  recomputeAllSeasons();
} catch (err) {
  console.error('ELO backfill failed:', err.message);
}

app.listen(PORT, () => {
  console.log(`Mahjong Tracker server running on http://localhost:${PORT}`);
});

// Start Telegram bot (polling — works locally without a public URL)
let botApi = null;
try {
  botApi = require('./bot')({ recomputePool, recomputeSeasonForDate, captureBefore, applyEffects });
} catch (err) {
  console.error('Telegram bot failed to start:', err.message);
}

// Webhook receive route (Fly.io Sprite): Telegram POSTs updates here, which wakes
// the sleeping Sprite. Only mounted in webhook mode (PUBLIC_URL set). This is a
// POST, so the GET '*' catch-all above never intercepts it.
if (botApi && botApi.webhookPath) {
  app.post(botApi.webhookPath, (req, res) => {
    try { botApi.processUpdate(req.body); } catch (e) { console.error('processUpdate error:', e.message); }
    res.sendStatus(200);
  });
  console.log('Webhook route mounted at', botApi.webhookPath);
}

// One-time: the flat-K=200 migration reshapes ratings on the recompute above.
// Announce the resulting rank promotions/demotions ONCE and refresh everyone's
// KING/EMPEROR title. updateRankTitles only messages when a player's rank tier
// actually changed (diffed against their persisted announced_rank), so this is a
// short, appropriate burst — not one message per player. Guarded + try/catch so
// it fires exactly once and can never break startup.
try {
  const KFIX_KEY = 'kfix_flat200_announced';
  const done = db.prepare('SELECT value FROM elo_config WHERE key = ?').get(KFIX_KEY);
  if (!done && botApi) {
    const players = db.prepare('SELECT id FROM players WHERE telegram_user_id IS NOT NULL').all().map(r => r.id);
    botApi.updateRankTitles(players);
    db.prepare(`INSERT INTO elo_config (key, value) VALUES (?, 1)
      ON CONFLICT(key) DO UPDATE SET value = 1`).run(KFIX_KEY);
  }
} catch (err) {
  console.error('K-fix rank announce failed:', err.message);
}

// One-time: announce the manually-awarded rare-hand achievements (data-driven
// from the achievements table, so it says exactly who got what). Guarded + safe.
try {
  const ANNOUNCE_KEY = 'manual_awards_announced_v1';
  const done = db.prepare('SELECT value FROM elo_config WHERE key = ?').get(ANNOUNCE_KEY);
  if (!done && botApi) {
    const { ACHIEVEMENTS } = require('./achievements');
    const defs = Object.fromEntries(ACHIEVEMENTS.filter(a => a.manual).map(a => [a.key, a]));
    const keys = Object.keys(defs);
    if (keys.length) {
      const rows = db.prepare(
        `SELECT p.name, a.key FROM achievements a JOIN players p ON p.id = a.player_id
         WHERE a.key IN (${keys.map(() => '?').join(',')})`
      ).all(...keys);
      const byPlayer = {};
      for (const r of rows) {
        const d = defs[r.key]; if (!d) continue;
        (byPlayer[r.name] || (byPlayer[r.name] = { name: r.name, newly: [] }))
          .newly.push({ glyph: d.glyph, title: d.title, icon: d.icon, count: 1 });
      }
      const unlocks = Object.values(byPlayer);
      if (unlocks.length) {
        botApi.announceMilestones([], unlocks);
        db.prepare(`INSERT INTO elo_config (key, value) VALUES (?, 1)
          ON CONFLICT(key) DO UPDATE SET value = 1`).run(ANNOUNCE_KEY);
      }
    }
  }
} catch (err) {
  console.error('manual award announce failed:', err.message);
}
