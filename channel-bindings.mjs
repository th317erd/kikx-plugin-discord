'use strict';

// =============================================================================
// Discord channel bindings — the bot manages its own mapping
// =============================================================================
// discord_channel_session says WHERE an inbound Discord message lands (session_id)
// and WHO answers there (bot_key). Until now the only supported writer was the operator
// editing rows by hand (sql/005), which makes "connect this channel to my bot" an
// out-of-band database change.
//
// These three tools make it a first-class action with the same capability boundary as
// everything else in this plugin: deny-by-default, scope-checked BEFORE the first query,
// and the result read back and reported rather than assumed.
//
// The subtle failure this file is written against: a binding row that exists but is not
// in effect. index.mjs keeps channel->session and channel->bot maps in memory, so a write
// without reloading them looks successful and does nothing until restart. Every mutating
// tool here reloads and then re-reads, and reports `verified` from the re-read.
//
// Naming: a channel is the primary key, and bot_key is not unique, so one bot may own any
// number of channels. That needs no schema change; it is what the table already means.

const CHANNEL_ID = /^\d+$/;
const BOT_KEY = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
const SESSION_ID = /^[\x21-\x7e]{1,200}$/;

// Callers pass "<#123...>" from a Discord client, "#123..." from a URL, or a bare id.
// One normalisation, used by all three tools, so a scope check and the stored row can
// never disagree about what channel they mean.
function normalizeChannel(value) {
  let text = String(value ?? '').trim();
  let wrapped = /^<#(\d+)>$/.exec(text);
  if (wrapped) return wrapped[1];
  return text.replace(/^#/, '').trim();
}

function normalizeBotKey(value) {
  if (value === undefined || value === null || value === '') return null;
  return String(value).trim();
}

export function registerBindingTools({
  registry, authorize, db, PluginInterface, reloadBindings, legacyBotKey = 'default',
}) {
  if (typeof registry?.registerTool !== 'function') throw new TypeError('registerBindingTools needs a plugin registry');
  if (typeof authorize !== 'function') throw new TypeError('registerBindingTools needs authorize()');
  if (typeof db !== 'function') throw new TypeError('registerBindingTools needs a database handle factory');

  const reload = typeof reloadBindings === 'function' ? reloadBindings : async () => true;

  // ---------------------------------------------------------------------------
  // Bind (or re-bind) one channel to a session and a bot identity.
  // ---------------------------------------------------------------------------
  class BindChannelTool extends PluginInterface {
    static pluginID = 'discord';
    static featureName = 'bind_channel';
    static displayName = 'Discord channel binding';
    static description = 'Attach a Discord channel to a Kikx session and the bot identity that answers there. Many channels may be attached to one bot. Requires a discord.bind grant.';
    static version = '0.1.0';
    // Binding is authority-shaped: it decides which session a stranger's message reaches.
    static riskLevel = 'high';
    static inputSchema = {
      type: 'object',
      required: ['actor', 'channel', 'session'],
      properties: {
        actor: { type: 'string', description: 'Who is asking, as discord:<snowflake> or a session identity' },
        channel: { type: 'string', description: 'Discord channel id, with or without # or <#...>' },
        session: { type: 'string', description: 'Kikx session id that receives messages from this channel' },
        bot: { type: 'string', description: 'Discord bot key that answers there; defaults to the legacy single-token bot' },
      },
    };

    async _execute(params = {}) {
      let channel = normalizeChannel(params.channel);
      let session = String(params.session ?? '').trim();
      let bot = normalizeBotKey(params.bot) ?? legacyBotKey;

      // Reject bad input BEFORE authority, because a malformed channel in a scope would
      // either match nothing or (worse) match something unintended.
      if (!CHANNEL_ID.test(channel)) return { bound: false, reason: 'channel must be a numeric Discord channel id' };
      if (!SESSION_ID.test(session)) return { bound: false, reason: 'session must be a non-empty session id without spaces or control characters' };
      if (!BOT_KEY.test(bot)) return { bound: false, reason: 'bot must be a key like "miri" or "auri" (letters, digits, dash, underscore)' };

      let verdict = await authorize({
        actor: params.actor,
        action: 'discord.bind',
        scope: { channel, session, bot },
      });
      if (!verdict?.allowed) return { bound: false, denied: true, reason: verdict?.reason ?? 'no grant for discord.bind' };

      let handle = db();
      let existing = null;
      try {
        let found = await handle.query(
          'SELECT channel_id, session_id, bot_key FROM discord_channel_session WHERE channel_id = $1',
          [channel],
        );
        existing = found?.rows?.[0] ?? null;
      } catch (error) {
        return { bound: false, channel, reason: `could not read the current binding: ${error.message}` };
      }

      // Adopting a channel from another session is allowed only with a grant that covers
      // that session too. Otherwise one bot could silence another bot's channel by
      // re-binding it, which is a denial-of-service wearing a configuration hat.
      if (existing && existing.session_id !== session) {
        let adoption = await authorize({
          actor: params.actor,
          action: 'discord.bind',
          scope: { channel, session: existing.session_id, bot: existing.bot_key ?? legacyBotKey },
        });
        if (!adoption?.allowed) {
          return {
            bound: false,
            denied: true,
            channel,
            currentSession: existing.session_id,
            reason: 'this channel is bound to another session; re-binding it needs a grant covering that session as well',
          };
        }
      }

      try {
        await handle.query(
          `INSERT INTO discord_channel_session (channel_id, session_id, bot_key) VALUES ($1, $2, $3)
             ON CONFLICT (channel_id) DO UPDATE SET session_id = EXCLUDED.session_id, bot_key = EXCLUDED.bot_key`,
          [channel, session, bot],
        );
      } catch (error) {
        return { bound: false, channel, reason: `could not write the binding: ${error.message}` };
      }

      // A row that is written but not in effect is silent success. Reload the caches the
      // transport actually decides with, then read the row back and report what is true.
      await reload();
      let verified = false;
      let stored = null;
      try {
        let after = await handle.query(
          'SELECT channel_id, session_id, bot_key FROM discord_channel_session WHERE channel_id = $1',
          [channel],
        );
        stored = after?.rows?.[0] ?? null;
        verified = Boolean(stored && stored.session_id === session && (stored.bot_key ?? legacyBotKey) === bot);
      } catch (error) {
        return { bound: true, verified: false, channel, session, bot, reason: `binding written but not read back: ${error.message}` };
      }

      return {
        bound: true,
        verified,
        channel,
        session,
        bot,
        previous: existing ? { session: existing.session_id, bot: existing.bot_key ?? legacyBotKey } : null,
        reason: verified ? null : 'binding was written but the stored row does not match the request',
      };
    }
  }

  // ---------------------------------------------------------------------------
  // Unbind — only rows the caller demonstrably owns.
  // ---------------------------------------------------------------------------
  class UnbindChannelTool extends PluginInterface {
    static pluginID = 'discord';
    static featureName = 'unbind_channel';
    static displayName = 'Discord channel unbinding';
    static description = 'Detach a Discord channel from the session it is bound to. Only the owning session may unbind it. Requires a discord.bind grant.';
    static version = '0.1.0';
    static riskLevel = 'high';
    static inputSchema = {
      type: 'object',
      required: ['actor', 'channel', 'session'],
      properties: {
        actor: { type: 'string' },
        channel: { type: 'string', description: 'Discord channel id, with or without # or <#...>' },
        session: { type: 'string', description: 'The session that must own this binding; must match the stored row' },
      },
    };

    async _execute(params = {}) {
      let channel = normalizeChannel(params.channel);
      let session = String(params.session ?? '').trim();
      if (!CHANNEL_ID.test(channel)) return { unbound: false, reason: 'channel must be a numeric Discord channel id' };
      if (!SESSION_ID.test(session)) return { unbound: false, reason: 'session must be a non-empty session id' };

      let verdict = await authorize({ actor: params.actor, action: 'discord.bind', scope: { channel, session } });
      if (!verdict?.allowed) return { unbound: false, denied: true, reason: verdict?.reason ?? 'no grant for discord.bind' };

      let handle = db();
      let removed = 0;
      try {
        // The session predicate is the ownership test, in the same statement as the
        // delete: there is no window between "is it mine" and "remove it".
        let result = await handle.query(
          'DELETE FROM discord_channel_session WHERE channel_id = $1 AND session_id = $2',
          [channel, session],
        );
        removed = Number(result?.rowCount ?? result?.rows?.length ?? 0);
      } catch (error) {
        return { unbound: false, channel, reason: `could not remove the binding: ${error.message}` };
      }

      await reload();
      if (!removed) {
        return {
          unbound: false,
          channel,
          reason: 'no binding for this channel belongs to that session; nothing was removed',
        };
      }
      let verified = false;
      try {
        let after = await handle.query('SELECT 1 FROM discord_channel_session WHERE channel_id = $1', [channel]);
        verified = !(after?.rows?.length);
      } catch { /* reported as unverified below */ }
      return { unbound: true, verified, channel, session, reason: verified ? null : 'binding removed but not confirmed absent' };
    }
  }

  // ---------------------------------------------------------------------------
  // List — "which channels does this bot own?" is the half that makes N-per-bot usable.
  // ---------------------------------------------------------------------------
  class BindingsTool extends PluginInterface {
    static pluginID = 'discord';
    static featureName = 'bindings';
    static displayName = 'Discord channel bindings list';
    static description = 'List Discord channel bindings, optionally for one session. Reads only; requires a discord.read grant.';
    static version = '0.1.0';
    static riskLevel = 'none';
    static inputSchema = {
      type: 'object',
      required: ['actor'],
      properties: {
        actor: { type: 'string' },
        session: { type: 'string', description: 'Limit to one Kikx session; omit to list every binding this grant covers' },
      },
    };

    async _execute(params = {}) {
      let session = normalizeBotKey(params.session);
      if (session !== null && !SESSION_ID.test(session)) return { listed: false, reason: 'session must be a session id' };

      let verdict = await authorize({
        actor: params.actor,
        action: 'discord.read',
        scope: session === null ? {} : { session },
      });
      if (!verdict?.allowed) return { listed: false, denied: true, reason: verdict?.reason ?? 'no grant for discord.read' };

      try {
        let handle = db();
        let result = session === null
          ? await handle.query('SELECT channel_id, session_id, bot_key FROM discord_channel_session ORDER BY channel_id', [])
          : await handle.query('SELECT channel_id, session_id, bot_key FROM discord_channel_session WHERE session_id = $1 ORDER BY channel_id', [session]);
        let rows = Array.isArray(result?.rows) ? result.rows : [];
        return {
          listed: true,
          count: rows.length,
          bindings: rows.map((row) => ({
            channel: String(row.channel_id),
            session: String(row.session_id),
            bot: row.bot_key ?? legacyBotKey,
          })),
        };
      } catch (error) {
        return { listed: false, reason: `could not read bindings: ${error.message}` };
      }
    }
  }

  registry.registerTool('discord:bind_channel', BindChannelTool);
  registry.registerTool('discord:unbind_channel', UnbindChannelTool);
  registry.registerTool('discord:bindings', BindingsTool);

  return { BindChannelTool, UnbindChannelTool, BindingsTool };
}
