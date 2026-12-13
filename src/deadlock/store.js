import { getDb } from '../db/database.js';

// ── Tracked players ──────────────────────────────────────────────────────

/** Track an account (or update its Discord link / name). Returns true if new. */
export function trackPlayer({ accountId, userId = null, steamName = null, addedBy }) {
  const db = getDb();
  const existing = getTracked(accountId);
  if (existing) {
    db.prepare(
      `UPDATE deadlock_players SET user_id = COALESCE(?, user_id),
         steam_name = COALESCE(?, steam_name) WHERE account_id = ?`
    ).run(userId, steamName, accountId);
    return false;
  }
  db.prepare(
    `INSERT INTO deadlock_players (account_id, user_id, steam_name, added_by, added_at)
     VALUES (?, ?, ?, ?, ?)`
  ).run(accountId, userId, steamName, addedBy, Date.now());
  return true;
}

export function untrackPlayer(accountId) {
  return getDb().prepare('DELETE FROM deadlock_players WHERE account_id = ?').run(accountId).changes > 0;
}

export function getTracked(accountId) {
  return getDb().prepare('SELECT * FROM deadlock_players WHERE account_id = ?').get(accountId) || null;
}

export function listTracked() {
  return getDb().prepare('SELECT * FROM deadlock_players ORDER BY added_at').all();
}

export function trackedForUser(userId) {
  return getDb()
    .prepare('SELECT * FROM deadlock_players WHERE user_id = ? ORDER BY added_at')
    .all(userId);
}

export function setPolled(accountId, lastMatchId) {
  getDb()
    .prepare(
      `UPDATE deadlock_players SET last_polled_at = ?,
         last_match_id = COALESCE(?, last_match_id) WHERE account_id = ?`
    )
    .run(Date.now(), lastMatchId, accountId);
}

// ── Matches ──────────────────────────────────────────────────────────────

/** Store one history entry for a tracked player. Returns true if it was new. */
export function recordMatch(entry, boardId) {
  return (
    getDb()
      .prepare(
        `INSERT OR IGNORE INTO deadlock_matches
           (match_id, account_id, board_id, hero_id, won, kills, deaths, assists,
            net_worth, last_hits, duration_s, start_time, game_mode, match_mode, recorded_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        entry.match_id,
        entry.account_id,
        boardId,
        entry.hero_id,
        entry.match_result === entry.player_team ? 1 : 0,
        entry.player_kills,
        entry.player_deaths,
        entry.player_assists,
        entry.net_worth,
        entry.last_hits,
        entry.match_duration_s,
        entry.start_time,
        entry.game_mode,
        entry.match_mode,
        Date.now()
      ).changes > 0
  );
}

export function hasMatches(accountId) {
  return Boolean(getDb().prepare('SELECT 1 FROM deadlock_matches WHERE account_id = ? LIMIT 1').get(accountId));
}

/** Every stored row that started in [sinceSec, untilSec), with its player. */
export function matchesBetween(sinceSec, untilSec) {
  return getDb()
    .prepare(
      `SELECT m.*, p.user_id, p.steam_name FROM deadlock_matches m
       LEFT JOIN deadlock_players p ON p.account_id = m.account_id
       WHERE m.start_time >= ? AND m.start_time < ? ORDER BY m.start_time`
    )
    .all(sinceSec, untilSec);
}

/** Board rows joined to the player they belong to, oldest match first. */
export function matchesForBoard(boardId) {
  return getDb()
    .prepare(
      `SELECT m.*, p.user_id, p.steam_name FROM deadlock_matches m
       LEFT JOIN deadlock_players p ON p.account_id = m.account_id
       WHERE m.board_id = ? ORDER BY m.start_time, m.match_id`
    )
    .all(boardId);
}

/** Accounts that appeared on a board, for hot polling while it is open. */
export function accountsOnBoard(boardId) {
  return getDb()
    .prepare('SELECT DISTINCT account_id FROM deadlock_matches WHERE board_id = ?')
    .all(boardId)
    .map((r) => r.account_id);
}

// ── Boards ───────────────────────────────────────────────────────────────

export function openBoard() {
  return (
    getDb()
      .prepare('SELECT * FROM deadlock_boards WHERE closed_at IS NULL ORDER BY id DESC LIMIT 1')
      .get() || null
  );
}

export function createBoard(channelId, at = Date.now()) {
  const id = getDb()
    .prepare('INSERT INTO deadlock_boards (channel_id, opened_at, active_at) VALUES (?, ?, ?)')
    .run(channelId, at, at).lastInsertRowid;
  return getDb().prepare('SELECT * FROM deadlock_boards WHERE id = ?').get(id);
}

export function setBoardMessage(boardId, channelId, messageId) {
  getDb()
    .prepare('UPDATE deadlock_boards SET channel_id = ?, message_id = ? WHERE id = ?')
    .run(channelId, messageId, boardId);
}

export function touchBoard(boardId, at = Date.now()) {
  getDb().prepare('UPDATE deadlock_boards SET active_at = MAX(active_at, ?) WHERE id = ?').run(at, boardId);
}

export function closeBoard(boardId, at = Date.now()) {
  getDb().prepare('UPDATE deadlock_boards SET closed_at = ? WHERE id = ?').run(at, boardId);
}

// ── Who is in game (from the game tracker's own sessions) ────────────────

/** Members with an open Deadlock session, longest-playing first. */
export function membersInGame() {
  return getDb()
    .prepare(
      `SELECT user_id, MIN(started_at) AS started_at FROM game_sessions
       WHERE ended_at IS NULL AND LOWER(game_name) = 'deadlock'
       GROUP BY user_id ORDER BY started_at`
    )
    .all();
}

/** Members whose Deadlock session is open or ended after `since` (ms). */
export function membersRecentlyInGame(since) {
  return new Set(
    getDb()
      .prepare(
        `SELECT DISTINCT user_id FROM game_sessions
         WHERE LOWER(game_name) = 'deadlock' AND (ended_at IS NULL OR ended_at > ?)`
      )
      .all(since)
      .map((r) => r.user_id)
  );
}
