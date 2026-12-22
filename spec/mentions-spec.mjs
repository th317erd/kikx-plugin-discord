'use strict';

// =============================================================================
// Mentions must survive the transport as facts
// =============================================================================
// The owner's routing model (2026-12-22): when a message lands in a channel with more than one
// bot, the channel COORDINATOR relays it to the mentioned or implied recipients. That makes the
// mention list part of the message, not decoration - a coordinator that cannot see who was
// addressed has to guess from prose, and guessing is how the wrong bot answers.
//
// Discord sends mentions as objects AND embeds <@id> markup in the text. The objects are
// authoritative, so they are surfaced explicitly.

import assert from 'node:assert/strict';
import test from 'node:test';

import { describeMessageMentions } from '../inbound-router.mjs';

test('user mentions are surfaced with their ids', () => {
  let text = describeMessageMentions({ mentions: [{ id: '111', username: 'a' }, { id: '222', username: 'b' }] });
  assert.equal(text, '[mentions: user:111, user:222]');
});

test('role mentions and @everyone are surfaced too', () => {
  assert.equal(describeMessageMentions({ mention_roles: ['999'] }), '[mentions: role:999]');
  assert.equal(describeMessageMentions({ mention_everyone: true }), '[mentions: everyone]');
});

test('a message with no mentions adds nothing at all', () => {
  // An empty marker on every message would be noise that trains the reader to ignore it.
  assert.equal(describeMessageMentions({ content: 'hello' }), '');
  assert.equal(describeMessageMentions({ mentions: [] }), '');
  assert.equal(describeMessageMentions(null), '');
  assert.equal(describeMessageMentions({ mentions: [{}] }), '');
});
