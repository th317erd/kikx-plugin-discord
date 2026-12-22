'use strict';

// =============================================================================
// The bot fleet — one declared list, one door for tokens
// =============================================================================
// Two bots in one Discord server is not an enhancement, it is the reported
// requirement: a son talks to Sans in one channel while the owner talks to Miri in
// another. Discord delivers a message only to the bot reading it, so that needs one
// gateway per identity — and therefore a way to SAY which identities exist.
//
// Two defects shaped this file, both measured:
//
// 1. Discovery scanned `process.env` for KIKX_DISCORD_BOTS_<KEY>_TOKEN (index.mjs:1239)
//    while every outbound send resolved the same bot through the ConfigStore
//    (`tokenForChannel` -> readConfig, index.mjs:232). A token supplied by the JSON env
//    document, a database row, or an `additionalSources` layer was therefore visible to
//    `discord:send` and invisible to the gateway: the bot answered when addressed from
//    Kikx and never heard a word in Discord, with no error on any surface. Core forbids
//    the scan for exactly this reason (config-paths.mjs:72-73). This module reads every
//    token VALUE through `readConfig`.
//
// 2. An env scan can never be *replaced* by asking the store, because the process-env
//    provider deliberately yields no entries — an env key name cannot be reversed to a
//    property path (config-providers.mjs:27-31). So the scan survives as a UNION source
//    for NAMES only, with one warning naming any key found that way. An operator's
//    existing .env keeps working, and the asymmetry stops being silent.
//
// The `shared-token` state answers a third, quieter failure. db7f723 refuses to open a
// second gateway on the same token — correct, because Discord evicts the first session
// with code 4000. But refusing by `continue`-ing out of the loop also erased the key
// from every surface: the operator saw a bot configured in the map and no bot running
// anywhere. A refused key is still a bot and is reported as such.

export const BOTS_LIST_PATH = '/kikx/discord/bots';
export const BOTS_TOKEN_PATH_PREFIX = '/kikx/discord/bots';
export const LEGACY_BOT_KEY = 'default';

// Anything the binding table accepts, so a key that can be bound can also be started.
export const BOT_KEY_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/i;

// States a fleet entry can be in. `active` means a gateway was opened for it;
// `shared-token` means it names the default identity and must NOT open a second socket.
export const BOT_STATE = Object.freeze({
  ACTIVE: 'active',
  SHARED_TOKEN: 'shared-token',
  DEAD: 'dead',
  MISSING_TOKEN: 'missing-token',
});

export function botTokenPath(botKey) {
  return `${BOTS_TOKEN_PATH_PREFIX}/${botKey}/token`;
}

// Two keys that differ only by `-` vs `_` resolve to ONE env variable name, because
// envKeyFor collapses both to `_` (property-path.mjs:27). They are the same identity
// and must be deduped as such, or the same token is opened twice.
export function canonicalBotKey(botKey) {
  return String(botKey ?? '').trim().toLowerCase().replace(/-/g, '_');
}

// Recover a bot key from an environment variable name, or null.
// Only the key NAME comes from here; the value is discarded and re-read through
// readConfig so a token can never enter the plugin by two different doors.
export function botKeyFromEnvName(name) {
  let match = /^KIKX_DISCORD_BOTS_([A-Z0-9_]+)_TOKEN$/.exec(String(name ?? ''));
  if (!match) return null;
  let key = match[1].toLowerCase();
  // `KIKX_DISCORD_BOTS_TOKEN` is the list variable itself (envKeyFor of the list path),
  // not a bot called "token". A bare BOTS_TOKEN would be parsed as key "token".
  if (key === '') return null;
  return key;
}

// The declared list. Accepts a comma/whitespace separated string (what an env variable
// can hold) or an array (what a JSON config document can hold).
export function parseBotList(value) {
  if (value === null || value === undefined) return [];
  let parts = Array.isArray(value) ? value : String(value).split(/[,\s]+/);
  let keys = [];
  for (let part of parts) {
    let key = String(part ?? '').trim();
    if (!key) continue;
    if (!BOT_KEY_PATTERN.test(key)) continue;
    if (key.toLowerCase() === LEGACY_BOT_KEY) continue;
    keys.push(key);
  }
  return keys;
}

// Keys present in the environment, as names only.
export function envBotKeys(env = process.env) {
  let keys = [];
  for (let name of Object.keys(env || {})) {
    let key = botKeyFromEnvName(name);
    if (!key) continue;
    if (key === LEGACY_BOT_KEY) continue;
    // The list variable itself is KIKX_DISCORD_BOTS (envKeyFor('/kikx/discord/bots')),
    // which this regex does not match, so no exclusion is needed for it here.
    keys.push(key);
  }
  return keys;
}

// -----------------------------------------------------------------------------
// Discovery
// -----------------------------------------------------------------------------
// Returns the fleet plus the warnings the caller should log ONCE. It never throws and
// never mutates process.env: a config fault becomes a named entry, because an absent
// bot and a broken bot must not look the same.
export async function discoverBots({ readConfig, env = process.env, legacyToken = null, log = null } = {}) {
  if (typeof readConfig !== 'function') throw new TypeError('discoverBots needs readConfig()');
  let warnings = [];
  let warn = (message) => { warnings.push(message); if (typeof log === 'function') log('warn', message); };

  let declaredRaw = null;
  try { declaredRaw = await readConfig(BOTS_LIST_PATH, null); }
  catch (error) { warn(`could not read the bot list ${BOTS_LIST_PATH}: ${error?.message || error}`); }
  let declared = parseBotList(declaredRaw);

  let scanned = envBotKeys(env);

  // Union, list first, deduped by canonical key. A hyphenated declared key wins over the
  // underscored name an env scan recovers, because the declared spelling is the one an
  // operator can bind a channel to (channel-bindings.mjs:24 accepts both, envKeyFor does not
  // distinguish them).
  let order = [];
  let byCanonical = new Map();
  for (let key of declared) {
    let canonical = canonicalBotKey(key);
    if (byCanonical.has(canonical)) continue;
    byCanonical.set(canonical, { key, source: 'list' });
    order.push(canonical);
  }
  let scanOnly = [];
  for (let key of scanned) {
    let canonical = canonicalBotKey(key);
    if (byCanonical.has(canonical)) continue;
    byCanonical.set(canonical, { key, source: 'env' });
    order.push(canonical);
    scanOnly.push(key);
  }

  if (scanOnly.length > 0) {
    warn(`bot(s) found only by scanning the environment: ${scanOnly.sort().join(', ')}`
      + ` — declare them in ${BOTS_LIST_PATH} so their tokens resolve through the ConfigStore`
      + ' (an env-only key cannot be seen by anything that reads config)');
  }

  let legacy = typeof legacyToken === 'string' ? legacyToken.trim() : '';
  let bots = [];
  for (let canonical of order) {
    let { key, source } = byCanonical.get(canonical);
    let token = null;
    try { token = await readConfig(botTokenPath(key), null); }
    catch (error) { token = null; }
    if (typeof token !== 'string' || !token.trim()) {
      bots.push({
        key,
        source,
        token: null,
        state: BOT_STATE.MISSING_TOKEN,
        note: `no token at ${botTokenPath(key)}`,
      });
      warn(`${key}: no token at ${botTokenPath(key)}; this bot will not open a gateway`);
      continue;
    }
    token = token.trim();
    // The dedupe db7f723 introduced, kept exactly and made visible. Two IDENTIFYs on one
    // token is a session-eviction storm; one bot, not two.
    if (legacy && token === legacy) {
      bots.push({
        key,
        source,
        token: null,
        state: BOT_STATE.SHARED_TOKEN,
        note: `shares the default bot's token, so no second gateway is opened for it`,
      });
      continue;
    }
    bots.push({ key, source, token, state: BOT_STATE.ACTIVE, note: null });
  }

  return { bots, warnings, declared, scanned };
}

// -----------------------------------------------------------------------------
// Reporting
// -----------------------------------------------------------------------------
// The shape /health and /status publish. Names and states only: a token in a health
// body is a token in a log.
export function describeBot(bot, live = null) {
  let status = live && typeof live.status === 'function' ? live.status() : null;
  let running = bot.state === BOT_STATE.ACTIVE;
  let state = bot.state;
  if (running) {
    if (status?.ready === true) state = 'ready';
    else if (status?.fatal) state = 'fatal';
    else if (status) state = 'connecting';
    else state = 'starting';
  }
  return {
    key: bot.key,
    source: bot.source,
    state,
    ready: status?.ready === true,
    userId: status?.userId ?? null,
    socketOpen: status?.socketOpen ?? false,
    attempt: status?.attempt ?? null,
    fatal: status?.fatal ?? null,
    note: bot.note ?? null,
  };
}

// ready | degraded | down, plus the keys that made it not-ready.
export function summarizeFleet(entries) {
  let list = Array.isArray(entries) ? entries : [];
  let active = list.filter((entry) => entry.state !== BOT_STATE.SHARED_TOKEN);
  let ready = active.filter((entry) => entry.ready === true);
  let broken = active.filter((entry) => entry.ready !== true).map((entry) => entry.key);
  let state;
  if (ready.length === 0) state = 'down';
  else if (broken.length === 0) state = 'ready';
  else state = 'degraded';
  return { state, ready: ready.length, total: active.length, broken };
}
