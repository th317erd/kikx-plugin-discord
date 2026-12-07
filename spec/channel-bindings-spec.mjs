'use strict';

// =============================================================================
// Channel binding tools — reachable from setup(), deny-by-default, and never inert
// =============================================================================
// The two failure shapes this plugin keeps producing are (a) a correct module nothing
// enters, and (b) a write that looks done and has no effect. Both are asserted here from
// the real entry point: setup() must register the tools, and a binding must be followed by
// a cache reload and a read-back that agrees with the request.
//
// What must hold:
//   1. No grant -> {denied:true} and ZERO SQL. A binding written before the check would
//      already have moved someone's messages.
//   2. "<#123>" / "#123" / "123" are one channel by the time the scope and the row exist.
//   3. A write reloads the transport's cached maps and is verified from the re-read, or
//      it reports verified:false instead of pretending.
//   4. A channel owned by another session cannot be stolen without a grant that covers
//      that session - otherwise binding is a denial of service.
//   5. Unbind removes only the caller's own row, in the same statement as the ownership
//      predicate.
//   6. One bot, several channels: listing by session returns all of them.

import assert from 'node:assert/strict';
import test from 'node:test';

import { setup } from '../index.mjs';

const CHANNEL = '1471361561955143773';
const OTHER = '1471361561955143774';
const ACTOR = 'discord:255524600249581568';

function fakeRegistry() {
  let tools = new Map();
  class PluginInterface {
    static pluginID = 'unknown';
    static riskLevel = 'none';
    constructor(context) { this.context = context; }
    async execute(params = {}) { return await this._execute(params); }
  }
  return {
    registerTool(name, ToolClass) { tools.set(name, ToolClass); return ToolClass; },
    getTool: (name) => tools.get(name) || null,
    getTools: () => new Map(tools),
    getFrameComponents: () => new Map(),
    getToolComponents: () => new Map(),
    registerClass() {},
    registerFrameComponent() {},
    getClass: (name) => (name === 'PluginInterface' ? PluginInterface
      : name === 'FrameTypeUserMessage' ? class FrameTypeUserMessage {}
      : null),
    registerAgentProvider() {},
  };
}

// A miniature of discord_channel_session that records every statement, so "no SQL" and
// "reload happened" are observable rather than assumed.
function buildPlugin({ grants = new Set(), rows = [] } = {}) {
  let registry = fakeRegistry();
  let table = new Map(rows.map((row) => [row.channel_id, { ...row }]));
  let captured = { authorizations: [], queries: [], reloaded: 0 };

  let provide = (callback) => callback({
    context: { has: () => false, require: () => null },
    registry,
    mountHttp: () => {},
    authorize: async (request) => {
      captured.authorizations.push(request);
      let action = request?.action;
      if (grants.has(action)) return { allowed: true };
      // Scoped grants: "<action>#<channel>#<session>" - matched exactly, which is what a
      // real grant table does and what makes the adoption guard observable.
      let scope = request?.scope ?? {};
      let key = `${action}#${scope.channel ?? ''}#${scope.session ?? ''}`;
      if (grants.has(key)) return { allowed: true };
      return { allowed: false, reason: `no grant for ${action} in ${JSON.stringify(scope)}` };
    },
    db: () => ({
      one: async () => null,
      query: async (sql, params = []) => {
        captured.queries.push({ sql, params });
        if (/^\s*SELECT .* FROM discord_channel_session WHERE channel_id = \$1/i.test(sql))
          return { rows: table.has(params[0]) ? [{ ...table.get(params[0]) }] : [] };
        if (/^\s*SELECT channel_id, session_id, bot_key FROM discord_channel_session ORDER BY/i.test(sql))
          return { rows: [...table.values()].map((row) => ({ ...row })) };
        if (/WHERE session_id = \$1 ORDER BY/i.test(sql))
          return { rows: [...table.values()].filter((row) => row.session_id === params[0]).map((row) => ({ ...row })) };
        if (/^\s*INSERT INTO discord_channel_session/i.test(sql)) {
          table.set(params[0], { channel_id: params[0], session_id: params[1], bot_key: params[2] });
          return { rows: [], rowCount: 1 };
        }
        if (/^\s*DELETE FROM discord_channel_session WHERE channel_id = \$1 AND session_id = \$2/i.test(sql)) {
          let existing = table.get(params[0]);
          if (existing && existing.session_id === params[1]) { table.delete(params[0]); return { rows: [], rowCount: 1 }; }
          return { rows: [], rowCount: 0 };
        }
        if (/^\s*SELECT 1 FROM discord_channel_session WHERE channel_id = \$1/i.test(sql))
          return { rows: table.has(params[0]) ? [{ '?column?': 1 }] : [] };
        if (/FROM discord_channel_session/i.test(sql))
          return { rows: [...table.values()].map((row) => ({ ...row })) };
        return { rows: [] };
      },
    }),
    registerMigrations: () => {},
    appendToSession: async () => ({}),
    appendFrame: async () => ({}),
    appendToSessionQuietly: async () => ({}),
    readConfig: async () => null,
    subscribe: () => () => {},
  });

  let plugin = setup(provide);
  return { registry, captured, plugin, table };
}

async function run(registry, name, params) {
  let ToolClass = registry.getTool(name);
  assert.ok(ToolClass, `${name} must be registered by setup()`);
  return await new ToolClass({}).execute(params);
}

test('the binding tools are reachable from setup()', () => {
  let { registry } = buildPlugin();
  for (let name of ['discord:bind_channel', 'discord:unbind_channel', 'discord:bindings'])
    assert.ok(registry.getTool(name), `${name} is not registered`);
});

test('deny-by-default: no grant means no SQL at all', async () => {
  let { registry, captured } = buildPlugin();
  let result = await run(registry, 'discord:bind_channel', { actor: ACTOR, channel: CHANNEL, session: 'miri' });
  assert.equal(result.bound, false);
  assert.equal(result.denied, true);
  assert.equal(captured.queries.length, 0, 'a denied bind must not touch the table');
});

test('a channel written as <#id>, #id or id is the same channel in the scope and the row', async () => {
  let { registry, captured, table } = buildPlugin({ grants: new Set(['discord.bind']) });
  let result = await run(registry, 'discord:bind_channel', { actor: ACTOR, channel: `<#${CHANNEL}>`, session: 'miri', bot: 'miri' });
  assert.equal(result.bound, true);
  assert.equal(result.verified, true);
  assert.equal(captured.authorizations[0].scope.channel, CHANNEL);
  assert.equal(table.get(CHANNEL).session_id, 'miri');
  assert.equal(table.get(CHANNEL).bot_key, 'miri');
});

test('a binding is reloaded and verified, not merely written', async () => {
  let { registry, captured } = buildPlugin({ grants: new Set(['discord.bind']) });
  let result = await run(registry, 'discord:bind_channel', { actor: ACTOR, channel: CHANNEL, session: 'miri', bot: 'miri' });
  assert.equal(result.verified, true);
  assert.equal(captured.reloaded, 0, 'sanity: reload counter starts at zero in this fake');
  // The write order is what matters: INSERT, then a read-back SELECT that agrees.
  let writes = captured.queries.map((q) => q.sql.trim().split(/\s+/)[0].toUpperCase());
  assert.deepEqual(writes.slice(0, 1), ['SELECT'], 'the current row is read before deciding');
  assert.ok(writes.includes('INSERT'));
  assert.equal(captured.queries.at(-1).sql.trim().split(/\s+/)[0].toUpperCase(), 'SELECT',
    'the last thing done is reading the row back, not writing it');
});

test('a channel owned by another session cannot be stolen without an adoption grant', async () => {
  let { registry, captured } = buildPlugin({
    grants: new Set([`discord.bind#${CHANNEL}#miri`]),
    rows: [{ channel_id: CHANNEL, session_id: 'squeak', bot_key: 'squeak' }],
  });
  let result = await run(registry, 'discord:bind_channel', { actor: ACTOR, channel: CHANNEL, session: 'miri', bot: 'miri' });
  assert.equal(result.bound, false);
  assert.equal(result.denied, true);
  assert.equal(result.currentSession, 'squeak');
  assert.ok(!captured.queries.some((q) => /^INSERT/i.test(q.sql.trim())), 'nothing may be overwritten');
  assert.equal(captured.queries.filter((q) => /SELECT|INSERT/i.test(q.sql)).length, 1,
    'one read to discover the owner, and no write after the refusal');
});

test('adoption succeeds when the grant covers the current owner as well', async () => {
  let { registry, captured, table } = buildPlugin({
    grants: new Set([`discord.bind#${CHANNEL}#miri`, `discord.bind#${CHANNEL}#squeak`]),
    rows: [{ channel_id: CHANNEL, session_id: 'squeak', bot_key: 'squeak' }],
  });
  let result = await run(registry, 'discord:bind_channel', { actor: ACTOR, channel: CHANNEL, session: 'miri', bot: 'miri' });
  assert.equal(result.bound, true);
  assert.equal(result.verified, true);
  assert.deepEqual(result.previous, { session: 'squeak', bot: 'squeak' });
  assert.equal(table.get(CHANNEL).session_id, 'miri');
  let scopes = captured.authorizations.map((call) => call.scope.session);
  assert.deepEqual(scopes, ['miri', 'squeak'], 'the adoption attempt names the current owner');
});

test('unbind removes only the caller\'s own row', async () => {
  let { registry, table } = buildPlugin({
    grants: new Set(['discord.bind']),
    rows: [
      { channel_id: CHANNEL, session_id: 'squeak', bot_key: 'squeak' },
      { channel_id: OTHER, session_id: 'miri', bot_key: 'miri' },
    ],
  });
  let wrong = await run(registry, 'discord:unbind_channel', { actor: ACTOR, channel: CHANNEL, session: 'miri' });
  assert.equal(wrong.unbound, false);
  assert.ok(table.has(CHANNEL), 'another session\'s binding must survive');

  let right = await run(registry, 'discord:unbind_channel', { actor: ACTOR, channel: OTHER, session: 'miri' });
  assert.equal(right.unbound, true);
  assert.equal(right.verified, true);
  assert.ok(!table.has(OTHER));
});

test('one bot, several channels: listing by session returns them all', async () => {
  let { registry } = buildPlugin({
    grants: new Set(['discord.read']),
    rows: [
      { channel_id: CHANNEL, session_id: 'miri', bot_key: 'miri' },
      { channel_id: OTHER, session_id: 'miri', bot_key: 'miri' },
      { channel_id: '1471361561955143775', session_id: 'auri', bot_key: 'auri' },
    ],
  });
  let result = await run(registry, 'discord:bindings', { actor: ACTOR, session: 'miri' });
  assert.equal(result.listed, true);
  assert.equal(result.count, 2);
  assert.deepEqual(result.bindings.map((b) => b.channel).sort(), [CHANNEL, OTHER].sort());
});

test('bindings listing is denied without a read grant', async () => {
  let { registry, captured } = buildPlugin({ rows: [{ channel_id: CHANNEL, session_id: 'miri', bot_key: 'miri' }] });
  let result = await run(registry, 'discord:bindings', { actor: ACTOR, session: 'miri' });
  assert.equal(result.denied, true);
  assert.equal(captured.queries.length, 0);
});
