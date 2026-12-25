'use strict';

// =============================================================================
// A dead bot must be visible, and named
// =============================================================================
// The reported symptom: "the Sans bot won't respond to my son". Sans is configured, its
// channel is bound, `discord:send` can speak as it - and nothing on any surface said its
// gateway never opened. /health answered `gatewayState: ready` because it described ONE
// identity (the default bot) and Sans was never part of that answer.
//
// DiscordGateway.start() does not throw on a rejected token: it catches, latches `fatal`
// and returns (gateway.mjs:161-177, status().fatal at gateway.mjs:478). So the try/catch
// around the extra start could never report it, and the only trace was a log line.
//
// What /health must now say, without reading a log file:
//   1. `gatewayState` still describes the DEFAULT identity, unchanged, so deploy.sh keeps
//      meaning what it meant.
//   2. `botsState` describes the FLEET: ready | degraded | down.
//   3. The broken bot is NAMED (`botsBroken`), and its entry carries the fatal reason.
//   4. `/health` stays credential-free: names and states only, never a token.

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

const LEGACY_TOKEN = 'tok-legacy-aaaaaaaa';
const SANS_TOKEN = 'tok-sans-bbbbbbbb';
const MIRI_TOKEN = 'tok-miri-cccccccc';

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

// `rejected` is a set of tokens whose gateway URL request answers 401. That is the exact
// path measured in the architecture report: fetch -> !ok -> throw error with .fatal, which
// start() catches and latches rather than propagating.
function buildPlugin({ config = {}, rejected = new Set() } = {}) {
  let state = { handler: null, bodies: [] };

  let context = {
    registry: {
      getClass: () => FakePluginInterface,
      registerTool: () => {}, registerClass: () => {}, registerFrameComponent: () => {},
    },
    registerMigrations: () => {},
    mountHttp: (handler) => { state.handler = handler; return '/api/plugins/discord/'; },
    authorize: async () => ({ allowed: true }),
    db: () => ({ async one() { return null; }, async query() { return { rowCount: 1 }; } }),
    appendFrame: async () => ({ session: {}, frame: { id: 'frame-1' } }),
    appendToSession: async () => ({ frame: { id: 'frame-1' } }),
    appendToSessionQuietly: async () => ({ frame: { id: 'frame-1' } }),
    readConfig: async (path, fallback = null) => {
      if (path in config) return config[path];
      // The gateway host gate (topology.mjs, owner rule 2026-12-22) refuses any instance
      // that does not declare an allowed host. This spec is about per-bot HEALTH, so it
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

  async function getHealth() {
    let code = null;
    let body = null;
    await state.handler({
      request: { method: 'GET', headers: {}, url: '/api/plugins/discord/health' },
      response: { writeHead(c) { code = c; }, end(t) { body = t ? JSON.parse(t) : null; } },
      rawBody: Buffer.alloc(0),
      json: () => null,
      subPath: '/health',
      context: { has: () => false },
      identity: undefined,
    });
    return { status: code, body };
  }

  return { state, plugin, getHealth };
}

async function withFakeNetwork({ rejected = new Set() } = {}, fn) {
  let savedWebSocket = globalThis.WebSocket;
  let savedFetch = globalThis.fetch;
  FakeSocket.instances = [];
  globalThis.WebSocket = class extends FakeSocket {};
  globalThis.fetch = async (url, options) => {
    let token = String(options?.headers?.Authorization || '').replace(/^Bot /, '');
    if (rejected.has(token))
      return { ok: false, status: 401, text: async () => '{"message":"401: Unauthorized","code":0}' };
    return { ok: true, json: async () => ({ url: 'wss://gateway.test' }), text: async () => '' };
  };
  try { return await fn(); } finally {
    globalThis.WebSocket = savedWebSocket;
    globalThis.fetch = savedFetch;
  }
}

function quiet(fn) {
  let warn = console.warn, log = console.log, error = console.error;
  console.warn = () => {}; console.log = () => {}; console.error = () => {};
  let done = () => { console.warn = warn; console.log = log; console.error = error; };
  try {
    let out = fn();
    if (out && typeof out.then === 'function') return out.then((v) => { done(); return v; }, (e) => { done(); throw e; });
    done();
    return out;
  } catch (e) { done(); throw e; }
}

const FLEET_CONFIG = {
  '/kikx/discord/bot/token': LEGACY_TOKEN,
  '/kikx/discord/bots': 'sans,miri',
  '/kikx/discord/bots/sans/token': SANS_TOKEN,
  '/kikx/discord/bots/miri/token': MIRI_TOKEN,
};

// The deployment this is written for: two extra bots, one of them holding a token
// Discord rejects. Every gateway is live except Sans's.
// The identity each fake token maps to. A snowflake, deliberately NOT derived from the
// token text: deriving it from the token would put the token in `userId` and the
// credential-free assertion below would fail on the harness rather than the code.
const IDENTITY = new Map([
  [LEGACY_TOKEN, '900000000000000001'],
  [SANS_TOKEN, '900000000000000002'],
  [MIRI_TOKEN, '900000000000000003'],
]);
const USERNAME = new Map([
  [LEGACY_TOKEN, 'miri'],
  [SANS_TOKEN, 'sans'],
  [MIRI_TOKEN, 'miri-two'],
]);

async function readyFleet() {
  // Deliver HELLO + READY on every socket that opened, which is what a real boot does.
  for (let socket of FakeSocket.instances) {
    await socket.deliver({ op: OP.HELLO, d: { heartbeat_interval: 41250 } });
    let identify = socket.sent.find((p) => p.op === OP.IDENTIFY);
    let token = identify?.d?.token ?? null;
    await socket.deliver({
      op: OP.DISPATCH, t: 'READY', s: 1,
      d: {
        user: { id: IDENTITY.get(token) ?? '900000000000000009', username: USERNAME.get(token) ?? 'bot' },
        session_id: 'gw-1',
      },
    });
  }
}

test('a 401 gateway makes /health say degraded and NAME the dead bot', async () => {
  let { plugin, getHealth } = buildPlugin({ config: FLEET_CONFIG });

  await withFakeNetwork({ rejected: new Set([SANS_TOKEN]) }, async () => {
    await quiet(() => plugin.onInit());
    await readyFleet(plugin);
    let { status, body } = await getHealth();

    assert.equal(status, 200);
    // Contract preserved: the default identity is healthy and still says so.
    assert.equal(body.gatewayState, 'ready', 'the default identity is ready; its contract must not move');
    assert.equal(body.connected, true);
    // The new fact: the fleet is not.
    assert.equal(body.botsState, 'degraded',
      `a dead bot must degrade the fleet state; got ${JSON.stringify(body.botsState)}`);
    assert.deepEqual(body.botsBroken, ['sans'],
      `the dead bot must be NAMED; got ${JSON.stringify(body.botsBroken)}`);

    let sans = (body.bots || []).find((bot) => bot.key === 'sans');
    assert.ok(sans, 'sans must appear in the fleet even though it is dead');
    assert.equal(sans.ready, false);
    assert.equal(sans.state, 'fatal');
    assert.equal(sans.fatal?.code, 401, 'the failure must carry its cause, not just a flag');
    assert.match(String(sans.fatal?.reason || ''), /authentication failed/i,
      'the reason must be the one gateway.mjs latched');

    let miri = (body.bots || []).find((bot) => bot.key === 'miri');
    assert.equal(miri.ready, true, 'a healthy bot in the same fleet must read as ready');
    plugin.onShutdown();
  });
});

test('every bot reports its OWN user id, not the default identity\'s', async () => {
  let { plugin, getHealth } = buildPlugin({ config: FLEET_CONFIG });
  await withFakeNetwork({}, async () => {
    await quiet(() => plugin.onInit());
    await readyFleet();
    let { body } = await getHealth();
    let byKey = new Map((body.bots || []).map((bot) => [bot.key, bot]));
    assert.equal(byKey.get('default')?.userId, IDENTITY.get(LEGACY_TOKEN));
    assert.equal(byKey.get('sans')?.userId, IDENTITY.get(SANS_TOKEN));
    assert.equal(byKey.get('miri')?.userId, IDENTITY.get(MIRI_TOKEN));
    let ids = new Set([...byKey.values()].map((bot) => bot.userId));
    assert.equal(ids.size, 3, 'three identities, three ids: a shared id is the single-tenant bug');
    assert.equal(body.botsState, 'ready');
    assert.deepEqual(body.botsBroken, []);
    plugin.onShutdown();
  });
});

test('/health stays credential-free: a token never appears in the body', async () => {
  let { plugin, getHealth } = buildPlugin({ config: FLEET_CONFIG });
  await withFakeNetwork({ rejected: new Set([SANS_TOKEN]) }, async () => {
    await quiet(() => plugin.onInit());
    await readyFleet(plugin);
    let { body } = await getHealth();
    let text = JSON.stringify(body);
    for (let token of [LEGACY_TOKEN, SANS_TOKEN, MIRI_TOKEN])
      assert.ok(!text.includes(token), 'a token in a health body is a token in a log');
    plugin.onShutdown();
  });
});

test('with no fleet configured, /health keeps exactly its old shape and says ready', async () => {
  // The single-bot deployment is the common case and must not regress: deploy.sh asserts
  // gatewayState, and no new field may make a healthy instance look broken.
  let { plugin, getHealth } = buildPlugin({ config: { '/kikx/discord/bot/token': LEGACY_TOKEN } });
  await withFakeNetwork({}, async () => {
    await quiet(() => plugin.onInit());
    await readyFleet();
    let { body } = await getHealth();
    assert.equal(body.gatewayState, 'ready');
    assert.equal(body.botsState, 'ready');
    assert.deepEqual(body.botsBroken, []);
    assert.equal(body.bots.length, 1);
    assert.equal(body.bots[0].key, 'default');
    plugin.onShutdown();
  });
});
