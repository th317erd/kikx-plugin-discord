'use strict';

// =============================================================================
// /discord-bind, /discord-unbind, /discord-bindings — the command layer must not become
// a second rulebook
// =============================================================================
// These commands are only trustworthy if they (a) reach the tool that owns the authority
// check and (b) report what that tool actually reported. A command that re-implemented the
// grant check would drift from the tool the day either changed, and a command that printed
// "Bound." over an unverified row is the exact silent-success failure this whole feature is
// written against.
//
// So the tests here assert delegation and honesty, not parsing minutiae:
//   1. setup() registers the commands (reachable, not merely written).
//   2. The command passes the caller's identity and a normalised channel to the tool.
//   3. A denial is reported as an error, with the tool's reason.
//   4. An unverified write is reported as an error with a warning, not as success.
//   5. Missing arguments produce usage and touch no tool.
//   6. Listing formats N bindings for one bot.

import assert from 'node:assert/strict';
import test from 'node:test';

import { setup } from '../index.mjs';

const ACTOR = '255524600249581568';
const CHANNEL = '1471361561955143773';
const OTHER = '1471361561955143774';
const SESSION = 'aaa31337-7f4a-4684-aa85-e13eb03b6de0';

function fakeRegistry() {
  let tools = new Map();
  class PluginInterface {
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

// Records what the command asked for, so "delegated" and "used the caller's identity" are
// observations rather than assumptions.
function stubTool(result) {
  class Stub {
    static lastParams = null;
    async execute(params) {
      Stub.lastParams = params;
      return typeof result === 'function' ? result(params) : result;
    }
  }
  return Stub;
}

function buildPlugin({ tools = {} } = {}) {
  let registry = fakeRegistry();
  let commands = new Map();
  let provide = (callback) => callback({
    context: { has: () => false, require: (name) => (name === 'pluginRegistry' ? registry : null) },
    registry,
    mountHttp: () => {},
    authorize: async () => ({ allowed: true }),
    db: () => ({ one: async () => null, query: async () => ({ rows: [], rowCount: 0 }) }),
    registerMigrations: () => {},
    registerCommand: (name, CommandClass) => commands.set(name, CommandClass),
    appendToSession: async () => ({}),
    appendFrame: async () => ({}),
    appendToSessionQuietly: async () => ({}),
    readConfig: async () => null,
    subscribe: () => () => {},
  });
  setup(provide);
  for (let [name, Stub] of Object.entries(tools)) registry.registerTool(name, Stub);
  return { registry, commands };
}

function services(registry) {
  return { pluginRegistry: registry, context: { require: () => null } };
}

async function run(commands, registry, name, args, frame = { authorID: ACTOR }) {
  let Command = commands.get(name);
  assert.ok(Command, `/${name} must be registered by setup()`);
  return await new Command({}).execute({
    command: name,
    args,
    frame,
    session: { id: SESSION },
    services: services(registry),
  });
}

test('setup() registers /discord-bind, /discord-unbind and /discord-bindings', () => {
  let { commands } = buildPlugin();
  for (let name of ['discord-bind', 'discord-unbind', 'discord-bindings'])
    assert.ok(commands.get(name), `/${name} is not registered`);
});

test('/discord-bind hands a normalised channel and the caller identity to the tool', async () => {
  // The real tool normalises and returns the bare id; the stub mirrors that contract so
  // the assertion is about what the command REPORTS, not about the stub echoing its input.
  let Stub = stubTool((params) => ({
    bound: true, verified: true,
    channel: params.channel.replace(/^<#|>$/g, ''),
    session: params.session, bot: params.bot, previous: null,
  }));
  let { commands, registry } = buildPlugin({ tools: { 'discord:bind_channel': Stub } });
  let result = await run(commands, registry, 'discord-bind', [`<#${CHANNEL}>`, SESSION, 'miri']);
  assert.equal(result.status, 'ok');
  assert.equal(Stub.lastParams.channel, `<#${CHANNEL}>`, 'the command passes the raw form; the tool owns normalisation');
  assert.equal(Stub.lastParams.actor, ACTOR, 'the actor is the person typing, not a service identity');
  assert.equal(Stub.lastParams.session, SESSION);
  assert.equal(Stub.lastParams.bot, 'miri');
  assert.match(result.message, /Bound 1471361561955143773/);
});

test('a denied bind is an error carrying the tool reason, not a cheerful success', async () => {
  let Stub = stubTool({ bound: false, denied: true, reason: 'this channel is bound to another session' });
  let { commands, registry } = buildPlugin({ tools: { 'discord:bind_channel': Stub } });
  let result = await run(commands, registry, 'discord-bind', [CHANNEL, SESSION]);
  assert.equal(result.status, 'error');
  assert.match(result.message, /bound to another session/);
});

test('an unverified write is reported as an error with a warning', async () => {
  let Stub = stubTool({ bound: true, verified: false, channel: CHANNEL, session: SESSION, bot: 'default', previous: null });
  let { commands, registry } = buildPlugin({ tools: { 'discord:bind_channel': Stub } });
  let result = await run(commands, registry, 'discord-bind', [CHANNEL, SESSION]);
  assert.equal(result.status, 'error');
  assert.match(result.message, /did not read back/);
});

test('missing arguments print usage and touch no tool', async () => {
  let Stub = stubTool(() => { throw new Error('the tool must not be called'); });
  let { commands, registry } = buildPlugin({ tools: { 'discord:bind_channel': Stub } });
  let result = await run(commands, registry, 'discord-bind', [CHANNEL]);
  assert.equal(result.status, 'error');
  assert.match(result.message, /Usage: \/discord-bind/);
});

test('/discord-bindings lists every channel a bot owns', async () => {
  let Stub = stubTool({
    listed: true,
    count: 2,
    bindings: [
      { channel: CHANNEL, session: SESSION, bot: 'miri' },
      { channel: OTHER, session: SESSION, bot: 'miri' },
    ],
  });
  let { commands, registry } = buildPlugin({ tools: { 'discord:bindings': Stub } });
  let result = await run(commands, registry, 'discord-bindings', [SESSION]);
  assert.equal(result.status, 'ok');
  assert.match(result.message, /2 bindings/);
  assert.match(result.message, new RegExp(CHANNEL));
  assert.match(result.message, new RegExp(OTHER));
  assert.equal(Stub.lastParams.session, SESSION);
});

test('an empty binding list says so instead of printing a bare count', async () => {
  let Stub = stubTool({ listed: true, count: 0, bindings: [] });
  let { commands, registry } = buildPlugin({ tools: { 'discord:bindings': Stub } });
  let result = await run(commands, registry, 'discord-bindings', []);
  assert.equal(result.status, 'ok');
  assert.equal(result.message, 'No channel bindings.');
});

test('/discord-unbind refuses cleanly when the row belongs to someone else', async () => {
  let Stub = stubTool({ unbound: false, reason: 'no binding for this channel belongs to that session; nothing was removed' });
  let { commands, registry } = buildPlugin({ tools: { 'discord:unbind_channel': Stub } });
  let result = await run(commands, registry, 'discord-unbind', [CHANNEL, SESSION]);
  assert.equal(result.status, 'error');
  assert.match(result.message, /nothing was removed/);
});
