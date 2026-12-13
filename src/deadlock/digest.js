// The Deadlock section of the Ministry's digest, built from matches the
// tracker has already stored, so the report never waits on the API.
import { displayName } from '../db/database.js';
import { cachedHeroName } from './api.js';
import { matchesBetween } from './store.js';
import { groupMatches, kdaRatio, winRate } from './format.js';
import { formatDuration } from '../util/time.js';

// Fewer games than this and a KDA says more about luck than skill.
const SHARPEST_MIN_GAMES = 3;
const STREET_BRAWL = 4;

const nameOf = (row) => (row.user_id ? displayName(row.user_id) : row.steam_name || `#${row.account_id}`);
const heroName = (id) => cachedHeroName(id) || `hero #${id}`;
const score = (r) => r.kills + r.assists;

/**
 * Figures for a window: group record by match (a 3-stack win is one win),
 * per-person lines, the most-played hero, and the best single game.
 */
export function deadlockFigures(window) {
  const rows = matchesBetween(Math.floor(window.since / 1000), Math.ceil(window.until / 1000));
  if (rows.length === 0) return null;
  const matches = groupMatches(rows);

  const people = new Map();
  const heroes = new Map();
  for (const r of rows) {
    const key = r.user_id || `acct:${r.account_id}`;
    const p = people.get(key) || { name: nameOf(r), games: 0, wins: 0, kills: 0, deaths: 0, assists: 0 };
    p.games++;
    p.wins += r.won;
    p.kills += r.kills;
    p.deaths += r.deaths;
    p.assists += r.assists;
    people.set(key, p);
    const h = heroes.get(r.hero_id) || { heroId: r.hero_id, games: 0, wins: 0 };
    h.games++;
    h.wins += r.won;
    heroes.set(r.hero_id, h);
  }
  const standard = rows.filter((r) => r.game_mode !== STREET_BRAWL);
  const pool = standard.length ? standard : rows;
  return {
    matches: matches.length,
    wins: matches.filter((m) => m.result === 'win').length,
    losses: matches.filter((m) => m.result === 'loss').length,
    seconds: matches.reduce((t, m) => t + m.durationS, 0),
    players: [...people.values()].sort((a, b) => b.games - a.games || b.wins - a.wins),
    hero: [...heroes.values()].sort((a, b) => b.games - a.games || b.wins - a.wins)[0],
    best: pool.reduce((best, r) => (!best || score(r) > score(best) ? r : best), null),
  };
}

/**
 * One embed field ({ name, value }) for the digest, or null when no tracked
 * player played. `trendText(current, previous)` lets the caller add its own
 * "▲ 40%" style comparison against the previous window's match count.
 */
export function deadlockDigestField(window, previous = null, trendText = () => null) {
  const f = deadlockFigures(window);
  if (!f) return null;
  const prev = previous ? deadlockFigures(previous) : null;
  const t = prev ? trendText(f.matches, prev.matches) : null;

  const lines = [
    `**${f.matches}** match${f.matches === 1 ? '' : 'es'}${t ? ` (${t})` : ''} · ` +
      `**${f.wins}W–${f.losses}L** (${winRate(f.wins, f.wins + f.losses)}) · ` +
      `${formatDuration(f.seconds * 1000)} in game`,
  ];
  f.players.slice(0, 3).forEach((p, i) => {
    lines.push(
      `${['🥇', '🥈', '🥉'][i]} **${p.name}** — ${p.games} game${p.games === 1 ? '' : 's'} · ` +
        `${p.wins}W–${p.games - p.wins}L · KDA ${kdaRatio(p.kills, p.deaths, p.assists)}`
    );
  });
  const sharp = f.players
    .filter((p) => p.games >= SHARPEST_MIN_GAMES)
    .map((p) => ({ ...p, kda: Number(kdaRatio(p.kills, p.deaths, p.assists)) }))
    .sort((a, b) => b.kda - a.kda)[0];
  if (sharp && f.players.length > 1) {
    lines.push(`🎯 Sharpest: **${sharp.name}**, ${sharp.kda.toFixed(2)} KDA over ${sharp.games} games`);
  }
  if (f.hero) {
    lines.push(
      `🦸 Most played: **${heroName(f.hero.heroId)}** (${f.hero.games} game${f.hero.games === 1 ? '' : 's'}, ` +
        `${winRate(f.hero.wins, f.hero.games)} won)`
    );
  }
  if (f.best) {
    const b = f.best;
    lines.push(
      `💥 Best game: **${nameOf(b)}** on ${heroName(b.hero_id)}, ` +
        `${b.kills}/${b.deaths}/${b.assists} (${b.won ? 'won' : 'lost'}) · <t:${b.start_time}:d>`
    );
  }
  return { name: '🔫 Deadlock', value: lines.join('\n').slice(0, 1024), inline: false };
}
