'use strict';

// =============================================================================
// A binding records WHO answers, and a gateway knows its OWN messages
// =============================================================================
// Two gaps, one root cause: the receiving gateway's identity is passed to the router
// (`inbound.handle(eventType, data, { botKey: key })`, index.mjs) and then dropped.
//
// 1. AUTO-BIND LOSES THE IDENTITY.
//    `/discord-bind` writes bot_key (channel-bindings.mjs:125), but the auto-bind path
//    inserts (channel_id, session_id) only (index.mjs:977). A channel adopted by
//    auto-bind therefore lands as bot_key='default', so every reply there goes out as the
//    LEGACY bot no matter which bot actually received the message. The owner binds Sans
//    to a channel, the operator relies on auto-bind instead, and the son gets answers in
//    the wrong bot's voice - or from a bot that is not in that channel at all.
//
// 2. OWN-MESSAGE SUPPRESSION IS INSTANCE-WIDE, NOT PER-GATEWAY.
//    `botUserID` answers with the DEFAULT bot's id (index.mjs:1084). On Sans's gateway
//    that id is a stranger's, so the check `author.id === botID` cannot identify Sans's
//    own messages. It only works today because every bot account also sets
//    `author.bot === true` - a flag that suppresses ALL bots, which is why a second bot
//    in the channel can never speak to a bot. A gateway must suppress its own words, and
//    only its own.
//
// What must hold:
//   1. An auto-bind from the `sans` gateway stores bot_key='sans'.
//   2. A pre-existing binding is NEVER overwritten by auto-bind (operator intent wins).
//   3. Each gateway suppresses its own author id, and does not suppress a different bot.

import test from 'node:test';
import assert from 'node:assert/strict';

import { DiscordInboundRouter } from '../inbound-router.mjs';

const CHANNEL = '1471361561955143773';
const SESSION = 'aaa31337-7f4a-4684-aa85-e13eb03b6de0';

const DEFAULT_BOT_ID = '111111111111111111';
const SANS_BOT_ID = '222222222222222222';
const AUTHOR_ID = '255524600249581568';

function message(overrides = {}) {
  return {
    id: '1584933745859891262',
    channel_id: CHANNEL,
    content: 'hello',
    type: 0,
    author: { id: AUTHOR_ID, username: 'wyatt', bot: false },
    ...overrides,
  };
}

// A router wired the way index.mjs wires it, plus the per-gateway identity resolver this
// spec requires. `bound` records every bindChannelSession call verbatim, because the
// ARGUMENTS are the contract here.
function buildRouter({ binding = null, botUserIDFor = null, bound = [], framed = [] } = {}) {
  return new DiscordInboundRouter({
    findChannelSession: async () => binding,
    bindChannelSession: async (args) => { bound.push(args); },
    claimMessage: async () => true,
    appendFrame: async (sessionID, input) => { framed.push({ sessionID, input }); return { ID: 'frame-1' }; },
    authorizeInbound: async () => ({ allowed: true }),
    // The default identity, exactly as index.mjs supplies it today.
    botUserID: () => DEFAULT_BOT_ID,
    // The per-gateway resolver. Absent today; the router must work without it too.
    ...(botUserIDFor ? { botUserIDFor } : {}),
    autoBindChannelID: CHANNEL,
    autoBindSessionID: SESSION,
    log: () => {},
  });
}

const identityFor = (botKey) => (botKey === 'sans' ? SANS_BOT_ID : DEFAULT_BOT_ID);

test('an auto-bind from the sans gateway stores bot_key=sans', async () => {
  let bound = [];
  let router = buildRouter({ bound, botUserIDFor: identityFor });
  let result = await router.handle('MESSAGE_CREATE', message(), { botKey: 'sans' });

  assert.equal(result.handled, true, `expected framing, got ${result.reason}`);
  assert.equal(bound.length, 1, 'the channel must be auto-bound exactly once');
  assert.equal(bound[0].botKey, 'sans',
    `the receiving identity must be recorded, or replies go out as the wrong bot; got ${JSON.stringify(bound[0])}`);
  assert.equal(bound[0].channelID, CHANNEL);
  assert.equal(bound[0].sessionID, SESSION);
});

test('an auto-bind with no gateway identity still records the legacy bot key', async () => {
  // The single-gateway path (and any caller that predates this) must be unchanged in
  // effect: bot_key falls back to 'default'.
  let bound = [];
  let router = buildRouter({ bound });
  let result = await router.handle('MESSAGE_CREATE', message());

  assert.equal(result.handled, true, `expected framing, got ${result.reason}`);
  assert.equal(bound[0].botKey, 'default',
    `absent a gateway identity the legacy key is the honest answer; got ${JSON.stringify(bound[0].botKey)}`);
});

test('auto-bind NEVER overwrites an existing binding', async () => {
  // The operator's row is a decision. Whichever gateway happens to speak first must not
  // get to rewrite it - not the session, and not the identity.
  let bound = [];
  let existing = { session_id: 'some-other-session', bot_key: 'miri' };
  let router = buildRouter({ binding: existing, bound, botUserIDFor: identityFor });
  let result = await router.handle('MESSAGE_CREATE', message(), { botKey: 'sans' });

  assert.equal(result.handled, true, 'an existing binding is routed, not re-bound');
  assert.equal(bound.length, 0,
    `bindChannelSession must not be called for an already-bound channel; got ${JSON.stringify(bound)}`);
});

test('each gateway suppresses its OWN author id, and not another bot\'s', async () => {
  // Sans speaking on Sans's gateway is Sans's own message: drop it.
  let framed = [];
  let router = buildRouter({ binding: { session_id: SESSION, bot_key: 'sans' }, framed, botUserIDFor: identityFor });
  let own = await router.handle(
    'MESSAGE_CREATE',
    message({ author: { id: SANS_BOT_ID, username: 'sans', bot: true } }),
    { botKey: 'sans' },
  );
  assert.equal(own.handled, false);
  assert.equal(own.reason, 'own_message',
    `identity, not the generic bot flag, must catch a gateway's own words; got ${own.reason}`);
  assert.equal(framed.length, 0);

  // Miri speaking on Sans's gateway is NOT Sans. It is still a bot, so it is refused as a
  // bot author rather than as "own" - the distinction matters because 'own_message' is a
  // silent no-op while 'bot_author' is a policy decision an operator can see.
  let other = await router.handle(
    'MESSAGE_CREATE',
    message({ author: { id: DEFAULT_BOT_ID, username: 'miri', bot: true } }),
    { botKey: 'sans' },
  );
  assert.equal(other.handled, false);
  assert.equal(other.reason, 'bot_author',
    `another bot is not this gateway's own message; got ${other.reason}`);
});

test('the edit path uses the same per-gateway identity', async () => {
  // MESSAGE_UPDATE dispatches through handleEdit. If identity is threaded in one path and
  // not the other, a bot's own edits get appended to the frame it already wrote.
  let router = buildRouter({ binding: { session_id: SESSION, bot_key: 'sans' }, botUserIDFor: identityFor });
  let result = await router.handle(
    'MESSAGE_UPDATE',
    { id: '1584933745859891262', channel_id: CHANNEL, content: 'edited',
      author: { id: SANS_BOT_ID, username: 'sans', bot: true } },
    { botKey: 'sans' },
  );
  assert.equal(result.handled, false);
  assert.equal(result.reason, 'own_message',
    `the edit path must know which gateway it is on; got ${result.reason}`);
});
