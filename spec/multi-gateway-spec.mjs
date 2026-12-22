'use strict';

// =============================================================================
// Several bots, several gateways, one message
// =============================================================================
// Once more than one bot is live, two of them can sit in the same channel and BOTH receive
// the same Discord message over their own gateways. Without a guard that message is framed
// twice, twice into a session, and answered twice - and the duplication is invisible in the
// logs because each gateway's line looks perfectly normal.
//
// The binding is the arbiter: a channel bound to bot X is X's message, and a gateway for bot Y
// must decline it. What must hold:
//   1. With no gateway identity (single-gateway deployments), behaviour is unchanged.
//   2. A gateway whose bot does not match the binding declines with a named reason.
//   3. A matching gateway proceeds exactly as before.
//   4. An unbound channel is not silently claimed by whichever gateway happens to win.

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

function buildRouter({ binding, framed = [], botKey = null } = {}) {
  let router = new DiscordInboundRouter({
    findChannelSession: async () => binding,
    claimMessage: async () => true,
    appendFrame: async (sessionID, input) => { framed.push({ sessionID, input }); return { ID: 'frame-1' }; },
    authorizeInbound: async () => ({ allowed: true }),
    botUserID: () => '1471348366305923102',
    log: () => {},
  });
  return { router, framed, botKey };
}

test('a gateway whose bot does not own the channel declines it', async () => {
  let framed = [];
  let { router, botKey } = buildRouter({ binding: { session_id: SESSION, bot_key: 'miri' }, framed });
  let result = await router.handle('MESSAGE_CREATE', message(), { botKey: 'sans' });
  assert.equal(result.handled, false);
  assert.equal(result.reason, 'bound_to_other_bot');
  assert.equal(framed.length, 0, 'the wrong bot must write nothing');
});

test('the bound gateway proceeds normally', async () => {
  let framed = [];
  let { router } = buildRouter({ binding: { session_id: SESSION, bot_key: 'sans' }, framed });
  let result = await router.handle('MESSAGE_CREATE', message(), { botKey: 'sans' });
  assert.equal(result.handled, true, `expected framing, got ${result.reason}`);
  assert.equal(framed.length, 1);
  assert.equal(framed[0].sessionID, SESSION);
});

test('with no gateway identity, the single-gateway path is unchanged', async () => {
  let framed = [];
  let { router } = buildRouter({ binding: { session_id: SESSION, bot_key: 'sans' }, framed });
  let result = await router.handle('MESSAGE_CREATE', message());
  assert.equal(result.handled, true, `expected framing, got ${result.reason}`);
  assert.equal(framed.length, 1);
});

test('a binding with no bot_key is not treated as a mismatch', async () => {
  // Legacy rows predate the column being meaningful; refusing them would break every
  // channel bound before multi-gateway support.
  let framed = [];
  let { router } = buildRouter({ binding: { session_id: SESSION, bot_key: null }, framed });
  let result = await router.handle('MESSAGE_CREATE', message(), { botKey: 'sans' });
  assert.equal(result.handled, true, `expected framing, got ${result.reason}`);
});
