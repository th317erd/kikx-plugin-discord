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
  registerCommand('discord-bind', BindCommand);
  registerCommand('discord-unbind', UnbindCommand);
  registerCommand('discord-bindings', BindingsCommand);
  return { BindCommand, UnbindCommand, BindingsCommand };
}

export const CHANNEL_COMMAND_USAGE = USAGE;
