// Pure helpers for turning Deadlock API rows into numbers and text. Nothing
// here touches the network or the database, so it is what the tests cover.

export const DEADLOCK_COLOR = 0xc8a46e; // brass
export const WIN_COLOR = 0x3ba55d;
export const LOSS_COLOR = 0xed4245;

const GAME_MODE_STREET_BRAWL = 4;
const MATCH_MODES = { 1: 'Unranked', 2: 'Private lobby', 3: 'Bots', 4: 'Ranked' };

/** Did this match-history entry end in a win for the player? */
export function isWin(entry) {
  return entry.match_result === entry.player_team;
}

export function isStreetBrawl(entry) {
  return entry.game_mode === GAME_MODE_STREET_BRAWL;
}

export function modeLabel(gameMode, matchMode) {
  if (gameMode === GAME_MODE_STREET_BRAWL) return 'Street Brawl';
  return MATCH_MODES[matchMode] || 'Match';
}

/** 34120 → "34.1k", 980 → "980". */
export function souls(n) {
  if (n >= 1000) return `${(n / 1000).toFixed(1).replace(/\.0$/, '')}k`;
  return String(n);
}

/** 1845 → "30:45". */
export function clock(seconds) {
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

/** (K + A) / max(D, 1), to two places. */
export function kdaRatio(k, d, a) {
  return ((k + a) / Math.max(d, 1)).toFixed(2);
}

/** Badge 0 = unranked; otherwise tier = badge / 10, subrank = badge % 10. */
export function rankName(badge, tiers = []) {
  if (!badge) return null;
  const tier = Math.floor(badge / 10);
  const sub = badge % 10;
  const name = tiers.find((t) => t.tier === tier)?.name || `Tier ${tier}`;
  return sub ? `${name} ${sub}` : name;
}

/** Match-history entries that started at or after `sinceSec` (unix seconds). */
export function entriesSince(entries, sinceSec) {
  return entries.filter((e) => e.start_time >= sinceSec);
}

/**
 * Totals for a set of match-history entries: record, per-game averages, time
 * played, and heroes by games played.
 */
export function summarize(entries) {
  const s = {
    games: entries.length,
    wins: 0,
    kills: 0,
    deaths: 0,
    assists: 0,
    netWorth: 0,
    seconds: 0,
    brawl: 0,
    heroes: [],
    best: null,
  };
  const byHero = new Map();
  for (const e of entries) {
    const won = isWin(e);
    if (won) s.wins++;
    if (isStreetBrawl(e)) s.brawl++;
    s.kills += e.player_kills;
    s.deaths += e.player_deaths;
    s.assists += e.player_assists;
    s.netWorth += e.net_worth;
    s.seconds += e.match_duration_s;
    const h = byHero.get(e.hero_id) || { heroId: e.hero_id, games: 0, wins: 0 };
    h.games++;
    if (won) h.wins++;
    byHero.set(e.hero_id, h);
    // "Best game" = most kills + assists, preferring standard matches (Street
    // Brawl numbers run hot); Brawl only when there is nothing else.
    const score = (x) => x.player_kills + x.player_assists;
    const slot = isStreetBrawl(e) ? 'bestBrawl' : 'best';
    if (!s[slot] || score(e) > score(s[slot])) s[slot] = e;
  }
  s.best = s.best || s.bestBrawl || null;
  delete s.bestBrawl;
  s.losses = s.games - s.wins;
  s.heroes = [...byHero.values()].sort((a, b) => b.games - a.games || b.wins - a.wins);
  return s;
}

export function winRate(wins, games) {
  return games ? `${Math.round((wins / games) * 100)}%` : '–';
}

/**
 * Collapse board rows (one per tracked player per match) into matches, each
 * with its players, oldest first. A match where tracked players were on
 * opposite teams gets result "split".
 */
export function groupMatches(rows) {
  const byMatch = new Map();
  for (const r of rows) {
    let m = byMatch.get(r.match_id);
    if (!m) {
      m = {
        matchId: r.match_id,
        startTime: r.start_time,
        durationS: r.duration_s,
        gameMode: r.game_mode,
        matchMode: r.match_mode,
        players: [],
      };
      byMatch.set(r.match_id, m);
    }
    m.players.push(r);
  }
  const matches = [...byMatch.values()].sort((a, b) => a.startTime - b.startTime);
  for (const m of matches) {
    const wins = m.players.filter((p) => p.won).length;
    m.result = wins === m.players.length ? 'win' : wins === 0 ? 'loss' : 'split';
  }
  return matches;
}

const RESULT_ICON = { win: '✅', loss: '❌', split: '⚔️' };
const RESULT_WORD = { win: 'Win', loss: 'Loss', split: 'Both sides' };
const MAX_BOARD_MATCHES = 8;

/**
 * Embed data for a live board.
 *   inGame:  [{ name, startedAt (ms) }]
 *   matches: groupMatches() output
 *   heroName(id) → string, playerName(row) → string
 */
export function boardEmbed({ inGame, matches, heroName, playerName, openedAt, closed }) {
  const lines = [];
  if (inGame.length) {
    lines.push('**In game now**');
    for (const p of inGame) {
      lines.push(`🟢 ${p.name} · since <t:${Math.floor(p.startedAt / 1000)}:t>`);
    }
  } else if (!closed) {
    lines.push('_Nobody in game right now. Results can take a few minutes to land._');
  }

  if (matches.length) {
    if (lines.length) lines.push('');
    lines.push('**Matches**');
    const shown = matches.slice(-MAX_BOARD_MATCHES).reverse();
    for (const m of shown) {
      lines.push(
        `${RESULT_ICON[m.result]} **${RESULT_WORD[m.result]}** · ${modeLabel(m.gameMode, m.matchMode)}` +
          ` · ${clock(m.durationS)} · <t:${m.startTime}:t>`
      );
      for (const p of m.players) {
        const side = m.result === 'split' ? (p.won ? ' (won)' : ' (lost)') : '';
        lines.push(
          `└ ${playerName(p)}: **${heroName(p.hero_id)}** ${p.kills}/${p.deaths}/${p.assists}` +
            ` · ${souls(p.net_worth)} souls${side}`
        );
      }
    }
    if (matches.length > shown.length) {
      lines.push(`_…and ${matches.length - shown.length} earlier._`);
    }
  } else if (closed) {
    lines.push('_No tracked matches this session._');
  }

  // Record counts player-results, so a 3-stack win is one win, not three.
  const wins = matches.filter((m) => m.result === 'win').length;
  const losses = matches.filter((m) => m.result === 'loss').length;
  const color = closed
    ? DEADLOCK_COLOR
    : wins > losses
      ? WIN_COLOR
      : losses > wins
        ? LOSS_COLOR
        : DEADLOCK_COLOR;

  return {
    title: closed ? '🔫 Deadlock session: closed' : '🔫 Deadlock: live',
    description: lines.join('\n').slice(0, 4000),
    color,
    fields: matches.length
      ? [{ name: 'Record', value: `${wins}W – ${losses}L`, inline: true }]
      : [],
    footer: {
      text: closed
        ? 'Session over · data: deadlock-api.com'
        : 'Updates live · data: deadlock-api.com',
    },
    timestamp: new Date(openedAt).toISOString(),
  };
}
