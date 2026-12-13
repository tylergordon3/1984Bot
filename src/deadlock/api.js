// Thin client for the community Deadlock API (https://api.deadlock-api.com).
// No key needed. The API sheds load with 429/503 + Retry-After; we honour it
// by refusing further calls until the wait is over, rather than retrying.
import { logger } from '../util/logger.js';
import { HOUR } from '../util/time.js';

const BASE = 'https://api.deadlock-api.com';
const TIMEOUT = 20_000;
const ASSET_TTL = 12 * HOUR;

// SteamID64 = SteamID3 + this offset.
const STEAM64_BASE = 76561197960265728n;

let backoffUntil = 0;

export class DeadlockApiError extends Error {}

async function get(path, params = {}) {
  if (Date.now() < backoffUntil) {
    throw new DeadlockApiError('Deadlock API asked us to back off; try again shortly.');
  }
  const url = new URL(path, BASE);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
  }
  let res;
  try {
    res = await fetch(url, {
      headers: { 'User-Agent': '1984Bot (Discord bot)', Accept: 'application/json' },
      signal: AbortSignal.timeout(TIMEOUT),
    });
  } catch (err) {
    // Node's fetch says only "fetch failed"; the useful part is the cause.
    const cause = err.cause?.code || err.cause?.message || err.name;
    throw new DeadlockApiError(`request to ${url.pathname} failed (${cause})`);
  }
  if (res.status === 429 || res.status === 503 || res.status === 504) {
    const wait = Math.min(Number(res.headers.get('retry-after')) || 60, 3600);
    backoffUntil = Date.now() + wait * 1000;
    logger.warn(`Deadlock API ${res.status} on ${url.pathname}; backing off ${wait}s.`);
    throw new DeadlockApiError(`Deadlock API is busy (HTTP ${res.status}).`);
  }
  if (!res.ok) throw new DeadlockApiError(`Deadlock API HTTP ${res.status} on ${url.pathname}`);
  return res.json();
}

// ── Steam identity ───────────────────────────────────────────────────────

/** SteamID3 (the 32-bit account id the API uses) → SteamID64 string. */
export function toSteam64(accountId) {
  return (BigInt(accountId) + STEAM64_BASE).toString();
}

/**
 * Pull a SteamID3 out of whatever a user pastes: a SteamID3 number, a
 * SteamID64, "[U:1:123]", or a steamcommunity.com/profiles/… or Deadlock
 * stats-site URL that carries one. Vanity URLs (/id/name) need a network
 * lookup, so they return null here; see resolveAccount.
 */
export function parseAccountId(input) {
  const text = String(input || '').trim();
  const u3 = text.match(/\[?U:1:(\d+)\]?/i);
  if (u3) return Number(u3[1]);
  const profiles = text.match(/steamcommunity\.com\/profiles\/(\d{17})/i);
  const digits = profiles ? profiles[1] : (text.match(/(?:^|\/)(\d{5,20})(?:\/|$|\?)/) || [])[1];
  if (!digits) return null;
  const n = BigInt(digits);
  if (n > STEAM64_BASE) return Number(n - STEAM64_BASE);
  if (n > 0n && n < 2n ** 32n) return Number(n);
  return null;
}

/** steamcommunity.com/id/<vanity> → SteamID3 via the profile's public XML. */
async function resolveVanity(vanity) {
  const res = await fetch(`https://steamcommunity.com/id/${encodeURIComponent(vanity)}/?xml=1`, {
    headers: { 'User-Agent': '1984Bot (Discord bot)' },
    signal: AbortSignal.timeout(TIMEOUT),
  });
  if (!res.ok) return null;
  const id64 = (await res.text()).match(/<steamID64>(\d{17})<\/steamID64>/)?.[1];
  return id64 ? Number(BigInt(id64) - STEAM64_BASE) : null;
}

/**
 * Resolve user input to { accountId, name } or null: an id or profile URL
 * first, then a Steam vanity URL, then a name search among Deadlock players.
 */
export async function resolveAccount(input) {
  const text = String(input || '').trim();
  let accountId = parseAccountId(text);
  const vanity = text.match(/steamcommunity\.com\/id\/([^/?#]+)/i)?.[1];
  if (!accountId && vanity) accountId = await resolveVanity(vanity);
  if (accountId) {
    const [profile] = await steamProfiles([accountId]).catch(() => []);
    return { accountId, name: profile?.personaname || null };
  }
  if (vanity) return null;
  const hits = await get('/v1/players/steam-search', { search_query: text, limit: 1 });
  const hit = hits?.[0];
  return hit ? { accountId: hit.account_id, name: hit.personaname } : null;
}

/** Steam profiles (personaname, avatar, friends) for up to 100 accounts. */
export async function steamProfiles(accountIds, { refresh = false } = {}) {
  if (accountIds.length === 0) return [];
  return get('/v1/players/steam', {
    account_ids: accountIds.join(','),
    refresh: refresh ? 'true' : undefined,
  });
}

// ── Players ──────────────────────────────────────────────────────────────

/** Every match the API knows for an account, newest first. */
export async function matchHistory(accountId) {
  const rows = await get(`/v1/players/${accountId}/match-history`);
  return Array.isArray(rows) ? rows.sort((a, b) => b.start_time - a.start_time) : [];
}

/** { badge, rank, subrank } from the player's latest ranked match; badge 0 = unranked. */
export async function playerRank(accountId) {
  return get(`/v1/players/${accountId}/rank`);
}

// ── Builds ───────────────────────────────────────────────────────────────

export async function searchBuilds({
  heroId,
  search,
  sortBy = 'favorites',
  limit = 5,
  updatedSince,
}) {
  return get('/v1/builds', {
    hero_id: heroId,
    search_name: search,
    sort_by: sortBy,
    sort_direction: 'desc',
    only_latest: 'true',
    language: 0, // English
    min_unix_timestamp: updatedSince,
    limit,
  });
}

const RANK_TTL = 6 * HOUR;
const rankCache = new Map(); // account id → { at, badge }

/**
 * Current rank badge for many accounts (0 = unranked or unknown), batched
 * 100 at a time and cached for a few hours. Protected accounts come back 0.
 */
export async function playerBadges(accountIds) {
  const now = Date.now();
  const wanted = [...new Set(accountIds)].filter((id) => {
    const hit = rankCache.get(id);
    return !hit || now - hit.at > RANK_TTL;
  });
  for (let i = 0; i < wanted.length; i += 100) {
    const chunk = wanted.slice(i, i + 100);
    const rows = await get('/v1/players/rank', { account_ids: chunk.join(',') });
    const got = new Map(rows.map((r) => [r.account_id, r.badge || 0]));
    for (const id of chunk) rankCache.set(id, { at: now, badge: got.get(id) || 0 });
  }
  return new Map(accountIds.map((id) => [id, rankCache.get(id)?.badge || 0]));
}

// ── Static assets (cached) ───────────────────────────────────────────────

const assetCache = new Map(); // key → { at, value }
const inflight = new Map(); // key → promise, so concurrent callers share one download

function refreshAsset(key, path) {
  if (!inflight.has(key)) {
    inflight.set(
      key,
      get(path)
        .then((value) => {
          assetCache.set(key, { at: Date.now(), value });
          return value;
        })
        .finally(() => inflight.delete(key))
    );
  }
  return inflight.get(key);
}

/**
 * A cached asset list. Once loaded it is always answered from memory: an
 * expired copy is served while a fresh one downloads in the background, so
 * autocomplete never waits on the network after the first load.
 */
async function cachedAsset(key, path) {
  const hit = assetCache.get(key);
  if (hit) {
    if (Date.now() - hit.at >= ASSET_TTL) refreshAsset(key, path).catch(() => {});
    return hit.value;
  }
  return refreshAsset(key, path);
}

/** Forget cached assets (tests). */
export function clearAssetCache() {
  assetCache.clear();
  inflight.clear();
  rankCache.clear();
}

/** Playable heroes as [{ id, name, image }], sorted by name. */
export async function heroes() {
  const all = await cachedAsset('heroes', '/v1/assets/heroes');
  return all
    .filter((h) => h.player_selectable && !h.disabled && !h.in_development)
    .map((h) => ({ id: h.id, name: h.name, image: h.images?.icon_image_small || null }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** Map of hero id → { name, image }, including retired heroes for old matches. */
export async function heroMap() {
  const all = await cachedAsset('heroes', '/v1/assets/heroes');
  return new Map(all.map((h) => [h.id, { name: h.name, image: h.images?.icon_image_small || null }]));
}

/** Hero name from the already-loaded list, for code that can't wait (the digest). */
export function cachedHeroName(id) {
  const all = assetCache.get('heroes')?.value;
  return all?.find((h) => h.id === id)?.name || null;
}

/** Map of shop item id → name. */
export async function itemNames() {
  const items = await cachedAsset('items', '/v1/assets/items/by-type/upgrade');
  return new Map(items.map((i) => [i.id, i.name]));
}

/** Rank tiers: [{ tier, name }], tier 0 = Obscurus. */
export async function rankTiers() {
  return cachedAsset('ranks', '/v1/assets/ranks');
}
