const TelegramBot = require('node-telegram-bot-api');
const db = require('./db');
const elo = require('./elo');
const { ACHIEVEMENTS, computeAchievements } = require('./achievements');
const { computeHallOfFame, computeSeasonFame } = require('./halloffame');
const season = require('./season');

const TOKEN = process.env.TELEGRAM_TOKEN;
if (!TOKEN) throw new Error('TELEGRAM_TOKEN env var is required');
const GROUP_CHAT_ID = process.env.TELEGRAM_GROUP_CHAT_ID
  ? Number(process.env.TELEGRAM_GROUP_CHAT_ID)
  : null;
const RANKINGS_TOPIC_ID = process.env.TELEGRAM_RANKINGS_TOPIC_ID
  ? Number(process.env.TELEGRAM_RANKINGS_TOPIC_ID)
  : null;
const LOGS_TOPIC_ID = process.env.TELEGRAM_LOGS_TOPIC_ID
  ? Number(process.env.TELEGRAM_LOGS_TOPIC_ID)
  : null;

const SEATS = [
  { value: 'dong', label: '东 East' },
  { value: 'nan',  label: '南 South' },
  { value: 'xi',   label: '西 West' },
  { value: 'bei',  label: '北 North' },
];

const MODES_LIST = [
  { value: 'vanilla', label: 'Vanilla' },
  { value: '4_fei',   label: '4 Fei' },
  { value: '8_fei',   label: '8 Fei' },
  { value: '12_fei',  label: '12 Fei' },
  { value: 'guo_san', label: 'Guo San' },
];

const RANKS = [
  { min: 2800, t: '天胡 Legend' },   { min: 2300, t: '满台 Molester' },
  { min: 1900, t: '大牌 Beater' },   { min: 1600, t: '一色 Stroker' },
  { min: 1350, t: '半色 Boner' },    { min: 1150, t: '碰碰 Pervert' },
  { min: 1000, t: '一台 Wanker' },   { min: 0,    t: '炸胡 Gooner' },
];
function getRank(r) { return (RANKS.find(x => r >= x.min) || RANKS[RANKS.length - 1]).t; }

// A pool must have at least this many games before its #1 earns KING — keeps
// one-off / barely-played mode-sets from handing out crowns.
const CROWN_MIN_GAMES = 5;

// Crown status of a player across the live (non-archived) pools that have enough
// games to confer a crown: 'emperor' if they lead EVERY such pool (and there are at
// least 2 — one pool is just a King), 'king' if they lead at least one, else null.
function crownStatus(pid) {
  const leaders = db.prepare(`
    SELECT ec.pool_key, ec.player_id FROM elo_current ec
    WHERE ec.pool_key NOT IN (SELECT pool_key FROM archived_pools)
      AND ec.rating = (SELECT MAX(rating) FROM elo_current e2 WHERE e2.pool_key = ec.pool_key)
      AND (SELECT COUNT(*) FROM games g
           WHERE g.pool_key = ec.pool_key AND (g.deleted_at IS NULL OR g.deleted_at = '')) >= ${CROWN_MIN_GAMES}
  `).all();
  if (!leaders.length) return null;
  const pools = new Set(leaders.map(r => r.pool_key));
  const mine  = new Set(leaders.filter(r => r.player_id === pid).map(r => r.pool_key));
  if (mine.size === 0) return null;
  if (pools.size >= 2 && mine.size === pools.size) return 'emperor';
  return 'king';
}

// Admin title: the leader of a pool becomes "KING <english rank>", and whoever leads
// EVERY pool becomes "EMPEROR <english rank>" (e.g. EMPEROR Wanker); everyone else
// keeps their full rank (e.g. 炸胡 Gooner). No emoji — Telegram bans emoji in admin
// custom titles, and the 16-char cap holds ("EMPEROR Molester" = 16).
function crownedTitle(rating, status) {
  const base = getRank(Math.round(rating ?? 1000));
  if (!status) return base;
  const english = base.split(' ').slice(1).join(' ') || base;
  return `${status === 'emperor' ? 'EMPEROR' : 'KING'} ${english}`;
}

// ── Sessions ──────────────────────────────────────────────────────────────────
const sessions = new Map();
function sess(id) { if (!sessions.has(id)) sessions.set(id, {}); return sessions.get(id); }
function clear(id) { sessions.set(id, {}); }

// ── Helpers ───────────────────────────────────────────────────────────────────
function allPlayers() {
  return db.prepare('SELECT id, name FROM players ORDER BY name').all();
}

function modesLabel(modes) {
  return modes.map(m => MODES_LIST.find(x => x.value === m)?.label || m).join(' + ');
}

// Default tai for the games we play most, keyed by the sorted mode-set — so the
// /log wizard can show a sensible default instead of forcing the user to type it.
// Unknown mode-sets fall back to asking. Vanilla defaults to 1–6 (0–5 via Change).
const DEFAULT_TAI = {
  'vanilla': [1, 6],
  'guo_san': [1, 6],
  '8_fei+guo_san': [2, 6],
};
const DEFAULT_BASE_CHIPS = 500;
function defaultTai(modes) {
  return DEFAULT_TAI[[...new Set(modes)].sort().join('+')] || null;
}

// The one-screen "is this right?" step after modes are picked: shows the default
// tai + base chips with buttons to accept or change either. Keeps common games to
// a single tap while any non-standard tai / stake can still be set manually.
function setupText(s) {
  const tai = (s.minTai != null && s.maxTai != null) ? `${s.minTai}–${s.maxTai}` : '— _(tap Change tai)_';
  return `⚙️ *Game setup* — ${modesLabel(s.modes)}\n\n🫚 Tai: *${tai}*\n💰 Base chips: *${s.baseChips}*\n\n_Defaults shown — change either if this game is different._`;
}
function setupKeyboard(s) {
  const rows = [];
  if (s.minTai != null && s.maxTai != null) rows.push([{ text: '✅ Looks good →', callback_data: 'setup:go' }]);
  rows.push([
    { text: '🫚 Change tai', callback_data: 'setup:tai' },
    { text: '💰 Change base', callback_data: 'setup:base' },
  ]);
  return { inline_keyboard: rows };
}

function today() { return new Date().toISOString().slice(0, 10); }

function deriveTransfers(seats) {
  const winners = seats.filter(s => s.chips > 0).map(s => ({ id: s.player_id, rem: s.chips }));
  const losers  = seats.filter(s => s.chips < 0).map(s => ({ id: s.player_id, rem: -s.chips }));
  const out = [];
  let wi = 0;
  for (const l of losers) {
    while (l.rem > 0 && wi < winners.length) {
      const w = winners[wi];
      const amt = Math.min(l.rem, w.rem);
      if (amt > 0) out.push({ from_player_id: l.id, to_player_id: w.id, amount: amt });
      l.rem -= amt; w.rem -= amt;
      if (w.rem === 0) wi++;
    }
  }
  return out;
}

function summaryText(s) {
  const sorted = [...s.seats].sort((a, b) => b.chips - a.chips);
  const lines = [
    `📅 *${s.date}*  ·  ${modesLabel(s.modes)}  ·  ${s.rounds} winds`,
    `🫚 Tai: ${s.minTai}–${s.maxTai}\n`,
  ];
  for (const seat of sorted) {
    const chip = seat.chips > 0 ? `+${seat.chips}` : `${seat.chips}`;
    lines.push(`${seat.name}: *${chip}*`);
  }
  const transfers = deriveTransfers(s.seats);
  if (transfers.length) {
    const byId = Object.fromEntries(s.seats.map(x => [x.player_id, x.name]));
    lines.push('\n💸 Settlement:');
    for (const t of transfers) lines.push(`${byId[t.from_player_id]} → ${byId[t.to_player_id]}: ${t.amount}`);
  }
  if (s.notes) lines.push(`\n📝 ${s.notes}`);
  return lines.join('\n');
}

function insertGame(s, api) {
  const modes = s.modes;
  const minTai = s.minTai ?? 0;
  const maxTai = s.maxTai ?? 5;
  const poolKey = elo.poolKey(modes, minTai, maxTai);
  const playerIds = s.seats.map(seat => seat.player_id);
  // Snapshot BEFORE the insert + recompute so the shared effects can diff standings.
  const before = api.captureBefore([poolKey], playerIds);

  const gameId = db.transaction(() => {
    const result = db.prepare(
      'INSERT INTO games (date, modes, rounds, min_tai, max_tai, pool_key, base_chips, duration_minutes, notes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(s.date, JSON.stringify(modes), s.rounds, minTai, maxTai, poolKey, s.baseChips || null, null, s.notes || null);
    const gid = result.lastInsertRowid;
    const seatStmt = db.prepare('INSERT INTO game_seats (game_id, player_id, seat, chips) VALUES (?, ?, ?, ?)');
    for (const seat of s.seats) seatStmt.run(gid, seat.player_id, seat.seat, seat.chips);
    const trStmt = db.prepare('INSERT INTO transfers (game_id, from_player_id, to_player_id, amount) VALUES (?, ?, ?, ?)');
    for (const t of deriveTransfers(s.seats)) trStmt.run(gid, t.from_player_id, t.to_player_id, t.amount);
    return gid;
  })();

  api.recomputePool(poolKey);
  api.recomputeSeasonForDate?.(poolKey, s.date); // season ladder too
  // Exact same crown / rank-up-down / achievement + broadcast effects as the web path.
  api.applyEffects(before, { poolKeys: [poolKey], playerIds, broadcastGameIds: [gameId] });
  return { playerIds, gameId };
}

// ── Keyboards ─────────────────────────────────────────────────────────────────
function modeKeyboard(selected) {
  const rows = [];
  for (let i = 0; i < MODES_LIST.length; i += 2) {
    rows.push(MODES_LIST.slice(i, i + 2).map(m => ({
      text: selected.includes(m.value) ? `✓ ${m.label}` : m.label,
      callback_data: `mode:${m.value}`,
    })));
  }
  rows.push([{ text: 'Done →', callback_data: 'mode:done' }]);
  return { inline_keyboard: rows };
}

function playerKeyboard(players, exclude = []) {
  const available = players.filter(p => !exclude.includes(p.id));
  const rows = [];
  for (let i = 0; i < available.length; i += 2) {
    rows.push(available.slice(i, i + 2).map(p => ({
      text: p.name, callback_data: `player:${p.id}:${p.name}`,
    })));
  }
  rows.push([{ text: '➕ Add new player', callback_data: 'addplayer' }]);
  return { inline_keyboard: rows };
}

function windsKeyboard() {
  return { inline_keyboard: [
    [{ text: '4 winds', callback_data: 'winds:4' }, { text: '7 winds', callback_data: 'winds:7' }],
    [{ text: 'Other (type below)', callback_data: 'winds:other' }],
  ]};
}

function poolsKeyboard(pools) {
  const rows = pools.map(p => [{ text: p.label, callback_data: `standings:${p.pool_key}` }]);
  rows.push([{ text: '💰 Chips Race', callback_data: 'chipsrace' }]);
  return { inline_keyboard: rows };
}

function profileKeyboard(players, prefix = 'profile') {
  const rows = [];
  for (let i = 0; i < players.length; i += 2) {
    rows.push(players.slice(i, i + 2).map(p => ({ text: p.name, callback_data: `${prefix}:${p.id}` })));
  }
  return { inline_keyboard: rows };
}

// Season pool picker → `seastand:<pool>`. Only pools with games this season.
function seasonPoolsKeyboard(db, seasonId) {
  const rows = season.seasonPools(db, seasonId).map(pk => [{ text: elo.poolLabel(pk), callback_data: `seastand:${pk}` }]);
  rows.push([{ text: '💰 Chips Race', callback_data: `seaschips:${seasonId}` }]);
  return { inline_keyboard: rows };
}

// Two-step /vs picker. First pick uses `vsa:<id>`; the second keyboard carries
// the first pick in the callback (`vsb:<aId>:<bId>`) so no session state needed.
function vsKeyboard(players, prefix, firstId) {
  const rows = [];
  const avail = firstId ? players.filter(p => p.id !== firstId) : players;
  for (let i = 0; i < avail.length; i += 2) {
    rows.push(avail.slice(i, i + 2).map(p => ({
      text: p.name,
      callback_data: firstId ? `vsb:${firstId}:${p.id}` : `vsa:${p.id}`,
    })));
  }
  return { inline_keyboard: rows };
}

// ── Win streak ────────────────────────────────────────────────────────────────
function getWinStreak(playerId) {
  const games = db.prepare(`
    SELECT gs.chips FROM game_seats gs
    JOIN games g ON g.id = gs.game_id
    WHERE gs.player_id = ? AND (g.deleted_at IS NULL OR g.deleted_at = '')
    ORDER BY g.date DESC, g.created_at DESC, g.id DESC
    LIMIT 50
  `).all(playerId);
  let streak = 0;
  for (const g of games) {
    if (g.chips > 0) streak++;
    else break;
  }
  return streak;
}

// Current streak in EITHER direction: how many of the player's most recent games
// in a row went the same way. chips>0 = win, chips<0 = loss; a net-0 game breaks
// the run. Returns { kind: 'win'|'lose'|null, count }.
function getStreak(playerId) {
  const games = db.prepare(`
    SELECT gs.chips FROM game_seats gs
    JOIN games g ON g.id = gs.game_id
    WHERE gs.player_id = ? AND (g.deleted_at IS NULL OR g.deleted_at = '')
    ORDER BY g.date DESC, g.created_at DESC, g.id DESC
    LIMIT 50
  `).all(playerId);
  if (!games.length || games[0].chips === 0) return { kind: null, count: 0 };
  const kind = games[0].chips > 0 ? 'win' : 'lose';
  let count = 0;
  for (const g of games) {
    const w = g.chips > 0 ? 'win' : g.chips < 0 ? 'lose' : null;
    if (w === kind) count++;
    else break;
  }
  return { kind, count };
}

// A hype (win) or roast (loss) callout for a 3+ game streak. Tiers escalate with
// the count so a 6-streak doesn't read the same as a 3-streak.
function streakLine(name, kind, count) {
  if (kind === 'win') {
    if (count >= 7) return `🐉 *${name}* is on a *${count}-game* WIN STREAK — the table belongs to them now.`;
    if (count >= 5) return `🔥🔥🔥 *${name}* is on a *${count}-game* rampage. Somebody stop this man.`;
    if (count >= 4) return `🔥🔥 *${name}* has won *${count}* straight — absolutely on fire.`;
    return `🔥 *${name}* is heating up — *${count}* wins in a row!`;
  }
  if (count >= 7) return `⚰️ *${name}* has lost *${count}* straight. We are gathered here today…`;
  if (count >= 5) return `💀💀 *${name}* is *${count}* losses deep. Someone stage an intervention.`;
  if (count >= 4) return `💀 *${name}* has cracked *${count}* games running. Not looking good.`;
  return `🧊 *${name}* has dropped *${count}* in a row — rough seat.`;
}

// Rich player profile for the /profile command — the website in a message:
// per-pool ratings, overall record, biggest win/loss, top opponent, badges.
function buildProfile(playerId, name) {
  const lines = [`📊 *${name}'s Profile*`];

  // Per-pool rating + record (a "mode set" is a pool).
  const pools = db.prepare(`
    SELECT ec.pool_key, ec.rating FROM elo_current ec
    WHERE ec.player_id = ? AND ec.pool_key NOT IN (SELECT pool_key FROM archived_pools)
    ORDER BY ec.rating DESC
  `).all(playerId);
  if (pools.length) {
    lines.push('', '*Ratings by mode*');
    for (const p of pools) {
      const rating = Math.round(p.rating);
      const rec = db.prepare(`
        SELECT COUNT(*) games, SUM(CASE WHEN gs.chips > 0 THEN 1 ELSE 0 END) wins
        FROM game_seats gs JOIN games g ON g.id = gs.game_id
        WHERE gs.player_id = ? AND g.pool_key = ? AND (g.deleted_at IS NULL OR g.deleted_at = '')
      `).get(playerId, p.pool_key);
      const wr = rec.games ? Math.round((rec.wins / rec.games) * 100) : 0;
      lines.push(`• ${elo.poolLabel(p.pool_key)} — *${rating}* ${getRank(rating)}  _(${wr}% WR, ${rec.games}g)_`);
    }
  }

  // Overall record.
  const agg = db.prepare(`
    SELECT COUNT(*) games, COALESCE(SUM(chips), 0) total,
      SUM(CASE WHEN chips > 0 THEN 1 ELSE 0 END) wins,
      COALESCE(SUM(g.rounds), 0) winds,
      MAX(chips) best, MIN(chips) worst
    FROM game_seats gs JOIN games g ON g.id = gs.game_id
    WHERE gs.player_id = ? AND (g.deleted_at IS NULL OR g.deleted_at = '')
  `).get(playerId);
  if (agg.games) {
    const wr = ((agg.wins / agg.games) * 100).toFixed(0);
    // "Pots" = complete 4-wind cycles played (1 pot = 4 winds), so volume compares
    // fairly across 4-wind vs 7-wind games. agg.winds is SUM(g.rounds); win rate
    // stays per game (a win = finishing a logged game with positive chips).
    const pots = (agg.winds || 0) / 4;
    const potsStr = Number.isInteger(pots) ? String(pots) : pots.toFixed(1);
    lines.push('', '*Overall*');
    lines.push(`🎮 ${potsStr} pots  ·  🏆 ${agg.wins} wins (${wr}%)`);
    lines.push(`💰 Net chips: ${agg.total > 0 ? '+' : ''}${agg.total}`);
    // CPW — chips per wind, length-normalised so long and short games compare.
    if (agg.winds) {
      const cpw = agg.total / agg.winds;
      lines.push(`🌬️ CPW: ${cpw > 0 ? '+' : ''}${cpw.toFixed(1)} chips/wind`);
    }
    // Only show a best/worst line when the game was actually a win / a loss.
    const bw = [];
    if (agg.best > 0)  bw.push(`📈 Biggest win: +${agg.best} chips`);
    if (agg.worst < 0) bw.push(`📉 Biggest loss: ${agg.worst} chips`);
    if (bw.length) lines.push(bw.join('   '));
    const streak = getWinStreak(playerId);
    if (streak >= 2) lines.push(`🔥 Current win streak: ${streak}`);
  }

  // Seat / wind win-rate — how they do from each table position.
  const SEAT_LABELS = { dong: '东 East', nan: '南 South', xi: '西 West', bei: '北 North' };
  const seatRows = db.prepare(`
    SELECT gs.seat, COUNT(*) games,
      SUM(CASE WHEN gs.chips > 0 THEN 1 ELSE 0 END) wins,
      COALESCE(SUM(gs.chips), 0) net
    FROM game_seats gs JOIN games g ON g.id = gs.game_id
    WHERE gs.player_id = ? AND (g.deleted_at IS NULL OR g.deleted_at = '')
    GROUP BY gs.seat
  `).all(playerId);
  const seatMap = Object.fromEntries(seatRows.map(r => [r.seat, r]));
  const seatLines = [];
  for (const s of ['dong', 'nan', 'xi', 'bei']) {
    const r = seatMap[s];
    if (!r || !r.games) continue;
    const wr = Math.round((r.wins / r.games) * 100);
    seatLines.push(`${SEAT_LABELS[s]}: ${wr}% (${r.wins}/${r.games})  ·  net ${r.net > 0 ? '+' : ''}${r.net}`);
  }
  if (seatLines.length) lines.push('', '*By seat*', ...seatLines);

  // Most-frequent opponent (most games sharing a table).
  const nemesis = db.prepare(`
    SELECT p.name, COUNT(*) n FROM game_seats a
    JOIN game_seats b ON b.game_id = a.game_id AND b.player_id != a.player_id
    JOIN games g ON g.id = a.game_id
    JOIN players p ON p.id = b.player_id
    WHERE a.player_id = ? AND (g.deleted_at IS NULL OR g.deleted_at = '')
    GROUP BY b.player_id ORDER BY n DESC LIMIT 1
  `).get(playerId);
  if (nemesis) lines.push('', `🎯 Plays most with: *${nemesis.name}* (${nemesis.n} games)`);

  // Nemesis & Victim — net chip flow per opponent from the transfer ledger.
  const paidRows = db.prepare(`
    SELECT t.to_player_id id, SUM(t.amount) amt FROM transfers t
    JOIN games g ON g.id = t.game_id
    WHERE t.from_player_id = ? AND (g.deleted_at IS NULL OR g.deleted_at = '')
    GROUP BY t.to_player_id
  `).all(playerId);
  const recvRows = db.prepare(`
    SELECT t.from_player_id id, SUM(t.amount) amt FROM transfers t
    JOIN games g ON g.id = t.game_id
    WHERE t.to_player_id = ? AND (g.deleted_at IS NULL OR g.deleted_at = '')
    GROUP BY t.from_player_id
  `).all(playerId);
  const paid = Object.fromEntries(paidRows.map(r => [r.id, r.amt]));
  const recv = Object.fromEntries(recvRows.map(r => [r.id, r.amt]));
  const oppIds = new Set([...paidRows.map(r => r.id), ...recvRows.map(r => r.id)]);
  const nets = [...oppIds].map(id => ({ id, net: (recv[id] || 0) - (paid[id] || 0) })).sort((a, b) => b.net - a.net);
  const nameOf = id => db.prepare('SELECT name FROM players WHERE id = ?').get(id)?.name || '?';
  const victim = nets[0];
  const bleed = nets[nets.length - 1];
  if (victim && victim.net > 0) lines.push(`😈 Farms most: *${nameOf(victim.id)}* (+${victim.net})`);
  if (bleed && bleed.net < 0) lines.push(`😱 Bleeds most to: *${nameOf(bleed.id)}* (${bleed.net})`);

  // Achievement badges (earned only), with ×N counts.
  const earned = computeAchievements(db, playerId).filter(a => a.earned);
  if (earned.length) {
    lines.push('', `*Achievements* (${earned.length})`);
    lines.push(earned.map(a => `${a.icon}${a.title}${a.count > 1 ? ` ×${a.count}` : ''}`).join('  ·  '));
  }

  return lines.join('\n');
}

// Head-to-head rivalry, broken down per mode-set (pool) the two players shared.
function buildRivalry(aId, aName, bId, bName, seasonId = null) {
  const { clause, params } = seasonId ? season.seasonWhere(seasonId, season.cutover(db)) : { clause: '1=1', params: {} };
  const rows = db.prepare(`
    SELECT g.pool_key, a.chips AS mine, b.chips AS theirs
    FROM game_seats a
    JOIN game_seats b ON b.game_id = a.game_id AND b.player_id = @b
    JOIN games g ON g.id = a.game_id
    WHERE a.player_id = @a AND (g.deleted_at IS NULL OR g.deleted_at = '') AND ${clause}
  `).all({ a: aId, b: bId, ...params });

  const seasonTag = seasonId ? ` _(${seasonName(seasonId)})_` : '';
  if (!rows.length) return `${aName} and ${bName} haven't played together${seasonId ? ' this season' : ''} yet. 🀄`;

  // Group by pool, preserving pool order by games played.
  const byPool = new Map();
  for (const r of rows) {
    if (!byPool.has(r.pool_key)) byPool.set(r.pool_key, { n: 0, mySum: 0, theirSum: 0, myWins: 0, theirWins: 0, myHigher: 0 });
    const s = byPool.get(r.pool_key);
    s.n++; s.mySum += r.mine; s.theirSum += r.theirs;
    if (r.mine > 0) s.myWins++;
    if (r.theirs > 0) s.theirWins++;
    if (r.mine > r.theirs) s.myHigher++;
  }

  const section = (label, s) => {
    const lead = s.myHigher > s.n - s.myHigher ? `*${aName}* leads`
      : (s.myHigher < s.n - s.myHigher ? `*${bName}* leads` : 'Dead even');
    return [
      `*${label}*`,
      `🀄 ${s.n} game${s.n === 1 ? '' : 's'} — ${lead} ${s.myHigher}–${s.n - s.myHigher} at the table`,
      `${aName}: ${s.myWins} chip-wins · net ${s.mySum > 0 ? '+' : ''}${s.mySum}`,
      `${bName}: ${s.theirWins} chip-wins · net ${s.theirSum > 0 ? '+' : ''}${s.theirSum}`,
    ].join('\n');
  };

  const lines = [`⚔️ *${aName}* vs *${bName}*${seasonTag}`, ''];
  const pools = [...byPool.entries()].sort((x, y) => y[1].n - x[1].n);
  lines.push(pools.map(([pk, s]) => section(elo.poolLabel(pk), s)).join('\n\n'));
  return lines.join('\n');
}

// Pre-game win-probability. score = strength(rating) × form(win-rate) × h2h,
// then normalised to 100%. See design notes in chat.
function buildOdds(poolKey, playerIds, seasonId = null) {
  const { clause, params } = seasonId ? season.seasonWhere(seasonId, season.cutover(db)) : { clause: '1=1', params: {} };
  const flow = (from, to) => db.prepare(`
    SELECT COALESCE(SUM(t.amount), 0) s FROM transfers t JOIN games g ON g.id = t.game_id
    WHERE t.from_player_id = @from AND t.to_player_id = @to AND g.pool_key = @pool
      AND (g.deleted_at IS NULL OR g.deleted_at = '') AND ${clause}
  `).get({ from, to, pool: poolKey, ...params }).s;
  const M = 4; // pseudo-count for win-rate regularisation (baseline 0.25)

  const scored = playerIds.map(pid => {
    const name = db.prepare('SELECT name FROM players WHERE id = ?').get(pid)?.name || '?';
    const R = (seasonId
      ? db.prepare('SELECT rating FROM season_elo_current WHERE season = ? AND pool_key = ? AND player_id = ?').get(seasonId, poolKey, pid)?.rating
      : db.prepare('SELECT rating FROM elo_current WHERE pool_key = ? AND player_id = ?').get(poolKey, pid)?.rating) ?? 1000;
    const rec = db.prepare(`
      SELECT COUNT(*) games, SUM(CASE WHEN gs.chips > 0 THEN 1 ELSE 0 END) wins
      FROM game_seats gs JOIN games g ON g.id = gs.game_id
      WHERE gs.player_id = @pid AND g.pool_key = @pool AND (g.deleted_at IS NULL OR g.deleted_at = '') AND ${clause}
    `).get({ pid, pool: poolKey, ...params });
    const games = rec.games || 0, wins = rec.wins || 0;

    // Net chips vs the other three at this table (pool ledger).
    let netVsField = 0;
    for (const opp of playerIds) {
      if (opp === pid) continue;
      netVsField += flow(opp, pid) - flow(pid, opp);
    }

    const strength = Math.pow(10, R / 400);
    const wrAdj = (wins + 0.25 * M) / (games + M);
    const form = Math.min(1.6, Math.max(0.5, 1 + 0.6 * (wrAdj - 0.25)));
    const h2h = 1 + 0.3 * Math.tanh(netVsField / 800);
    return { name, R: Math.round(R), games, wrAdj, score: strength * form * h2h };
  });

  const total = scored.reduce((s, x) => s + x.score, 0) || 1;
  scored.forEach(x => { x.prob = (x.score / total) * 100; });
  scored.sort((a, b) => b.prob - a.prob);

  const lines = [`🎲 *Pre-game odds — ${elo.poolLabel(poolKey)}*${seasonId ? ` _(${seasonName(seasonId)})_` : ''}`, ''];
  const medals = ['🥇', '🥈', '🥉', '4️⃣'];
  scored.forEach((x, i) => {
    lines.push(`${medals[i]} *${x.prob.toFixed(0)}%*  ${x.name}  _(${x.R}, ${Math.round(x.wrAdj * 100)}% form)_`);
  });
  lines.push('', '_Win chance from rating × win-rate × head-to-head._');
  return lines.join('\n');
}

function oddsPoolKeyboard(pools) {
  return { inline_keyboard: pools.map(p => [{ text: p.label, callback_data: `oddspool:${p.pool_key}` }]) };
}
function oddsPlayerKeyboard(players, picked) {
  const rows = [];
  const avail = players.filter(p => !picked.includes(p.id));
  for (let i = 0; i < avail.length; i += 2) {
    rows.push(avail.slice(i, i + 2).map(p => ({ text: p.name, callback_data: `oddspick:${p.id}` })));
  }
  return { inline_keyboard: rows };
}

// ── Chips race ────────────────────────────────────────────────────────────────
// The money leaderboard: everyone ranked by TOTAL net chips across every mode
// (the same lifetime figure shown on /profile). Deliberately NOT pool-scoped —
// this is pure bragging rights over how much you're up or down, sitting alongside
// the pool-strict ELO standings. Returns null if nothing's been logged.
function buildChipsRace() {
  const rows = db.prepare(`
    SELECT p.name, COALESCE(SUM(gs.chips), 0) AS net, COUNT(*) AS games
    FROM game_seats gs
    JOIN games g ON g.id = gs.game_id
    JOIN players p ON p.id = gs.player_id
    WHERE (g.deleted_at IS NULL OR g.deleted_at = '')
    GROUP BY gs.player_id
    HAVING games > 0
    ORDER BY net DESC, games DESC
  `).all();
  if (!rows.length) return null;

  const medal = i => ['🥇', '🥈', '🥉'][i] || `${i + 1}.`;
  const lines = ['💰 *Chips Race* — total net chips (all modes)\n'];
  for (let i = 0; i < rows.length; i++) {
    const net = rows[i].net > 0 ? `+${rows[i].net}` : `${rows[i].net}`;
    lines.push(`${medal(i)} ${rows[i].name} — *${net}*`);
  }
  return lines.join('\n');
}

// Season-scoped chips race — same money leaderboard, limited to one season's games
// (all modes combined). Returns null if that season has no games.
function buildSeasonChipsRace(seasonId) {
  const { clause, params } = season.seasonWhere(seasonId, season.cutover(db));
  const rows = db.prepare(`
    SELECT p.name, COALESCE(SUM(gs.chips), 0) AS net, COUNT(*) AS games
    FROM game_seats gs
    JOIN games g ON g.id = gs.game_id
    JOIN players p ON p.id = gs.player_id
    WHERE (g.deleted_at IS NULL OR g.deleted_at = '') AND ${clause}
    GROUP BY gs.player_id
    HAVING games > 0
    ORDER BY net DESC, games DESC
  `).all(params);
  if (!rows.length) return null;

  const medal = i => ['🥇', '🥈', '🥉'][i] || `${i + 1}.`;
  const lines = [`💰 *Chips Race* — ${seasonName(seasonId)} net chips (all modes)\n`];
  for (let i = 0; i < rows.length; i++) {
    const net = rows[i].net > 0 ? `+${rows[i].net}` : `${rows[i].net}`;
    lines.push(`${medal(i)} ${rows[i].name} — *${net}*`);
  }
  return lines.join('\n');
}

// ── Hall of Fame ────────────────────────────────────────────────────────────────
// All-time cross-mode records — same source as the website's /api/halloffame.
function buildHallOfFame() {
  const { totalGames, records } = computeHallOfFame(db, elo);
  if (!records.length) return '🏆 *Hall of Fame*\n\nNo games logged yet.';
  const lines = ['🏆 *Hall of Fame* — all-time records\n'];
  for (const r of records) {
    lines.push(`${r.icon} *${r.label}*\n   ${r.name} — *${r.value}*${r.sub ? `  _(${r.sub})_` : ''}`);
  }
  lines.push(`\n🀄 _${totalGames} ranked games played all-time_`);
  return lines.join('\n');
}

// ── Season views (mirror the all-time ones, scoped to a month) ────────────────
function seasonName(seasonId) {
  return `Season ${season.seasonNum(seasonId, season.cutover(db))}`;
}

// Season standings for one pool (season ELO + season rank tier).
function buildSeasonStandings(poolKey, seasonId) {
  const rows = season.seasonStandings(db, seasonId, poolKey);
  if (!rows.length) return `📅 *${seasonName(seasonId)} — ${elo.poolLabel(poolKey)}*\n\nNo games this season yet.`;
  const lines = [`📅 *${seasonName(seasonId)} — ${elo.poolLabel(poolKey)}*\n`];
  rows.forEach((r, i) => {
    lines.push(`${i + 1}. ${r.name} — *${Math.round(r.rating)}*`);
    lines.push(`   ${season.seasonRank(r.rating)}`);
  });
  return lines.join('\n');
}

// Season profile: per-pool season rating/rank + overall season chips/record.
function buildSeasonProfile(playerId, name, seasonId) {
  const { pools, overall } = season.seasonPlayerStats(db, seasonId, playerId);
  const { clause, params } = season.seasonWhere(seasonId, season.cutover(db));
  const P = { pid: playerId, ...params };
  const lines = [`📅 *${name} — ${seasonName(seasonId)}*`];

  if (pools.length) {
    lines.push('', '*Ratings by mode*');
    for (const p of pools) {
      lines.push(`• ${elo.poolLabel(p.pool_key)} — *${Math.round(p.rating)}* ${season.seasonRank(p.rating)}  _(#${p.rank}, ${p.games_played}g)_`);
    }
  }

  if (!overall.games) { lines.push('', '_No games this season yet._'); return lines.join('\n'); }

  const wr = Math.round((overall.wins / overall.games) * 100);
  const pots = (overall.winds || 0) / 4;
  const potsStr = Number.isInteger(pots) ? String(pots) : pots.toFixed(1);
  lines.push('', '*This season*');
  lines.push(`🎮 ${potsStr} pots  ·  🏆 ${overall.wins} wins (${wr}%)`);
  lines.push(`💰 Net chips: ${overall.net > 0 ? '+' : ''}${overall.net}`);
  if (overall.winds) lines.push(`🌬️ CPW: ${overall.net / overall.winds > 0 ? '+' : ''}${(overall.net / overall.winds).toFixed(1)} chips/wind`);

  const bw = db.prepare(`SELECT MAX(gs.chips) best, MIN(gs.chips) worst FROM game_seats gs JOIN games g ON g.id = gs.game_id
    WHERE gs.player_id = @pid AND (g.deleted_at IS NULL OR g.deleted_at = '') AND ${clause}`).get(P);
  const bwl = [];
  if (bw?.best > 0) bwl.push(`📈 Biggest win: +${bw.best}`);
  if (bw?.worst < 0) bwl.push(`📉 Biggest loss: ${bw.worst}`);
  if (bwl.length) lines.push(bwl.join('   '));

  const SEAT_LABELS = { dong: '东 East', nan: '南 South', xi: '西 West', bei: '北 North' };
  const seatRows = db.prepare(`SELECT gs.seat, COUNT(*) games, SUM(CASE WHEN gs.chips > 0 THEN 1 ELSE 0 END) wins, COALESCE(SUM(gs.chips), 0) net
    FROM game_seats gs JOIN games g ON g.id = gs.game_id
    WHERE gs.player_id = @pid AND (g.deleted_at IS NULL OR g.deleted_at = '') AND ${clause} GROUP BY gs.seat`).all(P);
  const seatMap = Object.fromEntries(seatRows.map(r => [r.seat, r]));
  const seatLines = [];
  for (const s of ['dong', 'nan', 'xi', 'bei']) {
    const r = seatMap[s];
    if (!r || !r.games) continue;
    seatLines.push(`${SEAT_LABELS[s]}: ${Math.round((r.wins / r.games) * 100)}% (${r.wins}/${r.games})  ·  net ${r.net > 0 ? '+' : ''}${r.net}`);
  }
  if (seatLines.length) lines.push('', '*By seat*', ...seatLines);

  const nem = db.prepare(`SELECT p.name, COUNT(*) n FROM game_seats a
    JOIN game_seats b ON b.game_id = a.game_id AND b.player_id != a.player_id
    JOIN games g ON g.id = a.game_id JOIN players p ON p.id = b.player_id
    WHERE a.player_id = @pid AND (g.deleted_at IS NULL OR g.deleted_at = '') AND ${clause}
    GROUP BY b.player_id ORDER BY n DESC LIMIT 1`).get(P);
  if (nem) lines.push('', `🎯 Plays most with: *${nem.name}* (${nem.n} games)`);

  return lines.join('\n');
}

// Season of Fame — the Hall of Fame's monthly sibling.
function buildSeasonFame(seasonId) {
  const { totalGames, records } = computeSeasonFame(db, elo, seasonId);
  if (!records.length) return `🌸 *${seasonName(seasonId)} — Season of Fame*\n\nNo games this season yet.`;
  const lines = [`🌸 *${seasonName(seasonId)} — Season of Fame*\n`];
  for (const r of records) {
    lines.push(`${r.icon} *${r.label}*\n   ${r.name} — *${r.value}*${r.sub ? `  _(${r.sub})_` : ''}`);
  }
  lines.push(`\n🀄 _${totalGames} games this season_`);
  return lines.join('\n');
}

// The two branch menus. All-time reuses the existing flows (standings:/profile:/…);
// season uses the sea* callbacks below.
function branchMenu(scope) {
  const p = scope === 'season' ? 'sea' : 'all';
  return { inline_keyboard: [
    [{ text: '🏆 Standings', callback_data: `${p}:standings` }, { text: '👤 Profile', callback_data: `${p}:profile` }],
    [{ text: '⚔️ Vs', callback_data: `${p}:vs` }, { text: '🎲 Odds', callback_data: `${p}:odds` }],
    [{ text: scope === 'season' ? '🌸 Season of Fame' : '🏛️ Hall of Fame', callback_data: `${p}:fame` }],
  ]};
}

// Picker of all seasons that have games (current one marked), → seasonpick:<id>.
function seasonListKeyboard(seasons) {
  const rows = [];
  for (let i = 0; i < seasons.length; i += 2) {
    rows.push(seasons.slice(i, i + 2).map(s => ({
      text: `${s.label}${s.current ? ' • now' : ''}`, callback_data: `seasonpick:${s.id}`,
    })));
  }
  return { inline_keyboard: rows };
}

// ── CRACKED roast (templated) ───────────────────────────────────────────────
// Pre-written lines with {loser}/{amount}/{kraken} filled in. Zero-cost and
// instant; swap for an AI-generated line later if you want spicier.
const ROASTS = [
  'How does your asshole feel, {loser} 😹',
  '{loser} just took it like a good boy 🤣',
  '{loser} is so generous today! ❤️',
  'Maybe {loser} just likes being spanked 😯',
  'Thank you Thank you Thank you Thank you 😁',
  '{loser} needs to go on a detox frfr 🧊',
];
function roastLine(loser, amount, kraken) {
  const t = ROASTS[Math.floor(Math.random() * ROASTS.length)];
  return t.replace(/{loser}/g, loser).replace(/{amount}/g, amount).replace(/{kraken}/g, kraken || 'The table');
}

// A seat is CRACKED (💀 + roast) when its chip loss clears the bar for its pool:
// Vanilla · 1–6 tai cracks at a bleed past 250; every other mode at 500+.
function isCracked(game, chips) {
  return game.pool_key === 'vanilla|1-6' ? chips < -250 : chips <= -500;
}

// ── Rank title updater ────────────────────────────────────────────────────────
async function updateRankTitles(bot, playerIds /* , prevRatings (unused) */) {
  if (!GROUP_CHAT_ID || !playerIds || !playerIds.length) return;
  // The admin tag is now the SEASON fish rank — best CURRENT-season rating across
  // pools. Telegram bans emoji in admin titles, so the tag is the name only
  // (Kraken/Shark/…); the chat announcement uses the emoji form.
  const seasonId = season.currentSeason(db).id;
  for (const pid of playerIds) {
    const player = db.prepare('SELECT name, telegram_user_id, announced_rank FROM players WHERE id = ?').get(pid);
    if (!player?.telegram_user_id) continue;

    const newRating = db.prepare(
      'SELECT MAX(rating) AS r FROM season_elo_current WHERE season = ? AND player_id = ?'
    ).get(seasonId, pid)?.r;
    if (newRating == null) continue; // hasn't played this season yet — leave their tag
    const newName = season.seasonRankName(newRating);   // admin title (no emoji)
    const newDisplay = season.seasonRank(newRating);     // with emoji, for the message

    // "Before" = last announced fish rank (persisted; reset silently at rollover).
    const beforeName = player.announced_rank;
    if (beforeName && beforeName !== newName) {
      const oldIdx = season.SEASON_RANKS.findIndex(r => r.name === beforeName);
      const newIdx = season.SEASON_RANKS.findIndex(r => r.name === newName);
      if (oldIdx !== -1 && newIdx !== -1) { // both are fish ranks (skip legacy all-time tags)
        if (newIdx < oldIdx) {
          bot.sendMessage(GROUP_CHAT_ID, `🎉 *${player.name}* evolved into ${newDisplay}! 🀄🔥`, { parse_mode: 'Markdown' }).catch(console.error);
        } else {
          bot.sendMessage(GROUP_CHAT_ID, `📉 *${player.name}* sank to ${newDisplay}.`, { parse_mode: 'Markdown' }).catch(console.error);
        }
      }
    }
    if (player.announced_rank !== newName) {
      db.prepare('UPDATE players SET announced_rank = ? WHERE id = ?').run(newName, pid);
    }
    // Season crown → admin tag. Leading EVERY pool is the apex: the tag becomes a
    // standalone "POSEIDON" (god of the sea, above every fish — no rank name). Lead
    // a single pool → "KING <fish>". Telegram caps titles at 16 chars + bans emoji.
    const crown = season.seasonCrown(db, pid, seasonId);
    const tag = crownTag(crown, newRating);
    try {
      await bot.setChatAdministratorCustomTitle(GROUP_CHAT_ID, player.telegram_user_id, tag);
    } catch (err) {
      console.error(`setChatAdministratorCustomTitle failed for ${player.name}:`, err.message);
    }
  }
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

// Build the Telegram admin tag from a season crown + rating. Leading every pool
// ('emperor') is the apex → a standalone "POSEIDON" (no fish rank). Leading one
// pool → "KING <fish>". Otherwise just the fish rank. Sliced to the 16-char cap.
function crownTag(crown, rating) {
  if (crown === 'emperor') return 'POSEIDON';
  const prefix = crown === 'king' ? 'KING ' : '';
  const name = rating != null ? season.seasonRankTagName(rating, prefix.length) : 'Nemo';
  return (prefix + name).slice(0, 16);
}

// The current correct admin tag for a player: crown (POSEIDON/KING/fish) + current
// season fish rank (Nemo if they've no games this season).
function currentTagFor(pid, seasonId) {
  const r = db.prepare('SELECT MAX(rating) AS r FROM season_elo_current WHERE season = ? AND player_id = ?').get(seasonId, pid)?.r;
  const name = r != null ? season.seasonRankName(r) : 'Nemo';
  const crown = season.seasonCrown(db, pid, seasonId);
  return { name, tag: crownTag(crown, r) };
}

// Set one admin's custom title, resilient to Telegram's quirks:
//  • 429 Too Many Requests → wait the requested seconds, retry
//  • "not an administrator" → promote (so the bot owns them), retry
//  • "only the owner …"     → unfixable; return { owner: true }
// Returns { ok } on success, { owner } for the creator, or { error }.
async function setTitleResilient(bot, userId, tag, tries = 4) {
  for (let i = 0; i < tries; i++) {
    try {
      await bot.setChatAdministratorCustomTitle(GROUP_CHAT_ID, userId, tag);
      return { ok: true };
    } catch (err) {
      const msg = err.message || String(err);
      const m429 = msg.match(/retry after (\d+)/i);
      if (m429) { await sleep((Number(m429[1]) + 1) * 1000); continue; }
      if (/not an administrator/i.test(msg)) {
        await bot.promoteChatMember(GROUP_CHAT_ID, userId, { can_manage_chat: true }).catch(() => {});
        await sleep(600);
        continue;
      }
      if (/only the owner/i.test(msg)) return { owner: true };
      return { error: msg };
    }
  }
  return { error: 'retries exhausted (rate limited)' };
}

// Re-apply every linked player's correct admin tag. Throttled + 429-aware so the
// whole group actually gets set instead of Telegram cutting us off partway (the
// old tight loop 429'd and silently dropped everyone after the first few — the
// real cause of "stuck" tags). Returns { ok, set, skipped, failed:[{name,error}] };
// `skipped` is the group owner, whose title no bot can edit.
async function fixAllTags(bot) {
  if (!GROUP_CHAT_ID) return { ok: false, error: 'no GROUP_CHAT_ID', set: 0, skipped: [], failed: [] };
  const sid = season.currentSeason(db).id;
  const linked = db.prepare('SELECT id, name, telegram_user_id FROM players WHERE telegram_user_id IS NOT NULL').all();
  const failed = [], skipped = [];
  let set = 0;
  for (const p of linked) {
    const { tag } = currentTagFor(p.id, sid);
    const res = await setTitleResilient(bot, p.telegram_user_id, tag);
    // Set the Telegram TITLE only — deliberately do NOT touch announced_rank.
    // announced_rank is the "last rank we actually announced" baseline for the
    // promote/demote messages; stamping it here silently swallowed legitimate
    // rank-change messages (a /fixtags between a drop and a climb-back ate the
    // "evolved" message). Silent rank moves now correctly defer their message to
    // the player's next game instead of being lost.
    if (res.ok) { set++; }
    else if (res.owner) skipped.push(p.name);
    else failed.push({ name: p.name, error: res.error });
    await sleep(900); // stay under Telegram's admin-edit rate limit
  }
  return { ok: failed.length === 0, set, skipped, failed };
}

// Shout out a legendary 十三幺 / Thirteen Orphans (13 yao) — the game log records
// chips/winds, not individual hands, so this once-in-a-blue-moon hand is announced
// manually (bot command or admin route). Returns {ok, name} or {ok:false, error}.
// Accepts one name or several (separated by commas, "&", or "and") so a shared
// legend — e.g. "jerry, jon koa" — gets announced in a single cheer.
function announce13yao(bot, playerName) {
  if (!GROUP_CHAT_ID) return { ok: false, error: 'no GROUP_CHAT_ID' };
  const raw = String(playerName || '')
    .split(/\s*(?:,|&|\band\b)\s*/i)
    .map(s => s.trim())
    .filter(Boolean);
  if (!raw.length) return { ok: false, error: 'no player name given' };
  const names = [];
  for (const q of raw) {
    const player = db.prepare('SELECT name FROM players WHERE LOWER(name) = LOWER(?)').get(q);
    if (!player) return { ok: false, error: `No player named "${q}"` };
    names.push(player.name);
  }
  const subject = names.map(n => `*${n}*`).join(names.length === 2 ? ' and ' : ', ')
    .replace(/, ([^,]*)$/, names.length > 2 ? ', and $1' : ', $1');
  const msg = `🀄✨ *LEGENDARY HAND* ✨🀄\n\n${subject} just scored *十三幺 — Thirteen Orphans (13 yao)*! 👑🔥\n\nOne of the rarest hands in all of mahjong. Bow down. 🙇`;
  bot.sendMessage(GROUP_CHAT_ID, msg, { parse_mode: 'Markdown' }).catch(console.error);
  return { ok: true, name: names.join(' & '), names };
}

// Announce when a pool's ALL-TIME #1 (King of the Hill) changes hands.
function announceDethrone(bot, poolKey, oldId, newId) {
  if (!GROUP_CHAT_ID || !newId || oldId === newId) return;
  const label = elo.poolLabel(poolKey);
  const nu = db.prepare('SELECT name FROM players WHERE id = ?').get(newId)?.name;
  if (!nu) return;
  const msg = oldId
    ? `👑 *${nu}* dethroned *${db.prepare('SELECT name FROM players WHERE id = ?').get(oldId)?.name}* to become the all-time *KING* of *${label}*!`
    : `👑 *${nu}* is the new all-time *KING* of *${label}*!`;
  bot.sendMessage(GROUP_CHAT_ID, msg, { parse_mode: 'Markdown' }).catch(console.error);
}

// Announce when a pool's SEASON #1 changes hands (this month's fresh ladder).
// Mirrors announceDethrone but for the season_elo_* standings, so a crown can be
// won on the monthly ladder even while a different player holds the all-time top.
function announceSeasonCrown(bot, poolKey, oldId, newId) {
  if (!GROUP_CHAT_ID || !newId || oldId === newId) return;
  const label = elo.poolLabel(poolKey);
  const nu = db.prepare('SELECT name FROM players WHERE id = ?').get(newId)?.name;
  if (!nu) return;
  const msg = oldId
    ? `🌊👑 *${nu}* dethroned *${db.prepare('SELECT name FROM players WHERE id = ?').get(oldId)?.name}* as this season's *KING* of *${label}*!`
    : `🌊👑 *${nu}* is this season's *KING* of *${label}*!`;
  bot.sendMessage(GROUP_CHAT_ID, msg, { parse_mode: 'Markdown' }).catch(console.error);
}

// ── Post-game broadcast ───────────────────────────────────────────────────────
const PLACE_EMOJIS = ['🥇', '🥈', '🥉', '4️⃣'];

// Delete a game's previously-posted log message (used on edit-replace and delete).
function deleteGameBroadcast(bot, gameId) {
  try {
    const row = db.prepare('SELECT chat_id, message_id FROM game_broadcasts WHERE game_id = ?').get(gameId);
    if (row) {
      bot.deleteMessage(row.chat_id, row.message_id).catch(() => {});
      db.prepare('DELETE FROM game_broadcasts WHERE game_id = ?').run(gameId);
    }
  } catch (err) {
    console.error('deleteGameBroadcast error:', err.message);
  }
}

function postGameBroadcast(bot, gameId) {
  if (!GROUP_CHAT_ID || !LOGS_TOPIC_ID) return;
  try {
    const game = db.prepare('SELECT * FROM games WHERE id = ?').get(gameId);
    if (!game) return;
    // If this game was already broadcast (i.e. this is an edit), delete the stale
    // post first and title the new one "Updated" so the feed shows the fresh game
    // and drops the old one.
    const prior = db.prepare('SELECT chat_id, message_id FROM game_broadcasts WHERE game_id = ?').get(gameId);
    const updated = !!prior;
    if (prior) {
      bot.deleteMessage(prior.chat_id, prior.message_id).catch(() => {});
      db.prepare('DELETE FROM game_broadcasts WHERE game_id = ?').run(gameId);
    }
    const seats = db.prepare(`
      SELECT gs.player_id, gs.chips, p.name FROM game_seats gs
      JOIN players p ON p.id = gs.player_id
      WHERE gs.game_id = ? ORDER BY gs.chips DESC
    `).all(gameId);
    // Rating change this game (recompute has already run by the time we broadcast).
    const eloRows = db.prepare('SELECT player_id, delta FROM elo_history WHERE game_id = ?').all(gameId);
    const eloByPlayer = Object.fromEntries(eloRows.map(r => [r.player_id, Math.round(r.delta)]));
    // Season delta for the same game (parallel ladder).
    const seasonRows = db.prepare('SELECT season, player_id, delta FROM season_elo_history WHERE game_id = ?').all(gameId);
    const seasonByPlayer = Object.fromEntries(seasonRows.map(r => [r.player_id, Math.round(r.delta)]));
    const modes = JSON.parse(game.modes);
    const modeStr = modes.map(m => MODES_LIST.find(x => x.value === m)?.label || m).join(' + ');
    const gameSeason = seasonName(season.seasonOf(game.date, season.cutover(db)).id);
    const lines = [
      `🀄 *Game #${gameId} ${updated ? 'Updated' : 'Logged'}*  ·  📅 ${gameSeason}`,
      `📅 ${game.date}  ·  ${modeStr}  ·  ${game.rounds} winds  ·  🫚 ${game.min_tai}–${game.max_tai} tai`,
      '',
    ];
    seats.forEach((s, i) => {
      const chip = s.chips > 0 ? `+${s.chips}` : `${s.chips}`;
      const d = eloByPlayer[s.player_id];
      const sd = seasonByPlayer[s.player_id];
      const seasonPart = sd != null ? `, ${sd >= 0 ? '+' : ''}${sd} S` : '';
      const elo = d != null ? `  _(${d >= 0 ? '+' : ''}${d} ELO${seasonPart})_` : '';
      // 💀 CRACKED — a big bleed in either flavour: Vanilla · 1–6 tai has a lower,
      // meaner bar (lose >250), every other mode uses 500+. Both share the same
      // CRACKED tag. 🐙 for a big winner.
      let tag = '';
      if (isCracked(game, s.chips)) tag = '  💀 *CRACKED*';
      else if (s.chips >= 500) tag = '  🐙';
      lines.push(`${PLACE_EMOJIS[i]} *${s.name}*  ${chip}${elo}${tag}`);
    });
    // Roast EVERY cracked loser (two people cracked → two roast lines), worst
    // first, each crediting the top winner. Both thresholds share the one roast set.
    const kraken = seats[0]?.chips > 0 ? seats[0].name : null;
    const roasted = seats
      .filter(s => isCracked(game, s.chips))
      .sort((a, b) => a.chips - b.chips);
    for (const r of roasted) {
      lines.push('', roastLine(r.name, Math.abs(r.chips), kraken));
    }
    bot.sendMessage(GROUP_CHAT_ID, lines.join('\n'), {
      parse_mode: 'Markdown',
      message_thread_id: LOGS_TOPIC_ID,
    }).then(sent => {
      // Remember the post so a later edit/delete can replace or remove it.
      db.prepare(`
        INSERT INTO game_broadcasts (game_id, chat_id, message_id, posted_at)
        VALUES (?, ?, ?, datetime('now'))
        ON CONFLICT(game_id) DO UPDATE SET chat_id = excluded.chat_id,
          message_id = excluded.message_id, posted_at = excluded.posted_at
      `).run(gameId, sent.chat.id, sent.message_id);
    }).catch(console.error);
  } catch (err) {
    console.error('postGameBroadcast error:', err.message);
  }
}

// Hype shoutouts to the main chat (same channel as rank-ups): live streaks in
// either direction (3+ wins → hype, 3+ losses → roast; re-announced every game
// until broken, escalating with the count) and newly-unlocked achievements.
// `unlocks` = [{ player_id, name, newly: [{ glyph, icon, title }] }].
function announceMilestones(bot, seatedIds, unlocks) {
  if (!GROUP_CHAT_ID) return;
  try {
    const lines = [];
    for (const pid of seatedIds || []) {
      const { kind, count } = getStreak(pid);
      if (kind && count >= 3) {
        const name = db.prepare('SELECT name FROM players WHERE id = ?').get(pid)?.name || 'Someone';
        lines.push(streakLine(name, kind, count));
      }
    }
    for (const u of unlocks || []) {
      for (const a of u.newly) {
        if (a.count > 1) lines.push(`🏅 *${u.name}* earned *${a.glyph} ${a.title}* again — ×${a.count}! ${a.icon}`);
        else lines.push(`🏅 *${u.name}* unlocked *${a.glyph} ${a.title}*! ${a.icon}`);
      }
    }
    if (lines.length) {
      bot.sendMessage(GROUP_CHAT_ID, lines.join('\n'), { parse_mode: 'Markdown' }).catch(console.error);
    }
  } catch (err) {
    console.error('announceMilestones error:', err.message);
  }
}

// ── Weekly leaderboard ────────────────────────────────────────────────────────
function buildWeeklyMessage() {
  const pools = db.prepare(
    `SELECT DISTINCT pool_key FROM elo_current
     WHERE pool_key NOT IN (SELECT pool_key FROM archived_pools)
     ORDER BY pool_key`
  ).all().map(r => r.pool_key);
  if (!pools.length) return null;

  const now = new Date(Date.now() + 8 * 3600 * 1000);
  const dateStr = now.toISOString().slice(0, 10);
  // Cutoff = start of the 7-day window (SGT date), for weekly deltas & highlights.
  const cutoff = new Date(now.getTime() - 7 * 24 * 3600 * 1000).toISOString().slice(0, 10);
  const lines = [`🏆 *Weekly Standings — ${dateStr}*\n`];

  // Rating change over the past week = sum of this week's ELO deltas in the pool.
  const weekDeltaStmt = db.prepare(`
    SELECT COALESCE(SUM(h.delta), 0) AS d
    FROM elo_history h JOIN games g ON g.id = h.game_id
    WHERE h.player_id = ? AND h.pool_key = ? AND g.date >= ?
      AND (g.deleted_at IS NULL OR g.deleted_at = '')
  `);

  for (const pk of pools) {
    const rows = db.prepare(`
      SELECT p.id, p.name, ec.rating
      FROM elo_current ec JOIN players p ON p.id = ec.player_id
      WHERE ec.pool_key = ? ORDER BY ec.rating DESC LIMIT 10
    `).all(pk);
    if (!rows.length) continue;
    lines.push(`*${elo.poolLabel(pk)}*`);
    rows.forEach((r, i) => {
      const rating = Math.round(r.rating);
      const wd = Math.round(weekDeltaStmt.get(r.id, pk, cutoff).d);
      const delta = wd === 0 ? '' : (wd > 0 ? ` _(+${wd} this wk)_` : ` _(${wd} this wk)_`);
      lines.push(`${i + 1}. ${r.name} — *${rating}*${delta}  ${getRank(rating)}`);
    });
    lines.push('');
  }

  return lines.join('\n');
}

// Award highlights over an inclusive SGT date window [start, end]. Returns an array
// of Markdown lines (empty if no activity). Shared by the Weekly Awards and the
// Monthly Summary so the two never diverge — the monthly show is never thinner than
// the weekly one. `minGames` is the floor for the win-rate award.
function awardLines(start, end, minGames) {
  const out = [];

  // Rating climbers (sum of ELO deltas across pools).
  const gains = db.prepare(`
    SELECT p.name, SUM(h.delta) AS gain
    FROM elo_history h JOIN games g ON g.id = h.game_id JOIN players p ON p.id = h.player_id
    WHERE g.date >= ? AND g.date <= ? AND (g.deleted_at IS NULL OR g.deleted_at = '')
    GROUP BY h.player_id ORDER BY gain DESC
  `).all(start, end).filter(g => g.gain > 0);
  if (gains[0]) out.push(`🏆 *MVP* — ${gains[0].name} (+${Math.round(gains[0].gain)} rating)`);
  if (gains[1]) out.push(`📈 *Most Improved* — ${gains[1].name} (+${Math.round(gains[1].gain)} rating)`);

  // Net chip swings.
  const net = db.prepare(`
    SELECT p.name, SUM(gs.chips) AS total FROM game_seats gs
    JOIN players p ON p.id = gs.player_id JOIN games g ON g.id = gs.game_id
    WHERE g.date >= ? AND g.date <= ? AND (g.deleted_at IS NULL OR g.deleted_at = '')
    GROUP BY gs.player_id ORDER BY total DESC
  `).all(start, end);
  if (net.length) {
    const kraken = net[0], cracked = net[net.length - 1];
    if (kraken && kraken.total > 0) out.push(`🐙 *KRAKEN* — ${kraken.name} (+${kraken.total} chips)`);
    if (cracked && cracked.total < 0) out.push(`💀 *CRACKED* — ${cracked.name} (${cracked.total} chips)`);
  }

  // 🔥 Hottest — longest win streak (consecutive positive-chip games) in the window.
  const seq = db.prepare(`
    SELECT gs.player_id, p.name, gs.chips FROM game_seats gs
    JOIN players p ON p.id = gs.player_id JOIN games g ON g.id = gs.game_id
    WHERE g.date >= ? AND g.date <= ? AND (g.deleted_at IS NULL OR g.deleted_at = '')
    ORDER BY gs.player_id, g.date ASC, g.created_at ASC, g.id ASC
  `).all(start, end);
  let hot = { name: null, run: 0 }, curId = null, cur = 0;
  for (const r of seq) {
    if (r.player_id !== curId) { curId = r.player_id; cur = 0; }
    cur = r.chips > 0 ? cur + 1 : 0;
    if (cur > hot.run) hot = { name: r.name, run: cur };
  }
  if (hot.run >= 2) out.push(`🔥 *Hottest* — ${hot.name} (${hot.run}-game win streak)`);

  // Activity + win rate + efficiency.
  const perPlayer = db.prepare(`
    SELECT p.name, COUNT(DISTINCT gs.game_id) AS games,
      SUM(CASE WHEN gs.chips > 0 THEN 1 ELSE 0 END) AS wins,
      COALESCE(SUM(gs.chips), 0) AS chips, COALESCE(SUM(g.rounds), 0) AS winds
    FROM game_seats gs JOIN players p ON p.id = gs.player_id JOIN games g ON g.id = gs.game_id
    WHERE g.date >= ? AND g.date <= ? AND (g.deleted_at IS NULL OR g.deleted_at = '')
    GROUP BY gs.player_id
  `).all(start, end);
  if (perPlayer.length) {
    const active = [...perPlayer].sort((a, b) => b.games - a.games)[0];
    if (active) out.push(`🎮 *Most Active* — ${active.name} (${active.games} games)`);
    const bestWr = perPlayer.filter(p => p.games >= minGames)
      .map(p => ({ name: p.name, wr: p.wins / p.games, games: p.games }))
      .sort((a, b) => b.wr - a.wr)[0];
    if (bestWr && bestWr.wr > 0) out.push(`🎯 *Best Win Rate* — ${bestWr.name} (${Math.round(bestWr.wr * 100)}%, ${bestWr.games}g)`);
    const cpw = perPlayer.filter(p => p.games >= 2 && p.winds > 0)
      .map(p => ({ name: p.name, cpw: p.chips / p.winds }))
      .sort((a, b) => b.cpw - a.cpw)[0];
    if (cpw && cpw.cpw > 0) out.push(`🌬️ *CPW King* — ${cpw.name} (+${cpw.cpw.toFixed(1)}/wind)`);
  }

  // Most-played modes, counted by POOL (mode-set + tai) — each pool is its own
  // game mode, so "8 Fei + Guo San" is ONE mode, distinct from plain "Guo San",
  // and "Vanilla 0–5" is distinct from "Vanilla 1–6". (Counting component modes
  // double-counted multi-mode games.)
  const winGames = db.prepare(`
    SELECT pool_key FROM games WHERE date >= ? AND date <= ? AND (deleted_at IS NULL OR deleted_at = '')
  `).all(start, end);
  const modeCounts = {};
  for (const g of winGames) modeCounts[g.pool_key] = (modeCounts[g.pool_key] || 0) + 1;
  const rankedModes = Object.entries(modeCounts).sort((a, b) => b[1] - a[1]);
  if (rankedModes.length) {
    out.push('', '🎴 *Modes played*');
    rankedModes.forEach(([pk, n], i) => {
      out.push(`${i + 1}. ${elo.poolLabel(pk)} — ${n} game${n === 1 ? '' : 's'}`);
    });
  }

  return out;
}

// ── Weekly awards show (separate message from the standings) ──────────────────
function buildAwardsMessage() {
  const now = new Date(Date.now() + 8 * 3600 * 1000);
  const end = now.toISOString().slice(0, 10);
  const start = new Date(now.getTime() - 7 * 24 * 3600 * 1000).toISOString().slice(0, 10);
  const awards = awardLines(start, end, 3); // weekly: 3-game floor for the win-rate award
  return awards.length ? ['🎉 *Weekly Awards* 🎉', '', ...awards].join('\n') : null;
}

// ── Monthly summary ───────────────────────────────────────────────────────────
function buildMonthlyMessage() {
  const now = new Date(Date.now() + 8 * 3600 * 1000);
  const prevMonth = new Date(now);
  prevMonth.setMonth(prevMonth.getMonth() - 1);
  const y = prevMonth.getUTCFullYear();
  const m = String(prevMonth.getUTCMonth() + 1).padStart(2, '0');
  const monthStr = prevMonth.toLocaleString('en-US', { month: 'long', year: 'numeric', timeZone: 'Asia/Singapore' });
  const prefix = `${y}-${m}`;

  const pools = db.prepare(`
    SELECT DISTINCT g.pool_key FROM games g
    WHERE g.date LIKE ? AND g.pool_key NOT IN (SELECT pool_key FROM archived_pools)
      AND (g.deleted_at IS NULL OR g.deleted_at = '')
  `).all(`${prefix}%`).map(r => r.pool_key);

  if (!pools.length) return null;

  const lines = [`📅 *Monthly Summary — ${monthStr}*\n`];

  // Month's award highlights (same set as the weekly show, higher win-rate floor) so
  // the monthly recap is never thinner than the weekly one. `-31` is a safe string
  // upper bound for any month.
  const awards = awardLines(`${prefix}-01`, `${prefix}-31`, 6);
  if (awards.length) lines.push('🎉 *Awards*', ...awards, '');

  for (const pk of pools) {
    const rows = db.prepare(`
      SELECT p.name, SUM(gs.chips) as chips, COUNT(*) as games,
        SUM(CASE WHEN gs.chips > 0 THEN 1 ELSE 0 END) as wins
      FROM game_seats gs
      JOIN players p ON p.id = gs.player_id
      JOIN games g ON g.id = gs.game_id
      WHERE g.pool_key = ? AND g.date LIKE ?
        AND (g.deleted_at IS NULL OR g.deleted_at = '')
      GROUP BY gs.player_id ORDER BY chips DESC
    `).all(pk, `${prefix}%`);
    if (!rows.length) continue;
    lines.push(`*${elo.poolLabel(pk)}*`);
    rows.forEach((r, i) => {
      const chip = r.chips > 0 ? `+${r.chips}` : `${r.chips}`;
      lines.push(`${i + 1}. ${r.name} — ${chip} chips · ${r.games}G · ${r.wins}W`);
    });
    lines.push('');
  }

  return lines.join('\n');
}

// Deliver the ceremony message, degrading gracefully: Markdown in the rankings
// topic → Markdown in the main chat (topic gone?) → plain text (Markdown parse
// error?). Throws only if even a plain send to the group fails. Returns how it
// was delivered, for logging/diagnostics.
async function sendSeasonCeremony(bot, text) {
  const attempts = [
    { how: 'markdown+topic', opts: { parse_mode: 'Markdown', ...(RANKINGS_TOPIC_ID ? { message_thread_id: RANKINGS_TOPIC_ID } : {}) } },
    { how: 'markdown',       opts: { parse_mode: 'Markdown' } },
    { how: 'plain',          opts: {} },
  ];
  let lastErr;
  for (const a of attempts) {
    try { await bot.sendMessage(GROUP_CHAT_ID, text, a.opts); return a.how; }
    catch (err) { lastErr = err; console.error(`season ceremony send (${a.how}) failed:`, err.message); }
  }
  throw lastErr;
}

// SGT date window [start, end] for a season — used to scope the awards show to the
// season the same way the weekly show scopes to its 7 days. S1 = everything before
// the cutover; a monthly season = that calendar month (clamped to the cutover).
function seasonAwardWindow(seasonId) {
  const cut = season.cutover(db);
  if (seasonId === season.SEASON1) {
    let end = '9999-12-31';
    if (cut) { const d = new Date(cut + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() - 1); end = d.toISOString().slice(0, 10); }
    return { start: '0000-01-01', end };
  }
  const start = (cut && cut.slice(0, 7) === seasonId && cut > `${seasonId}-01`) ? cut : `${seasonId}-01`;
  return { start, end: `${seasonId}-31` };
}

// The full end-of-season report, as an array of messages (Telegram caps a single
// message at ~4096 chars, so standings / awards go in their own messages). Mirrors
// the weekly show — final per-pool standings + the whole awards set — then adds the
// season-only crowning (Champion, Kings) and the Season Records. Returns the champion
// too, so the caller can award the badge without re-querying.
function buildSeasonReport(seasonId, curNum) {
  const label = `Season ${season.seasonNum(seasonId, season.cutover(db))}`;
  const { kings, champion } = season.seasonKingsAndChampion(db, seasonId, 5);
  const messages = [];

  // 1) Crowning.
  const core = [`🏁 *${label} has ended!*`, ''];
  if (champion) core.push(`🏆 *Champion:* *${champion.name}* — ${Math.round(champion.rating)} _(${elo.poolLabel(champion.pool_key)})_`, '');
  if (kings.length) {
    core.push('👑 *Season Kings* _(pools with ≥5 games)_');
    for (const k of kings) core.push(`• ${elo.poolLabel(k.pool_key)}: *${k.name}* (${Math.round(k.rating)})`);
  }
  messages.push(core.join('\n'));

  // 2) Final per-pool standings (season rating, top 10, with fish tier).
  const pools = season.seasonPools(db, seasonId);
  const standings = [`📊 *${label} — Final Standings*`, ''];
  let anyStandings = false;
  for (const pk of pools) {
    const rows = season.seasonStandings(db, seasonId, pk).slice(0, 10);
    if (!rows.length) continue;
    anyStandings = true;
    standings.push(`*${elo.poolLabel(pk)}*`);
    rows.forEach((r, i) => standings.push(`${i + 1}. ${r.name} — *${Math.round(r.rating)}* ${season.seasonRank(r.rating)} _(${r.games_played}g)_`));
    standings.push('');
  }
  if (anyStandings) messages.push(standings.join('\n'));

  // 3) Awards (same set as the weekly show, season-scoped) + Season Records.
  // Records drop anything the Awards already cover — champion (in the crowning),
  // longest streak (= Hottest), best win rate, best chips/wind (= CPW King) — so
  // the two sections never repeat each other. What's left is genuinely record-y:
  // biggest ELO swing, biggest single win/loss, most pots, busiest day.
  const { start, end } = seasonAwardWindow(seasonId);
  const awards = awardLines(start, end, 5); // season: 5-game floor for the win-rate award
  const AWARD_DUPES = new Set(['season_champion', 'longest_streak', 'best_win_rate', 'best_cpw']);
  const records = computeSeasonFame(db, elo, seasonId).records.filter(r => !AWARD_DUPES.has(r.key));
  const tail = [];
  if (awards.length) tail.push(`🎉 *${label} Awards* 🎉`, '', ...awards, '');
  if (records.length) {
    tail.push('🏅 *Season Records*');
    for (const r of records) tail.push(`${r.icon} ${r.label}: *${r.name}* — ${r.value}${r.sub ? ` _(${r.sub})_` : ''}`);
    tail.push('');
  }
  tail.push(`_Season ${curNum} is underway — fresh ladders, everyone back to 1000._`);
  messages.push(tail.join('\n'));

  return { messages, champion };
}

// Finalize any season that has ended (num < current) and isn't yet finalized:
// post the full season report (standings + awards + crowning + records), award the
// ×N champion badge, reset tags to Nemo, advance the marker. Idempotent — safe on
// boot and on the hourly cron. The marker is advanced ONLY after the report fully
// sends, so a transient Telegram failure retries next tick instead of being lost.
// `force` ignores the marker (re-posts the most recent ended season on demand).
async function finalizeEndedSeasons(bot, { force = false } = {}) {
  if (!GROUP_CHAT_ID) return { ok: false, note: 'no GROUP_CHAT_ID configured' };
  try {
    const curNum = season.currentSeason(db).num;
    const done = force ? 0 : (db.prepare(`SELECT value FROM elo_config WHERE key = 'last_finalized_season'`).get()?.value ?? 0);
    const ended = season.listSeasons(db).filter(s => s.num < curNum && s.num > done).sort((a, b) => a.num - b.num);
    if (!ended.length) return { ok: true, announced: 0, note: 'no ended season awaiting announcement' };

    const results = [];
    for (const s of ended) {
      const { messages, champion } = buildSeasonReport(s.id, curNum);
      try {
        let how;
        for (const m of messages) how = await sendSeasonCeremony(bot, m);
        if (champion) {
          db.prepare(`INSERT INTO achievements (player_id, key, count) VALUES (?, 'season_champion', 1)
                      ON CONFLICT(player_id, key) DO UPDATE SET count = count + 1`).run(champion.player_id);
        }
        db.prepare(`INSERT INTO elo_config (key, value) VALUES ('last_finalized_season', ?)
                    ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(s.num);
        results.push({ season: s.num, sent: true, how });
      } catch (err) {
        // Leave the marker un-advanced so the hourly cron retries. Stop here so we
        // don't finalize a later season ahead of this one.
        results.push({ season: s.num, sent: false, error: err.message });
        break;
      }
    }

    // A season ended → the new season resets everyone to 1000 = 🐠 Nemo. Only do
    // this once an announcement actually went out. Baseline every player to Nemo
    // (so no "sank to Nemo" spam on the first games) AND force each linked player's
    // group tag to Nemo right now, so the reset shows instantly.
    if (results.some(r => r.sent)) {
      db.prepare(`UPDATE players SET announced_rank = 'Nemo'`).run();
      const linked = db.prepare('SELECT telegram_user_id FROM players WHERE telegram_user_id IS NOT NULL').all();
      // Throttled + 429-aware so every tag actually resets (a tight loop used to
      // get rate-limited and silently drop most players mid-reset).
      for (const p of linked) {
        await setTitleResilient(bot, p.telegram_user_id, 'Nemo');
        await sleep(900);
      }
    }
    return { ok: results.every(r => r.sent), announced: results.filter(r => r.sent).length, results };
  } catch (err) {
    console.error('finalizeEndedSeasons error:', err.message);
    return { ok: false, error: err.message };
  }
}

function startCrons(bot) {
  if (!GROUP_CHAT_ID) return;
  let lastFiredWeek = -1;
  let lastSeasonHour = -1;
  finalizeEndedSeasons(bot); // catch a manual S1→S2 flip or a missed rollover on boot

  setInterval(() => {
    const now = new Date();
    const utcDay = now.getUTCDay();
    const utcHour = now.getUTCHours();
    const utcDate = now.getUTCDate();

    // Weekly: Monday 1am UTC = 9am SGT
    if (utcDay === 1 && utcHour === 1) {
      const week = Math.floor(now.getTime() / (7 * 24 * 3600 * 1000));
      if (lastFiredWeek !== week) {
        lastFiredWeek = week;
        const opts = { parse_mode: 'Markdown', ...(RANKINGS_TOPIC_ID ? { message_thread_id: RANKINGS_TOPIC_ID } : {}) };
        const standings = buildWeeklyMessage();
        if (standings) bot.sendMessage(GROUP_CHAT_ID, standings, opts).catch(console.error);
        const awards = buildAwardsMessage();
        if (awards) bot.sendMessage(GROUP_CHAT_ID, awards, opts).catch(console.error);
      }
    }

    // Season finalize — self-healing. Runs once per hour rather than only in the
    // single 1am-UTC-on-the-1st minute, so a month boundary can never be missed
    // (a sleeping/paused container at that minute used to swallow the ceremony).
    // finalizeEndedSeasons is idempotent — guarded by last_finalized_season — so
    // calling it hourly is safe; it no-ops until a season actually ends.
    const hourKey = Math.floor(now.getTime() / 3600000);
    if (lastSeasonHour !== hourKey) {
      lastSeasonHour = hourKey;
      finalizeEndedSeasons(bot);
    }
  }, 60 * 1000);
}

// ── Bot ───────────────────────────────────────────────────────────────────────
// ── Reference catalogs (/ranks, /achievements) ──────────────────────────────────
// Rank ladder with the rating band for each tier. Optionally marks the viewer's
// current tier. RANKS is sorted highest-min first.
function buildRanksMessage(viewerRating = null) {
  const lines = ['🀄 *Rank Ladder* — climb by rating\n'];
  RANKS.forEach((r, i) => {
    const band = i === 0
      ? `${r.min}+`
      : r.min === 0 ? `below ${RANKS[i - 1].min}` : `${r.min}–${RANKS[i - 1].min - 1}`;
    const you = viewerRating != null && getRank(viewerRating) === r.t ? '   ⟵ you' : '';
    lines.push(`${r.t}  ·  ${band}${you}`);
  });
  lines.push('\nEveryone starts at *1000* (一台 Wanker). Lead a pool and your title becomes *KING*. Lead all pools and your title becomes *EMPEROR*.');
  return lines.join('\n');
}

// Season fish-rank ladder (the monthly ladder — a different set of tiers from the
// all-time ranks above). `viewerRating` = the viewer's best current-season rating.
function buildSeasonRanksMessage(viewerRating = null) {
  const R = season.SEASON_RANKS; // highest-min first
  const youName = viewerRating != null ? season.seasonRankName(viewerRating) : null;
  const lines = ['🐠 *Season Rank Ladder* — resets each month\n'];
  R.forEach((r, i) => {
    const band = i === 0 ? `${r.min}+`
      : r.min === -Infinity ? `below ${R[i - 1].min}`
      : `${r.min}–${R[i - 1].min - 1}`;
    lines.push(`${r.emoji} ${r.name}  ·  ${band}${youName === r.name ? '   ⟵ you' : ''}`);
  });
  lines.push('\nEveryone resets to *1000* (🐠 Nemo) each season. Lead a pool → *KING*, lead *every* pool → *POSEIDON* 🔱.');
  return lines.join('\n');
}

// Themed grouping for the achievement catalog. Any key not listed falls into
// "Other" so nothing is silently dropped when new achievements are added.
const ACH_GROUPS = [
  ['🎯 Milestones',   ['first_win', 'games_20', 'games_50', 'games_100', 'marathon', 'all_nighter', 'no_lifer']],
  ['🔥 Win streaks',  ['streak_3', 'streak_5', 'streak_10', 'comeback']],
  ['💰 Chips',        ['big_win', 'cracked', 'bent_over', 'sole_winner', 'sole_loser', 'even_steven']],
  ['🥶 Cold spells',  ['loss_3', 'loss_5', 'loss_10']],
  ['📈 Skill & rank', ['giant_slayer', 'rank_1200', 'rank_1600', 'rank_2000', 'top_dog', 'apex']],
  ['🀄 Rare hands',   ['da_san_yuan', 'da_si_xi', 'shi_san_yao']],
  ['📅 Seasons',      ['season_champion']],
];

// Full achievement catalog with descriptions. If playerId is given, unlocked
// ones are ticked (✓, ✓×N for repeatables) and a progress line is appended.
function buildAchievementsCatalog(playerId = null) {
  const byKey = Object.fromEntries(ACHIEVEMENTS.map(a => [a.key, a]));
  const earned = playerId ? Object.fromEntries(computeAchievements(db, playerId).map(a => [a.key, a])) : null;
  const seen = new Set();
  const render = a => {
    const e = earned?.[a.key];
    const tick = e && e.count > 0 ? (a.repeatable && e.count > 1 ? `  ✓×${e.count}` : '  ✓') : '';
    return `${a.icon} *${a.title}* — ${a.desc}${a.repeatable ? ' _(repeatable)_' : ''}${tick}`;
  };
  const out = ['🏅 *Achievements*' + (earned ? '  (✓ = unlocked)' : '') + '\n'];
  for (const [title, keys] of ACH_GROUPS) {
    out.push(`*${title}*`);
    for (const k of keys) { const a = byKey[k]; if (!a) continue; seen.add(k); out.push(render(a)); }
    out.push('');
  }
  const others = ACHIEVEMENTS.filter(a => !seen.has(a.key));
  if (others.length) { out.push('*✨ Other*'); others.forEach(a => out.push(render(a))); out.push(''); }
  if (earned) {
    const got = Object.values(earned).filter(a => a.count > 0).length;
    out.push(`_You've unlocked ${got}/${ACHIEVEMENTS.length}. Full breakdown via /profile._`);
  } else {
    out.push("_Link with /link <name> to tick off your own, or view anyone via /profile._");
  }
  return out.join('\n').trim();
}

// ── N-word counter (group novelty) ───────────────────────────────────────────
// Telegram user ids that are NEVER counted (set NW_EXCLUDE_IDS=id1,id2 in env).
const NW_EXCLUDE = new Set(
  (process.env.NW_EXCLUDE_IDS || '').split(',').map(s => Number(s.trim())).filter(Boolean)
);
// Counts how many times each person drops the word, per Telegram user. Detection
// is per-TOKEN so it won't merge across words: each whitespace-separated token is
// lowercased, de-leeted (1→i, 3→e, 0→o, 4/@→a, $/5→s), stripped of punctuation,
// then matched. End-anchoring the patterns keeps real words out — "Nigeria"
// (ends "ia"), "finger/anger/tiger/night" (no "nig"), "niggard" (ends "rd") all
// fail to match, while nigga/nigger/niga/niger/nigg/nga (+ repeats & plurals) hit.
// Normalise a token: lowercase, de-leet (1→i, 3→e, 0→o, 4/@→a, $/5→s, 7→t),
// strip everything non-alpha (so "n.i.g.g.a" / "n-i-g-g-a" collapse to "nigga").
function nwClean(s) {
  return String(s).toLowerCase()
    .replace(/[1!|íìî]/g, 'i').replace(/3/g, 'e').replace(/0/g, 'o')
    .replace(/[4@]/g, 'a').replace(/[$5]/g, 's').replace(/7/g, 't')
    .replace(/[^a-z]/g, '');
}
// The core matcher. n + (i/e vowel, elongatable) + g(s) + a tail of only a/e/g/h/r
// (so playful elongations like niggaggaga, niggererer, niiigga, negger all hit),
// optional trailing s/z (plurals). End-anchored so real words don't leak:
// Nigeria (tail has 'i'), night ('t'), finger/anger/tiger/ginger (wrong start),
// niggle/niggard (tail has l/d) all fail. TRIVIAL excludes bare nig/neg/negs.
const NW_CORE = /^n[ie]+g+[aeghr]*[sz]?$/;
const NW_TRIVIAL = /^n[ie]+g[sz]?$/;
function nwIsHit(t) {
  if (!t) return false;
  if (t === 'nga' || t === 'ngas') return true; // no-vowel abbreviations
  return NW_CORE.test(t) && !NW_TRIVIAL.test(t);
}
// Count hits within a single message: per-token, PLUS space-separated spelling
// ("n i g g a") by accumulating consecutive short (≤3-char) fragments and testing
// the running buffer — long words reset it, so normal prose can't false-positive.
function nwordHits(text) {
  if (!text) return 0;
  let hits = 0;
  const tokens = String(text).split(/\s+/);
  for (const raw of tokens) {
    if (nwIsHit(nwClean(raw))) hits++;
  }
  let buf = '';
  for (const raw of tokens) {
    const t = nwClean(raw);
    // Only accumulate short fragments that aren't themselves a full hit (those
    // were already counted per-token above — don't double-count e.g. "nga").
    if (t.length >= 1 && t.length <= 3 && !nwIsHit(t)) {
      buf = (buf + t).slice(-16);
      for (let i = 0; i < buf.length; i++) {
        if (nwIsHit(buf.slice(i))) { hits++; buf = ''; break; }
      }
    } else {
      buf = ''; // a normal-length word (or a full hit) breaks a spelled sequence
    }
  }
  return hits;
}

// Cross-message letter-by-letter spelling ("n" then "i" then "g"…). Per chat+user
// rolling buffer of recent short fragments; resets after a pause or a normal msg.
const NW_SPELL = new Map();
const NW_SPELL_WINDOW_MS = 90 * 1000;
function nwSpellHit(chatId, userId, content) {
  const key = `${chatId}:${userId}`;
  const frag = nwClean(content);
  const now = Date.now();
  if (frag.length < 1 || frag.length > 3) { NW_SPELL.delete(key); return false; }
  let e = NW_SPELL.get(key);
  if (!e || now - e.ts > NW_SPELL_WINDOW_MS) e = { buf: '' };
  e.buf = (e.buf + frag).slice(-16);
  e.ts = now;
  NW_SPELL.set(key, e);
  for (let i = 0; i < e.buf.length; i++) {
    if (nwIsHit(e.buf.slice(i))) { NW_SPELL.set(key, { buf: '', ts: now }); return true; }
  }
  return false;
}

// Scan one message (new OR edited) and update the counter. Uses a per-message
// running-max ledger so an edit that adds slurs only credits the new ones, and
// editing them back out never refunds the count. Announces only when it rises.
function nwCredit(db, msg, delta) {
  const linked = db.prepare('SELECT name FROM players WHERE telegram_user_id = ?').get(msg.from.id);
  const name = linked?.name
    || [msg.from.first_name, msg.from.last_name].filter(Boolean).join(' ')
    || (msg.from.username ? '@' + msg.from.username : `user ${msg.from.id}`);
  db.prepare(`
    INSERT INTO word_counter (tg_user_id, name, count, last_said_at)
    VALUES (?, ?, ?, datetime('now'))
    ON CONFLICT(tg_user_id) DO UPDATE SET
      count = count + excluded.count,
      name = excluded.name,
      last_said_at = excluded.last_said_at
  `).run(msg.from.id, name, delta);
}

function countNword(db, bot, msg) {
  if (!msg || !msg.from) return;
  if (NW_EXCLUDE.has(msg.from.id)) return; // excluded users are never counted
  const content = msg.text || msg.caption || '';
  if (!content || content.startsWith('/')) return; // ignore commands
  const chatId = msg.chat.id;

  // (A) In-message hits, with a per-message running-max ledger so edits only
  // credit newly-added slurs and editing them out never refunds.
  const hits = nwordHits(content);
  const prev = db.prepare('SELECT hits FROM message_word_hits WHERE chat_id = ? AND message_id = ?')
    .get(chatId, msg.message_id)?.hits || 0;
  let announced = false;
  if (hits > prev) {
    db.prepare(`
      INSERT INTO message_word_hits (chat_id, message_id, hits) VALUES (?, ?, ?)
      ON CONFLICT(chat_id, message_id) DO UPDATE SET hits = excluded.hits
    `).run(chatId, msg.message_id, hits);
    nwCredit(db, msg, hits - prev);
    announced = true;
  }

  // (B) Cross-message spelling. If this message already contained a slur, it
  // breaks any spelling attempt (and we skip B to avoid double-counting).
  if (hits > 0) {
    NW_SPELL.delete(`${chatId}:${msg.from.id}`);
  } else if (nwSpellHit(chatId, msg.from.id, content)) {
    nwCredit(db, msg, 1);
    announced = true;
  }

  // Post the updated board on every increment (not on the /counter view).
  if (announced) {
    bot.sendMessage(chatId, buildCounterBoard(db), { parse_mode: 'Markdown' });
  }
}

// Leaderboard text: running total on top, then each offender by count (desc).
function buildCounterBoard(db) {
  const rows = db.prepare('SELECT name, count FROM word_counter WHERE count > 0 ORDER BY count DESC, name ASC').all();
  const total = rows.reduce((s, r) => s + r.count, 0);
  const lines = [`🔤 *N-word counter: ${total}*`];
  if (!rows.length) { lines.push('', '_Clean record… for now._'); return lines.join('\n'); }
  lines.push('');
  const medal = ['🥇', '🥈', '🥉'];
  rows.forEach((r, i) => lines.push(`${medal[i] || '•'} ${r.name}: *${r.count}*`));
  return lines.join('\n');
}

module.exports = function startBot({ recomputePool, recomputeSeasonForDate, captureBefore, applyEffects }) {
  // Explicitly request callback_query updates. Without allowed_updates,
  // getUpdates reuses whatever filter Telegram last remembered for this token
  // (e.g. ['message'] left over from a prior webhook) — which silently drops
  // button taps while /commands keep working. Listing them here overrides that.
  // Transport: webhook when PUBLIC_URL is set (Fly.io Sprite — lets the VM sleep
  // and wake on Telegram's inbound POST), otherwise polling (local / Railway).
  const ALLOWED_UPDATES = ['message', 'edited_message', 'callback_query', 'my_chat_member'];
  const USE_WEBHOOK = !!process.env.PUBLIC_URL;
  const WEBHOOK_PATH = `/bot/${process.env.WEBHOOK_SECRET || 'hook'}`;
  const bot = new TelegramBot(TOKEN, USE_WEBHOOK
    ? { webHook: false }
    : { polling: { params: { allowed_updates: JSON.stringify(ALLOWED_UPDATES) } } });
  if (USE_WEBHOOK) {
    const url = `${process.env.PUBLIC_URL.replace(/\/$/, '')}${WEBHOOK_PATH}`;
    bot.setWebHook(url, { allowed_updates: ALLOWED_UPDATES })
      .then(() => console.log('Telegram bot started (webhook):', url))
      .catch(e => console.error('setWebHook failed:', e.message));
  } else {
    // Belt-and-braces: make sure no stale webhook is hijacking updates.
    bot.deleteWebHook({ drop_pending_updates: false }).catch(() => {});
    console.log('Telegram bot started (polling)');
  }

  // Multi-bot group: this chat also has the daily-games bot, and some command
  // names overlap (/link, /help, /start). Honor Telegram's "/cmd@username"
  // targeting — ignore any command explicitly addressed to a DIFFERENT bot so we
  // don't double-reply. Wrapping onText once here covers every handler below.
  let botUsername = null;
  bot.getMe().then(me => { botUsername = me.username; }).catch(() => {});
  const _onText = bot.onText.bind(bot);
  bot.onText = (regexp, cb) => _onText(regexp, (msg, match) => {
    const at = /^\/[A-Za-z0-9_]+@(\w+)/.exec((msg && msg.text) || '');
    if (at && botUsername && at[1].toLowerCase() !== botUsername.toLowerCase()) return;
    return cb(msg, match);
  });

  // Capture polling health so a wedged receive-side (e.g. 409 Conflict from two
  // instances polling the same token across a deploy) is diagnosable instead of
  // silent. getUpdates conflicts don't stop the sender, which is why titles/
  // broadcasts still worked while commands went unheard.
  let lastPollingError = null;
  let pollingErrorCount = 0;
  bot.on('polling_error', err => {
    pollingErrorCount++;
    lastPollingError = { at: new Date().toISOString(), code: err.code, message: (err.message || '').slice(0, 300) };
    console.error('polling_error:', err.code, err.message);
  });
  bot.on('error', err => console.error('bot error:', err.message));
  async function botHealth() {
    let webhook = null;
    try { webhook = await bot.getWebHookInfo(); } catch (e) { webhook = { error: e.message }; }
    return {
      isPolling: typeof bot.isPolling === 'function' ? bot.isPolling() : null,
      pollingErrorCount,
      lastPollingError,
      webhook,
    };
  }

  // Expose so index.js can call the SAME effects after web-logged games too.
  // rankUpdater MUST forward prevRatings — without it the rank-up/down diff has no
  // "before" and no promotion/demotion message ever fires.
  const rankUpdater = (playerIds, prevRatings) => updateRankTitles(bot, playerIds, prevRatings);
  const broadcaster = (gameId) => postGameBroadcast(bot, gameId);
  const dethroner = (poolKey, oldId, newId) => announceDethrone(bot, poolKey, oldId, newId);
  const seasonCrowner = (poolKey, oldId, newId) => announceSeasonCrown(bot, poolKey, oldId, newId);
  // Bundle for the bot's own log path so a bot-logged game runs the exact same
  // crown/rank/achievement effects as a website-logged one.
  const gameApi = { recomputePool, recomputeSeasonForDate, captureBefore, applyEffects };

  startCrons(bot);

  // Send a /log-wizard message and remember its id, so the whole back-and-forth
  // can be wiped from the chat once the game is logged (keeps the group tidy).
  function sendStep(chatId, text, opts) {
    return bot.sendMessage(chatId, text, opts).then(m => {
      const s = sess(chatId);
      if (s?.cleanup) s.cleanup.push(m.message_id);
      return m;
    }).catch(err => { console.error('sendStep error:', err.message); });
  }

  function startLog(chatId, triggerMsgId) {
    const players = allPlayers();
    if (players.length < 4) {
      return bot.sendMessage(chatId, 'You need at least 4 registered players. Use /addplayer to add some first.');
    }
    clear(chatId);
    const s = sess(chatId);
    s.step = 'mode';
    s.modes = ['vanilla'];
    s.date = today();
    s.players = players;
    // Collect every message id in this wizard (the /log command, all prompts, all
    // typed replies) so they can be bulk-deleted on a successful log.
    s.cleanup = triggerMsgId ? [triggerMsgId] : [];
    sendStep(chatId, '🎮 *Select game modes:*\n_(tap to toggle, then Done)_', {
      parse_mode: 'Markdown',
      reply_markup: modeKeyboard(s.modes),
    });
  }

  // ── Commands ────────────────────────────────────────────────────────────────
  bot.onText(/\/(start|help)\b/, msg => {
    bot.sendMessage(msg.chat.id,
      '🀄 *Mahjong Ranked Bot*\n\n' +
      '/log — log a game\n' +
      '/season — 📅 pick a season → standings, profile, odds, vs, Season of Fame\n' +
      '/alltime — 🏛️ all-time: the same views, career-wide\n' +
      '/standings — leaderboard (per mode + 💰 Chips Race)\n' +
      '/halloffame — all-time records\n' +
      '/ranks — the rank ladder & what each title means\n' +
      '/achievements — every badge and how to earn it\n' +
      '/profile — pick anyone to see ratings, stats & achievements\n' +
      '/vs — head-to-head rivalry between any two players\n' +
      '/odds — pre-game win probabilities for a 4-player table\n' +
      '/players — list players\n' +
      '/addplayer — add a new player\n' +
      '/link <name> — link your Telegram account to your player profile\n' +
      '/counter — the N-word counter leaderboard 🔤\n' +
      '/cancel — cancel current action',
      { parse_mode: 'Markdown' }
    );
  });

  bot.onText(/\/cancel/, msg => {
    const chatId = msg.chat.id;
    const s = sess(chatId);
    // Grab the wizard's tracked message ids BEFORE clear() discards the session,
    // then wipe the whole cancelled back-and-forth (prompts, typed replies, the
    // /log trigger) plus the /cancel command itself — same cleanup the ❌ Cancel
    // button does. Leaves a single tidy confirmation line.
    const ids = Array.isArray(s.cleanup) ? s.cleanup.slice() : [];
    const hadFlow = ids.length > 0 || !!s.step;
    clear(chatId);
    for (const id of ids) bot.deleteMessage(chatId, id).catch(() => {});
    bot.deleteMessage(chatId, msg.message_id).catch(() => {});
    bot.sendMessage(chatId, hadFlow ? 'Cancelled. ✋' : 'Nothing to cancel.');
  });

  bot.onText(/\/log/, msg => startLog(msg.chat.id, msg.message_id));

  bot.onText(/\/players/, msg => {
    const ps = allPlayers();
    if (!ps.length) return bot.sendMessage(msg.chat.id, 'No players yet. Use /addplayer to add one.');
    bot.sendMessage(msg.chat.id, '*Players:*\n' + ps.map(p => `• ${p.name}`).join('\n'), { parse_mode: 'Markdown' });
  });

  bot.onText(/\/addplayer/, msg => {
    const s = sess(msg.chat.id);
    s.step = 'addplayer_name';
    bot.sendMessage(msg.chat.id, "👤 Enter the new player's name:");
  });

  bot.onText(/\/ranks?\b/, msg => {
    const me = db.prepare('SELECT id FROM players WHERE telegram_user_id = ?').get(msg.from.id);
    const allTime = me ? db.prepare('SELECT MAX(rating) AS r FROM elo_current WHERE player_id = ?').get(me.id)?.r : null;
    const sid = season.currentSeason(db).id;
    const seasonRating = me ? db.prepare('SELECT MAX(rating) AS r FROM season_elo_current WHERE season = ? AND player_id = ?').get(sid, me.id)?.r : null;
    const text = `${buildRanksMessage(allTime ?? null)}\n\n${buildSeasonRanksMessage(seasonRating ?? null)}`;
    bot.sendMessage(msg.chat.id, text, { parse_mode: 'Markdown' });
  });

  bot.onText(/\/achievements?\b/, msg => {
    const me = db.prepare('SELECT id FROM players WHERE telegram_user_id = ?').get(msg.from.id);
    bot.sendMessage(msg.chat.id, buildAchievementsCatalog(me?.id ?? null), { parse_mode: 'Markdown' });
  });

  bot.onText(/\/link(?:\s+(.+))?/, async (msg, match) => {
    const chatId = msg.chat.id;
    const name = match[1]?.trim();
    if (!name) {
      return bot.sendMessage(chatId,
        'Usage: /link <your player name>\nExample: /link Bryan\n\nLinks your Telegram account to your tracker profile so your rank title updates automatically.\n\n👥 Admins: *reply* to someone\'s message with `/link <their name>` to link them (for teammates who won\'t set it up themselves).',
        { parse_mode: 'Markdown' }
      );
    }
    const player = db.prepare('SELECT * FROM players WHERE LOWER(name) = LOWER(?)').get(name);
    if (!player) {
      const names = allPlayers().map(p => p.name).join(', ');
      return bot.sendMessage(chatId, `No player named "${name}".\n\nKnown players: ${names}`);
    }

    // Reply-link: an ADMIN replies to someone's message with "/link <name>" to
    // link THAT person's Telegram account. Otherwise link the sender's own.
    const reply = msg.reply_to_message;
    let targetUserId = msg.from.id;
    let onBehalfName = null;
    if (reply && reply.from && reply.from.id !== msg.from.id) {
      if (!(await isGroupAdmin(msg.from.id))) {
        return bot.sendMessage(chatId, '🔒 Only group admins can link someone else. (Otherwise just `/link <your name>`.)', { parse_mode: 'Markdown' });
      }
      if (reply.from.is_bot) return bot.sendMessage(chatId, "Can't link a bot account.");
      targetUserId = reply.from.id;
      onBehalfName = reply.from.first_name || player.name;
    }

    const whosAccount = onBehalfName ? `*${onBehalfName}*'s account` : 'Your account';
    const existing = db.prepare('SELECT p.name FROM players p WHERE p.telegram_user_id = ? AND p.id != ?').get(targetUserId, player.id);
    if (existing) {
      bot.sendMessage(chatId, `⚠️ ${whosAccount} was previously linked to *${existing.name}* — switching to *${player.name}*.`, { parse_mode: 'Markdown' });
      db.prepare('UPDATE players SET telegram_user_id = NULL WHERE telegram_user_id = ?').run(targetUserId);
    }
    db.prepare('UPDATE players SET telegram_user_id = ? WHERE id = ?').run(targetUserId, player.id);
    const eloRow = db.prepare('SELECT MAX(rating) AS rating FROM elo_current WHERE player_id = ?').get(player.id);
    const rankStr = eloRow?.rating ? ` Current rank: *${crownedTitle(eloRow.rating, isPoolLeader(player.id))}*` : '';
    const subject = onBehalfName ? `*${onBehalfName}*` : 'You';
    const theirYour = onBehalfName ? 'Their' : 'Your';
    bot.sendMessage(chatId, `✅ ${subject} ${onBehalfName ? 'is now linked to' : 'linked to'} *${player.name}*!${rankStr}\n\n${theirYour} admin title will update automatically after each game.`, { parse_mode: 'Markdown' });

    // Promote the TARGET in group so the bot can set their custom title (bot can only set titles for admins it promoted)
    if (GROUP_CHAT_ID) {
      bot.promoteChatMember(GROUP_CHAT_ID, targetUserId, {
        can_manage_chat: true,  // minimum required to actually become admin
        can_change_info: false,
        can_delete_messages: false,
        can_invite_users: false,
        can_restrict_members: false,
        can_pin_messages: false,
        can_manage_topics: false,
        can_manage_video_chats: false,
      }).then(() => rankUpdater([player.id]))
        .catch(err => {
          console.error('promoteChatMember failed:', err.message);
          bot.sendMessage(chatId,
            `⚠️ Couldn't set ${onBehalfName ? `*${onBehalfName}*'s` : 'your'} rank title: ${err.message}\n\nMake sure the bot has "Add Members" admin permission in the group.`,
            { parse_mode: 'Markdown' }
          ).catch(console.error);
        });
    } else {
      rankUpdater([player.id]);
    }
  });

  bot.onText(/\/profile(?:\s+(.+))?/, (msg, match) => {
    const chatId = msg.chat.id;
    const arg = match[1]?.trim();
    // Direct lookup by name still works: /profile Wyman
    if (arg) {
      const player = db.prepare('SELECT * FROM players WHERE LOWER(name) = LOWER(?)').get(arg);
      if (!player) {
        const names = allPlayers().map(p => p.name).join(', ');
        return bot.sendMessage(chatId, `No player named "${arg}".\n\nKnown players: ${names}`);
      }
      return bot.sendMessage(chatId, buildProfile(player.id, player.name), { parse_mode: 'Markdown' });
    }
    // Otherwise show a tap-to-pick list of everyone (so it's obvious you can
    // view anyone, not just yourself).
    const players = allPlayers();
    if (!players.length) return bot.sendMessage(chatId, 'No players yet. Use /addplayer to add one.');
    bot.sendMessage(chatId, '👤 *Whose profile?*', {
      parse_mode: 'Markdown',
      reply_markup: profileKeyboard(players),
    });
  });

  bot.onText(/\/vs(?:\s+(.+))?/, (msg, match) => {
    const chatId = msg.chat.id;
    const oppName = match[1]?.trim();
    // Shortcut: /vs <name> = you (linked) vs them.
    if (oppName) {
      const me = db.prepare('SELECT * FROM players WHERE telegram_user_id = ?').get(msg.from.id);
      if (!me) {
        return bot.sendMessage(chatId, 'Link your account first with /link <your name>, or just use /vs and pick both players.', { parse_mode: 'Markdown' });
      }
      const opp = db.prepare('SELECT * FROM players WHERE LOWER(name) = LOWER(?)').get(oppName);
      if (!opp) {
        const names = allPlayers().map(p => p.name).join(', ');
        return bot.sendMessage(chatId, `No player named "${oppName}".\n\nKnown players: ${names}`);
      }
      if (opp.id === me.id) return bot.sendMessage(chatId, "You can't have a rivalry with yourself. 🀄");
      return bot.sendMessage(chatId, buildRivalry(me.id, me.name, opp.id, opp.name), { parse_mode: 'Markdown' });
    }
    // Otherwise pick both sides from a list.
    const players = allPlayers();
    if (players.length < 2) return bot.sendMessage(chatId, 'Need at least 2 players.');
    bot.sendMessage(chatId, '⚔️ *Rivalry — pick the first player:*', {
      parse_mode: 'Markdown',
      reply_markup: vsKeyboard(players, 'vsa'),
    });
  });

  bot.onText(/\/odds/, msg => {
    const chatId = msg.chat.id;
    const players = allPlayers();
    if (players.length < 4) return bot.sendMessage(chatId, 'Need at least 4 players.');
    const pools = db.prepare(
      'SELECT pool_key, COUNT(*) as n FROM games GROUP BY pool_key ORDER BY n DESC'
    ).all().map(p => ({ pool_key: p.pool_key, label: elo.poolLabel(p.pool_key) }));
    if (!pools.length) return bot.sendMessage(chatId, 'No games logged yet — no ratings to base odds on.');
    const s = sess(chatId);
    s.step = 'odds_pool';
    bot.sendMessage(chatId, '🎲 *Pre-game odds — which mode?*', {
      parse_mode: 'Markdown',
      reply_markup: oddsPoolKeyboard(pools),
    });
  });

  bot.onText(/\/halloffame|\/hof\b/, msg => {
    bot.sendMessage(msg.chat.id, buildHallOfFame(), { parse_mode: 'Markdown' });
  });

  bot.onText(/\/counter\b|\/nwc\b/, msg => {
    bot.sendMessage(msg.chat.id, buildCounterBoard(db), { parse_mode: 'Markdown' });
  });

  // The two branches. /alltime reuses the existing flows; /season is scoped to the
  // current month's ladder.
  bot.onText(/\/alltime\b/, msg => {
    bot.sendMessage(msg.chat.id, '🏛️ *All-Time* — pick a view:', { parse_mode: 'Markdown', reply_markup: branchMenu('all') });
  });
  bot.onText(/\/season\b/, msg => {
    const seasons = season.listSeasons(db);
    if (!seasons.length) return bot.sendMessage(msg.chat.id, 'No seasons yet — log a game first.');
    bot.sendMessage(msg.chat.id, '📅 *Seasons* — which one?', { parse_mode: 'Markdown', reply_markup: seasonListKeyboard(seasons) });
  });

  bot.onText(/\/standings/, msg => {
    bot.sendMessage(msg.chat.id, '🏆 *Standings* — all-time or this season?', {
      parse_mode: 'Markdown',
      reply_markup: { inline_keyboard: [[
        { text: '🏛️ All-Time', callback_data: 'stdscope:all' },
        { text: '📅 Season', callback_data: 'stdscope:season' },
      ]] },
    });
  });

  // Admin-only: force the season-end ceremony to (re-)post. Useful if a boundary
  // tick was missed or a send failed. Replies with the real error on failure so
  // the cause (bad topic id, Markdown parse, permissions) is visible in-chat.
  async function isGroupAdmin(userId) {
    if (!GROUP_CHAT_ID) return false;
    try {
      const m = await bot.getChatMember(GROUP_CHAT_ID, userId);
      return m && (m.status === 'creator' || m.status === 'administrator');
    } catch { return false; }
  }
  bot.onText(/\/announceseason\b/, async msg => {
    if (!(await isGroupAdmin(msg.from.id))) return bot.sendMessage(msg.chat.id, '🔒 Admins only.');
    const res = await finalizeEndedSeasons(bot, { force: true });
    if (res.announced) return; // the ceremony itself posted to the group
    if (res.note) return bot.sendMessage(msg.chat.id, `ℹ️ ${res.note}`);
    const errs = (res.results || []).filter(r => !r.sent).map(r => r.error).join('; ');
    bot.sendMessage(msg.chat.id, `⚠️ Couldn't post the ceremony: ${errs || res.error || 'unknown error'}`);
  });

  // Admin-only: re-apply every linked player's correct admin tag (crown + current
  // season fish rank), promoting first so the bot owns the admin it's titling.
  // Reports per-player failures with the REAL Telegram error — so a stuck tag
  // (e.g. "promoted by the bot but still can't be titled") stops being a silent
  // mystery.
  bot.onText(/\/fixtags\b/, async msg => {
    if (!(await isGroupAdmin(msg.from.id))) return bot.sendMessage(msg.chat.id, '🔒 Admins only.');
    bot.sendMessage(msg.chat.id, '🏷️ Refreshing tags… (throttled, ~1s each)').catch(() => {});
    const res = await fixAllTags(bot);
    const lines = [`🏷️ Tag refresh — ${res.set} set, ${res.failed.length} failed${res.skipped?.length ? `, ${res.skipped.length} skipped` : ''}.`];
    if (res.skipped?.length) lines.push(`_(owner tag can't be set by a bot: ${res.skipped.join(', ')})_`);
    if (res.failed.length) lines.push('', ...res.failed.map(f => `⚠️ ${f.name}: ${f.error}`));
    bot.sendMessage(msg.chat.id, lines.join('\n'), { parse_mode: 'Markdown' });
  });

  // Celebrate a legendary Thirteen Orphans. Open to anyone (it's a group cheer);
  // posts to the group regardless of which chat the command came from.
  bot.onText(/\/13yao\b(?:\s+(.+))?/, (msg, match) => {
    const name = match[1]?.trim();
    if (!name) {
      return bot.sendMessage(msg.chat.id, 'Usage: `/13yao <player name>` (or `/13yao jerry, jon koa` for several) — announce a legendary 十三幺 (Thirteen Orphans).', { parse_mode: 'Markdown' });
    }
    const res = announce13yao(bot, name);
    if (!res.ok) {
      const names = allPlayers().map(p => p.name).join(', ');
      return bot.sendMessage(msg.chat.id, `${res.error}.\n\nKnown players: ${names}`);
    }
    if (String(msg.chat.id) !== String(GROUP_CHAT_ID)) {
      bot.sendMessage(msg.chat.id, `📣 Announced *${res.name}*'s Thirteen Orphans to the group.`, { parse_mode: 'Markdown' });
    }
  });

  function showStandings(chatId, poolKey) {
    const rows = db.prepare(`
      SELECT p.name, ec.rating
      FROM elo_current ec JOIN players p ON p.id = ec.player_id
      WHERE ec.pool_key = ? ORDER BY ec.rating DESC
    `).all(poolKey);

    if (!rows.length) return bot.sendMessage(chatId, 'No ratings in this pool yet.');

    const lines = [`🏆 *${elo.poolLabel(poolKey)}*\n`];
    rows.forEach((r, i) => {
      const rating = Math.round(r.rating);
      lines.push(`${i + 1}. ${r.name} — *${rating}*`);
      lines.push(`   ${getRank(rating)}`);
    });

    bot.sendMessage(chatId, lines.join('\n'), { parse_mode: 'Markdown' });
  }

  // ── Callback queries ─────────────────────────────────────────────────────────
  bot.on('callback_query', async query => {
    const chatId = query.message.chat.id;
    const msgId  = query.message.message_id;
    const data   = query.data;
    const s      = sess(chatId);

    bot.answerCallbackQuery(query.id);

    // ── /alltime and /season branch menus ─────────────────────────────────────
    const livePools = () => db.prepare(
      `SELECT pool_key, COUNT(*) n FROM games WHERE pool_key NOT IN (SELECT pool_key FROM archived_pools)
       GROUP BY pool_key ORDER BY n DESC`
    ).all().map(p => ({ pool_key: p.pool_key, label: elo.poolLabel(p.pool_key) }));

    // /standings toggle → pick a scope, then the pool picker for it.
    if (data === 'stdscope:all' || data === 'all:standings') {
      s.step = 'standings_pool';
      return bot.editMessageText('🏆 *All-Time Standings* — pick a mode, or 💰 the Chips Race:', {
        chat_id: chatId, message_id: msgId, parse_mode: 'Markdown', reply_markup: poolsKeyboard(livePools()),
      });
    }
    if (data === 'stdscope:season') {
      const cur = season.currentSeason(db);
      return bot.editMessageText(`📅 *${cur.label} — Standings* — pick a mode, or 💰 the Chips Race:`, {
        chat_id: chatId, message_id: msgId, parse_mode: 'Markdown', reply_markup: seasonPoolsKeyboard(db, cur.id),
      });
    }
    if (data === 'all:profile') {
      return bot.editMessageText('👤 *Whose profile?*', {
        chat_id: chatId, message_id: msgId, parse_mode: 'Markdown', reply_markup: profileKeyboard(allPlayers()),
      });
    }
    if (data === 'all:vs') {
      s.scope = 'all';
      return bot.editMessageText('⚔️ *Rivalry — pick the first player:*', {
        chat_id: chatId, message_id: msgId, parse_mode: 'Markdown', reply_markup: vsKeyboard(allPlayers(), 'vsa'),
      });
    }
    if (data === 'all:odds') {
      s.scope = 'all'; s.step = 'odds_pool';
      return bot.editMessageText('🎲 *Pre-game odds — which mode?*', {
        chat_id: chatId, message_id: msgId, parse_mode: 'Markdown', reply_markup: oddsPoolKeyboard(livePools()),
      });
    }
    if (data === 'all:fame') {
      bot.deleteMessage(chatId, msgId).catch(() => {});
      return bot.sendMessage(chatId, buildHallOfFame(), { parse_mode: 'Markdown' });
    }

    // Season branch — everything scoped to the current season.
    // Season chosen from the picker → remember it, then show the branch menu.
    if (data.startsWith('seasonpick:')) {
      s.viewSeason = data.slice(11);
      const label = season.seasonLabel(s.viewSeason, season.cutover(db));
      return bot.editMessageText(`📅 *${label}* — pick a view:`, {
        chat_id: chatId, message_id: msgId, parse_mode: 'Markdown', reply_markup: branchMenu('season'),
      });
    }
    if (data.startsWith('sea:')) {
      const sid = s.viewSeason || season.currentSeason(db).id;
      const label = season.seasonLabel(sid, season.cutover(db));
      const feat = data.slice(4);
      if (feat === 'standings') {
        return bot.editMessageText(`📅 *${label} — Standings* — pick a mode:`, {
          chat_id: chatId, message_id: msgId, parse_mode: 'Markdown', reply_markup: seasonPoolsKeyboard(db, sid),
        });
      }
      if (feat === 'profile') {
        return bot.editMessageText(`📅 *${label} — Whose profile?*`, {
          chat_id: chatId, message_id: msgId, parse_mode: 'Markdown', reply_markup: profileKeyboard(allPlayers(), 'seaprof'),
        });
      }
      if (feat === 'vs') {
        s.scope = 'season'; s.seasonId = sid;
        return bot.editMessageText(`📅 *${label} — Rivalry — pick the first player:*`, {
          chat_id: chatId, message_id: msgId, parse_mode: 'Markdown', reply_markup: vsKeyboard(allPlayers(), 'vsa'),
        });
      }
      if (feat === 'odds') {
        s.scope = 'season'; s.seasonId = sid; s.step = 'odds_pool';
        const pools = season.seasonPools(db, sid).map(pk => ({ pool_key: pk, label: elo.poolLabel(pk) }));
        if (!pools.length) { bot.deleteMessage(chatId, msgId).catch(() => {}); return bot.sendMessage(chatId, 'No games this season yet.'); }
        return bot.editMessageText(`📅 *${label} — Odds — which mode?*`, {
          chat_id: chatId, message_id: msgId, parse_mode: 'Markdown', reply_markup: oddsPoolKeyboard(pools),
        });
      }
      if (feat === 'fame') {
        bot.deleteMessage(chatId, msgId).catch(() => {});
        return bot.sendMessage(chatId, buildSeasonFame(sid), { parse_mode: 'Markdown' });
      }
    }
    if (data.startsWith('seastand:')) {
      const sid = s.viewSeason || season.currentSeason(db).id;
      bot.deleteMessage(chatId, msgId).catch(() => {});
      return bot.sendMessage(chatId, buildSeasonStandings(data.slice(9), sid), { parse_mode: 'Markdown' });
    }
    if (data.startsWith('seaprof:')) {
      const sid = s.viewSeason || season.currentSeason(db).id;
      const pid = Number(data.slice(8));
      const player = db.prepare('SELECT * FROM players WHERE id = ?').get(pid);
      bot.deleteMessage(chatId, msgId).catch(() => {});
      if (player) bot.sendMessage(chatId, buildSeasonProfile(player.id, player.name, sid), { parse_mode: 'Markdown' });
      return;
    }

    // Pool selection for standings
    if (data.startsWith('standings:')) {
      const poolKey = data.slice(10);
      clear(chatId);
      bot.deleteMessage(chatId, msgId).catch(() => {});
      return showStandings(chatId, poolKey);
    }

    // Chips race — the net-chips money leaderboard (all modes combined).
    if (data === 'chipsrace') {
      clear(chatId);
      bot.deleteMessage(chatId, msgId).catch(() => {});
      return bot.sendMessage(chatId, buildChipsRace() || 'No games logged yet.', { parse_mode: 'Markdown' });
    }

    // Season chips race — net chips scoped to one season (all modes combined).
    if (data.startsWith('seaschips:')) {
      clear(chatId);
      bot.deleteMessage(chatId, msgId).catch(() => {});
      return bot.sendMessage(chatId, buildSeasonChipsRace(data.slice(10)) || 'No games this season yet.', { parse_mode: 'Markdown' });
    }

    // Player selection for /profile
    if (data.startsWith('profile:')) {
      const pid = Number(data.slice(8));
      const player = db.prepare('SELECT * FROM players WHERE id = ?').get(pid);
      bot.deleteMessage(chatId, msgId).catch(() => {});
      if (player) bot.sendMessage(chatId, buildProfile(player.id, player.name), { parse_mode: 'Markdown' });
      return;
    }

    // /vs — first player picked, now choose the opponent.
    if (data.startsWith('vsa:')) {
      const firstId = Number(data.slice(4));
      const first = db.prepare('SELECT name FROM players WHERE id = ?').get(firstId);
      if (!first) return;
      return bot.editMessageText(`⚔️ *${first.name}* vs… pick the opponent:`, {
        chat_id: chatId, message_id: msgId, parse_mode: 'Markdown',
        reply_markup: vsKeyboard(allPlayers(), 'vsb', firstId),
      });
    }

    // /vs — both players picked, show the rivalry.
    if (data.startsWith('vsb:')) {
      const [, aId, bId] = data.split(':').map(Number);
      const a = db.prepare('SELECT id, name FROM players WHERE id = ?').get(aId);
      const b = db.prepare('SELECT id, name FROM players WHERE id = ?').get(bId);
      const sid = s.scope === 'season' ? s.seasonId : null;
      s.scope = null; s.seasonId = null;
      bot.deleteMessage(chatId, msgId).catch(() => {});
      if (a && b) bot.sendMessage(chatId, buildRivalry(a.id, a.name, b.id, b.name, sid), { parse_mode: 'Markdown' });
      return;
    }

    // /odds — pool chosen, now pick the 4 players.
    if (data.startsWith('oddspool:') && s.step === 'odds_pool') {
      s.oddsPool = data.slice(9);
      s.oddsPlayers = [];
      s.step = 'odds_pick';
      return bot.editMessageText('🎲 *Pick player 1 of 4:*', {
        chat_id: chatId, message_id: msgId, parse_mode: 'Markdown',
        reply_markup: oddsPlayerKeyboard(allPlayers(), []),
      });
    }

    // /odds — picking the 4 players one at a time.
    if (data.startsWith('oddspick:') && s.step === 'odds_pick') {
      const pid = Number(data.slice(9));
      if (!s.oddsPlayers.includes(pid)) s.oddsPlayers.push(pid);
      if (s.oddsPlayers.length < 4) {
        return bot.editMessageText(`🎲 *Pick player ${s.oddsPlayers.length + 1} of 4:*`, {
          chat_id: chatId, message_id: msgId, parse_mode: 'Markdown',
          reply_markup: oddsPlayerKeyboard(allPlayers(), s.oddsPlayers),
        });
      }
      const poolKey = s.oddsPool;
      const picks = s.oddsPlayers.slice(0, 4);
      const sid = s.scope === 'season' ? s.seasonId : null;
      clear(chatId);
      bot.deleteMessage(chatId, msgId).catch(() => {});
      return bot.sendMessage(chatId, buildOdds(poolKey, picks, sid), { parse_mode: 'Markdown' });
    }

    // Mode toggle
    if (data.startsWith('mode:') && s.step === 'mode') {
      const val = data.slice(5);
      if (val === 'done') {
        if (!s.modes.length) return bot.answerCallbackQuery(query.id, { text: 'Pick at least one mode.' });
        const dt = defaultTai(s.modes);
        s.minTai = dt ? dt[0] : null;
        s.maxTai = dt ? dt[1] : null;
        s.baseChips = DEFAULT_BASE_CHIPS;
        s.step = 'setup';
        return bot.editMessageText(setupText(s), {
          chat_id: chatId, message_id: msgId, parse_mode: 'Markdown', reply_markup: setupKeyboard(s),
        });
      }
      s.modes = s.modes.includes(val) ? s.modes.filter(m => m !== val) : [...s.modes, val];
      return bot.editMessageReplyMarkup(modeKeyboard(s.modes), { chat_id: chatId, message_id: msgId });
    }

    // Game setup — accept defaults, or change tai / base chips.
    if (s.step === 'setup' && data === 'setup:go') {
      s.step = 'winds';
      return bot.editMessageText('💨 *How many winds?*', {
        chat_id: chatId, message_id: msgId, parse_mode: 'Markdown', reply_markup: windsKeyboard(),
      });
    }
    if (s.step === 'setup' && data === 'setup:tai') {
      s.step = 'min_tai';
      return bot.editMessageText('Enter *min tai*:\n\n`0` = no minimum (players can zimo any tai)', {
        chat_id: chatId, message_id: msgId, parse_mode: 'Markdown',
      });
    }
    if (s.step === 'setup' && data === 'setup:base') {
      s.step = 'setup_base';
      return bot.editMessageText('💰 Enter *starting chips* per player (e.g. `500`):', {
        chat_id: chatId, message_id: msgId, parse_mode: 'Markdown',
      });
    }

    // Winds
    if (data.startsWith('winds:') && s.step === 'winds') {
      const val = data.slice(6);
      if (val === 'other') {
        s.step = 'winds_custom';
        return bot.editMessageText('💨 Enter number of winds (e.g. 6 or 8):', {
          chat_id: chatId, message_id: msgId,
        });
      }
      s.rounds = parseInt(val);
      s.seats = [];
      s.step = 'seat_0';
      return bot.editMessageText(`👤 *Select ${SEATS[0].label} player:*`, {
        chat_id: chatId, message_id: msgId, parse_mode: 'Markdown',
        reply_markup: playerKeyboard(s.players, []),
      });
    }

    // Add player during seat selection
    if (data === 'addplayer' && s.step?.startsWith('seat_')) {
      s.addingForStep = s.step;
      s.step = 'addplayer_inline';
      return bot.editMessageText("👤 Enter the new player's name:", {
        chat_id: chatId, message_id: msgId,
      });
    }

    // Player selection for seats
    if (data.startsWith('player:') && s.step?.startsWith('seat_')) {
      const parts = data.split(':');
      const pid = parseInt(parts[1]);
      const pname = parts.slice(2).join(':');
      const seatIdx = parseInt(s.step.slice(5));
      s.seats.push({ seat: SEATS[seatIdx].value, player_id: pid, name: pname, chips: 0 });

      const nextIdx = seatIdx + 1;
      if (nextIdx < 4) {
        s.step = `seat_${nextIdx}`;
        const taken = s.seats.map(x => x.player_id);
        return bot.editMessageText(`👤 *Select ${SEATS[nextIdx].label} player:*`, {
          chat_id: chatId, message_id: msgId, parse_mode: 'Markdown',
          reply_markup: playerKeyboard(s.players, taken),
        });
      }
      s.chipIdx = 0;
      s.step = 'chips_0';
      return bot.editMessageText(
        `💰 Final chips for *${s.seats[0].name}* (${SEATS[0].label})?\n\nStarted with ${s.baseChips}. Enter how many they ended with.`,
        { chat_id: chatId, message_id: msgId, parse_mode: 'Markdown' }
      );
    }

    // Confirm
    if (data === 'confirm' && s.step === 'confirm') {
      try {
        // insertGame now runs the full shared effects (crown, rank up/down,
        // achievements, broadcast) via applyEffects — same as a website log.
        insertGame(s, gameApi);
        // Wipe the whole wizard back-and-forth, leaving just one tidy line here.
        const ids = (s.cleanup || []).filter(id => id !== msgId);
        clear(chatId);
        bot.editMessageText('✅ Game logged!', { chat_id: chatId, message_id: msgId }).catch(() => {});
        for (const id of ids) bot.deleteMessage(chatId, id).catch(() => {});
      } catch (err) {
        bot.editMessageText(`❌ Error: ${err.message}`, { chat_id: chatId, message_id: msgId }).catch(() => {});
        clear(chatId);
      }
      return;
    }

    if (data === 'notes:skip' && s.step === 'notes') {
      s.notes = null;
      s.step = 'confirm';
      return bot.editMessageText(summaryText(s) + '\n\nLog this game?', {
        chat_id: chatId, message_id: msgId, parse_mode: 'Markdown',
        reply_markup: { inline_keyboard: [
          [{ text: '✅ Confirm', callback_data: 'confirm' }, { text: '❌ Cancel', callback_data: 'cancel_log' }],
        ]},
      });
    }

    if (data === 'cancel_log') {
      const ids = (s.cleanup || []).filter(id => id !== msgId);
      clear(chatId);
      bot.editMessageText('Cancelled.', { chat_id: chatId, message_id: msgId }).catch(() => {});
      for (const id of ids) bot.deleteMessage(chatId, id).catch(() => {});
      return;
    }
  });

  // ── Text messages ─────────────────────────────────────────────────────────────
  // N-word counter — scan EVERY message and EDIT (requires privacy mode OFF in
  // BotFather so the bot receives non-command group messages). Editing a slur in
  // after the fact still gets caught.
  bot.on('edited_message', msg => countNword(db, bot, msg));

  bot.on('message', msg => {
    // Runs before the group session gate below so it works during normal chatter,
    // not just mid-/log. Also scans photo/GIF captions, not just plain text.
    countNword(db, bot, msg);

    if (!msg.text || msg.text.startsWith('/')) return;
    const chatId = msg.chat.id;
    const s      = sess(chatId);
    const text   = msg.text.trim();

    // In group chats, only respond if there's an active session for this chat
    if (msg.chat.type !== 'private' && !s.step) return;

    // During a /log wizard, remember the user's typed reply so it can be cleaned
    // up with the rest of the back-and-forth once the game is logged.
    if (Array.isArray(s.cleanup)) s.cleanup.push(msg.message_id);

    // Add player (standalone command flow)
    if (s.step === 'addplayer_name') {
      if (!text) return bot.sendMessage(chatId, "Name can't be empty.");
      const existing = db.prepare('SELECT id FROM players WHERE LOWER(name) = LOWER(?)').get(text);
      if (existing) return bot.sendMessage(chatId, `❌ A player named "${text}" already exists.`);
      try {
        const result = db.prepare("INSERT INTO players (name, color) VALUES (?, '#6b7280')").run(text);
        const player = db.prepare('SELECT * FROM players WHERE id = ?').get(result.lastInsertRowid);
        clear(chatId);
        bot.sendMessage(chatId, `✅ Player *${player.name}* added! Use /log to log a game.`, { parse_mode: 'Markdown' });
      } catch (err) {
        bot.sendMessage(chatId, `❌ ${err.message}`);
      }
      return;
    }

    // Add player inline during /log flow
    if (s.step === 'addplayer_inline') {
      if (!text) return bot.sendMessage(chatId, "Name can't be empty.");
      const existing = db.prepare('SELECT id FROM players WHERE LOWER(name) = LOWER(?)').get(text);
      if (existing) return bot.sendMessage(chatId, `❌ A player named "${text}" already exists.`);
      try {
        const result = db.prepare("INSERT INTO players (name, color) VALUES (?, '#6b7280')").run(text);
        const player = db.prepare('SELECT * FROM players WHERE id = ?').get(result.lastInsertRowid);
        s.players = allPlayers();
        s.step = s.addingForStep;
        const seatIdx = parseInt(s.step.slice(5));
        const taken = s.seats.map(x => x.player_id);
        bot.sendMessage(chatId, `✅ *${player.name}* added!\n\n👤 *Select ${SEATS[seatIdx].label} player:*`, {
          parse_mode: 'Markdown',
          reply_markup: playerKeyboard(s.players, taken),
        });
      } catch (err) {
        bot.sendMessage(chatId, `❌ ${err.message}`);
      }
      return;
    }

    // Min tai
    if (s.step === 'min_tai') {
      const n = parseInt(text);
      if (isNaN(n) || n < 0) return sendStep(chatId, 'Enter a valid number (0 or more).');
      s.minTai = n;
      s.step = 'max_tai';
      return sendStep(chatId, 'Enter *max tai* (e.g. 5):', { parse_mode: 'Markdown' });
    }

    // Max tai → back to the setup screen (base chips still editable there).
    if (s.step === 'max_tai') {
      const n = parseInt(text);
      if (isNaN(n) || n < 1) return sendStep(chatId, 'Enter a valid number (1 or more).');
      if (n < s.minTai) return sendStep(chatId, `Max tai must be ≥ min tai (${s.minTai}).`);
      s.maxTai = n;
      s.step = 'setup';
      return sendStep(chatId, setupText(s), { parse_mode: 'Markdown', reply_markup: setupKeyboard(s) });
    }

    // Custom winds
    if (s.step === 'winds_custom') {
      const n = parseInt(text);
      if (isNaN(n) || n < 1) return sendStep(chatId, 'Enter a valid number (e.g. 6).');
      s.rounds = n;
      s.seats = [];
      s.step = 'seat_0';
      return sendStep(chatId, `👤 *Select ${SEATS[0].label} player:*`, {
        parse_mode: 'Markdown',
        reply_markup: playerKeyboard(s.players, []),
      });
    }

    // Change base chips (from the setup screen) → back to the setup screen.
    if (s.step === 'setup_base') {
      const n = parseInt(text);
      if (isNaN(n) || n <= 0) return sendStep(chatId, 'Enter a valid number (e.g. 500).');
      s.baseChips = n;
      s.step = 'setup';
      return sendStep(chatId, setupText(s), { parse_mode: 'Markdown', reply_markup: setupKeyboard(s) });
    }

    // Chips entry (final counts → stored as net)
    if (s.step?.startsWith('chips_')) {
      const finalCount = parseInt(text);
      if (isNaN(finalCount)) return sendStep(chatId, 'Enter a valid chip count (e.g. 450, 0, or -200 if they lost their whole pot and went into debt).');
      const idx = s.chipIdx;
      s.seats[idx].chips = finalCount - s.baseChips;
      s.chipIdx++;

      if (s.chipIdx < 3) {
        s.step = `chips_${s.chipIdx}`;
        return sendStep(chatId,
          `💰 Final chips for *${s.seats[s.chipIdx].name}* (${SEATS[s.chipIdx].label})?\n\nStarted with ${s.baseChips}.`,
          { parse_mode: 'Markdown' }
        );
      }
      const netSum = s.seats.slice(0, 3).reduce((a, b) => a + b.chips, 0);
      s.seats[3].chips = -netSum;
      const finalFour = s.seats[3].chips + s.baseChips;
      s.step = 'notes';
      return sendStep(chatId,
        `_${s.seats[3].name} (${SEATS[3].label}) auto-calculated: ${finalFour} chips (net ${s.seats[3].chips >= 0 ? '+' : ''}${s.seats[3].chips})_\n\n📝 Any notes for this session? (type a note or tap Skip)`,
        {
          parse_mode: 'Markdown',
          reply_markup: { inline_keyboard: [[{ text: 'Skip →', callback_data: 'notes:skip' }]] },
        }
      );
    }

    // Notes
    if (s.step === 'notes') {
      s.notes = text;
      s.step = 'confirm';
      return sendStep(chatId, summaryText(s) + '\n\nLog this game?', {
        parse_mode: 'Markdown',
        reply_markup: { inline_keyboard: [
          [{ text: '✅ Confirm', callback_data: 'confirm' }, { text: '❌ Cancel', callback_data: 'cancel_log' }],
        ]},
      });
    }

    if (!s.step) {
      bot.sendMessage(chatId, 'Use /log to log a game, /standings for rankings, or /help for all commands.');
    }
  });

  return {
    processUpdate: (update) => bot.processUpdate(update),
    webhookPath: USE_WEBHOOK ? WEBHOOK_PATH : null,
    updateRankTitles: rankUpdater,
    postGameBroadcast: broadcaster,
    deleteGameBroadcast: (gameId) => deleteGameBroadcast(bot, gameId),
    announceDethrone: dethroner,
    announceSeasonCrown: seasonCrowner,
    announce13yao: (name) => announce13yao(bot, name),
    announceMilestones: (seatedIds, unlocks) => announceMilestones(bot, seatedIds, unlocks),
    fixTags: () => fixAllTags(bot),
    finalizeSeasons: (opts) => finalizeEndedSeasons(bot, opts),
    health: () => botHealth(),
  };
};

// ── Exposed for unit tests (bot.test.js). Requiring this module has no side
// effects beyond opening the DB — the Telegram bot is only constructed inside
// startBot() — so these are safe to import and call directly. ─────────────────
module.exports.getStreak = getStreak;
module.exports.streakLine = streakLine;
module.exports.getRank = getRank;
module.exports.crownedTitle = crownedTitle;
module.exports.crownTag = crownTag;
module.exports.updateRankTitles = updateRankTitles;
module.exports.postGameBroadcast = postGameBroadcast;
module.exports.buildProfile = buildProfile;
module.exports.buildChipsRace = buildChipsRace;
module.exports.buildHallOfFame = buildHallOfFame;
module.exports.awardLines = awardLines;
module.exports.buildSeasonReport = buildSeasonReport;
module.exports.crownStatus = crownStatus;
