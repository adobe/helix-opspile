/*
 * Copyright 2026 Adobe. All rights reserved.
 * This file is licensed to you under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License. You may obtain a copy
 * of the License at https://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software distributed under
 * the License is distributed on an "AS IS" BASIS, WITHOUT WARRANTIES OR REPRESENTATIONS
 * OF ANY KIND, either express or implied. See the License for the specific language
 * governing permissions and limitations under the License.
 */

import { discordEnabled, refreshAttachment } from '../discord.js';
import { slackApi } from '../lookup.js';
import { slackApp, tenantOfKey } from '../slackapps.js';
import { portalFileRef } from '../portal/ids.js';
import { openPortalFile } from '../portalsource.js';
import { canonicalUrl, isTeamsFileUrl, keptTeamsFile } from '../teamsfiles.js';
import { partOf } from './fit.js';
import { CLAUDE_IMAGES, imageProblem } from './images.js';

/**
 * The files people attached to the messages of an agent's thread, for its `read_file` tool.
 * Only files a message of its own thread links to can be read, with the opspile app's
 * credentials (the Slack bot token, scope `files:read`; the Discord bot, which refreshes
 * attachment links), never anyone's own:
 *
 * - images (PNG, JPEG, GIF, WebP up to 3.75 MB, and no larger in pixels than the thread's model
 *   takes: src/agent/images.js) go to the model as images;
 * - plain text (text/*, JSON) is read as it is;
 * - everything else (PDF, Word and Excel, OpenDocument, Numbers, HTML, XML, CSV, larger images)
 *   goes through Workers AI's Markdown conversion (`env.AI.toMarkdown`); PowerPoint is not one
 *   of its formats.
 *
 * What a file says is written by people outside the agent's control, like a message: its text
 * goes through the same prompt-injection check (Clef) and is withheld when flagged.
 *
 * Teams files (SharePoint and OneDrive files, pasted images) are read from the copies the
 * normalizer keeps in pile 1 (src/teamsfiles.js); one without a copy cannot be read. The files
 * of the customer portal are read through its Worker (src/portalsource.js).
 *
 * A long text comes in parts of up to MAX_FILE_TEXT characters and 40 KB (src/agent/fit.js
 * `partOf`, ending at a line where it can), so that pi never cuts one, nor the note at its end
 * that says where the next starts: 30,000 characters of Japanese are 90 KB.
 */

export const MAX_FILE_BYTES = 10 * 1024 * 1024;
export const MAX_IMAGE_BYTES = 3.75 * 1024 * 1024;
export const MAX_FILE_TEXT = 30000;
// The injection check reads up to this much at a time (src/agent/deliver.js).
export const SCREEN_CHUNK = 6000;

const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
const PLAIN = /^(text\/(?!html)|application\/(json|x-ndjson|yaml|x-yaml)$)/;

const SLACK_PERMALINK = /^https:\/\/[a-z0-9.-]+\.slack\.com\/files\/[^/]+\/(F[A-Z0-9]+)(?:\/|$)/i;
const SLACK_PRIVATE = /^https:\/\/files\.slack\.com\/files-(?:pri|tmb)\/[A-Z0-9]+-(F[A-Z0-9]+)\//i;
const DISCORD = /^https:\/\/(cdn\.discordapp\.com|media\.discordapp\.net)\/attachments\/\d+\/\d+\/[^?#\s]+/;

/** Markdown links of a message body: `{ label, url }`. */
const links = (body) => [...String(body || '').matchAll(/\[((?:\\.|[^\]\\])*)\]\((https:\/\/[^)\s]+)/g)]
  .map((m) => ({ label: m[1].replace(/\\(.)/g, '$1'), url: m[2] }));

/** A file reference from a link, or null: `{ source, id, url }`. */
export function fileRef(link) {
  const url = String(link || '').trim().replace(/^<|>$/g, '');
  const slack = SLACK_PERMALINK.exec(url) || SLACK_PRIVATE.exec(url);
  if (slack) {
    return { source: 'slack', id: slack[1].toUpperCase(), url };
  }
  const discord = DISCORD.exec(url);
  if (discord) {
    return { source: 'discord', id: discord[0], url };
  }
  if (isTeamsFileUrl(url)) {
    return { source: 'teams', id: canonicalUrl(url), url: canonicalUrl(url) };
  }
  // A file of the customer portal (src/portalsource.js): one of a portal thread only.
  const portal = portalFileRef(url);
  if (portal) {
    return { source: 'portal', id: portal.id, url };
  }
  return null;
}

/** Whether a message is the customer portal's: by its source, or its thread's key. */
const ofPortal = (m) => m.source === 'portal' || String(m.thread || '').startsWith('portal:');

/**
 * The files the readable messages link to: refs with the message (`id`, `at`) and link text.
 * A customer portal message has the portal's files only, and no other message has those: a
 * link to a Slack or Teams file that a customer typed does not have the app fetch it for them,
 * nor does a link to a portal file posted elsewhere. (The portal then opens a file only for
 * the channel of the thread it is asked for.)
 */
export function threadFiles(messages, readable = () => true) {
  const out = new Map();
  for (const m of messages || []) {
    if (!m.deletedAt && readable(m)) {
      for (const { label, url } of links(m.body)) {
        const ref = fileRef(url);
        if (ref && (ref.source === 'portal') === ofPortal(m) && !out.has(ref.id)) {
          out.set(ref.id, {
            ...ref, name: label || null, message: m.id, at: m.at, thread: m.thread,
          });
        }
      }
    }
  }
  return [...out.values()];
}

/** Which of `files` the agent asked for: a link as the message shows it, or a Slack file id. */
export function pickFile(files, wanted) {
  const w = String(wanted || '').trim();
  const ref = fileRef(w);
  const id = ref ? ref.id : w.toUpperCase();
  return files.find((f) => f.id === id || (ref && f.id === ref.id)) || null;
}

const tooLarge = (bytes, max) => `too large (${Math.round(bytes / 1024 / 1024)} MB; up to ${Math.round(max / 1024 / 1024)} MB)`;

/** A Teams file from its copy in pile 1: `{ body, type, name }` or `{ error }`. */
async function keptCopy(env, f, name, max) {
  const kept = await keptTeamsFile(env, f.thread, f.url);
  if (!kept) {
    return { error: 'opspile has no copy of this Teams file (it could not read it from SharePoint)' };
  }
  if (kept.size > max) {
    return { error: tooLarge(kept.size, max) };
  }
  return {
    body: kept.body,
    size: kept.size,
    type: (kept.httpMetadata && kept.httpMetadata.contentType) || 'application/octet-stream',
    name: (kept.customMetadata && kept.customMetadata.name) || name,
  };
}

/**
 * Opens the file with the app's credentials, without reading it, so that what passes it on
 * holds none of it in memory: `{ body, size, type, name }` (`body`: a stream; `size`: what
 * the platform says, where it does) or `{ error }`, also for a file it says is larger than `max`.
 */
export async function openFile(env, f, max = MAX_FILE_BYTES) {
  let { url } = f;
  let name = f.name || url.split('/').pop().split('?')[0];
  if (f.source === 'teams') {
    return keptCopy(env, f, name, max);
  }
  if (f.source === 'portal') {
    // Through the portal's Worker, for the channel of the file's thread.
    const got = await openPortalFile(env, f.thread, f.url, { max });
    return got.error ? got : {
      body: got.body, size: got.size, type: got.type, name: got.name || name,
    };
  }
  let type = '';
  let size;
  const headers = {};
  if (f.source === 'slack') {
    // As the app of the org of the thread the file is in.
    const app = slackApp(env, tenantOfKey(f.thread));
    if (!app.botToken) {
      return { error: 'the opspile Slack app is not set up here' };
    }
    let file;
    try {
      ({ file } = await slackApi(env, 'files.info', { file: f.id }, app));
    } catch (e) {
      return { error: `Slack does not let opspile read this file (${e.message.replace(/^slack files\.info: /, '')})` };
    }
    if (!file || file.file_access === 'check_file_info' || !(file.url_private_download || file.url_private)) {
      return { error: 'Slack does not let opspile read this file' };
    }
    if (file.size > max) {
      return { error: tooLarge(file.size, max) };
    }
    url = file.url_private_download || file.url_private;
    // The bot token goes to Slack's own file host only: a remote file's URL can be anywhere.
    if (new URL(url).hostname !== 'files.slack.com') {
      return { error: 'the file is not stored in Slack' };
    }
    name = file.name || name;
    type = file.mimetype || '';
    ({ size } = file);
    headers.authorization = `Bearer ${app.botToken}`;
  } else if (f.source === 'discord') {
    if (!discordEnabled(env)) {
      return { error: 'the opspile Discord bot is not set up here' };
    }
    url = await refreshAttachment(env, url).catch(() => url);
  }
  const res = await fetch(url, { headers, redirect: 'follow' });
  const got = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  // Slack answers a token it does not accept with its sign-in page.
  if (!res.ok || (f.source === 'slack' && got === 'text/html' && type !== 'text/html')) {
    return { error: `could not download it (${res.status})` };
  }
  const length = Number(res.headers.get('content-length') || 0);
  if (length > max) {
    return { error: tooLarge(length, max) };
  }
  return {
    body: res.body, size: size || length || undefined, type: type || got || 'application/octet-stream', name,
  };
}

/** Fetches the file's bytes with the app's credentials: `{ bytes, type, name }` or `{ error }`. */
export async function download(env, f) {
  const { body, ...got } = await openFile(env, f);
  if (got.error) {
    return got;
  }
  const bytes = new Uint8Array(await new Response(body).arrayBuffer());
  if (bytes.length > MAX_FILE_BYTES) {
    return { error: 'too large (up to 10 MB)' };
  }
  return { ...got, bytes };
}

const base64 = (bytes) => {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(s);
};

/**
 * The file's content: `{ text, kind }` (converted or plain), `{ image }`, or `{ error }`. An image
 * too large for the model (`limits`, src/agent/images.js) is converted, with its size as `pixels`.
 */
export async function fileContent(env, { bytes, type, name }, limits = CLAUDE_IMAGES) {
  const isImage = IMAGE_TYPES.includes(type);
  const problem = isImage ? imageProblem(bytes, limits) : null;
  if (problem?.damaged) {
    return { error: 'the picture is damaged or incomplete' };
  }
  if (isImage && bytes.length <= MAX_IMAGE_BYTES && !problem) {
    return { image: { type: 'image', data: base64(bytes), mimeType: type } };
  }
  const pixels = problem?.size;
  if (PLAIN.test(type)) {
    return { text: new TextDecoder().decode(bytes), kind: 'text' };
  }
  if (!env.AI || typeof env.AI.toMarkdown !== 'function') {
    return { error: 'opspile cannot convert this kind of file here' };
  }
  try {
    const r = await env.AI.toMarkdown({ name, blob: new Blob([bytes], { type }) });
    const out = Array.isArray(r) ? r[0] : r;
    if (!out || out.format === 'error') {
      return { error: `could not convert it (${(out && out.error) || 'no result'})` };
    }
    return { text: String(out.data || ''), kind: 'converted', ...(pixels ? { pixels } : {}) };
  } catch (e) {
    return { error: `could not convert it (${String(e.message || e).slice(0, 200)})` };
  }
}

/**
 * Reads a file of the thread for the agent. `messages`: the thread's messages; `readable(m)`:
 * whether the agent may see message `m` (not withheld); `screen(text)`: the injection check,
 * resolving to `{ flagged, p }`. `offset`: where to start in a long text. `limits`: the images
 * its model takes (src/agent/images.js `imageLimits`). Resolves to
 * `{ file, text?, image?, more?, withheld? }` or `{ error }`.
 */
export async function readThreadFile(env, {
  messages, readable, screen, wanted, offset = 0, limits,
}) {
  const files = threadFiles(messages, readable);
  const f = pickFile(files, wanted);
  if (!f) {
    const list = files.map((x) => x.url).slice(0, 10);
    return {
      error: `That is not a file of your thread. Give the link as a message shows it${list.length ? `; the files of your thread: ${list.join(', ')}` : ' (your thread has no files opspile can read)'}.`,
    };
  }
  const got = await download(env, f);
  if (got.error) {
    return { error: got.error };
  }
  const file = {
    name: got.name, type: got.type, bytes: got.bytes.length, message: f.message,
  };
  const content = await fileContent(env, got, limits);
  if (content.error) {
    return { error: content.error, file };
  }
  if (content.image) {
    return { file, image: content.image };
  }
  const { text, next } = partOf(content.text, offset, { maxChars: MAX_FILE_TEXT });
  // Every part the agent gets is checked, as a message of its own would be.
  const parts = [];
  for (let i = 0; i < text.length; i += SCREEN_CHUNK) {
    parts.push(text.slice(i, i + SCREEN_CHUNK));
  }
  const verdicts = await Promise.all(parts.map((part) => screen(part)));
  const bad = verdicts.find((v) => v && v.flagged);
  if (bad) {
    return { file, withheld: bad.p === null ? 'the check failed' : `p=${bad.p.toFixed(2)}` };
  }
  return {
    file: {
      ...file,
      converted: content.kind === 'converted',
      chars: content.text.length,
      ...(content.pixels ? { pixels: content.pixels } : {}),
    },
    text,
    ...(next !== null ? { more: next } : {}),
  };
}
