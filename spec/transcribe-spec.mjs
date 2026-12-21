'use strict';

// =============================================================================
// Voice notes must become words, without ever costing the message
// =============================================================================
// The failure this guards against is silent: a voice message arrives as a filename and a URL,
// the agent cannot listen, and the message is effectively lost while looking delivered.
//
// What must hold:
//   1. Audio attachments are recognised by content type OR filename (Discord voice notes are
//      voice-message.ogg and sometimes arrive without a content type).
//   2. No configured transcriber = the old behaviour, and no attempt is made.
//   3. A successful transcription yields a labelled transcript line, with provenance, so no
//      agent treats machine output as a verbatim human quote.
//   4. A failed transcription still yields a line — never silence, never a dropped message.
//   5. A slow or hanging transcriber is killed rather than holding the inbound path open.

import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, writeFile, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  audioAttachments, formatTranscript, isAudioAttachment, runTranscriber, transcribeAttachment, transcribeViaUrl,
} from '../transcribe.mjs';

// A real Discord attachment always carries a CDN url; the fixture does too, because the
// module refuses to guess one and a fixture without it would test the wrong branch.
const VOICE = { id: '1', filename: 'voice-message.ogg', content_type: 'audio/ogg', size: 5674,
  url: 'https://cdn.discordapp.com/attachments/1/2/voice-message.ogg' };

test('audio attachments are recognised by type or by name', () => {
  assert.equal(isAudioAttachment(VOICE), true);
  assert.equal(isAudioAttachment({ filename: 'voice-message.ogg' }), true, 'no content type still counts');
  assert.equal(isAudioAttachment({ filename: 'note.mp3', content_type: 'application/octet-stream' }), true);
  assert.equal(isAudioAttachment({ filename: 'chart.png', content_type: 'image/png' }), false);
  assert.equal(isAudioAttachment({ filename: 'report.pdf' }), false);
  assert.equal(isAudioAttachment(null), false);
});

test('only the audio attachments of a message are listed', () => {
  let list = audioAttachments({ attachments: [VOICE, { filename: 'a.png', content_type: 'image/png' }] });
  assert.equal(list.length, 1);
  assert.equal(list[0].filename, 'voice-message.ogg');
});

test('no configured transcriber means no attempt and no line', async () => {
  let result = await transcribeAttachment(VOICE, { command: null });
  assert.equal(result.ok, false);
  assert.match(result.reason, /no transcriber configured/);
  // The caller keeps the existing attachment line; formatTranscript is only used with a result.
  assert.match(formatTranscript(VOICE, result), /transcription failed for voice-message\.ogg/);
});

test('a successful transcription is labelled with provenance', async () => {
  let dir = await mkdtemp(path.join(tmpdir(), 'spec-transcribe-'));
  let script = path.join(dir, 'fake.sh');
  await writeFile(script, '#!/bin/sh\necho "hello from the speaker"\n');
  await chmod(script, 0o755);
  let result = await transcribeAttachment(VOICE, {
    command: script,
    directory: dir,
    fetchImpl: async () => ({ ok: true, arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer }),
  });
  assert.equal(result.ok, true);
  assert.equal(result.text, 'hello from the speaker');
  let line = formatTranscript(VOICE, result);
  assert.match(line, /transcript of voice-message\.ogg/);
  assert.match(line, /machine transcription/, 'provenance must be stated');
  assert.match(line, /hello from the speaker/);
});

test('a failing transcriber still produces a line, so the message survives', async () => {
  let result = await transcribeAttachment(VOICE, {
    command: '/bin/false',
    directory: await mkdtemp(path.join(tmpdir(), 'spec-transcribe-')),
    fetchImpl: async () => ({ ok: true, arrayBuffer: async () => new Uint8Array([1]).buffer }),
  });
  assert.equal(result.ok, false);
  let line = formatTranscript(VOICE, result);
  assert.match(line, /transcription failed/);
  assert.match(line, /the audio is at the url above/, 'the URL must remain reachable');
});

test('a download failure is reported, not thrown', async () => {
  let result = await transcribeAttachment(VOICE, {
    command: '/bin/true',
    fetchImpl: async () => ({ ok: false, status: 404 }),
  });
  assert.equal(result.ok, false);
  assert.match(result.reason, /HTTP 404/);
});

test('a hanging transcriber is killed rather than holding the inbound path', async () => {
  let dir = await mkdtemp(path.join(tmpdir(), 'spec-transcribe-'));
  let script = path.join(dir, 'hang.sh');
  await writeFile(script, '#!/bin/sh\nsleep 30\n');
  await chmod(script, 0o755);
  let started = Date.now();
  let result = await runTranscriber(script, '/dev/null', { timeoutMs: 500 });
  let elapsed = Date.now() - started;
  assert.equal(result.ok, false);
  assert.match(result.reason, /timed out/);
  assert.ok(elapsed < 5000, `should give up quickly, took ${elapsed}ms`);
});


// ---------------------------------------------------------------------------
// Bridge mode: the container cannot exec a host command
// ---------------------------------------------------------------------------
// A command path works when the plugin shares a filesystem namespace with the transcriber. In a
// container it does not, and mounting a socket is a compose change. A URL is the smallest
// coupling that works from either side, so the plugin supports it - behind the same contract:
// success yields a labelled transcript, failure yields a reason, and neither throws.

test('bridge mode posts the bytes and returns the transcript', async () => {
  let calls = [];
  let fetchImpl = async (target, options = {}) => {
    calls.push({ target, method: options.method || 'GET', bytes: options.body?.length });
    if (!options.method) return { ok: true, arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer };
    return { ok: true, json: async () => ({ text: 'spoken words', provider: 'whisper' }) };
  };
  let result = await transcribeViaUrl(VOICE, { url: 'http://127.0.0.1:9111/transcribe', fetchImpl });
  assert.equal(result.ok, true);
  assert.equal(result.text, 'spoken words');
  assert.equal(calls.length, 2, 'one download, one post');
  assert.equal(calls[1].method, 'POST');
  assert.equal(calls[1].bytes, 4, 'the audio bytes are what get posted');
  assert.match(formatTranscript(VOICE, result), /machine transcription/);
});

test('bridge mode reports a bridge error instead of throwing', async () => {
  let fetchImpl = async (target, options = {}) => {
    if (!options.method) return { ok: true, arrayBuffer: async () => new Uint8Array([1]).buffer };
    return { ok: false, status: 503, json: async () => ({ reason: 'no provider available' }) };
  };
  let result = await transcribeViaUrl(VOICE, { url: 'http://127.0.0.1:9111/transcribe', fetchImpl });
  assert.equal(result.ok, false);
  assert.match(result.reason, /no provider available/);
});

test('bridge mode with no configured url is a skip, not a failure line', async () => {
  let result = await transcribeViaUrl(VOICE, { url: null });
  assert.equal(result.ok, false);
  assert.match(result.reason, /no transcriber url configured/);
});
