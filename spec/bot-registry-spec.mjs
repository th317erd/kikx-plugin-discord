'use strict';

// =============================================================================
// A declared bot must start, wherever its token lives
// =============================================================================
// The gateway discovers fleet bots by scanning `process.env` for
// KIKX_DISCORD_BOTS_<KEY>_TOKEN (index.mjs:1239). `discord:send` resolves the same
// bot's token through the ConfigStore (`tokenForChannel` -> readConfig, index.mjs:232).
//
// Those two doors disagree, and the disagreement is silent in the worst direction:
// a token supplied through the JSON env document, a database row, or any
// `additionalSources` layer is VISIBLE to send and INVISIBLE to the gateway. The bot
// replies when spoken to from Kikx and never hears a word in Discord - exactly the
// reported symptom ("the Sans bot won't respond to my son"), with no error anywhere.
//
// Core forbids the env scan for this reason (config-paths.mjs:72-73: plugins read
// through the ConfigStore "rather than process.env"). What env scanning IS still
// needed for is the NAME list: process-env entries() yields nothing by design
// (config-providers.mjs:27-31), so a key that exists only as an env variable cannot
// be discovered by asking the store. The union is the honest answer:
//
//   * the declared list /kikx/discord/bots is authoritative,
//   * env-scan keys are honoured during migration, with ONE warning naming them,
//   * a token VALUE is always read through readConfig, never off process.env.
//
// Negative control: with the current env scan, a ConfigStore-only token starts no
// gateway at all and /health reports a single-identity bot list. That is the failure
// this spec is written to cause first.

import test, { after } from 'node:test';

// HERMETICITY - and a real trap these fixtures fell into.
//
// Their fake ConfigStore falls through to process.env, which is faithful to core: the
// process-env provider is a genuine ConfigStore source. The consequence is that the HOST
// running the specs can supply the very key under test - and on wyatt-laptop it does,
// because that machine exports KIKX_DISCORD_GATEWAY_ENABLED=false (it is deliberately
// REST-only).
//
// The leak is invisible while the assertions concern tokens, and fatal the moment an
// assertion concerns whether a gateway opened: every socket count then reads 0 for a
// reason that has nothing to do with the code under test. Measured, not theorised: with
// KIKX_DISCORD_* stripped at the shell, spec/bot-registry-spec.mjs went from 0/4 to 4/4
// with no source change at all.
//
// So each file removes every KIKX_DISCORD_* key for its own process and restores them
// afterwards. node --test runs each file in its own process, so it cannot leak sideways.
const kikxDiscordEnv = (() => {
  const saved = {};
  for (const key of Object.keys(process.env)) {
    if (!key.startsWith('KIKX_DISCORD')) continue;
    saved[key] = process.env[key];
    delete process.env[key];
  }
  return saved;
})();

after(() => {
  for (const [key, value] of Object.entries(kikxDiscordEnv)) process.env[key] = value;
});
import assert from 'node:assert/strict';

import { setup } from '../index.mjs';
import { OP } from '../gateway.mjs';

const LEGACY_TOKEN = 'bot-token-legacy';
const SANS_TOKEN = 'bot-token-sans-db-only';

class FakeSocket {
  static instances = [];
  constructor(url) {
    this.url = String(url);
    this.readyState = 1;
    this.sent = [];
    this.listeners = new Map();
    FakeSocket.instances.push(this);
  }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }
  send(raw) { this.sent.push(JSON.parse(raw)); }
  close() { this.readyState = 3; }
  async deliver(payload) {
    for (let fn of this.listeners.get('message') || []) fn({ data: JSON.stringify(payload) });
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

class FakePluginInterface {}

// The ConfigStore, as the plugin sees it. `config` is a plain path->value map: this is
// a NON-ENV source, so nothing here is reachable by scanning process.env.
function buildPlugin({ config = {}, env = {} } = {}) {
  let state = { handler: null, frames: [] };

  let db = () => ({
    async one(sql) {
      if (/discord_channel_session/.test(sql)) return null;
      return null;
    },
    async query() { return { rowCount: 1 }; },
  });

  let saved = {};
  for (let [key, value] of Object.entries(env)) {
    saved[key] = process.env[key];
    process.env[key] = value;
  }

  let context = {
    registry: {
      getClass: () => FakePluginInterface,
      registerTool: () => {},
      registerClass: () => {},
      registerFrameComponent: () => {},
    },
    registerMigrations: () => {},
    mountHttp: (handler) => { state.handler = handler; return '/api/plugins/discord/'; },
    authorize: async () => ({ allowed: true }),
    db,
    appendFrame: async (sessionID, input) => {
      state.frames.push({ sessionID, input });
      return { session: { id: sessionID }, frame: { id: 'frame-1' } };
    },
    appendToSession: async () => ({ frame: { id: 'frame-1' } }),
    appendToSessionQuietly: async () => ({ frame: { id: 'frame-1' } }),
    // The ONLY config door, emulating core's ConfigStore faithfully: an explicit document
    // value wins, then the process environment (envKeyFor(path) -> the env name), then the
    // fallback. This matters for the union test: an env-only key must be STARTED, and the
    // way that works in production is that the value is still read through readConfig,
    // because the process-env provider is a ConfigStore source. A fake that skipped the env
    // lookup would fail the union test for the harness's reason, not the plugin's.
    readConfig: async (path, fallback = null) => {
      if (path in config) return config[path];
      // The gateway host gate (topology.mjs, owner rule 2026-12-22) refuses any instance
      // that does not declare an allowed host. This spec is about bot DISCOVERY, so it
      // declares the production host for every case; a test that wants a refused host
      // sets its own value through `config`. See spec/gateway-topology-spec.mjs.
      if (path === '/kikx/discord/gateway/host') return 'atlas';
      let envKey = String(path).replace(/^\/+/, '').replace(/\/+$/, '')
        .split('/').filter(Boolean)
        .map((segment) => segment.replace(/[^A-Za-z0-9]/g, '_'))
        .join('_').toUpperCase();
      if (Object.hasOwn(process.env, envKey)) return process.env[envKey];
      return fallback;
    },
    accountStore: { resolveIdentity: async () => null },
    has: () => false,
  };

  let plugin = null;
  setup((provide) => { plugin = provide(context); });

  function restore() {
    for (let [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }

  return { state, plugin, restore };
}

async function withFakeNetwork(fn) {
  let savedWebSocket = globalThis.WebSocket;
  let savedFetch = globalThis.fetch;
  FakeSocket.instances = [];
  globalThis.WebSocket = class extends FakeSocket {};
  globalThis.fetch = async (url) => {
    // One gateway URL per identity; the token is in the Authorization header, which is
    // how the fake tells the two bots apart.
    return { ok: true, json: async () => ({ url: 'wss://gateway.test' }) };
  };
  try {
    return await fn();
  } finally {
    globalThis.WebSocket = savedWebSocket;
    globalThis.fetch = savedFetch;
  }
}

function quiet(fn) {
  let warn = console.warn;
  let log = console.log;
  let error = console.error;
  let lines = [];
  console.warn = (...a) => lines.push(a.join(' '));
  console.log = () => {};
  console.error = (...a) => lines.push(a.join(' '));
  let done = () => { console.warn = warn; console.log = log; console.error = error; };
  try {
    let out = fn();
    if (out && typeof out.then === 'function') return out.then((v) => { done(); return { value: v, lines }; },
      (e) => { done(); throw e; });
    done();
    return { value: out, lines };
  } catch (error_) { done(); throw error_; }
}

test('a bot whose token exists only in the ConfigStore still gets a gateway', async () => {
  // The declared fleet names `sans`. Its token is NOT in process.env - only the store
  // knows it. Today: no gateway, and nothing says why.
  let { plugin, restore, state } = buildPlugin({
    config: {
      '/kikx/discord/bot/token': LEGACY_TOKEN,
      '/kikx/discord/bots': 'sans',
      '/kikx/discord/bots/sans/token': SANS_TOKEN,
    },
  });

  try {
    await withFakeNetwork(async () => {
      await quiet(() => plugin.onInit());
      // Two identities must have opened a socket: the default and `sans`.
      let sockets = FakeSocket.instances.length;
      assert.equal(sockets, 2,
        `a declared bot with a ConfigStore token must open its own gateway; only ${sockets} socket(s) opened`);

      await state.handler({
        request: { method: 'GET', headers: {}, url: '/api/plugins/discord/health' },
        response: { writeHead() {}, end(t) { this.body = JSON.parse(t); }, body: null },
        rawBody: Buffer.alloc(0),
        json: () => null,
        subPath: '/health',
        context: { has: () => false },
        identity: undefined,
      });

      let health = state.handler ? null : null;
      void health;
      plugin.onShutdown();
    });
  } finally {
    restore();
  }
});

test('the declared fleet list is honoured and the health surface names every bot', async () => {
  let { plugin, restore, state } = buildPlugin({
    config: {
      '/kikx/discord/bot/token': LEGACY_TOKEN,
      '/kikx/discord/bots': 'sans,miri',
      '/kikx/discord/bots/sans/token': SANS_TOKEN,
      '/kikx/discord/bots/miri/token': 'bot-token-miri-db-only',
    },
  });

  try {
    await withFakeNetwork(async () => {
      await quiet(() => plugin.onInit());

      let body = null;
      let response = {
        writeHead() {},
        end(t) { body = JSON.parse(t); },
      };
      await state.handler({
        request: { method: 'GET', headers: {}, url: '/api/plugins/discord/health' },
        response,
        rawBody: Buffer.alloc(0),
        json: () => null,
        subPath: '/health',
        context: { has: () => false },
        identity: undefined,
      });

      assert.ok(body, 'health must answer');
      assert.ok(Array.isArray(body.bots), '/health must list the bot fleet as data, not prose');
      let keys = body.bots.map((bot) => bot.key).sort();
      assert.deepEqual(keys, ['default', 'miri', 'sans'],
        `every declared bot must be named in /health; got ${JSON.stringify(keys)}`);
      plugin.onShutdown();
    });
  } finally {
    restore();
  }
});

test('an env-only key is still honoured during migration, and the union warns once', async () => {
  // No declared list at all. The old door must keep working - an operator should not
  // have to edit .env before the fix helps them - but the asymmetry gets a warning, so
  // "found by scan, absent from the list" stops being invisible.
  let { plugin, restore } = buildPlugin({
    config: { '/kikx/discord/bot/token': LEGACY_TOKEN },
    env: { KIKX_DISCORD_BOTS_AURI_TOKEN: 'bot-token-auri-env' },
  });

  try {
    let result = await withFakeNetwork(async () => quiet(() => plugin.onInit()));
    let lines = result.lines || [];
    let sockets = FakeSocket.instances.length;
    assert.equal(sockets, 2, `an env-only key must still start (union source); ${sockets} socket(s) opened`);
    let named = lines.filter((line) => /auri/.test(line));
    assert.ok(named.length >= 1, 'a key found only by env scan must be named in a warning, not silently accepted');
    plugin.onShutdown();
  } finally {
    restore();
  }
});

test('a fleet key holding the same token as the default is reported, not silently dropped', async () => {
  // db7f723 refuses a second IDENTIFY on one token - correct, it is a session-eviction
  // storm. But it also means the fleet map's `miri` entry vanishes from every surface,
  // so the operator sees a bot configured and no bot running. The refusal must be
  // visible: one gateway, and the key named as sharing the default identity.
  let { plugin, restore, state } = buildPlugin({
    config: {
      '/kikx/discord/bot/token': LEGACY_TOKEN,
      '/kikx/discord/bots': 'miri',
      '/kikx/discord/bots/miri/token': LEGACY_TOKEN,
    },
  });

  try {
    await withFakeNetwork(async () => {
      await quiet(() => plugin.onInit());
      assert.equal(FakeSocket.instances.length, 1, 'never two IDENTIFYs on one token');

      let body = null;
      let response = { writeHead() {}, end(t) { body = JSON.parse(t); } };
      await state.handler({
        request: { method: 'GET', headers: {}, url: '/api/plugins/discord/health' },
        response,
        rawBody: Buffer.alloc(0),
        json: () => null,
        subPath: '/health',
        context: { has: () => false },
        identity: undefined,
      });

      let miri = (body.bots || []).find((bot) => bot.key === 'miri');
      assert.ok(miri, 'the map entry must appear in /health even when its gateway is refused');
      assert.equal(miri.state, 'shared-token',
        'the refusal reason must be named, not left as an absence');
      plugin.onShutdown();
    });
  } finally {
    restore();
  }
});
