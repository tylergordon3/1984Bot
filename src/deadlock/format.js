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

// ── Build recommendations ────────────────────────────────────────────────

export const BUILD_WEIGHTS = { rank: 3, recency: 3, established: 2 };
// Recency halves every this many days since the build's last update.
export const RECENCY_HALF_LIFE_DAYS = 30;
// Fewer edits than this and no favorites: a one-off save, not a guide.
const MIN_VERSIONS = 3;
const TOP_TIER = 11; // Eternus

/**
 * Rank community builds for a recommendation.
 *   - author rank: the author's current ranked tier
 *   - recency: halves every RECENCY_HALF_LIFE_DAYS since the last update
 *   - established: favorites or edit count, whichever is stronger. The API
 *     counts favorites per build version, so a build edited recently shows
 *     none; heavily maintained builds still stand out by edit count.
 * One-off saves and favorite-less copies of other builds are dropped.
 *   builds: API build rows (hero_build + num_favorites)
 *   badges: Map author account id → rank badge (0 = unranked/unknown)
 * Returns { build, score, badge, ageDays, favorites, versions }, best first.
 */
export function rankBuilds(builds, badges, nowSec = Date.now() / 1000) {
  const seen = new Set();
  const favorites = (b) => b.num_favorites ?? b.num_weekly_favorites ?? 0;
  const unique = builds.filter((b) => {
    const hb = b.hero_build;
    if (seen.has(hb.hero_build_id)) return false;
    seen.add(hb.hero_build_id);
    if (favorites(b) > 0) return true;
    return (hb.version || 0) >= MIN_VERSIONS && !hb.origin_build_id;
  });
  const logNorm = (n, max) => Math.log10(1 + n) / Math.log10(1 + Math.max(1, max));
  const maxFav = Math.max(0, ...unique.map(favorites));
  const maxVer = Math.max(0, ...unique.map((b) => b.hero_build.version || 0));
  return unique
    .map((build) => {
      const hb = build.hero_build;
      const badge = badges.get(hb.author_account_id) || 0;
      const ageDays = Math.max(0, (nowSec - hb.last_updated_timestamp) / 86400);
      const established = Math.max(logNorm(favorites(build), maxFav), logNorm(hb.version || 0, maxVer));
      const score =
        (Math.min(Math.floor(badge / 10), TOP_TIER) / TOP_TIER) * BUILD_WEIGHTS.rank +
        BUILD_WEIGHTS.recency * 0.5 ** (ageDays / RECENCY_HALF_LIFE_DAYS) +
        established * BUILD_WEIGHTS.established;
      return { build, badge, ageDays, favorites: favorites(build), versions: hb.version || 0, score };
    })
    .sort((a, b) => b.score - a.score || a.ageDays - b.ageDays);
}

/** "#Citadel_HeroBuilds_EarlyGame" → "Early game"; ordinary names pass through. */
export function categoryName(name) {
  const raw = String(name || '').trim();
  if (!raw.startsWith('#')) return raw || 'Items';
  const words = raw
    .replace(/^#(Citadel_)?(HeroBuilds_)?/i, '')
    .replace(/_/g, ' ')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .trim();
  return words ? words[0].toUpperCase() + words.slice(1) : 'Items';
}
