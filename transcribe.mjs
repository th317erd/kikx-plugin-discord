'use strict';

// =============================================================================
// Voice attachments become text
// =============================================================================
// A Discord voice message arrives as an attachment: `voice-message.ogg` with a CDN URL and
// nothing else. describeMessageMedia() gives the agent a URL, which is honest but useless —
// the agent cannot listen. Every Kikx bot therefore drops voice messages on the floor unless
// something turns audio into words.
//
// This module is that something, and it is deliberately a THIN SHELL around a configured
// command rather than an in-process provider. Transcription needs whisper binaries or an API
// key; putting either inside a plugin means the key lands in a bot's home and its database, and
// a plugin update can leak it. A command path keeps the credential wherever the operator
// already put it, and the plugin only ever holds a temp file.
//
// Contract:
//   - the command is read from config, never hard-coded, and never required. Unset = the old
//     behaviour exactly (URL in the frame, no attempt).
//   - a transcription failure NEVER blocks the message. The attachment line still goes through
//     and the failure is reported beside it, because a dropped voice note is worse than an
//     untranscribed one.
//   - the transcript is labelled with its provenance so no agent mistakes it for a verbatim
//     human quote.

import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const AUDIO_PREFIX = /^audio\//i;
const AUDIO_EXTENSIONS = /\.(ogg|oga|mp3|wav|m4a|flac|opus|webm)$/i;
// Discord's own voice messages are Ogg/Opus with this name; the extension check is what makes
// them findable even when content_type is missing from a partial gateway payload.
const VOICE_NAME = /^voice-message\./i;

export const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_BYTES = 25 * 1024 * 1024;

export function isAudioAttachment(attachment) {
  if (!attachment || typeof attachment !== 'object') return false;
  let type = typeof attachment.content_type === 'string' ? attachment.content_type : '';
  if (AUDIO_PREFIX.test(type)) return true;
  let name = typeof attachment.filename === 'string' ? attachment.filename : '';
  return AUDIO_EXTENSIONS.test(name) || VOICE_NAME.test(name);
}

export function audioAttachments(data) {
  let list = Array.isArray(data?.attachments) ? data.attachments : [];
  return list.filter(isAudioAttachment);
}

function extensionFor(attachment) {
  let name = typeof attachment?.filename === 'string' ? attachment.filename : '';
  let ext = path.extname(name).toLowerCase();
  return AUDIO_EXTENSIONS.test(ext) ? ext : '.ogg';
}

// Runs `<command> <file>` and returns stdout. The command is trusted config, the path is ours.
export function runTranscriber(command, file, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    let finish = (result) => { if (!settled) { settled = true; resolve(result); } };
    let child;
    try {
      child = spawn(command, [file], { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      return finish({ ok: false, reason: `could not start transcriber: ${error.message}` });
    }
    let out = '';
    let err = '';
    let timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
      finish({ ok: false, reason: `transcriber timed out after ${Math.round(timeoutMs / 1000)}s` });
    }, timeoutMs);
    child.stdout.on('data', (chunk) => {
      out += chunk.toString('utf8');
      if (out.length > 200_000) { try { child.kill('SIGKILL'); } catch { /* ignore */ } }
    });
    child.stderr.on('data', (chunk) => { err += chunk.toString('utf8'); });
    child.on('error', (error) => { clearTimeout(timer); finish({ ok: false, reason: error.message }); });
    child.on('close', (code) => {
      clearTimeout(timer);
      let text = out.trim();
      if (code === 0 && text) return finish({ ok: true, text });
      if (code === 0) return finish({ ok: false, reason: 'transcriber returned no text' });
      let detail = err.trim().split('\n').slice(-1)[0] || `exit ${code}`;
      finish({ ok: false, reason: detail });
    });
  });
}

// Downloads the attachment and transcribes it. Returns { ok, text, reason } — never throws,
// because the caller's job is to deliver a message, not to report transcription errors.
export async function transcribeAttachment(attachment, { command, fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS, directory } = {}) {
  if (!command) return { ok: false, reason: 'no transcriber configured' };
  if (typeof fetchImpl !== 'function') return { ok: false, reason: 'no fetch available' };
  let url = typeof attachment?.url === 'string' && attachment.url.trim()
    ? attachment.url.trim()
    : (typeof attachment?.proxy_url === 'string' ? attachment.proxy_url.trim() : '');
  if (!url) return { ok: false, reason: 'attachment has no url' };
  if (Number.isFinite(attachment?.size) && attachment.size > MAX_BYTES)
    return { ok: false, reason: `attachment is ${attachment.size} bytes, over the ${MAX_BYTES} limit` };

  let dir = null;
  try {
    let response = await fetchImpl(url);
    if (!response?.ok) return { ok: false, reason: `download failed with HTTP ${response?.status}` };
    let buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length > MAX_BYTES) return { ok: false, reason: `downloaded ${buffer.length} bytes, over the limit` };
    dir = directory ?? await mkdtemp(path.join(tmpdir(), 'kikx-transcribe-'));
    let file = path.join(dir, 'attachment' + extensionFor(attachment));
    await writeFile(file, buffer, { mode: 0o600 });
    return await runTranscriber(command, file, { timeoutMs });
  } catch (error) {
    return { ok: false, reason: error?.message || String(error) };
  } finally {
    if (dir && !directory) { try { await rm(dir, { recursive: true, force: true }); } catch { /* best effort */ } }
  }
}

// The line that replaces a bare attachment reference once a transcript exists.
export function formatTranscript(attachment, result) {
  let name = typeof attachment?.filename === 'string' && attachment.filename.trim()
    ? attachment.filename.trim() : 'audio';
  if (result?.ok) {
    // Provenance, not decoration: a machine transcript may mishear, and an agent that treats
    // it as a human quote will act on the mishearing.
    return `[transcript of ${name} (machine transcription, may contain recognition errors): "${result.text}"]`;
  }
  return `[transcription failed for ${name}: ${result?.reason || 'unknown error'}; the audio is at the url above]`;
}
