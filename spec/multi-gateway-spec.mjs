'use strict';

// =============================================================================
// Several bots, several gateways, one message
// =============================================================================
// Once more than one bot is live, two of them can sit in the same channel and BOTH receive
// the same Discord message over their own gateways. It must be framed exactly once.
//
// The owner's ruling (2026-12-22) is that a channel binds to a SESSION, not to a bot: the
// session owns the conversation and the reply identity follows the session, so a gateway's
// identity decides nothing about routing. The duplicate is settled by the exclusive claim that
// already exists for other reasons - INSERT ... ON CONFLICT DO NOTHING - which means exactly one
// gateway can win a given message no matter how many are listening.
//
// What must hold:
//   1. Two gateways delivering the same message produce ONE frame.
//   2. A gateway identity never changes which session a channel routes to.
//   3. With no gateway identity, behaviour is unchanged.

import assert from 'node:assert/strict';
import test from 'node:test';

import { DiscordInboundRouter } from '../inbound-router.mjs';

const CHANNEL = '1471361561955143773';
const SESSION = 'aaa31337-7f4a-4684-aa85-e13eb03b6de0';

function message(overrides = {}) {
  return {
    id: '1584933745859891262',
    channel_id: CHANNEL,
    content: 'hello',
    author: { id: '255524600249581568', username: 'wyatt', bot: false },
    ...overrides,
  };
}

function buildRouter({ binding, framed = [], claims = null } = {}) {
  // claims: a shared Set lets two routers represent two gateways racing for one message.
  let router = new DiscordInboundRouter({
    findChannelSession: async () => binding,
    claimMessage: async ({ messageID }) => {
      if (!claims) return true;
      if (claims.has(messageID)) return false;
      claims.add(messageID);
      return true;
    },
    appendFrame: async (sessionID, input) => { framed.push({ sessionID, input }); return { ID: 'frame-1' }; },
    authorizeInbound: async () => ({ allowed: true }),
    botUserID: () => '1471348366305923102',
    log: () => {},
  });
  return { router, framed };
}

test('two gateways delivering the same message produce exactly one frame', async () => {
  let claims = new Set();
  let framed = [];
  let binding = { session_id: SESSION, bot_key: 'miri' };
  let a = buildRouter({ binding, framed, claims }).router;
  let b = buildRouter({ binding, framed, claims }).router;
  let first = await a.handle('MESSAGE_CREATE', message(), { botKey: 'miri' });
  let second = await b.handle('MESSAGE_CREATE', message(), { botKey: 'sans' });
  assert.equal(first.handled, true, `first gateway should frame, got ${first.reason}`);
  assert.equal(second.handled, false);
  assert.equal(second.reason, 'duplicate', 'the loser must be a duplicate, not a policy denial');
  assert.equal(framed.length, 1, 'exactly one frame, no matter how many gateways are live');
});

test('a gateway identity never changes which session the channel routes to', async () => {
  let framed = [];
  let binding = { session_id: SESSION, bot_key: 'miri' };
  let { router } = buildRouter({ binding, framed });
  let result = await router.handle('MESSAGE_CREATE', message(), { botKey: 'sans' });
  assert.equal(result.handled, true, `routing is by session, not by bot: ${result.reason}`);
  assert.equal(framed[0].sessionID, SESSION);
});

test('with no gateway identity, the single-gateway path is unchanged', async () => {
  let framed = [];
  let { router } = buildRouter({ binding: { session_id: SESSION, bot_key: 'sans' }, framed });
  let result = await router.handle('MESSAGE_CREATE', message());
  assert.equal(result.handled, true, `expected framing, got ${result.reason}`);
  assert.equal(framed.length, 1);
});
