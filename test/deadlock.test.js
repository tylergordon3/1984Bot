import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { ChannelType, Collection } from 'discord.js';
import { getDb } from '../src/db/database.js';
import { parseAccountId, toSteam64, clearAssetCache } from '../src/deadlock/api.js';
import {
  isWin,
  summarize,
  entriesSince,
  groupMatches,
  boardEmbed,
  rankName,
  souls,
  clock,
  rankBuilds,
  BUILD_WEIGHTS,
  categoryName,
} from '../src/deadlock/format.js';
import {
  trackPlayer,
  getTracked,
  listTracked,
  openBoard,
  matchesForBoard,
  membersInGame,
} from '../src/deadlock/store.js';
import { updateBoard } from '../src/deadlock/tracker.js';
import { freshDb, seedGame, fieldOf, MINUTE, HOUR } from './helpers.js';

beforeEach(() => {
  freshDb();
  clearAssetCache();
});

const nowSec = () => Math.floor(Date.now() / 1000);

/** A match-history entry as the API returns it. */
function entry({ match, account = 1, hero = 13, won = true, k = 5, d = 2, a = 10, at = nowSec() - 3600, mode = 1 }) {
  return {
    account_id: account,
    match_id: match,
    hero_id: hero,
    start_time: at,
    game_mode: mode,
    match_mode: 1,
    player_team: 0,
    match_result: won ? 0 : 1,
    player_kills: k,
    player_deaths: d,
    player_assists: a,
    net_worth: 30000,
    last_hits: 150,
    match_duration_s: 1800,
  };
}

// ── identity parsing ─────────────────────────────────────────────────────

test('account ids come out of every common Steam format', () => {
  assert.equal(parseAccountId('311616544'), 311616544);
  assert.equal(parseAccountId('76561198271882272'), 311616544);
  assert.equal(parseAccountId('https://steamcommunity.com/profiles/76561198271882272/'), 311616544);
  assert.equal(parseAccountId('[U:1:311616544]'), 311616544);
  assert.equal(parseAccountId('https://statlocker.gg/profile/311616544'), 311616544);
  assert.equal(parseAccountId('https://steamcommunity.com/id/greatgord/'), null);
  assert.equal(parseAccountId('gourd'), null);
  assert.equal(toSteam64(311616544), '76561198271882272');
});

// ── numbers ──────────────────────────────────────────────────────────────

test('a win is the winning team matching the player team', () => {
  assert.equal(isWin(entry({ match: 1, won: true })), true);
  assert.equal(isWin(entry({ match: 1, won: false })), false);
});

test('summaries count record, heroes and the best standard game', () => {
  const s = summarize([
    entry({ match: 1, hero: 13, won: true, k: 10, a: 10 }),
    entry({ match: 2, hero: 13, won: false, k: 1, a: 1 }),
    entry({ match: 3, hero: 7, won: true, k: 2, a: 3 }),
    entry({ match: 4, hero: 7, won: true, k: 50, a: 50, mode: 4 }), // Street Brawl: never "best"
  ]);
  assert.equal(s.games, 4);
  assert.equal(s.wins, 3);
  assert.equal(s.losses, 1);
  assert.equal(s.brawl, 1);
  assert.equal(s.best.match_id, 1);
  assert.equal(summarize([entry({ match: 9, mode: 4 })]).best.match_id, 9, 'Brawl when nothing else');
  assert.deepEqual(
    s.heroes.map((h) => [h.heroId, h.games, h.wins]),
    [[7, 2, 2], [13, 2, 1]]
  );
});

test('period filtering uses match start time', () => {
  const old = entry({ match: 1, at: nowSec() - 10 * 24 * 3600 });
  const recent = entry({ match: 2 });
  assert.deepEqual(entriesSince([old, recent], nowSec() - 7 * 24 * 3600), [recent]);
});

test('small formatters', () => {
  assert.equal(souls(34120), '34.1k');
  assert.equal(souls(30000), '30k');
  assert.equal(souls(980), '980');
  assert.equal(clock(1845), '30:45');
  assert.equal(rankName(0), null);
  assert.equal(rankName(73, [{ tier: 7, name: 'Ritualist' }]), 'Ritualist 3');
});

// ── board rendering ──────────────────────────────────────────────────────

const row = (o) => ({
  match_id: o.match, account_id: o.account, user_id: o.user ?? null, steam_name: o.name ?? null,
  hero_id: 13, won: o.won ? 1 : 0, kills: 5, deaths: 2, assists: 10, net_worth: 30000,
  last_hits: 1, duration_s: 1800, start_time: o.at ?? 1000, game_mode: 1, match_mode: 1,
});

test('a 3-stack win is one match and one win; opposite teams are a split', () => {
  const matches = groupMatches([
    row({ match: 1, account: 1, won: true }),
    row({ match: 1, account: 2, won: true }),
    row({ match: 1, account: 3, won: true }),
    row({ match: 2, account: 1, won: true, at: 2000 }),
    row({ match: 2, account: 2, won: false, at: 2000 }),
  ]);
  assert.equal(matches.length, 2);
  assert.equal(matches[0].result, 'win');
  assert.equal(matches[0].players.length, 3);
  assert.equal(matches[1].result, 'split');

  const embed = boardEmbed({
    inGame: [{ name: 'Gord', startedAt: Date.now() }],
    matches,
    heroName: () => 'Haze',
    playerName: (r) => `P${r.account_id}`,
    openedAt: Date.now(),
    closed: false,
  });
  assert.match(embed.description, /In game now/);
  assert.match(embed.description, /Gord/);
  assert.match(embed.description, /P2: \*\*Haze\*\* 5\/2\/10 · 30k souls \(lost\)/);
  assert.equal(embed.fields[0].value, '1W – 0L');
  // Newest match is listed first.
  assert.ok(embed.description.indexOf('Both sides') < embed.description.indexOf('**Win**'));
});

// ── tracker flow ─────────────────────────────────────────────────────────

let realFetch;
let histories;
afterEach(() => {
  if (realFetch) globalThis.fetch = realFetch;
});

/** Serve match history from `histories[accountId]`, hero assets as empty. */
function stubApi() {
  realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = new URL(url);
    const m = u.pathname.match(/\/v1\/players\/(\d+)\/match-history/);
    const body = m ? histories[m[1]] || [] : [];
    return new Response(JSON.stringify(body), { status: 200 });
  };
}

function fakeGuild() {
  const sent = [];
  const messages = new Map();
  const channel = {
    id: 'chan',
    name: 'bot-room',
    type: ChannelType.GuildText,
    async send(payload) {
      const msg = {
        id: `msg${sent.length + 1}`,
        payload,
        async edit(p) { msg.payload = p; msg.edits = (msg.edits || 0) + 1; },
        async delete() { messages.delete(msg.id); msg.deleted = true; },
      };
      sent.push(msg);
      messages.set(msg.id, msg);
      return msg;
    },
    messages: {
      async fetch(id) {
        if (!messages.has(id)) throw new Error('Unknown Message');
        return messages.get(id);
      },
    },
  };
  const guild = {
    id: 'guild',
    channels: { cache: new Collection([[channel.id, channel]]) },
    members: { cache: new Collection() },
  };
  return { guild, sent };
}

const desc = (msg) => msg.payload.embeds[0].toJSON().description;

test('first poll sets a baseline; later matches land on one live board', async () => {
  stubApi();
  const { guild, sent } = fakeGuild();
  trackPlayer({ accountId: 1, userId: 'gord', steamName: 'gourd', addedBy: 'test' });
  trackPlayer({ accountId: 2, steamName: 'Botryx', addedBy: 'test' });
  histories = { 1: [entry({ match: 100, account: 1 })], 2: [entry({ match: 100, account: 2 })] };

  // Nobody playing, nothing new: baseline only, no post.
  await updateBoard(guild);
  assert.equal(getTracked(1).last_match_id, 100);
  assert.equal(sent.length, 0);
  assert.equal(openBoard(), null);

  // Gord launches the game: the board appears with them in game.
  seedGame({ user: 'gord', game: 'Deadlock', started: Date.now() - 5 * MINUTE });
  assert.equal(membersInGame().length, 1);
  await updateBoard(guild);
  assert.equal(sent.length, 1);
  assert.match(desc(sent[0]), /In game now/);

  // A party match finishes for both; force both polls due.
  histories[1].unshift(entry({ match: 101, account: 1, won: true }));
  histories[2].unshift(entry({ match: 101, account: 2, won: true }));
  getDb().prepare('UPDATE deadlock_players SET last_polled_at = 0').run();
  await updateBoard(guild);
  assert.equal(sent.length, 1, 'edits the same message rather than posting again');
  const board = openBoard();
  assert.equal(matchesForBoard(board.id).length, 2);
  assert.match(desc(sent[0]), /Botryx/);
  assert.equal(sent[0].payload.embeds[0].toJSON().fields[0].value, '1W – 0L');
});

test('backlog that ended long ago is not reported', async () => {
  stubApi();
  const { guild, sent } = fakeGuild();
  trackPlayer({ accountId: 1, steamName: 'gourd', addedBy: 'test' });
  getDb().prepare('UPDATE deadlock_players SET last_match_id = 50').run();
  histories = { 1: [entry({ match: 60, account: 1, at: nowSec() - 2 * 24 * 3600 })] };
  await updateBoard(guild);
  assert.equal(sent.length, 0);
  assert.equal(getTracked(1).last_match_id, 60, 'still moves the baseline past it');
});

test('an idle board closes; an empty one is deleted', async () => {
  stubApi();
  const { guild, sent } = fakeGuild();
  histories = {};
  seedGame({ user: 'gord', game: 'Deadlock', started: Date.now() - HOUR, ended: Date.now() - HOUR / 2 });
  getDb().prepare("UPDATE game_sessions SET ended_at = NULL").run();
  await updateBoard(guild);
  assert.equal(sent.length, 1);

  // They quit an hour ago and no matches ever landed.
  getDb().prepare('UPDATE game_sessions SET ended_at = ?').run(Date.now() - HOUR);
  getDb().prepare('UPDATE deadlock_boards SET active_at = ?').run(Date.now() - HOUR);
  await updateBoard(guild);
  assert.equal(openBoard(), null);
  assert.equal(sent[0].deleted, true);
});

test('tracking twice updates instead of duplicating', () => {
  assert.equal(trackPlayer({ accountId: 5, steamName: 'a', addedBy: 't' }), true);
  assert.equal(trackPlayer({ accountId: 5, userId: 'u', addedBy: 't' }), false);
  assert.equal(listTracked().length, 1);
  assert.equal(getTracked(5).user_id, 'u');
  assert.equal(getTracked(5).steam_name, 'a');
});

test('/deadlock track takes a comma-separated list', async () => {
  stubApi(); // Steam profile lookups come back empty: names stay unknown
  histories = {};
  const { default: [deadlock] } = await import('../src/commands/deadlock.js');
  trackPlayer({ accountId: 70000, steamName: 'old', addedBy: 't' });
  let reply;
  const interaction = {
    user: { id: 'me' },
    options: {
      getSubcommand: () => 'track',
      getString: () => '475802620, 342598421 ,70000,',
      getUser: () => ({ id: 'someone', username: 'someone' }),
    },
    deferReply: async () => {},
    editReply: async (r) => { reply = r; },
  };
  await deadlock.execute(interaction);
  assert.deepEqual(listTracked().map((p) => p.account_id).sort((a, b) => a - b), [70000, 342598421, 475802620]);
  assert.equal(getTracked(475802620).user_id, null, 'a member is never attached to a batch');
  assert.match(reply.content, /Now tracking account 475802620, account 342598421/);
  assert.match(reply.content, /Already tracked .*\*\*old\*\*/);
});

test('hero autocomplete puts prefix matches first and stays under 25', async () => {
  const { heroChoices } = await import('../src/commands/deadlock.js');
  const list = ['Haze', 'Holliday', 'Mirage', 'Shiv', 'Grey Talon'].map((name, id) => ({ id, name }));
  assert.deepEqual(heroChoices(list, 'h').map((c) => c.name), ['Haze', 'Holliday', 'Shiv']);
  assert.deepEqual(heroChoices(list, 'ta').map((c) => c.name), ['Grey Talon']);
  assert.equal(heroChoices(list, 'ha')[0].value, '0');
  const many = Array.from({ length: 40 }, (_, i) => ({ id: i, name: `Hero ${i}` }));
  assert.equal(heroChoices(many, '').length, 25);
});

test('hero autocomplete answers from the live command handler', async () => {
  realFetch = globalThis.fetch;
  let downloads = 0;
  globalThis.fetch = async () => {
    downloads++;
    const heroes = [
      { id: 13, name: 'Haze', player_selectable: true, disabled: false, in_development: false },
      { id: 14, name: 'Holliday', player_selectable: true, disabled: false, in_development: false },
      { id: 99, name: 'Unreleased', player_selectable: false, disabled: false, in_development: true },
      // New heroes stay flagged in_development after release, like Violet.
      { id: 86, name: 'Violet', player_selectable: true, disabled: false, in_development: true },
      { id: 21, name: 'Kali', player_selectable: false, disabled: true, in_development: false },
    ];
    return new Response(JSON.stringify(heroes), { status: 200 });
  };
  const { default: [deadlock] } = await import('../src/commands/deadlock.js');
  const answers = [];
  const ask = (typed) =>
    deadlock.autocomplete({
      options: { getFocused: () => typed },
      respond: async (choices) => answers.push(choices.map((c) => c.name)),
    });
  await Promise.all([ask('ha'), ask('HOL'), ask(''), ask('vio')]);
  assert.deepEqual(
    answers.sort(),
    [['Haze'], ['Haze', 'Holliday', 'Violet'], ['Holliday'], ['Violet']].sort(),
  );
  assert.ok(downloads <= 1, 'concurrent keystrokes share one download');
});

// ── digest section ───────────────────────────────────────────────────────

test('the weekly digest gets a Deadlock section from stored matches', async () => {
  const { buildDigest } = await import('../src/digest/report.js');
  const { resolvePeriod } = await import('../src/util/time.js');
  const { recordMatch } = await import('../src/deadlock/store.js');
  const now = Date.now();
  const ago = (h) => Math.floor((now - h * HOUR) / 1000);
  trackPlayer({ accountId: 1, userId: 'gord', steamName: 'gourd', addedBy: 't' });
  trackPlayer({ accountId: 2, steamName: 'Botryx', addedBy: 't' });
  seedGame({ user: 'gord', game: 'Deadlock', started: now - 5 * HOUR, ended: now - HOUR });

  // A party win, a party loss, and Botryx solo three times; one match last week.
  const play = (match, account, won, h, k = 5, hero = 13) =>
    recordMatch(entry({ match, account, won, at: ago(h), k, hero }), null);
  play(10, 1, true, 4, 20); play(10, 2, true, 4);
  play(11, 1, false, 3); play(11, 2, false, 3);
  play(12, 2, true, 2, 9, 7); play(13, 2, true, 1, 9, 7); play(14, 2, false, 1.5, 9, 7);
  play(5, 1, true, 24 * 9);

  const field = fieldOf(buildDigest(resolvePeriod('week')), '🔫 Deadlock');
  assert.ok(field, 'section present');
  assert.match(field.value, /\*\*5\*\* matches \(▲ 400%\) · \*\*3W–2L\*\* \(60%\)/);
  assert.match(field.value, /🥇 \*\*Botryx\*\* — 5 games · 3W–2L/);
  assert.match(field.value, /🥈 \*\*gord\*\* — 2 games · 1W–1L/);
  assert.match(field.value, /🎯 Sharpest: \*\*Botryx\*\*/);
  assert.match(field.value, /💥 Best game: \*\*gord\*\* on .*, 20\/2\/10 \(won\)/);
});

test('no tracked matches, no Deadlock section', async () => {
  const { buildDigest } = await import('../src/digest/report.js');
  const { resolvePeriod } = await import('../src/util/time.js');
  seedGame({ user: 'gord', game: 'Tetris', started: Date.now() - 2 * HOUR, ended: Date.now() - HOUR });
  assert.equal(fieldOf(buildDigest(resolvePeriod('week')), '🔫 Deadlock'), undefined);
});

test('an account with nothing stored backfills two weeks without opening a board', async () => {
  stubApi();
  const { guild, sent } = fakeGuild();
  trackPlayer({ accountId: 1, steamName: 'gourd', addedBy: 'test' });
  getDb().prepare('UPDATE deadlock_players SET last_match_id = 100').run(); // baselined earlier
  histories = {
    1: [
      entry({ match: 100, account: 1, at: nowSec() - 2 * 24 * 3600 }),
      entry({ match: 90, account: 1, at: nowSec() - 10 * 24 * 3600 }),
      entry({ match: 80, account: 1, at: nowSec() - 20 * 24 * 3600 }),
    ],
  };
  await updateBoard(guild);
  const stored = getDb().prepare('SELECT match_id, board_id FROM deadlock_matches ORDER BY match_id').all();
  assert.deepEqual(stored, [{ match_id: 90, board_id: null }, { match_id: 100, board_id: null }]);
  assert.equal(sent.length, 0);
  assert.equal(openBoard(), null);
});

// ── build recommendations ────────────────────────────────────────────────

const NOW = 2_000_000_000;
const DAY_S = 86400;
const build = (id, author, ageDays, favs, version = 10, origin = 0) => ({
  hero_build: {
    hero_build_id: id,
    author_account_id: author,
    last_updated_timestamp: NOW - ageDays * DAY_S,
    version,
    origin_build_id: origin,
  },
  num_favorites: favs,
});

test('builds by higher-ranked authors come first', () => {
  const badges = new Map([[1, 0], [2, 115]]); // unranked vs Eternus 5
  const ranked = rankBuilds([build('a', 1, 1, 100), build('b', 2, 1, 100)], badges, NOW);
  assert.deepEqual(ranked.map((r) => r.build.hero_build.hero_build_id), ['b', 'a']);
  assert.equal(ranked[0].badge, 115);
});

test('with equal authors, the more recently updated build wins', () => {
  const badges = new Map([[1, 70]]);
  const ranked = rankBuilds([build('old', 1, 90, 100), build('new', 1, 2, 100)], badges, NOW);
  assert.deepEqual(ranked.map((r) => r.build.hero_build.hero_build_id), ['new', 'old']);
});

test('recency halves every 30 days, by date not patch', () => {
  const badges = new Map();
  // Alone in the pool, a build is its own maximum: "established" is full.
  const [fresh] = rankBuilds([build('x', 1, 0, 0)], badges, NOW);
  const [month] = rankBuilds([build('x', 1, 30, 0)], badges, NOW);
  assert.ok(Math.abs(fresh.score - (BUILD_WEIGHTS.recency + BUILD_WEIGHTS.established)) < 1e-9);
  assert.ok(Math.abs(fresh.score - month.score - BUILD_WEIGHTS.recency / 2) < 1e-9);
  const twoWeeks = month;
  assert.equal(Math.round(twoWeeks.ageDays), 30);
});

test('a high rank outweighs a modestly newer update; duplicates collapse', () => {
  const badges = new Map([[1, 110], [2, 20]]); // Eternus vs Initiate-ish
  const ranked = rankBuilds(
    [build('pro', 1, 10, 50), build('fresh', 2, 0, 50), build('pro', 1, 10, 50)],
    badges,
    NOW
  );
  assert.equal(ranked.length, 2);
  assert.equal(ranked[0].build.hero_build.hero_build_id, 'pro');
});

test('client-token category names read as words', () => {
  assert.equal(categoryName('#Citadel_HeroBuilds_EarlyGame'), 'Early game');
  assert.equal(categoryName('#Citadel_HeroBuilds_MidGame'), 'Mid game');
  assert.equal(categoryName('Laning'), 'Laning');
  assert.equal(categoryName(''), 'Items');
});

test('one-off saves and bare copies are dropped; edited guides compete without favorites', () => {
  const badges = new Map([[1, 70], [2, 70]]);
  const ranked = rankBuilds(
    [
      build('save', 1, 0, 0, 1), // version 1, no favorites
      build('copy', 1, 0, 0, 50, 999), // someone else's build, no favorites
      build('guide', 2, 1, 0, 1900), // edited daily, favorites not yet counted
      build('classic', 2, 300, 20000, 40), // famous but stale
    ],
    badges,
    NOW
  );
  assert.deepEqual(ranked.map((r) => r.build.hero_build.hero_build_id), ['guide', 'classic']);
});
