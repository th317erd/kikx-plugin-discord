'use strict';

// =============================================================================
// Inbound message routing — gateway events into Kikx sessions
// =============================================================================
// The gateway delivers events; this decides which of them become Kikx frames. It is a
// separate module for one reason: routing policy (dedupe, self-filtering, binding
// lookup) is where a transport quietly goes wrong, and it must be testable without a
// socket, a database, or a session runtime.
//
// All effects are injected, so the tests drive it with plain fakes.
// =============================================================================

// Discord's own message type. 0 is a normal user message; 19 is a reply. Anything else
// (joins, pins, boosts, calls) has no text worth framing.
const FRAMEABLE_MESSAGE_TYPES = new Set([0, 19]);

// The frame type this plugin writes into a session.
//
// It is registered as a frame-type class in index.mjs with `static agentOnly`,
// which is what makes the frame hidden from the transcript while the agent still
// receives it. `hidden: true` cannot do that: it removes the frame from model
// context, so the bot never reads the message.
const DISCORD_FRAME_TYPE = 'DiscordFrame';

// The reply-hint line is prefixed with this so findReplyTarget() (index.mjs) can
// strip it before quoting a message back to the human: the agent was shown the
// hint, the human never was. Exported because the strip lives in another module
// and a renamed marker on one side would leak our own instructions into the
// conversation on the other.
export const REPLY_HINT_MARKER = '[kikx:reply-hint]';

// A newline, named rather than written as an escape inline. The diff below splits
// message text on it, and an inline escape is exactly what got mis-quoted twice.
const NEWLINE = String.fromCharCode(10);

import { audioAttachments, formatTranscript } from './transcribe.mjs';

// ---------------------------------------------------------------------------
// What a message CARRIES, not only what it says
// ---------------------------------------------------------------------------
// MEASURED DEFECT this replaces: the router never read data.attachments, embeds
// or sticker_items (grep returned zero hits), and the emptiness gate below
// reported 'empty_content_missing_intent'. So a pasted screenshot with no
// caption -- the ordinary case -- was dropped at that gate with a reason that
// blamed a Discord privileged intent for what was actually a missing media
// reader. A captioned image was quieter-still: it was delivered, but the frame
// text was only the caption, so "see above" reached the agent as the words
// "see above" and nothing else. An embed the agent cannot see is a message
// half-delivered.
//
// The URLs are included deliberately. Without a URL the agent is told an image
// exists and is given no way to reach it, which is the same class of failure
// wearing a friendlier face.
// Who was addressed. The coordinator model (owner, 2026-12-22) is that the channel's
// coordinator relays a message to the "mentioned or implied" recipients - which requires the
// mentions to survive the transport as facts, not as prose. Discord sends them as objects and
// also embeds <@id> markup in the text; the objects are authoritative, so they are surfaced
// explicitly rather than left to be scraped out of the message body.
export function describeMessageMentions(data) {
  if (!data || typeof data !== 'object') return '';
  let ids = [];
  for (let user of Array.isArray(data.mentions) ? data.mentions : []) {
    if (user && user.id) ids.push('user:' + user.id);
  }
  for (let role of Array.isArray(data.mention_roles) ? data.mention_roles : []) {
    if (typeof role === 'string' && role) ids.push('role:' + role);
  }
  if (data.mention_everyone === true) ids.push('everyone');
  return ids.length ? '[mentions: ' + ids.join(', ') + ']' : '';
}

export function describeMessageMedia(data) {
  if (!data || typeof data !== 'object') return '';

  let lines = [];

  for (let attachment of Array.isArray(data.attachments) ? data.attachments : []) {
    if (!attachment || typeof attachment !== 'object') continue;
    let name = typeof attachment.filename === 'string' && attachment.filename.trim()
      ? attachment.filename.trim()
      : (attachment.id ? 'attachment-' + attachment.id : 'attachment');
    let details = [];
    if (typeof attachment.content_type === 'string' && attachment.content_type.trim())
      details.push(attachment.content_type.trim());
    if (Number.isFinite(attachment.size)) details.push(attachment.size + ' bytes');
    if (Number.isFinite(attachment.width) && Number.isFinite(attachment.height))
      details.push(attachment.width + 'x' + attachment.height);
    let url = typeof attachment.url === 'string' && attachment.url.trim()
      ? attachment.url.trim()
      : (typeof attachment.proxy_url === 'string' ? attachment.proxy_url.trim() : '');
    let label = details.length ? name + ' (' + details.join(', ') + ')' : name;
    lines.push(url ? '[attachment: ' + label + ' ' + url + ']' : '[attachment: ' + label + ']');
  }

  for (let embed of Array.isArray(data.embeds) ? data.embeds : []) {
    if (!embed || typeof embed !== 'object') continue;
    let title = typeof embed.title === 'string' ? embed.title.trim() : '';
    let description = typeof embed.description === 'string' ? embed.description.trim() : '';
    let url = typeof embed.url === 'string' ? embed.url.trim() : '';
    let label = title || description || 'embed';
    if (title && description) label += ' — ' + description;
    lines.push(url ? '[embed: ' + label + ' ' + url + ']' : '[embed: ' + label + ']');
  }

  for (let sticker of Array.isArray(data.sticker_items) ? data.sticker_items : []) {
    if (!sticker || typeof sticker !== 'object') continue;
    let name = typeof sticker.name === 'string' && sticker.name.trim()
      ? sticker.name.trim()
      : (sticker.id ? 'sticker-' + sticker.id : 'sticker');
    lines.push('[sticker: ' + name + ']');
  }

  return lines.join('\n');
}

export class DiscordInboundRouter {
  // options:
  //   findChannelSession  async (channelID) => { session_id } | null
  //   bindChannelSession  async ({ channelID, sessionID }) => void
  //   recordFrame         async ({ messageID, sessionID, frameID, text }) => void
  //   seenMessage         async (messageID) => boolean   — dedupe across reconnects
  //   claimMessage        async ({ messageID, sessionID }) => boolean
  //     Insert the message row and report whether THIS caller won it. Optional; when
  //     absent the router falls back to seenMessage() and the old check-then-write
  //     window. When present it is the exclusive claim: exactly one concurrent
  //     handler can frame a given Discord message, even across two live gateways.
  //   appendFrame         async (sessionID, input) => frame   (waking, typed)
  //   log                 (level, message) => void
  //   botUserID           () => string | null   — read lazily; READY arrives after start
  //   botUserIDFor        (botKey) => string | null  (optional)
  //     The identity of the gateway that DELIVERED this event, resolved per call.
  //     botUserID above answers with the default bot's id, which on Sans's gateway is a
  //     stranger's: own-message suppression then works only through `author.bot`, a flag
  //     that silences EVERY bot. With this supplied, a gateway suppresses its own words
  //     and no one else's.
  //   legacyBotKey        string  (default 'default')
  //     The bot_key recorded when an auto-bind happens with no gateway identity.
  //   autoBindChannelID   string | null — optional channel to bind to `autoBindSessionID`
  //   ensureSessionRecipient async ({ sessionID, channelID }) => void  (optional)
  //     Called once a channel has resolved to a session and before the frame is
  //     written. A bound channel is not the same thing as a session somebody is
  //     listening in; core routes every frame to the session coordinator, and a
  //     session with no participants has none, so the message is stored and then
  //     never delivered. The host owns the participant policy, so this only asks.
  //   autoBindSessionID   string | null
  //   onBound async ({ sessionID, channelID }) => void  (optional)
  //     Called once a channel has resolved to a session — both for an existing
  //     binding and for a fresh auto-bind. The host uses it for per-session
  //     bookkeeping (the typing indicator's session->channel map); failures are
  //     logged, never fatal: bookkeeping must not cost the message.
  //   authorizeReply async ({ channelID, actorID }) => { allowed, ... }  (optional)
  //     The gate for discord:send, asked BEFORE the frame is written so a sendable
  //     message can carry a reply hint the gate would actually honour. When absent
  //     no hint is written — an unverified advertisement is worse than silence.
  constructor(options = {}) {
    this.findChannelSession = options.findChannelSession;
    this.bindChannelSession = options.bindChannelSession || (async () => {});
    this.recordFrame = options.recordFrame || (async () => {});
    this.seenMessage = options.seenMessage || (async () => false);
    // Optional exclusive claim. Preferred over seenMessage() where the host can offer
    // it: two live gateway instances both answering MESSAGE_CREATE is exactly how one
    // channel message became two frames on 3003.
    this.claimMessage = options.claimMessage || null;
    // Optional. Counterpart of claimMessage: drops a claim whose frame was never
    // written, so a failed append does not poison the message id forever.
    this.releaseClaim = options.releaseClaim || null;
    // The edit path updates the frame a message already became, so the mapping row
    // has to be readable and writable from here rather than from the caller.
    this.findFrame = options.findFrame || (async () => null);
    this.updateFrameAudit = options.updateFrameAudit || (async () => {});
    this.appendFrame = options.appendFrame;
    // Optional. Absent means "do not manage participants", which keeps the router
    // usable by tests and by any host that curates its own sessions.
    this.ensureSessionRecipient = options.ensureSessionRecipient || null;
    this.log = options.log || (() => {});
    this.botUserID = options.botUserID || (() => null);
    // Per-gateway identity. Optional so every existing caller keeps working: absent, the
    // instance-wide botUserID is used exactly as before.
    this.botUserIDFor = options.botUserIDFor || null;
    this.legacyBotKey = options.legacyBotKey || 'default';
    // Required, not optional. A router that silently skips authorization when none is
    // supplied is an injection path that passes every test that does not look for it.
    this.authorizeInbound = options.authorizeInbound;
    this.autoBindChannelID = options.autoBindChannelID || null;
    this.autoBindSessionID = options.autoBindSessionID || null;
    this.onBound = options.onBound || null;
    this.authorizeReply = options.authorizeReply || null;

    if (typeof this.appendFrame !== 'function')
      throw new Error('DiscordInboundRouter requires appendFrame');
    if (typeof this.findChannelSession !== 'function')
      throw new Error('DiscordInboundRouter requires findChannelSession');
    if (typeof this.authorizeInbound !== 'function')
      throw new Error('DiscordInboundRouter requires authorizeInbound; inbound without an authorization check is an injection path');
  }


  // Which identity is "me" for this delivery? The delivering gateway's, when the host can
  // tell us; otherwise the instance-wide default. One resolver for every path, because an
  // identity resolved in handle() but not handleEdit() lets a bot edit its own frame.
  botIdentity(botKey) {
    if (typeof this.botUserIDFor === 'function' && botKey)
      return this.botUserIDFor(botKey) || null;
    return this.botUserID();
  }

  // An edit never creates a frame and never rewrites the text the bot first read: it
  // appends to that frame's content and keeps the original. Edits do not wake the
  // session - the bot sees the change in its context when it next runs.
  async handleEdit(data, options = {}) {
    if (!data || typeof data !== 'object') return { handled: false, reason: 'no_payload' };

    let botID = this.botIdentity(options.botKey);
    let author = data.author || data.member?.user || data.user || null;
    if (botID && author?.id === botID) return { handled: false, reason: 'own_message' };
    if (author?.bot === true) return { handled: false, reason: 'bot_author' };

    let messageID = data.id || data.message?.id || null;
    let channelID = data.channel_id || data.channel?.id || null;
    let newContent = data.content ?? data.message?.content ?? null;

    // Discord posts MESSAGE_UPDATE for embed unfurls and link previews with no content
    // field at all. Those carry nothing to record, and treating them as an error would
    // log noise every time someone pastes a link.
    if (newContent === null || newContent === undefined)
      return { handled: false, reason: 'edit_without_content' };
    if (!messageID || !channelID) return { handled: false, reason: 'no_ids' };

    let row = await this.findFrame(messageID);
    if (!row || !row.frame_id) {
      // An edit for a message this transport never framed: nothing to update, and
      // guessing which frame it meant would be worse than ignoring it.
      return { handled: false, reason: 'unframed_message', channelID, messageID };
    }

    // An edit is a write. It is authorized against the same action and channel the
    // original message was, because the mapping row only exists for a message that
    // already passed the gate. Skipping it here is how the old inline HTTP copy let an
    // edit land with no capability check at all.
    let actorID = author?.id || null;
    if (!actorID) return { handled: false, reason: 'no_author', channelID, messageID };

    {
      let verdict = await this.authorizeInbound({ actorID, authorName: author.username || 'discord', channelID });
      if (!verdict || verdict.allowed !== true) {
        this.log('warn',
          'discord: denied edit from ' + (author.username || 'discord') + ' (' + actorID
          + ') in channel ' + channelID + ': ' + (verdict?.reason || 'no verdict'));
        return {
          handled: false,
          reason: 'not_authorized',
          channelID,
          actorID,
          messageID,
          detail: verdict?.reason || null,
        };
      }
    }

    let editedAt = data.edited_timestamp || new Date().toISOString();

    // original_text is the prefixed text as framed, so the diff keeps the speaker
    // attribution instead of comparing against raw Discord content.
    let before = String(row.original_text).split(NEWLINE);
    let after = String(newContent).split(NEWLINE);
    let diff = [];
    for (let i = 0; i < Math.max(before.length, after.length); i++) {
      if ((before[i] ?? '') === (after[i] ?? '')) continue;
      if (before[i] !== undefined) diff.push('- ' + before[i]);
      if (after[i] !== undefined) diff.push('+ ' + after[i]);
    }

    let entry = { editedAt, diff: diff.join(NEWLINE) || '(no textual change)' };
    let existingAudit = Array.isArray(row.audit) ? row.audit : [];
    let audit = [...existingAudit, entry];

    await this.appendFrame(row.session_id, {
      id: row.frame_id,
      text: row.original_text,
      source: 'discord',
      // Re-sent on an edit for the same reason as the first append: core honours
      // these fields, and an edit that omitted them would present the message as
      // the owner's and redraw it in the transcript.
      type: DISCORD_FRAME_TYPE,
      authorID: `discord:${actorID}`,
      authorDisplayName: data.author?.username || 'discord',
      // The audit tail must ride inside content: buildUserMessageContent keeps extra
      // fields from input.content, so a top-level audit was silently dropped.
      content: { audit },
    });

    await this.updateFrameAudit({ messageID, audit, edits: (row.edits || 0) + 1 });

    return {
      handled: true,
      edited: true,
      sessionID: row.session_id,
      frameID: row.frame_id,
      messageID,
      channelID,
      edits: (row.edits || 0) + 1,
    };
  }

  // Route one dispatch event. Returns a result object describing what happened, which
  // is what the tests assert on — a boolean would lose the reason.
  async handle(eventType, data, options = {}) {
    // MESSAGE_UPDATE is a real event with a real handler. Until this branch existed the
    // router answered 'not_a_message' for it, so over the gateway an edit was silently
    // dropped, and the inline copy of edit handling in the HTTP path was not only a
    // second implementation but never consulted the authorization gate.
    if (eventType === 'MESSAGE_UPDATE') return this.handleEdit(data, options);
    if (eventType !== 'MESSAGE_CREATE') return { handled: false, reason: 'not_a_message' };
    if (!data || typeof data !== 'object') return { handled: false, reason: 'no_payload' };

    // A bot's own messages come back over the gateway. Framing them would make every
    // reply an input, which is an infinite loop with extra steps.
    let botID = this.botIdentity(options.botKey);
    if (botID && data.author && data.author.id === botID)
      return { handled: false, reason: 'own_message' };
    if (data.author && data.author.bot === true)
      return { handled: false, reason: 'bot_author' };

    // The type gate is about Discord guild message types. An interaction envelope has its
    // own type namespace (1 = PING, 2 = APPLICATION_COMMAND), so applying the message set
    // to it would reject every slash command as an unsupported message.
    let isInteraction = Boolean(data.data || data.member || data.user);
    if (!isInteraction && !FRAMEABLE_MESSAGE_TYPES.has(data.type ?? 0))
      return { handled: false, reason: 'unsupported_type' };

    // MESSAGE_CONTENT is privileged. When it is off, Discord sends the message anyway
    // with empty content — so this is the only signal that the intent is missing. It is
    // still reported, but only when there is genuinely NOTHING to frame: attachments,
    // embeds and stickers arrive whether or not the content intent is granted, so a
    // message with media is delivered on its media rather than dropped as "empty".
    let content = (typeof data.content === 'string' ? data.content : '')
      || (typeof data.data?.content === 'string' ? data.data.content : '')
      || String(data.data?.options?.find?.((o) => o.name === 'message')?.value ?? '');
    content = content.trim();

    // The caption comes first and the media description after it, because the human's
    // words are the message and the file is context. An attachment-only message has no
    // caption, so the media description stands alone as the content.
    let media = describeMessageMedia(data);
    let mentions = describeMessageMentions(data);
    if (!content && !media) return { handled: false, reason: 'empty_content_missing_intent' };
    if (media) content = content ? content + '\n' + media : media;
    // Appended after the media line so a coordinator can still tell who was addressed, even
    // when the caption is only a filename.
    if (mentions) content = content ? content + '\n' + mentions : mentions;

    // A voice note is a message the agent cannot read: the attachment line names a file and
    // gives a URL, and nothing in the frame is the speaker's words. When a transcriber is
    // configured, replace that silence with text - and when it fails, say so beside the URL
    // rather than dropping the message. Failure is never fatal here: the message is what
    // matters, the transcript is the improvement.
    if (typeof this.transcribeAudio === 'function') {
      for (let attachment of audioAttachments(data)) {
        let result;
        try {
          result = await this.transcribeAudio(attachment);
        } catch (error) {
          result = { ok: false, reason: error?.message || String(error) };
        }
        // `skipped` means no transcriber is configured: the attachment line stands alone,
        // exactly as before this capability existed.
        if (result?.skipped) continue;
        if (result?.ok || result?.reason) content = content + '\n' + formatTranscript(attachment, result);
      }
    }

    let messageID = data.id;
    let channelID = data.channel_id || data.channel?.id || null;
    if (!messageID || !channelID) return { handled: false, reason: 'no_ids' };

    // An interaction carries the speaker and the text in different places than a gateway
    // message: the invoking user is under member/user, and the text is a command option
    // or data.content. Without this the HTTP path cannot reuse the policy below.
    let author = data.author || data.member?.user || data.user || null;
    let authorID = author?.id || null;
    let authorName = author?.username || data.author?.username || 'discord';
    if (!authorID) return { handled: false, reason: 'no_author' };
    if (botID && authorID === botID) return { handled: false, reason: 'own_message' };
    if (author?.bot === true) return { handled: false, reason: 'bot_author' };

    // Cheap first look. A redelivery of a message we already hold stops here, before
    // authorization and before anything is written. This is only a look, not a
    // reservation - the authoritative claim happens immediately before the frame is
    // written, because a check here and a write seventy lines later is a race.
    if (typeof this.claimMessage !== 'function' && await this.seenMessage(messageID))
      return { handled: false, reason: 'duplicate' };

    // -----------------------------------------------------------------------
    // Inbound is not trusted merely because it arrived over TLS from Discord.
    // Anyone who can type in a subscribed channel would otherwise write straight
    // into a Kikx session, which is a prompt-injection path wearing a feature's
    // clothes. The gate runs BEFORE the binding lookup and before any write, so a
    // denied sender cannot claim a channel by speaking in it first.
    // -----------------------------------------------------------------------
    {
      let verdict = await this.authorizeInbound({ actorID: authorID, authorName, channelID });
      if (!verdict || verdict.allowed !== true) {
        this.log('warn',
          'discord: denied inbound from ' + authorName + ' (' + authorID
          + ') in channel ' + channelID + ': ' + (verdict?.reason || 'no verdict'));
        return {
          handled: false,
          reason: 'not_authorized',
          channelID,
          actorID: authorID,
          detail: verdict?.reason || null,
        };
      }
    }

    let binding = await this.findChannelSession(channelID);

    // A channel binds to a SESSION, not to a bot (owner, 2026-12-22). Which bot's gateway
    // delivered the message therefore decides nothing about routing: the session is the owner of
    // the conversation, and the reply identity follows the session.
    //
    // That leaves the real hazard - two bots in one channel both receive the same message - to
    // the mechanism built for it: claimMessage() below is an exclusive INSERT ... ON CONFLICT DO
    // NOTHING, so exactly one gateway frames a given message and the other reports 'duplicate'.
    // Gating on bot_key instead would have been a second, weaker arbiter and would have stopped
    // a session's other bots from ever delivering to it.
    if (!binding && this.autoBindChannelID && this.autoBindSessionID && channelID === this.autoBindChannelID) {
      // The receiving identity is written WITH the binding. Without it the row lands as
      // bot_key='default' and every reply in an auto-bound channel goes out as the legacy
      // bot, whichever bot actually heard the message. ON CONFLICT DO NOTHING stays in the
      // host's statement: auto-bind only ever runs for an UNBOUND channel, so it can never
      // overwrite an operator's decision.
      await this.bindChannelSession({
        channelID,
        sessionID: this.autoBindSessionID,
        botKey: options.botKey || this.legacyBotKey,
      });
      binding = { session_id: this.autoBindSessionID };
      this.log('info', `discord: auto-bound channel ${channelID} to session ${this.autoBindSessionID}`);
    }
    if (!binding || !binding.session_id)
      return { handled: false, reason: 'unbound_channel', channelID };

    if (typeof this.onBound === 'function') {
      // Non-fatal, deliberately: the pair is recorded for the typing indicator, and
      // a host that cannot record it must not lose the message over it.
      try {
        await this.onBound({ sessionID: binding.session_id, channelID });
      } catch (error) {
        this.log('warn', `discord: could not record the binding for channel ${channelID}: ${error.message}`);
      }
    }

    if (typeof this.ensureSessionRecipient === 'function') {
      // Deliberately non-fatal. A participant the host cannot supply must not cost
      // us the message; the frame is still recorded and the reason is logged.
      try {
        await this.ensureSessionRecipient({ sessionID: binding.session_id, channelID });
      } catch (error) {
        this.log('warn', `discord: could not ensure a recipient for session ${binding.session_id}: ${error.message}`);
      }
    }

    let sessionID = binding.session_id;
    let text = `[discord:${authorName}] ${content}`;

    // The reply hint. The model sees only this frame's TEXT, and a sendable message
    // that never says a reply is expected — nor names the channel or the tool — ends
    // with the turn finishing inside Kikx while the human in Discord hears nothing
    // back (two real #miri frames on 2026-11-02: a full turn, zero send calls).
    //
    // Computed through authorizeReply — the SAME gate discord:send itself runs, as
    // the same Discord actor who spoke — because advertising a reply the gate would
    // refuse turns a policy boundary into a loop of confident refusals. A failed
    // check costs the hint, never the message.
    // The hint is written in TWO places, deliberately: into `text`, because the
    // model sees only the frame's text (frame-type-base toAgentMessage builds its
    // turn from this.text and ignores content), and into content.discord.replyHint
    // so tooling and specs can read it as data instead of parsing prose.
    let replyHint = null;
    if (typeof this.authorizeReply === 'function') {
      try {
        let verdict = await this.authorizeReply({ channelID, actorID: authorID });
        if (verdict && verdict.allowed === true) {
          // Both names, deliberately: the registry registers 'discord:send' but the
          // model is shown 'discord__send' (core rewrites ':' on exposure), and a
          // hint naming only one of them produces an agent asking for a tool nobody
          // has — indistinguishable from having no tool at all.
          replyHint = REPLY_HINT_MARKER
            + ' A reply in Discord is expected: call discord_send (registered as discord:send)'
            + ` with channel "${channelID}" to answer ${authorName} in that channel.`;
          text += NEWLINE + replyHint;
        }
      } catch (error) {
        this.log('warn', `discord: could not verify the send gate for a reply hint: ${error.message}`);
      }
    }

    // The exclusive claim, immediately before the write.
    //
    // Seen-and-write used to be a read at the top of this method and a recordFrame()
    // some seventy lines and several awaits later. Two handlers - two live gateway
    // instances, or a RESUME replay overlapping a fresh create - both read "not seen",
    // both appended, and recordFrame()'s ON CONFLICT DO NOTHING silently dropped the
    // second mapping row. That is exactly how the live store ended up with six
    // DiscordFrame rows for four distinct message ids (orders 4+5 and 7+8).
    //
    // claimMessage() settles it in one statement: INSERT ... ON CONFLICT DO NOTHING
    // RETURNING. Exactly one caller gets the row. Everything fallible (authorization,
    // binding, recipient resolution) has already happened above, so a denial still
    // reports its own reason rather than being masked as a duplicate.
    if (typeof this.claimMessage === 'function') {
      let won = await this.claimMessage({ messageID, sessionID });
      if (won === false) return { handled: false, reason: 'duplicate' };
    }

    // The claim was taken a few statements ago and nothing has filled it yet. If
    // appendFrame fails, leaving that claim in place means every redelivery reads it
    // as an already-claimed duplicate and the message is lost permanently: a stranded
    // row with frame_id NULL that nothing can ever reach again.
    //
    // Releasing it here is safe in a way that a general "reclaim any NULL frame_id
    // row" rule is not. This path wrote no frame, so a second delivery cannot
    // duplicate one. A *concurrent* handler's claim-to-write window also has frame_id
    // NULL, which is why the SQL reclaim rule additionally refuses any message id that
    // already has a frame row.
    let frame;
    try {
      frame = await this.appendFrame(sessionID, {
        text,
        source: 'discord',
        // The frame is not the owner speaking. Without the author fields it is
        // presented as the owner's own message, which is both wrong and
        // untraceable; core attributes the turn from these
        // (FrameTypeUserMessage.getAuthorDisplayName).
        type: DISCORD_FRAME_TYPE,
        authorID: `discord:${authorID}`,
        // The bare Discord handle, with no " (Discord)" suffix. The type says where
        // the message came from; decorating the display name made the owner's own
        // name look like a different person and was the wrong fix for the wrong
        // mechanism.
        authorDisplayName: authorName,
        // The message id travels with the frame so an edit can find it again, and so a
        // reconnect replay can be recognised as the same frame rather than a new one.
        content: { discord: { messageID, channelID, authorName, authorID, ...(replyHint ? { replyHint } : {}) } },
      });
    } catch (error) {
      // Nothing was written, so the claim is not protecting a frame: it can go.
      try {
        if (typeof this.releaseClaim === 'function')
          await this.releaseClaim({ messageID });
      } catch (releaseError) {
        this.log('warn',
          'discord: could not release the claim for ' + messageID + ': ' + releaseError.message);
      }
      throw error;
    }

    // appendFrame returns { session, frame, commit, wakePending }: the frame id is one
    // level down. Reading frame.id directly silently records no mapping at all.
    //
    // Deliberately NOT released when recordFrame fails: that can only happen once a
    // frame exists, and releasing the claim then would invite a second frame for the
    // same message. An unfilled claim beside a real frame is the lesser harm.
    let frameID = frame?.frame?.id || frame?.id || null;
    await this.recordFrame({ messageID, sessionID, frameID, text });
    return { handled: true, sessionID, frameID, messageID };
  }
}
