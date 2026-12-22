'use strict';

// =============================================================================
// /discord_bind must work where the owner typed it: in Discord
// =============================================================================
// The owner's words: "This is exactly what the /discord_bind command was supposed to be
// for." Today it is composer-only, for four independent reasons, all measured:
//
//   1. Discord writes a message the transport turns into a `DiscordFrame`, and core
//      registers its slash parser for `Type:UserMessage`/`Type:AgentMessage` only
//      (internal-commands.mjs:27,35; SelectorCompiler is a strict compare). The registry
//      is therefore never consulted for a Discord message.
//   2. The router prefixes the frame with `[discord:<author>] `, so even if it were
//      consulted the text does not begin with `/` and parseSlashCommand returns null.
//   3. `normalizeCommandName` lowercases and strips the slash but never maps `_` to `-`,
//      so the owner's own spelling `/discord_bind` matches nothing.
//   4. The plugin has never registered an application command with Discord, and the
//      /interactions route feeds an APPLICATION_COMMAND envelope to the MESSAGE router,
//      which answers `empty_content_missing_intent`.
//
// Layers (a) and (b) fix this from inside the plugin, with no core change:
//   (a) aliases, so the underscore spelling resolves wherever commands ARE parsed;
//   (b) transport dispatch: a leading-slash line is handed straight to the tool that
//       already owns the authority check, and is NOT framed as a user message.
//
// The command layer stays a thin face: authority, reload, read-back and the adoption
// guard all live in discord:bind_channel / unbind_channel / bindings. This spec asserts
// delegation and honesty, not a second rulebook.

import assert from 'node:assert/strict';
import test from 'node:test';

import * as channelCommands from '../channel-commands.mjs';
import { setup } from '../index.mjs';

const AUTHOR = '255524600249581568';
const CHANNEL = '1471361561955143773';
const SESSION = 'aaa31337-7f4a-4684-aa85-e13eb03b6de0';

// ---------------------------------------------------------------------------
// (a) aliases: the underscore spelling the owner typed must resolve
// ---------------------------------------------------------------------------
function fakeCommandRegistry() {
  let commands = new Map();
  return {
    registerCommand(name, CommandClass, options = {}) {
      let normalized = String(name).replace(/^\/+/, '').toLowerCase();
      commands.set(normalized, { CommandClass, options });
      for (let alias of options.aliases || [])
        commands.set(String(alias).replace(/^\/+/, '').toLowerCase(), { CommandClass, options, aliasOf: normalized });
      return CommandClass;
    },
    names: () => [...commands.keys()].sort(),
    get: (name) => commands.get(String(name).replace(/^\/+/, '').toLowerCase()) || null,
  };
}

test('both spellings resolve: /discord_bind and /discord-bind reach the same command', () => {
  let registry = fakeCommandRegistry();
  channelCommands.registerChannelCommands({ registerCommand: registry.registerCommand });

  for (let [underscored, hyphenated] of [
    ['discord_bind', 'discord-bind'],
    ['discord_unbind', 'discord-unbind'],
    ['discord_bindings', 'discord-bindings'],
  ]) {
    let viaUnderscore = registry.get(underscored);
    let viaHyphen = registry.get(hyphenated);
    assert.ok(viaHyphen, `/${hyphenated} must be registered`);
    assert.ok(viaUnderscore, `/${underscored} must resolve: it is the spelling the owner typed`);
    assert.equal(viaUnderscore.CommandClass, viaHyphen.CommandClass,
      `both spellings must reach the same command class (${underscored})`);
  }
});

// ---------------------------------------------------------------------------
// (b) parsing a command line that arrived from Discord
// ---------------------------------------------------------------------------
test('a command line parses with or without the frame prefix and with either spelling', () => {
  let { parseDiscordCommandLine } = channelCommands;
  assert.equal(typeof parseDiscordCommandLine, 'function',
    'channel-commands.mjs must export parseDiscordCommandLine: the transport needs one parser, not its own');

  let cases = [
    [`[discord:wyatt] /discord_bind <#${CHANNEL}> ${SESSION} sans`, 'discord-bind'],
    [`[discord:wyatt] /discord-bind <#${CHANNEL}> ${SESSION} sans`, 'discord-bind'],
    [`/discord_bind <#${CHANNEL}> ${SESSION}`, 'discord-bind'],
    [`[discord:wyatt] /discord_bindings ${SESSION}`, 'discord-bindings'],
    [`[discord:wyatt] /discord_unbind <#${CHANNEL}> ${SESSION}`, 'discord-unbind'],
  ];
  for (let [text, expected] of cases) {
    let parsed = parseDiscordCommandLine(text);
    assert.ok(parsed, `must parse: ${text}`);
    assert.equal(parsed.command, expected, `wrong command for: ${text}`);
  }

  // A normal message is not a command, and neither is a bare slash.
  for (let text of ['hello there', '[discord:wyatt] hello', '[discord:wyatt] /', '', null, undefined]) {
    assert.equal(parseDiscordCommandLine(text), null, `must NOT parse as a command: ${JSON.stringify(text)}`);
  }

  // Arguments are split on whitespace and unwrapped, so the tool receives a usable id.
  let parsed = parseDiscordCommandLine(`[discord:wyatt] /discord_bind <#${CHANNEL}> ${SESSION} sans`);
  assert.deepEqual(parsed.args, [`<#${CHANNEL}>`, SESSION, 'sans']);
});

test('an unknown slash word is not swallowed as a command', () => {
  let { parseDiscordCommandLine } = channelCommands;
  assert.equal(parseDiscordCommandLine('[discord:wyatt] /help me'), null,
    'a slash line this plugin does not own must fall through to normal framing, not be eaten');
});

// ---------------------------------------------------------------------------
// The dispatch itself: delegate to the tool, report what it said, post it back
// ---------------------------------------------------------------------------
function fakeTools(results = {}) {
  let calls = [];
  return {
    calls,
    getTool: (name) => {
      if (!(name in results)) return null;
      let result = results[name];
      return class {
        async execute(params) {
          calls.push({ name, params });
          return typeof result === 'function' ? result(params) : result;
        }
      };
    },
  };
}

test('a bind command delegates with the speaking Discord actor and posts the result back', async () => {
  let tools = fakeTools({
    'discord:bind_channel': (params) => ({
      bound: true, verified: true,
      channel: CHANNEL, session: params.session, bot: params.bot, previous: null,
    }),
  });
  let sent = [];
  let dispatch = channelCommands.createDiscordCommandDispatcher({
    getTool: tools.getTool,
    send: async (params) => { sent.push(params); return { sent: true, messageID: 'm-1' }; },
  });

  let outcome = await dispatch({
    text: `[discord:wyatt] /discord_bind <#${CHANNEL}> ${SESSION} sans`,
    actorID: AUTHOR,
    channelID: CHANNEL,
  });

  assert.equal(outcome.handled, true, 'the command must be consumed, not framed');
  assert.equal(tools.calls.length, 1);
  assert.equal(tools.calls[0].name, 'discord:bind_channel');
  assert.equal(tools.calls[0].params.actor, `discord:${AUTHOR}`,
    'the actor is the person who typed, in the discord namespace - authority must be theirs');
  assert.equal(tools.calls[0].params.channel, `<#${CHANNEL}>`);
  assert.equal(tools.calls[0].params.session, SESSION);
  assert.equal(tools.calls[0].params.bot, 'sans');

  assert.equal(sent.length, 1, 'the result must be posted back: a command that answers nothing is a black hole');
  assert.equal(sent[0].channel, CHANNEL);
  assert.equal(sent[0].actor, `discord:${AUTHOR}`);
  assert.match(String(sent[0].content), new RegExp(`Bound ${CHANNEL}`));
});

test('a denied command is reported as denied, and binds nothing', async () => {
  let tools = fakeTools({
    'discord:bind_channel': { bound: false, denied: true, reason: 'no grant for discord.bind' },
  });
  let sent = [];
  let dispatch = channelCommands.createDiscordCommandDispatcher({
    getTool: tools.getTool,
    send: async (params) => { sent.push(params); return { sent: true }; },
  });

  let outcome = await dispatch({
    text: `[discord:wyatt] /discord_bind <#${CHANNEL}> ${SESSION} sans`,
    actorID: AUTHOR,
    channelID: CHANNEL,
  });

  assert.equal(outcome.handled, true);
  assert.equal(outcome.ok, false, 'a denial is not success');
  assert.match(String(sent[0].content), /no grant for discord\.bind/,
    'the tool reason must reach the person who typed, verbatim');
});

test('a plain message is not consumed by the command layer', async () => {
  let tools = fakeTools({ 'discord:bind_channel': { bound: true, verified: true } });
  let sent = [];
  let dispatch = channelCommands.createDiscordCommandDispatcher({
    getTool: tools.getTool,
    send: async (params) => { sent.push(params); return { sent: true }; },
  });

  let outcome = await dispatch({ text: '[discord:wyatt] hello there', actorID: AUTHOR, channelID: CHANNEL });
  assert.equal(outcome.handled, false, 'ordinary conversation must still be framed as a message');
  assert.equal(tools.calls.length, 0);
  assert.equal(sent.length, 0);
});

test('a command naming an unregistered tool answers with the failure instead of silence', async () => {
  let sent = [];
  let dispatch = channelCommands.createDiscordCommandDispatcher({
    getTool: () => null,
    send: async (params) => { sent.push(params); return { sent: true }; },
  });
  let outcome = await dispatch({
    text: `[discord:wyatt] /discord_bind <#${CHANNEL}> ${SESSION}`,
    actorID: AUTHOR, channelID: CHANNEL,
  });
  assert.equal(outcome.handled, true);
  assert.equal(outcome.ok, false);
  assert.equal(sent.length, 1, 'a broken tool must be visible to the person who typed');
  assert.match(String(sent[0].content), /discord:bind_channel|not registered/i);
});

// ---------------------------------------------------------------------------
// Wiring: the entry point must USE the dispatcher, and never frame the command
// ---------------------------------------------------------------------------
test('setup() routes a slash line to the command layer and does NOT frame it as a message', async () => {
  let frames = [];
  let toolCalls = [];
  let sent = [];

  class PluginInterface {
    constructor(context) { this.context = context; }
    async execute(params = {}) { return await this._execute(params); }
  }

  let tools = new Map();
  let registry = {
    registerTool(name, ToolClass) { tools.set(name, ToolClass); return ToolClass; },
    getTool: (name) => tools.get(name) || null,
    getTools: () => new Map(tools),
    getFrameComponents: () => new Map(),
    getToolComponents: () => new Map(),
    registerClass() {},
    registerFrameComponent() {},
    registerAgentProvider() {},
    getClass: (name) => (name === 'PluginInterface' ? PluginInterface
      : name === 'FrameTypeUserMessage' ? class FrameTypeUserMessage {}
      : null),
  };

  class BindStub {
    static lastParams = null;
    async execute(params) {
      BindStub.lastParams = params;
      toolCalls.push({ name: 'discord:bind_channel', params });
      return { bound: true, verified: true, channel: CHANNEL, session: SESSION, bot: 'sans', previous: null };
    }
  }
  class SendStub {
    async execute(params) { sent.push(params); return { sent: true, messageID: 'm-1' }; }
  }

  let context = {
    registry,
    mountHttp: () => {},
    authorize: async () => ({ allowed: true }),
    db: () => ({
      async one(sql) {
        if (/discord_channel_session/.test(sql)) return { session_id: SESSION, bot_key: 'sans' };
        return null;
      },
      async query() { return { rowCount: 1 }; },
    }),
    registerMigrations: () => {},
    registerCommand: () => {},
    appendFrame: async (sessionID, input) => { frames.push({ sessionID, input }); return { session: {}, frame: { id: 'f-1' } }; },
    appendToSession: async () => ({ frame: { id: 'f-1' } }),
    appendToSessionQuietly: async () => ({ frame: { id: 'f-1' } }),
    readConfig: async (path, fallback = null) => {
      if (path === '/kikx/discord/bot/token') return 'tok-legacy';
      return fallback;
    },
    accountStore: { resolveIdentity: async () => null },
    subscribe: () => () => {},
    has: () => false,
  };

  let plugin = null;
  setup((provide) => { plugin = provide(context); });
  registry.registerTool('discord:bind_channel', BindStub);
  registry.registerTool('discord:send', SendStub);

  // Drive one dispatch through the plugin's own delivery path. The fake network keeps the
  // gateway from dialling anything real; the dispatch is delivered by hand.
  let savedWebSocket = globalThis.WebSocket;
  let savedFetch = globalThis.fetch;
  globalThis.WebSocket = class { constructor() { this.readyState = 1; this.listeners = new Map(); }
    addEventListener(t, fn) { if (!this.listeners.has(t)) this.listeners.set(t, []); this.listeners.get(t).push(fn); }
    send() {} close() { this.readyState = 3; } };
  globalThis.fetch = async () => ({ ok: true, json: async () => ({ url: 'wss://gateway.test' }), text: async () => '' });

  let warn = console.warn, log = console.log;
  console.warn = () => {}; console.log = () => {};
  try {
    await plugin.onInit();
    let delivered = await plugin.deliverEvent?.('MESSAGE_CREATE', {
      id: '1584933745859891000',
      channel_id: CHANNEL,
      content: `/discord_bind #${CHANNEL} ${SESSION} sans`,
      author: { id: AUTHOR, username: 'wyatt', bot: false },
      type: 0,
    }, 'sans');

    assert.ok(delivered, 'the entry point must expose the one delivery path every gateway uses');
    assert.equal(delivered.handled, true, `the command must be consumed: ${delivered.reason}`);
    assert.equal(delivered.command, 'discord-bind');
    assert.equal(frames.length, 0, 'a command must NOT be written into the session as a user message');
    assert.equal(toolCalls.length, 1, 'the tool that owns the authority check must be the one that ran');
    assert.equal(toolCalls[0].params.actor, `discord:${AUTHOR}`);
    assert.equal(sent.length, 1, 'the result must be posted back to Discord');
  } finally {
    console.warn = warn; console.log = log;
    globalThis.WebSocket = savedWebSocket;
    globalThis.fetch = savedFetch;
    try { plugin.onShutdown(); } catch { /* nothing to stop */ }
  }
});
