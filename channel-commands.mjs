'use strict';

// =============================================================================
// Channel-binding commands — the same capability, reachable from a chat line
// =============================================================================
// The tools exist so a bot can bind its own channels. That is not enough on its own:
// "attach <#1471…> to Miri" is something a person says in a conversation, and if the only
// way to act on it is a JSON tool call, the operator goes back to hand-editing the table.
//
// So these commands are thin on purpose. They parse, they normalise, they hand the work
// to the tool that already owns the authority check, the reload, the read-back and the
// adoption guard — and they report exactly what the tool reported. No second copy of the
// rules lives here; a command that re-implemented the check would drift from the tool the
// day either changed.
//
// The actor is the speaking identity, so the grant is checked against the person typing,
// not against a service account the command happens to run under.
//
// Names are namespaced (`discord-bind`, not `bind`): this is a generic plugin host, and a
// bare `bind` would squat a word any other plugin could legitimately want.

const USAGE = {
  bind: [
    'Usage: /discord-bind <#channel> <session> [bot]',
    '  /discord-bind #1471361561955143773 aaa31337-7f4a-4684-aa85-e13eb03b6de0 miri',
    '',
    'Attaches an inbound Discord channel to a Kikx session and the bot identity that',
    'answers there. One bot may own many channels. Re-binding a channel that belongs to',
    'another session needs a grant covering that session too.',
  ].join('\n'),
  unbind: [
    'Usage: /discord-unbind <#channel> <session>',
    '',
    'Removes a binding only if that session owns it. Another session\'s binding is never',
    'removed by this command.',
  ].join('\n'),
  bindings: [
    'Usage: /discord-bindings [session]',
    '',
    'Lists channel bindings, optionally limited to one session.',
  ].join('\n'),
};

function tokens(args) {
  if (Array.isArray(args)) return args.map((value) => String(value));
  if (typeof args === 'string') {
    // Quoted values let a session id or a channel with spaces arrive intact; the
    // commands take ids, but a caller splitting on whitespace should not decide how.
    return args.match(/"[^"]*"|\S+/g)?.map((token) => token.replace(/^"|"$/g, '')) ?? [];
  }
  return [];
}

function actorOf(frame, session) {
  let direct = frame?.authorID || frame?.author?.id || frame?.author?.ID;
  if (typeof direct === 'string' && direct !== '') return direct;
  let sessionID = session?.id || session?.ID;
  return sessionID ? `session:${sessionID}` : 'unknown';
}

function resolveRegistry(services) {
  return services?.pluginRegistry
    || services?.registry
    || services?.context?.require?.('pluginRegistry')
    || null;
}

function resolveTool(services, name) {
  let registry = resolveRegistry(services);
  let ToolClass = registry?.getTool?.(name) || null;
  if (!ToolClass) throw new Error(`${name} is not registered; the discord plugin may have failed to load`);
  return new ToolClass({});
}

function describeBinding(binding) {
  return `${binding.channel} -> ${binding.session} (${binding.bot})`;
}

// =============================================================================
// The same capability, reachable from a line typed IN Discord
// =============================================================================
// These commands were composer-only, for three reasons that all live here:
//
//   * the core slash parser is registered for UserMessage/AgentMessage frames only, so a
//     DiscordFrame never reaches the command registry at all;
//   * the inbound frame text carries a `[discord:<author>] ` prefix, so it does not start
//     with '/';
//   * normalizeCommandName lowercases and strips the slash but does NOT map '_' to '-',
//     so the owner's own spelling `/discord_bind` matched nothing even where it was parsed.
//
// The fix is deliberately split: the aliases below make the underscore spelling resolve
// anywhere commands ARE parsed, and the dispatcher lets the TRANSPORT hand a slash line
// straight to the tool before framing it. Neither duplicates a rule - authority, reload,
// read-back and the adoption guard all stay in the tools.
//
// One parser, in this file, so the composer face and the Discord face cannot drift.

// Only these three are ours. A slash line this plugin does not own must fall through to
// normal framing: silently eating '/help' would be worse than not supporting commands.
const DISCORD_COMMANDS = new Set(['discord-bind', 'discord-unbind', 'discord-bindings']);

// The author prefix the inbound router writes, e.g. "[discord:wyatt] ".
const FRAME_PREFIX = /^\[discord:[^\]]*\]\s*/;

export function parseDiscordCommandLine(text) {
  if (typeof text !== 'string') return null;
  let body = text.replace(FRAME_PREFIX, '').trim();
  if (!body.startsWith('/')) return null;

  let match = /^\/([A-Za-z][A-Za-z0-9:_-]*)([\s\S]*)$/.exec(body);
  if (!match) return null;

  let raw = match[1].toLowerCase();
  // Accept the owner's underscore spelling and the registered hyphenated one.
  let command = raw.replace(/_/g, '-');
  if (!DISCORD_COMMANDS.has(command)) return null;

  let args = (match[2] || '').trim().match(/"[^"]*"|\S+/g)?.map((token) => token.replace(/^"|"$/g, '')) ?? [];
  return { command, args, raw };
}

// Human-facing text for each tool result. Kept beside the parser so both faces of the same
// capability report identically.
function formatBindResult(result) {
  if (!result?.bound)
    return { ok: false, text: `Bind failed: ${result?.reason ?? 'unknown reason'}` };
  let lines = [`Bound ${result.channel} -> ${result.session} (${result.bot}).`];
  if (result.previous) lines.push(`Previously ${result.previous.session} (${result.previous.bot}).`);
  // An unverified bind must never read as success: the row exists but is not in effect.
  if (!result.verified) lines.push('WARNING: the row was written but did not read back as requested.');
  return { ok: result.verified === true, text: lines.join('\n') };
}

function formatUnbindResult(result) {
  if (!result?.unbound)
    return { ok: false, text: `Unbind failed: ${result?.reason ?? 'unknown reason'}` };
  return {
    ok: result.verified === true,
    text: result.verified
      ? `Unbound ${result.channel} from ${result.session}.`
      : `Removed ${result.channel} from ${result.session} but could not confirm it is gone.`,
  };
}

function formatBindingsResult(result) {
  if (!result?.listed)
    return { ok: false, text: `Could not list bindings: ${result?.reason ?? 'unknown reason'}` };
  if (!result.count) return { ok: true, text: 'No channel bindings.' };
  let lines = [`${result.count} binding${result.count === 1 ? '' : 's'}:`];
  for (let binding of result.bindings) lines.push(`  ${describeBinding(binding)}`);
  return { ok: true, text: lines.join('\n') };
}

// Build the transport-facing dispatcher.
//
//   getTool(name) -> ToolClass | null          the registry lookup (authority lives in the tool)
//   send({ actor, channel, content }) -> result   how the answer gets back to Discord
//
// Returns async ({ text, actorID, channelID }) => { handled, ok, command, text }.
// `handled: false` means "not a command of ours - frame it as a message".
export function createDiscordCommandDispatcher({ getTool, send } = {}) {
  if (typeof getTool !== 'function') throw new TypeError('createDiscordCommandDispatcher needs getTool()');
  if (typeof send !== 'function') throw new TypeError('createDiscordCommandDispatcher needs send()');

  return async function dispatchDiscordCommand({ text, actorID, channelID } = {}) {
    let parsed = parseDiscordCommandLine(text);
    if (!parsed) return { handled: false };
    if (!actorID || !channelID) return { handled: false };

    // The actor is the person who typed, in the discord namespace: the grant the tool
    // checks must be THEIRS, not a service identity the transport happens to run under.
    let actor = `discord:${actorID}`;
    let [first, second, third] = parsed.args;

    let toolName = parsed.command === 'discord-bind' ? 'discord:bind_channel'
      : parsed.command === 'discord-unbind' ? 'discord:unbind_channel'
      : 'discord:bindings';

    let outcome;
    try {
      let ToolClass = getTool(toolName);
      if (!ToolClass)
        throw new Error(`${toolName} is not registered; the discord plugin may have failed to load`);
      let tool = new ToolClass({});

      if (parsed.command === 'discord-bind') {
        outcome = formatBindResult(await tool.execute({
          actor,
          channel: first || channelID,
          session: second,
          ...(third ? { bot: third } : {}),
        }));
      } else if (parsed.command === 'discord-unbind') {
        outcome = formatUnbindResult(await tool.execute({
          actor,
          channel: first || channelID,
          session: second,
        }));
      } else {
        outcome = formatBindingsResult(await tool.execute({
          actor,
          ...(first ? { session: first } : {}),
        }));
      }
    } catch (error) {
      // A broken tool must be visible to the person who typed, not silence.
      outcome = { ok: false, text: `Command failed: ${String(error?.message || error)}` };
    }

    try {
      await send({ actor, channel: channelID, content: outcome.text });
    } catch (_error) {
      // The command DID run. Losing the report must not be reported as a failed bind; there
      // is nowhere left to say so, and the transport log is the host's business.
    }

    return { handled: true, ok: outcome.ok === true, command: parsed.command, text: outcome.text };
  };
}

export function createChannelCommands() {
  class BindCommand {
    static description = 'Attach a Discord channel to a Kikx session and bot identity.';
    static usage = USAGE.bind;

    async execute({ args, frame, session, services }) {
      let [channel, sessionID, bot] = tokens(args);
      if (!channel || !sessionID)
        return { status: 'error', message: USAGE.bind };

      let result = await resolveTool(services, 'discord:bind_channel').execute({
        actor: actorOf(frame, session),
        channel,
        session: sessionID,
        ...(bot ? { bot } : {}),
      });

      if (!result?.bound)
        return { status: 'error', message: `Bind failed: ${result?.reason ?? 'unknown reason'}`, data: result };

      let lines = [`Bound ${result.channel} -> ${result.session} (${result.bot}).`];
      if (result.previous) lines.push(`Previously ${result.previous.session} (${result.previous.bot}).`);
      // An unverified bind is the failure this whole file exists to surface: say so
      // rather than printing a cheerful success line over a row that is not in effect.
      if (!result.verified) lines.push('WARNING: the row was written but did not read back as requested.');
      return { status: result.verified ? 'ok' : 'error', message: lines.join('\n'), data: result };
    }
  }

  class UnbindCommand {
    static description = 'Detach a Discord channel from the session that owns it.';
    static usage = USAGE.unbind;

    async execute({ args, frame, session, services }) {
      let [channel, sessionID] = tokens(args);
      if (!channel || !sessionID)
        return { status: 'error', message: USAGE.unbind };

      let result = await resolveTool(services, 'discord:unbind_channel').execute({
        actor: actorOf(frame, session),
        channel,
        session: sessionID,
      });

      if (!result?.unbound)
        return { status: 'error', message: `Unbind failed: ${result?.reason ?? 'unknown reason'}`, data: result };

      return {
        status: result.verified ? 'ok' : 'error',
        message: result.verified
          ? `Unbound ${result.channel} from ${result.session}.`
          : `Removed ${result.channel} from ${result.session} but could not confirm it is gone.`,
        data: result,
      };
    }
  }

  class BindingsCommand {
    static description = 'List Discord channel bindings.';
    static usage = USAGE.bindings;

    async execute({ args, frame, session, services }) {
      let [sessionID] = tokens(args);
      let result = await resolveTool(services, 'discord:bindings').execute({
        actor: actorOf(frame, session),
        ...(sessionID ? { session: sessionID } : {}),
      });

      if (!result?.listed)
        return { status: 'error', message: `Could not list bindings: ${result?.reason ?? 'unknown reason'}`, data: result };
      if (!result.count)
        return { status: 'ok', message: 'No channel bindings.', data: result };

      let lines = [`${result.count} binding${result.count === 1 ? '' : 's'}:`];
      for (let binding of result.bindings) lines.push(`  ${describeBinding(binding)}`);
      return { status: 'ok', message: lines.join('\n'), data: result };
    }
  }

  return { BindCommand, UnbindCommand, BindingsCommand };
}

export function registerChannelCommands({ registerCommand }) {
  if (typeof registerCommand !== 'function')
    throw new TypeError('registerChannelCommands needs registerCommand()');

  let { BindCommand, UnbindCommand, BindingsCommand } = createChannelCommands();
  // The underscore spelling is registered as an alias because it is the spelling people
  // actually type (/discord_bind), and normalizeCommandName never maps '_' to '-'.
  registerCommand('discord-bind', BindCommand, { aliases: ['discord_bind'] });
  registerCommand('discord-unbind', UnbindCommand, { aliases: ['discord_unbind'] });
  registerCommand('discord-bindings', BindingsCommand, { aliases: ['discord_bindings'] });
  return { BindCommand, UnbindCommand, BindingsCommand };
}

export const CHANNEL_COMMAND_USAGE = USAGE;
