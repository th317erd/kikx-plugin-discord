'use strict';

// =============================================================================
// The lazy-pool boot window must not be mistaken for a broken binding table
// =============================================================================
// create-server wraps the plugin database as { query: () => pool.query(...) }, and the pool
// is created lazily by the migration run. At boot the handle therefore exists while
// dereferencing it throws "Cannot read properties of null (reading 'query')".
//
// That once produced a per-boot ERROR line that read like the binding table was missing,
// when the truth was "not yet" - and the two need opposite responses, wait versus
// investigate. The distinction is made by isLazyPoolNotReady(); these tests pin its
// boundaries so it can neither miss the boot window nor swallow a real failure.

import assert from 'node:assert/strict';
import test from 'node:test';

import { isLazyPoolNotReady } from '../db-not-ready.mjs';

test('the lazy-pool dereference is recognised as not-ready', () => {
  assert.equal(isLazyPoolNotReady(new TypeError("Cannot read properties of null (reading 'query')")), true);
  assert.equal(isLazyPoolNotReady(new TypeError("Cannot read properties of undefined (reading 'query')")), true);
  assert.equal(isLazyPoolNotReady(Object.assign(new Error('pool not ready'), { code: 'POOL_NOT_READY' })), true);
});

test('a real query failure is NOT treated as not-ready', () => {
  // The failure that actually matters: sql/005 has not run, permissions are wrong, or the
  // connection died. Reporting these as "just booting" is how a broken table goes unnoticed.
  assert.equal(isLazyPoolNotReady(Object.assign(new Error('relation "discord_channel_session" does not exist'), { code: '42P01' })), false);
  assert.equal(isLazyPoolNotReady(new Error('connection terminated unexpectedly')), false);
  assert.equal(isLazyPoolNotReady(new Error('permission denied for table discord_channel_session')), false);
});

test('an unrelated TypeError is not swept in', () => {
  // "Narrow" is the whole safety property: a classifier that matched every TypeError would
  // hide genuine programming errors behind a not-ready warning.
  assert.equal(isLazyPoolNotReady(new TypeError("Cannot read properties of null (reading 'length')")), false);
  assert.equal(isLazyPoolNotReady(null), false);
  assert.equal(isLazyPoolNotReady(undefined), false);
});
