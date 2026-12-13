// The live Deadlock board. Every minute: poll tracked players' match history
// (fast while anyone is playing, slow otherwise), record new matches, and keep
// one board message per play session up to date. "In game" comes from the
// game tracker's own sessions, so it covers every member, tracked or not.
import { ActivityType, EmbedBuilder } from 'discord.js';
import { config } from '../config.js';
import { logger } from '../util/logger.js';
import { MINUTE, HOUR, DAY } from '../util/time.js';
import { displayName } from '../db/database.js';
import { findTextChannel } from '../util/channels.js';
import { matchHistory, heroes, heroMap, parseAccountId, steamProfiles, DeadlockApiError } from './api.js';
import {
  listTracked,
  trackPlayer,
  setPolled,
  recordMatch,
  hasMatches,
  matchesForBoard,
  openBoard,
  createBoard,
  setBoardMessage,
  touchBoard,
  closeBoard,
  membersInGame,
  membersRecentlyInGame,
} from './store.js';
import { boardEmbed, groupMatches } from './format.js';

const TICK = MINUTE;
const HOT_POLL = 4 * MINUTE; // per account, while a board is open
const COLD_POLL = 30 * MINUTE; // per account, otherwise
const POLLS_PER_TICK = 4;
// Results land minutes after a match ends, so keep a session open a while.
const IDLE_CLOSE = 45 * MINUTE;
// A match first seen this long after it ended is backlog, not news.
const MAX_REPORT_AGE = 6 * HOUR;
// How far back an account's matches are recorded when we have none of them.
const BACKFILL = 14 * DAY;

let running = false;
let kickTimer = null;
let clientRef = null;
const lastRendered = new Map(); // board id → serialized embed

export function startDeadlockTracker(client) {
  clientRef = client;
  seedAccounts().catch((err) => logger.warn(`Deadlock seeding failed: ${err.message}`));
  // Warm the hero list so /deadlock builds autocomplete answers instantly,
  // and so a problem reaching the API shows up in the log at boot.
  heroes()
    .then((list) => logger.info(`Deadlock: ${list.length} heroes loaded.`))
    .catch((err) => logger.warn(`Deadlock: hero list failed to load: ${err.message}`));
  const first = setTimeout(() => tick(client), 15_000);
  const timer = setInterval(() => tick(client), TICK);
  logger.info(`Deadlock tracker on: ${listTracked().length} account(s) tracked.`);
  return () => {
    clearTimeout(first);
    clearInterval(timer);
    clearTimeout(kickTimer);
  };
}

const isDeadlock = (presence) =>
  Boolean(
    presence?.activities?.some(
      (a) => a.type === ActivityType.Playing && a.name?.trim().toLowerCase() === 'deadlock'
    )
  );

/** presenceUpdate hook: refresh the board soon after someone starts or stops. */
export function handleDeadlockPresence(oldPresence, newPresence) {
  if (!clientRef || isDeadlock(oldPresence) === isDeadlock(newPresence)) return;
  clearTimeout(kickTimer);
  kickTimer = setTimeout(() => tick(clientRef), 5_000);
}

/** DEADLOCK_TRACK seeds the list only while nobody is tracked yet. */
async function seedAccounts() {
  if (config.deadlockSeedAccounts.length === 0 || listTracked().length > 0) return;
  const ids = config.deadlockSeedAccounts.map(parseAccountId).filter(Boolean);
  const names = new Map(
    (await steamProfiles(ids).catch(() => [])).map((p) => [p.account_id, p.personaname])
  );
  for (const accountId of ids) {
    trackPlayer({ accountId, steamName: names.get(accountId) || null, addedBy: 'env' });
  }
  logger.info(`Deadlock: seeded ${ids.length} tracked account(s) from DEADLOCK_TRACK.`);
}

async function tick(client) {
  if (running) return;
  running = true;
  try {
    const guild = client.guilds.cache.get(config.guildId);
    if (guild) await updateBoard(guild);
  } catch (err) {
    logger.warn(`Deadlock tick failed: ${err.message}`);
  } finally {
    running = false;
  }
}

/**
 * Poll whichever accounts are due. Returns history entries not seen before,
 * split into `fresh` (recent enough to be board news) and `stale` (recorded
 * for the statistics only). An account with nothing stored yet also gets its
 * last BACKFILL of matches as stale, so weekly figures start out complete.
 */
async function pollDue(now, boardOpen) {
  const recent = membersRecentlyInGame(now - IDLE_CLOSE);
  const due = listTracked()
    .filter((p) => {
      const hot = boardOpen || (p.user_id && recent.has(p.user_id));
      return !p.last_polled_at || now - p.last_polled_at >= (hot ? HOT_POLL : COLD_POLL);
    })
    .sort((a, b) => (a.last_polled_at || 0) - (b.last_polled_at || 0))
    .slice(0, POLLS_PER_TICK);

  const nowSec = now / 1000;
  const fresh = [];
  const stale = [];
  for (const p of due) {
    let history;
    try {
      history = await matchHistory(p.account_id);
    } catch (err) {
      logger.warn(`Deadlock history for ${p.account_id} failed: ${err.message}`);
      if (err instanceof DeadlockApiError && /busy|back off/.test(err.message)) break;
      continue;
    }
    const backfill = !hasMatches(p.account_id);
    // NULL baseline (first poll): nothing counts as new, everything is history.
    const seen = p.last_match_id ?? Infinity;
    for (const e of history) {
      if (e.match_id > seen) {
        const ended = e.start_time + e.match_duration_s;
        (nowSec - ended <= MAX_REPORT_AGE / 1000 ? fresh : stale).push(e);
        continue;
      }
      if (!backfill || e.start_time < nowSec - BACKFILL / 1000) break;
      stale.push(e);
    }
    const newest = history[0]?.match_id ?? 0;
    setPolled(p.account_id, p.last_match_id == null || newest > p.last_match_id ? newest : null);
  }
  return { fresh, stale };
}

/** One pass: poll, record, open/close and redraw the board. Exported for tests. */
export async function updateBoard(guild) {
  const now = Date.now();
  let board = openBoard();
  const { fresh, stale } = await pollDue(now, Boolean(board));
  // Old news: kept for /digest and stats, but it doesn't open or join a board.
  const backfilled = stale.filter((e) => recordMatch(e, null)).length;
  if (backfilled) logger.info(`Deadlock: ${backfilled} older match result(s) recorded.`);
  const inGame = membersInGame();
  const active = inGame.length > 0 || fresh.length > 0;

  if (board && !active && now - board.active_at > IDLE_CLOSE) {
    await finish(guild, board);
    board = null;
  }
  if (!active) {
    if (board) await render(guild, board, inGame, false);
    return;
  }
  if (!board) {
    const channel = findTextChannel(guild, config.deadlockChannel);
    if (!channel) {
      logger.warn(`Deadlock: channel "${config.deadlockChannel}" not found.`);
      return;
    }
    board = createBoard(channel.id, now);
    logger.info(`👁️ Deadlock board #${board.id} opened.`);
  }
  touchBoard(board.id, now);
  for (const e of fresh) {
    if (recordMatch(e, board.id)) {
      logger.info(`👁️ Deadlock match ${e.match_id} recorded for ${e.account_id}.`);
    }
  }
  await render(guild, board, inGame, false);
}

/** Close a board: the final edit, or delete it if nothing was ever recorded. */
async function finish(guild, board) {
  closeBoard(board.id);
  if (matchesForBoard(board.id).length === 0) {
    const message = await fetchMessage(guild, board);
    await message?.delete().catch(() => {});
    logger.info(`Deadlock board #${board.id} closed empty; removed.`);
  } else {
    await render(guild, board, [], true);
    logger.info(`Deadlock board #${board.id} closed.`);
  }
  lastRendered.delete(board.id);
}

async function fetchMessage(guild, board) {
  if (!board.message_id) return null;
  const channel = guild.channels.cache.get(board.channel_id);
  return channel?.messages.fetch(board.message_id).catch(() => null) ?? null;
}

function memberName(guild, userId) {
  return guild.members.cache.get(userId)?.displayName || displayName(userId);
}

async function render(guild, board, inGame, closed) {
  const heroes = await heroMap().catch(() => new Map());
  const data = boardEmbed({
    inGame: inGame.map((r) => ({ name: memberName(guild, r.user_id), startedAt: r.started_at })),
    matches: groupMatches(matchesForBoard(board.id)),
    heroName: (id) => heroes.get(id)?.name || `Hero ${id}`,
    playerName: (row) =>
      row.user_id ? memberName(guild, row.user_id) : row.steam_name || `#${row.account_id}`,
    openedAt: board.opened_at,
    closed,
  });
  const key = JSON.stringify(data);
  if (lastRendered.get(board.id) === key) return;

  const payload = { embeds: [new EmbedBuilder(data)] };
  const existing = await fetchMessage(guild, board);
  if (existing) {
    await existing.edit(payload);
  } else {
    // First post, or the message was deleted: (re)post it.
    const channel =
      guild.channels.cache.get(board.channel_id) || findTextChannel(guild, config.deadlockChannel);
    if (!channel) return;
    const message = await channel.send(payload);
    setBoardMessage(board.id, channel.id, message.id);
  }
  lastRendered.set(board.id, key);
}
