
'use strict';

// =============================================================================
// The gateway belongs to atlas. A laptop must not be able to open one.
// =============================================================================
// Owner directive (2026-12-22): "The Discord gateway is ONLY supposed to go to
// atlas at kikx.taraani.org. The laptops should not have a gateway."
//
// Measured state before this gate existed (docs/multi-gateway-architecture-20261222.md):
//   * index.mjs had NO host concept at all - grep for hostname/allowed-host found only
//     the enable switch. Any instance with a token opened a socket.
//   * the enable switch at index.mjs:1313 is FAIL-OPEN on absence:
//       `enabled = !(raw === false || raw === 0 || String(raw).toLowerCase() === 'false')`
//     so an ABSENT key means enabled. compose.yml passes
//     `KIKX_DISCORD_GATEWAY_ENABLED: "${...:-}"` - an empty string - and .env.example
//     declares no Discord keys at all. A fresh clone with a token therefore starts a
//     live IDENTIFY against the same bot identity atlas is already using, which
//     index.mjs:1305-1310 itself documents as Discord's "session invalidated" storm.
//   * wyatt-laptop was REST-only by DISCIPLINE: exactly one line in a gitignored .env
//     (`KIKX_DISCORD_GATEWAY_ENABLED=false`). Deleting it - or copying the .env - would
//     have opened a second gateway on a laptop.
//
// So the gate must be FAIL-CLOSED and it must be an ALLOWLIST, not a ban-list:
//   * the gateway host must be DECLARED (/kikx/discord/gateway/host),
//   * it must appear in /kikx/discord/gateway/host-allowlist (default: atlas,
//     kikx.taraani.org, so the production host needs no new key),
//   * no declaration = no gateway, with the reason NAMED on /health,
//   * an operator escape hatch (/kikx/discord/gateway/allow-any-host) exists but is
//     reported on /health every time it is used, so it can never be silent.
//
// There is deliberately NO os.hostname() fallback: the atlas instance runs inside a
// container whose hostname is a container id, so inferring the identity from the kernel
// would deny the one host that IS allowed. Explicit declaration, explicit verdict.
//
// These tests drive the REAL entry point (setup() from ../index.mjs) and the REAL
// gatewayLoop, with the socket and REST layers faked, so what fails is the behaviour
// and not the harness.

import test, { after } from 'node:test';
import assert from 'node:assert/strict';

import { setup } from '../index.mjs';

const LEGACY_TOKEN = 'bot-token-legacy';
const GATEWAY_ENABLED_PATH = '/kikx/discord/gateway/enabled';
const GATEWAY_HOST_PATH = '/kikx/discord/gateway/host';
const GATEWAY_ALLOWLIST_PATH = '/kikx/discord/gateway/host-allowlist';
const GATEWAY_ALLOW_ANY_PATH = '/kikx/discord/gateway/allow-any-host';

// HERMETICITY, and a real defect this spec caught in itself. The fake ConfigStore falls
// through to the process environment exactly the way core does - which is faithful, and
// means the HOST RUNNING THIS SPEC can supply the very flag under test. It does:
// wyatt-laptop exports KIKX_DISCORD_GATEWAY_ENABLED=false, so the first version of the
// laptop test saw gatewayState "disabled" and its socket count was zero for the WRONG
// reason. Every KIKX_DISCORD_* key is therefore removed for this file and restored after,
// so each case is decided only by the config the test itself declares.
// (node --test runs each spec file in its own process, so this cannot leak sideways.)
const stripDiscordEnv = () => {
  const saved = {};
  for (const key of Object.keys(process.env)) {
    if (!key.startsWith('KIKX_DISCORD')) continue;
    saved[key] = process.env[key];
    delete process.env[key];
  }
  return saved;
};
const strippedEnv = stripDiscordEnv();
after(() => {
  for (const [key, value] of Object.entries(strippedEnv)) process.env[key] = value;
});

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
}

class FakePluginInterface {}

function buildPlugin({ config = {} } = {}) {
  let state = { handler: null, frames: [] };


  let db = () => ({
    async one() { return null; },
    async query() { return { rowCount: 1 }; },
  });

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
    // The ConfigStore as the plugin sees it: an explicit path map, then the process
    // environment through envKeyFor's naming, then the fallback. Every config surface
    // the gate needs is reachable this way, exactly as in production.
    readConfig: async (path, fallback = null) => {
      if (path in config) return config[path];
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
  return { state, plugin };
}

async function withFakeNetwork(fn) {
  let savedWebSocket = globalThis.WebSocket;
  let savedFetch = globalThis.fetch;
  FakeSocket.instances = [];
  globalThis.WebSocket = class extends FakeSocket {};
  globalThis.fetch = async () => ({ ok: true, json: async () => ({ url: 'wss://gateway.test' }) });
  try {
    return await fn();
  } finally {
    globalThis.WebSocket = savedWebSocket;
    globalThis.fetch = savedFetch;
  }
}

// Every line the plugin writes, captured - the refusal is only useful if it NAMES the
// host and the reason where an operator will read it.
function quiet(fn) {
  let warn = console.warn;
  let log = console.log;
  let error = console.error;
  let lines = [];
  console.warn = (...a) => lines.push(a.join(' '));
  console.log = (...a) => lines.push(a.join(' '));
  console.error = (...a) => lines.push(a.join(' '));
  let done = () => { console.warn = warn; console.log = log; console.error = error; };
  try {
    let out = fn();
    if (out && typeof out.then === 'function') {
      return out.then((v) => { done(); return { value: v, lines }; },
        (e) => { done(); throw e; });
    }
    done();
    return { value: out, lines };
  } catch (error_) { done(); throw error_; }
}

async function readHealth(state) {
  let response = { writeHead() {}, end(t) { this.body = JSON.parse(t); }, body: null };
  await state.handler({
    request: { method: 'GET', headers: {}, url: '/api/plugins/discord/health' },
    response,
    rawBody: Buffer.alloc(0),
    json: () => null,
    subPath: '/health',
    context: { has: () => false },
    identity: undefined,
  });
  return response.body;
}

// -----------------------------------------------------------------------------
// The owner's requirement, stated as a test.
// -----------------------------------------------------------------------------
test('a laptop-class config with a valid token opens NO gateway, and /health says why', async () => {
  // This is wyatt-laptop's measured configuration, except that it has NO
  // gateway/enabled key at all - which today means ENABLED, and is exactly how a
  // laptop that loses one .env line starts a second gateway.
  let { plugin, state } = buildPlugin({
    config: {
      '/kikx/discord/bot/token': LEGACY_TOKEN,
      [GATEWAY_HOST_PATH]: 'wyatt-laptop',
    },
  });

  await withFakeNetwork(async () => {
    let { lines } = await quiet(() => plugin.onInit());

    assert.equal(FakeSocket.instances.length, 0,
      `a non-atlas host must open ZERO gateway sockets; it opened ${FakeSocket.instances.length}`);

    let health = await readHealth(state);
    assert.equal(health.gatewayState, 'host-denied',
      `a refused host must be named on /health; gatewayState was ${JSON.stringify(health.gatewayState)}`);
    assert.equal(health.gatewayHost?.host, 'wyatt-laptop',
      '/health must report WHICH host it thinks it is');
    assert.equal(health.gatewayHost?.allowed, false,
      '/health must report the verdict, not only the identity');
    assert.match(String(health.gatewayHost?.reason), /not in the gateway host allowlist/i,
      `the refusal reason must say the host is not on the allowlist; got ${JSON.stringify(health.gatewayHost?.reason)}`);
    assert.ok(lines.some((line) => /gateway not started/i.test(line) && /wyatt-laptop/.test(line)),
      `the refusal must be logged and NAME the host; log lines were: ${JSON.stringify(lines)}`);

    plugin.onShutdown();
  });
});

test('an instance that declares no gateway host is refused (fail-closed, not fail-open)', async () => {
  // The fresh-clone case: compose supplies the token, nothing declares a host.
  // Absence must deny - the opposite of the enable switch's long-standing default.
  let { plugin, state } = buildPlugin({
    config: { '/kikx/discord/bot/token': LEGACY_TOKEN },
  });

  await withFakeNetwork(async () => {
    let { lines } = await quiet(() => plugin.onInit());

    assert.equal(FakeSocket.instances.length, 0,
      `an undeclared gateway host must not open a socket; it opened ${FakeSocket.instances.length}`);

    let health = await readHealth(state);
    assert.equal(health.gatewayState, 'host-denied',
      `undeclared host must read as host-denied; got ${JSON.stringify(health.gatewayState)}`);
    assert.match(String(health.gatewayHost?.reason), /no gateway host|not declared/i,
      `the reason must say no host was declared; got ${JSON.stringify(health.gatewayHost?.reason)}`);
    assert.ok(lines.some((line) => /no .*host|not declared/i.test(line)),
      `the operator must be told to declare a host; log lines were: ${JSON.stringify(lines)}`);

    plugin.onShutdown();
  });
});

test('atlas still opens its gateway on the default allowlist, with no new key', async () => {
  // The one host that IS allowed must not need ceremony: declaring `atlas` is enough,
  // because atlas and kikx.taraani.org are the built-in allowlist.
  let { plugin, state } = buildPlugin({
    config: {
      '/kikx/discord/bot/token': LEGACY_TOKEN,
      [GATEWAY_HOST_PATH]: 'atlas',
    },
  });

  await withFakeNetwork(async () => {
    await quiet(() => plugin.onInit());

    assert.equal(FakeSocket.instances.length, 1,
      `atlas must open exactly one gateway; it opened ${FakeSocket.instances.length}`);

    let health = await readHealth(state);
    assert.equal(health.gatewayHost?.allowed, true,
      `/health must report atlas as allowed; got ${JSON.stringify(health.gatewayHost)}`);
    assert.notEqual(health.gatewayState, 'host-denied',
      'atlas must never be refused by the host gate');
    assert.equal(health.gatewayHost?.allowAnyHost, false,
      'atlas must not need the escape hatch');

    plugin.onShutdown();
  });
});

test('kikx.taraani.org is on the default allowlist too, and the allowlist is configurable', async () => {
  let byDomain = buildPlugin({
    config: {
      '/kikx/discord/bot/token': LEGACY_TOKEN,
      [GATEWAY_HOST_PATH]: 'kikx.taraani.org',
    },
  });

  await withFakeNetwork(async () => {
    await quiet(() => byDomain.plugin.onInit());
    assert.equal(FakeSocket.instances.length, 1,
      `the production domain must be allowed by default; opened ${FakeSocket.instances.length}`);
    byDomain.plugin.onShutdown();
  });

  // An operator can name another host - but only by editing the allowlist, which is a
  // deliberate, reviewable act.
  let custom = buildPlugin({
    config: {
      '/kikx/discord/bot/token': LEGACY_TOKEN,
      [GATEWAY_HOST_PATH]: 'staging-box',
      [GATEWAY_ALLOWLIST_PATH]: 'atlas,kikx.taraani.org,staging-box',
    },
  });

  await withFakeNetwork(async () => {
    await quiet(() => custom.plugin.onInit());
    assert.equal(FakeSocket.instances.length, 1,
      `a host explicitly added to the allowlist must be allowed; opened ${FakeSocket.instances.length}`);
    custom.plugin.onShutdown();
  });
});

test('the escape hatch works but is reported on /health every time it is used', async () => {
  let { plugin, state } = buildPlugin({
    config: {
      '/kikx/discord/bot/token': LEGACY_TOKEN,
      [GATEWAY_HOST_PATH]: 'some-scratch-box',
      [GATEWAY_ALLOW_ANY_PATH]: true,
    },
  });

  await withFakeNetwork(async () => {
    await quiet(() => plugin.onInit());

    assert.equal(FakeSocket.instances.length, 1,
      'the explicit escape hatch must allow a gateway, or it is not a hatch');

    let health = await readHealth(state);
    assert.equal(health.gatewayHost?.allowAnyHost, true,
      '/health must disclose that the escape hatch is in use - a silent override is the bug, not the fix');
    assert.equal(health.gatewayHost?.allowed, true,
      'the hatched host must read as allowed');

    plugin.onShutdown();
  });
});

test('an explicit enable=false still wins, with the same state it had before', async () => {
  // Ordering guard: the existing off-switch keeps its meaning and its health value, so
  // every REST-only deployment (this laptop included) is unchanged by the host gate.
  let { plugin, state } = buildPlugin({
    config: {
      '/kikx/discord/bot/token': LEGACY_TOKEN,
      [GATEWAY_ENABLED_PATH]: false,
      [GATEWAY_HOST_PATH]: 'atlas',
    },
  });

  await withFakeNetwork(async () => {
    let { lines } = await quiet(() => plugin.onInit());

    assert.equal(FakeSocket.instances.length, 0,
      'enabled=false must still mean no socket, on atlas too');

    let health = await readHealth(state);
    assert.equal(health.gatewayState, 'disabled',
      `the pre-existing disabled state must not be renamed by the host gate; got ${JSON.stringify(health.gatewayState)}`);
    assert.equal(health.gatewayEnabled, false,
      '/health must keep reporting gatewayEnabled=false');
    assert.ok(lines.some((line) => /disabled by config/i.test(line)),
      `the disabled log line must survive; got ${JSON.stringify(lines)}`);

    plugin.onShutdown();
  });
});

test('the host verdict is a pure, testable decision (topology.mjs), not an inline branch', async () => {
  let mod = null;
  try {
    mod = await import('../topology.mjs');
  } catch (error) {
    assert.fail(`topology.mjs must exist and export the host decision: ${error?.message || error}`);
  }
  assert.equal(typeof mod.resolveGatewayHost, 'function',
    'topology.mjs must export resolveGatewayHost()');

  let denied = mod.resolveGatewayHost({ host: 'wyatt-laptop' });
  assert.equal(denied.allowed, false, 'a laptop host must be denied by the pure decision');
  assert.equal(denied.host, 'wyatt-laptop', 'the decision must echo the host it judged');

  let allowed = mod.resolveGatewayHost({ host: 'atlas' });
  assert.equal(allowed.allowed, true, 'atlas must be allowed by the pure decision');
  assert.deepEqual(allowed.allowlist.slice().sort(), ['atlas', 'kikx.taraani.org'],
    `the documented default allowlist must be exactly atlas + kikx.taraani.org; got ${JSON.stringify(allowed.allowlist)}`);

  let undeclared = mod.resolveGatewayHost({ host: null });
  assert.equal(undeclared.allowed, false, 'an undeclared host must be denied');
  assert.match(String(undeclared.reason), /no gateway host|not declared/i,
    `an undeclared host must say so; got ${JSON.stringify(undeclared.reason)}`);

  let hatch = mod.resolveGatewayHost({ host: 'random', allowAnyHost: true });
  assert.equal(hatch.allowed, true, 'the escape hatch must allow a non-atlas host');
  assert.equal(hatch.allowAnyHost, true, 'the escape hatch must be disclosed in the verdict');
});
