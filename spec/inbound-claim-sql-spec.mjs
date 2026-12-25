'use strict';

// The claim/rescue SQL the plugin actually ships, asserted through setup().
//
// WHY THIS FILE EXISTS
//
// inbound-poisoned-claim-spec.mjs proves the ROUTER recovers a message when the store
// lets it. It cannot prove the store does: it supplies its own in-memory double, so it
// keeps passing if index.mjs is reverted to the broken DO NOTHING. That was checked, not
// assumed - with claimMessage reverted, all three of those tests still passed. A test
// that passes both ways is not evidence.
//
// So this file builds the real plugin, delivers a real gateway MESSAGE_CREATE, and
// asserts the statement actually issued to the database. It fails on revert.
//
// What the statement must do:
//   * take over a claim ONLY when the row has no frame (frame_id IS NULL) - a row with a
//     frame must never be re-claimed, or one Discord message becomes two frames;
//   * and only when the row is older than the grace window - a concurrent handler's
//     claim-to-write window ALSO has frame_id NULL, so age is the only thing that
//     distinguishes "abandoned" from "in flight". Without it this reopens the exact
//     duplicate-frame race the claim was introduced to close.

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

// The declared gateway host for this fixture. The gateway host gate (topology.mjs,
// owner rule 2026-12-22) refuses any instance that does not name an allowed host, so a
// spec that wants a live gateway must say which host it is pretending to be. Naming it
// here rather than defaulting it in the plugin is the point: absence must deny.
const GATEWAY_HOST_UNDER_TEST = 'atlas';

class FakePluginInterface {}

class FakeSocket {
  static instances = [];
  static OPEN = 1;
  constructor(url) {
    this.url = url;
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

function buildPlugin() {
  let captured = { queries: [], tools: [], classes: [], migrations: [], mounts: [], frames: [] };

  let db = () => ({
    async one(sql, params) {
      captured.queries.push({ sql, params });
      // The channel must resolve to a session, or the router stops at unbound_channel
      // and never reaches the claim.
      if (/discord_channel_session/.test(sql)) return { session_id: 'session-1' };
      return null;
    },
    async query(sql, params) {
      captured.queries.push({ sql, params });
      return { rowCount: 1 };
    },
  });

  let context = {
    registry: {
      getClass: () => FakePluginInterface,
      registerTool: (name) => captured.tools.push(name),
      registerClass: (key, ClassRef) => captured.classes.push({ key, ClassRef }),
      // The real loader exposes this (plugin-loader.mjs); the plugin registers its
      // inbound DiscordFrame renderer through it.
      registerFrameComponent: () => {},
    },
    registerMigrations: (options) => captured.migrations.push(options),
    mountHttp: (handler, options) => {
      captured.mounts.push({ handler, options });
      return '/api/plugins/discord/';
    },
    authorize: async () => ({ allowed: true }),
    db,
    appendFrame: async (sessionID) => {
      captured.frames.push(sessionID);
      return { session: { id: sessionID }, frame: { id: 'frame-1' } };
    },
    appendToSessionQuietly: async () => ({ frame: { id: 'frame-1' } }),
    // The claim path only runs inside a live gateway, so the declared production host
    // is part of this fixture: without it the topology gate refuses the host and no
    // inbound message ever reaches the claim statement under test.
    readConfig: async (path) => (
      path === '/kikx/discord/bot/token' ? 'bot-token'
        : path === '/kikx/discord/gateway/host' ? GATEWAY_HOST_UNDER_TEST
          : null),
  };

  let provide = (factory) => factory({
    context,
    registry: context.registry,
    mountHttp: context.mountHttp,
    authorize: context.authorize,
    db,
    registerMigrations: context.registerMigrations,
    appendToSession: async () => ({ frame: { id: 'frame-1' } }),
    appendFrame: context.appendFrame,
    appendToSessionQuietly: context.appendToSessionQuietly,
    readConfig: context.readConfig,
  });

  return { plugin: setup(provide), captured };
}

// Drive one real inbound message so the claim path actually executes, then return the
// claim statement it issued.
async function claimStatementForOneMessage() {
  FakeSocket.instances.length = 0;
  let saved = globalThis.WebSocket;
  globalThis.WebSocket = FakeSocket;
  try {
    let { plugin, captured } = buildPlugin();
    await plugin.onInit?.();

    let socket = FakeSocket.instances[0];
    assert.ok(socket, 'onInit must dial the gateway');

    await socket.deliver({
      op: 0,
      t: 'MESSAGE_CREATE',
      s: 1,
      d: {
        id: 'msg-1',
        channel_id: 'chan-1',
        guild_id: 'guild-1',
        content: 'are you there',
        author: { id: 'user-1', username: 'th317erd', bot: false },
      },
    });

    assert.equal(captured.frames.length, 1, 'the message should have been framed once');

    let hits = captured.queries.filter((q) =>
      /INSERT INTO discord_message_frame/.test(q.sql) && /VALUES \(\$1,'',NULL,''\)/.test(q.sql));
    assert.equal(hits.length, 1,
      "expected exactly one claim INSERT ... VALUES ($1,'',NULL,'') while handling one message");

    return { sql: hits[0].sql.replace(/\s+/g, ' ').trim(), params: hits[0].params };
  } finally {
    globalThis.WebSocket = saved;
  }
}

test('the shipped claim takes over an abandoned claim, not only a brand-new message id', async () => {
  let { sql } = await claimStatementForOneMessage();

  assert.match(sql, /ON CONFLICT \(message_id\) DO UPDATE/,
    'a claim that only inserts can never rescue a message stranded by a dead handler');
  assert.doesNotMatch(sql, /ON CONFLICT \(message_id\) DO NOTHING/,
    'DO NOTHING is the defect: it poisons the message id permanently');
  assert.match(sql, /RETURNING message_id/,
    'the claim must report whether it won, or every caller believes it failed');
});

test('the takeover is bounded so a live claim is never stolen', async () => {
  let { sql, params } = await claimStatementForOneMessage();

  // A row with a frame belongs to a delivered message. Re-claiming it would produce a
  // second frame for one Discord message.
  assert.match(sql, /discord_message_frame\.frame_id IS NULL/,
    'a row that already has a frame must never be re-claimed');

  // The age bound is what separates "abandoned" from "another handler is mid-flight".
  assert.match(sql, /discord_message_frame\.created_at < now\(\) - \(\$2::int \* interval '1 second'\)/,
    "without an age bound, a concurrent handler's live claim would be stolen and the message framed twice");

  assert.equal(params[1], 120, 'the grace window is passed as the second parameter');
});

test('claiming also refreshes created_at, so a claim cannot be stolen in a tight loop', async () => {
  let { sql } = await claimStatementForOneMessage();

  assert.match(sql, /SET session_id = EXCLUDED\.session_id/,
    'the takeover must adopt the new session binding');
  assert.match(sql, /created_at = now\(\)/,
    'without refreshing created_at, successive redeliveries could steal the claim forever');
});
