import { EmbedBuilder, SlashCommandBuilder } from 'discord.js';
import { displayName, rememberUser } from '../db/database.js';
import { logger } from '../util/logger.js';
import { addPeriodOption, getWindow, medal, formatDuration } from './_shared.js';
import {
  resolveAccount,
  parseAccountId,
  matchHistory,
  playerRank,
  searchBuilds,
  playerBadges,
  heroes,
  heroMap,
  itemNames,
  rankTiers,
} from '../deadlock/api.js';
import { trackPlayer, untrackPlayer, getTracked, listTracked, trackedForUser } from '../deadlock/store.js';
import {
  DEADLOCK_COLOR,
  summarize,
  entriesSince,
  winRate,
  kdaRatio,
  souls,
  rankName,
  modeLabel,
  rankBuilds,
  categoryName,
} from '../deadlock/format.js';

const profileUrl = (accountId) => `https://statlocker.gg/profile/${accountId}`;

const deadlock = {
  data: new SlashCommandBuilder()
    .setName('deadlock')
    .setDescription('Deadlock match tracking, stats and builds')
    .addSubcommand((sub) =>
      sub
        .setName('track')
        .setDescription('Track a Steam account: its matches go on the live board')
        .addStringOption((o) =>
          o
            .setName('profile')
            .setDescription('Steam profile URL, SteamID or Steam name; separate several with commas')
            .setRequired(true)
        )
        .addUserOption((o) =>
          o.setName('user').setDescription('The Discord member this account belongs to (one profile only)')
        )
    )
    .addSubcommand((sub) =>
      sub
        .setName('untrack')
        .setDescription('Stop tracking an account')
        .addStringOption((o) =>
          o
            .setName('profile')
            .setDescription('Steam name, profile URL or SteamID of a tracked account')
            .setRequired(true)
        )
    )
    .addSubcommand((sub) => sub.setName('list').setDescription('Show every tracked account'))
    .addSubcommand((sub) =>
      addPeriodOption(
        sub
          .setName('stats')
          .setDescription("A player's record, K/D/A, heroes and rank")
          .addUserOption((o) => o.setName('user').setDescription('Whose stats (defaults to you)'))
          .addStringOption((o) =>
            o.setName('player').setDescription('Or any Steam profile URL, SteamID or name')
          )
      )
    )
    .addSubcommand((sub) =>
      addPeriodOption(
        sub.setName('group').setDescription('Every tracked player side by side')
      )
    )
    .addSubcommand((sub) =>
      sub
        .setName('builds')
        .setDescription('Most popular community builds for a hero')
        .addStringOption((o) =>
          o.setName('hero').setDescription('Hero').setRequired(true).setAutocomplete(true)
        )
        .addStringOption((o) => o.setName('search').setDescription('Words in the build name'))
        .addStringOption((o) =>
          o
            .setName('sort')
            .setDescription('Ranking (default: recommended)')
            .addChoices(
              { name: 'Recommended (author rank, recently updated, well kept)', value: 'recommended' },
              { name: 'Popular this week', value: 'weekly_favorites' },
              { name: 'Most favorited ever', value: 'favorites' },
              { name: 'Recently updated', value: 'updated_at' }
            )
        )
    ),

  async autocomplete(interaction) {
    const typed = interaction.options.getFocused().trim().toLowerCase();
    let list = [];
    try {
      // Discord drops an autocomplete answer after 3 seconds; never wait that long.
      list = await Promise.race([
        heroes(),
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error('hero list still loading')), 2500)
        ),
      ]);
    } catch (err) {
      logger.warn(`Deadlock hero list for autocomplete failed: ${err.message}`);
    }
    await interaction.respond(heroChoices(list, typed));
  },

  async execute(interaction) {
    const sub = interaction.options.getSubcommand();
    if (sub === 'track') return execTrack(interaction);
    if (sub === 'untrack') return execUntrack(interaction);
    if (sub === 'list') return execList(interaction);
    if (sub === 'stats') return execStats(interaction);
    if (sub === 'group') return execGroup(interaction);
    return execBuilds(interaction);
  },
};

/** Autocomplete choices: names starting with the text first, then containing it. */
export function heroChoices(list, typed) {
  const starts = list.filter((h) => h.name.toLowerCase().startsWith(typed));
  const contains = list.filter(
    (h) => !h.name.toLowerCase().startsWith(typed) && h.name.toLowerCase().includes(typed)
  );
  return [...starts, ...contains].slice(0, 25).map((h) => ({ name: h.name, value: String(h.id) }));
}

// ── track / untrack / list ───────────────────────────────────────────────

async function execTrack(interaction) {
  await interaction.deferReply();
  const queries = interaction.options
    .getString('profile')
    .split(',')
    .map((q) => q.trim())
    .filter(Boolean);
  // A Discord member only makes sense for a single account.
  const user = queries.length === 1 ? interaction.options.getUser('user') : null;
  if (user) rememberUser(user.id, user.username);

  const added = [];
  const already = [];
  const missing = [];
  for (const query of queries.slice(0, 25)) {
    const account = await resolveAccount(query).catch(() => null);
    if (!account) {
      missing.push(query);
      continue;
    }
    const isNew = trackPlayer({
      accountId: account.accountId,
      userId: user?.id || null,
      steamName: account.name,
      addedBy: interaction.user.id,
    });
    const name = account.name || getTracked(account.accountId)?.steam_name;
    const who = (name ? `**${name}**` : `account ${account.accountId}`) +
      (user ? ` (<@${user.id}>)` : '');
    (isNew ? added : already).push(who);
  }

  const lines = [];
  if (added.length) {
    lines.push(`👁️ Now tracking ${added.join(', ')}. Their matches will appear on the live board.`);
  }
  if (already.length) lines.push(`Already tracked (details updated): ${already.join(', ')}.`);
  if (missing.length) {
    lines.push(
      `Couldn't find a Deadlock player for ${missing.map((q) => `**${q}**`).join(', ')}. ` +
        'A Steam profile URL or SteamID always works.'
    );
  }
  if (queries.length > 25) lines.push(`Only the first 25 were processed.`);
  return interaction.editReply({ content: lines.join('\n'), allowedMentions: { parse: [] } });
}

/** A tracked row matching an id, URL or (case-insensitive) Steam name. */
function findTracked(query) {
  const id = parseAccountId(query);
  if (id) return getTracked(id);
  const q = query.toLowerCase();
  return listTracked().find((p) => p.steam_name?.toLowerCase() === q) || null;
}

async function execUntrack(interaction) {
  const query = interaction.options.getString('profile').trim();
  const row = findTracked(query);
  if (!row || !untrackPlayer(row.account_id)) {
    return interaction.reply({ content: `Nobody tracked matches **${query}**.`, ephemeral: true });
  }
  return interaction.reply(`🗑️ Stopped tracking **${row.steam_name || row.account_id}**.`);
}

async function execList(interaction) {
  const rows = listTracked();
  const embed = new EmbedBuilder().setColor(DEADLOCK_COLOR).setTitle('🔫 Tracked Deadlock players');
  embed.setDescription(
    rows.length
      ? rows
          .map(
            (p) =>
              `[${p.steam_name || p.account_id}](${profileUrl(p.account_id)})` +
              (p.user_id ? ` · <@${p.user_id}>` : '')
          )
          .join('\n')
          .slice(0, 4000)
      : '_Nobody yet. `/deadlock track` a Steam profile._'
  );
  return interaction.reply({ embeds: [embed], allowedMentions: { parse: [] } });
}

// ── stats ────────────────────────────────────────────────────────────────

/** Which accounts a stats request is about: { accounts: [id], name } or null. */
async function statsTarget(interaction) {
  const player = interaction.options.getString('player')?.trim();
  if (player) {
    const account = await resolveAccount(player).catch(() => null);
    return account && { accounts: [account.accountId], name: account.name || player };
  }
  const user = interaction.options.getUser('user') || interaction.user;
  const rows = trackedForUser(user.id);
  if (rows.length === 0) return { accounts: [], name: null, user };
  const member = await interaction.guild?.members.fetch(user.id).catch(() => null);
  return {
    accounts: rows.map((r) => r.account_id),
    name: member?.displayName || displayName(user.id),
    user,
  };
}

async function execStats(interaction) {
  await interaction.deferReply();
  const target = await statsTarget(interaction);
  if (!target) {
    return interaction.editReply("Couldn't find that player. A Steam profile URL or SteamID always works.");
  }
  if (target.accounts.length === 0) {
    const self = target.user.id === interaction.user.id;
    return interaction.editReply(
      `${self ? "You don't" : `<@${target.user.id}> doesn't`} have a Steam account linked. ` +
        '`/deadlock track profile:<Steam URL> user:@them` links one, or use `player:` for a one-off lookup.'
    );
  }

  const window = getWindow(interaction);
  const sinceSec = Math.floor(window.since / 1000);
  const [histories, rank, tiers, heroInfo] = await Promise.all([
    Promise.all(target.accounts.map((id) => matchHistory(id))),
    playerRank(target.accounts[0]).catch(() => null),
    rankTiers().catch(() => []),
    heroMap().catch(() => new Map()),
  ]).catch((err) => [null, err]);
  if (!histories) {
    return interaction.editReply('The Deadlock API is not answering right now. Try again in a bit.');
  }

  const entries = entriesSince(histories.flat(), sinceSec);
  const s = summarize(entries);
  const heroName = (id) => heroInfo.get(id)?.name || `Hero ${id}`;
  const label = window.label.charAt(0).toUpperCase() + window.label.slice(1);
  const embed = new EmbedBuilder()
    .setColor(DEADLOCK_COLOR)
    .setTitle(`🔫 ${target.name}: Deadlock`)
    .setURL(profileUrl(target.accounts[0]))
    .setAuthor({ name: `📅 ${window.range === 'all time' ? 'All time' : `${label} · ${window.range}`}` })
    .setFooter({ text: 'Data: deadlock-api.com · recent matches can take a few minutes to appear' });

  const rankText = rank?.badge ? rankName(rank.badge, tiers) : null;
  if (s.games === 0) {
    embed.setDescription(`_No matches in this period._${rankText ? `\nRank: **${rankText}**` : ''}`);
    return interaction.editReply({ embeds: [embed] });
  }

  const avg = (n) => (n / s.games).toFixed(1);
  const top = s.heroes[0] && heroInfo.get(s.heroes[0].heroId);
  if (top?.image) embed.setThumbnail(top.image);
  embed.setDescription(
    `**${s.games}** matches${s.brawl ? ` (${s.brawl} Street Brawl)` : ''} · ` +
      `${formatDuration(s.seconds * 1000)} played`
  );
  embed.addFields(
    { name: 'Record', value: `${s.wins}W – ${s.losses}L (${winRate(s.wins, s.games)})`, inline: true },
    {
      name: 'Avg K/D/A',
      value: `${avg(s.kills)} / ${avg(s.deaths)} / ${avg(s.assists)} (KDA ${kdaRatio(s.kills, s.deaths, s.assists)})`,
      inline: true,
    },
    { name: 'Avg souls', value: souls(Math.round(s.netWorth / s.games)), inline: true }
  );
  if (rankText) embed.addFields({ name: 'Rank', value: rankText, inline: true });
  embed.addFields({
    name: 'Heroes',
    value: s.heroes
      .slice(0, 5)
      .map((h) => `**${heroName(h.heroId)}** · ${h.games} games · ${winRate(h.wins, h.games)} WR`)
      .join('\n'),
    inline: false,
  });
  if (s.best) {
    const b = s.best;
    embed.addFields({
      name: 'Best game',
      value:
        `**${heroName(b.hero_id)}** ${b.player_kills}/${b.player_deaths}/${b.player_assists}` +
        ` · ${souls(b.net_worth)} souls · ${b.match_result === b.player_team ? 'Win' : 'Loss'}` +
        ` · ${modeLabel(b.game_mode, b.match_mode)} · <t:${b.start_time}:d>`,
      inline: false,
    });
  }
  return interaction.editReply({ embeds: [embed] });
}

// ── group ────────────────────────────────────────────────────────────────

async function execGroup(interaction) {
  await interaction.deferReply();
  const tracked = listTracked();
  if (tracked.length === 0) {
    return interaction.editReply('Nobody is tracked yet. `/deadlock track` a Steam profile.');
  }
  const window = getWindow(interaction);
  const sinceSec = Math.floor(window.since / 1000);
  const heroInfo = await heroMap().catch(() => new Map());

  // One row per person: a member's accounts merge, unlinked accounts stand alone.
  const people = new Map();
  for (const p of tracked) {
    const key = p.user_id || `acct:${p.account_id}`;
    const person = people.get(key) || {
      name: p.user_id ? displayName(p.user_id) : p.steam_name || String(p.account_id),
      entries: [],
    };
    try {
      person.entries.push(...entriesSince(await matchHistory(p.account_id), sinceSec));
    } catch {
      person.failed = true;
    }
    people.set(key, person);
  }

  const rows = [...people.values()]
    .map((p) => ({ ...p, s: summarize(p.entries) }))
    .filter((p) => p.s.games > 0)
    .sort((a, b) => b.s.games - a.s.games || b.s.wins - a.s.wins);

  const label = window.label.charAt(0).toUpperCase() + window.label.slice(1);
  const embed = new EmbedBuilder()
    .setColor(DEADLOCK_COLOR)
    .setTitle('🔫 Deadlock: the group')
    .setAuthor({ name: `📅 ${window.range === 'all time' ? 'All time' : `${label} · ${window.range}`}` })
    .setFooter({ text: 'Data: deadlock-api.com' });
  if (rows.length === 0) {
    embed.setDescription('_No tracked matches in this period._');
    return interaction.editReply({ embeds: [embed] });
  }
  embed.setDescription(
    rows
      .map((p, i) => {
        const s = p.s;
        const fav = s.heroes[0] && (heroInfo.get(s.heroes[0].heroId)?.name || '');
        return (
          `${medal(i)} **${p.name}**: ${s.games} games · ${s.wins}W–${s.losses}L ` +
          `(${winRate(s.wins, s.games)}) · KDA ${kdaRatio(s.kills, s.deaths, s.assists)}` +
          (fav ? ` · mostly ${fav}` : '')
        );
      })
      .join('\n')
      .slice(0, 4000)
  );

  const all = rows.flatMap((p) => p.entries.map((e) => ({ ...e, who: p.name })));
  const best = summarize(all).best;
  if (best) {
    embed.addFields({
      name: 'Game of the period',
      value:
        `**${best.who}** on ${heroInfo.get(best.hero_id)?.name || 'a hero'}: ` +
        `${best.player_kills}/${best.player_deaths}/${best.player_assists}, ${souls(best.net_worth)} souls` +
        ` (${best.match_result === best.player_team ? 'won' : 'lost'}) · <t:${best.start_time}:d>`,
    });
  }
  return interaction.editReply({ embeds: [embed] });
}

// ── builds ───────────────────────────────────────────────────────────────

async function execBuilds(interaction) {
  await interaction.deferReply();
  const heroInput = interaction.options.getString('hero').trim();
  let list;
  try {
    list = await heroes();
  } catch (err) {
    logger.warn(`Deadlock hero list for /deadlock builds failed: ${err.message}`);
    return interaction.editReply(`Couldn't load the hero list from the Deadlock API (${err.message}).`);
  }
  const hero =
    list.find((h) => String(h.id) === heroInput) ||
    list.find((h) => h.name.toLowerCase() === heroInput.toLowerCase()) ||
    list.find((h) => h.name.toLowerCase().includes(heroInput.toLowerCase()));
  if (!hero) return interaction.editReply(`No hero called **${heroInput}**.`);

  const sortBy = interaction.options.getString('sort') || 'recommended';
  const search = interaction.options.getString('search')?.trim() || undefined;
  let ranked;
  let tiers;
  let items;
  try {
    let pool;
    if (sortBy === 'recommended') {
      // Three views of the same hero: all-time favorites (skews old), the
      // most-edited builds (actively maintained guides) and the freshest
      // updates. rankBuilds weighs author rank, age and standing across them.
      const [all, maintained, recent] = await Promise.all([
        searchBuilds({ heroId: hero.id, search, sortBy: 'favorites', limit: 50 }),
        searchBuilds({ heroId: hero.id, search, sortBy: 'version', limit: 50 }),
        searchBuilds({ heroId: hero.id, search, sortBy: 'updated_at', limit: 100 }),
      ]);
      pool = [...maintained, ...recent, ...all];
    } else {
      pool = await searchBuilds({ heroId: hero.id, search, sortBy, limit: 5 });
    }
    const [badges, rankList, itemMap] = await Promise.all([
      playerBadges(pool.map((b) => b.hero_build.author_account_id)).catch(() => new Map()),
      rankTiers().catch(() => []),
      itemNames().catch(() => new Map()),
    ]);
    tiers = rankList;
    items = itemMap;
    ranked = rankBuilds(pool, badges);
    if (sortBy !== 'recommended') {
      // Keep the API's own order for the explicit sorts; rankBuilds only annotates.
      const order = new Map(pool.map((b, i) => [b.hero_build.hero_build_id, i]));
      ranked.sort((a, b) => order.get(a.build.hero_build.hero_build_id) - order.get(b.build.hero_build.hero_build_id));
    }
    ranked = ranked.slice(0, 5);
  } catch (err) {
    logger.warn(`/deadlock builds failed: ${err.message}`);
    return interaction.editReply('The Deadlock API is not answering right now. Try again in a bit.');
  }
  if (ranked.length === 0) {
    return interaction.editReply(`No builds for **${hero.name}**${search ? ` matching "${search}"` : ''}.`);
  }

  const sortLabel = {
    recommended: 'recommended',
    weekly_favorites: 'popular this week',
    favorites: 'most favorited ever',
    updated_at: 'recently updated',
  }[sortBy];
  const embed = new EmbedBuilder()
    .setColor(DEADLOCK_COLOR)
    .setTitle(`🛠️ ${hero.name} builds: ${sortLabel}`)
    .setFooter({
      text:
        (sortBy === 'recommended'
          ? 'Ranked by author rank, how recently updated, and favorites or upkeep · '
          : '') + 'Data: deadlock-api.com',
    });
  if (hero.image) embed.setThumbnail(hero.image);

  ranked.forEach((r, i) => {
    const hb = r.build.hero_build;
    const author = rankName(r.badge, tiers);
    embed.addFields({
      name: `${i + 1}. ${hb.name || 'Untitled'}`.slice(0, 256),
      value:
        `ID \`${hb.hero_build_id}\` · by ${author ? `a **${author}** player` : 'an unranked player'}` +
        (r.favorites ? ` · ★ ${r.favorites.toLocaleString()}` : '') +
        (r.versions >= 10 ? ` · ${r.versions.toLocaleString()} edits` : '') +
        ` · updated <t:${hb.last_updated_timestamp}:R>`,
    });
  });

  // Item list for the top build, one line per category.
  const top = ranked[0].build.hero_build;
  const lines = (top.details?.mod_categories || [])
    .map((c) => {
      const names = c.mods.map((m) => items.get(m.ability_id)).filter(Boolean);
      return names.length ? `**${categoryName(c.name)}**: ${names.join(', ')}` : null;
    })
    .filter(Boolean);
  if (lines.length) {
    let value = '';
    for (const line of lines) {
      if ((value + line).length > 1000) break;
      value += `${line}\n`;
    }
    embed.addFields({ name: `Items in #1`, value: value.trim() });
  }
  return interaction.editReply({ embeds: [embed] });
}

export default [deadlock];
