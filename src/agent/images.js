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

/* eslint-disable no-bitwise -- image headers: sizes in bytes and bits */

/**
 * Images the model can take. An API refuses a whole request for one image it does not take, so
 * such an image, once in the agent's history, would fail every later turn of its thread.
 * `imageProblem` says why an API would refuse one, from the file's header and structure, without
 * decoding it; `fitImages` leaves those out of a request.
 *
 * - Claude, the Anthropic Messages API: 8000 pixels a side, 2000 in a request with more than 20.
 *   https://docs.anthropic.com/en/docs/build-with-claude/vision#evaluate-image-size
 * - GPT, the Responses API on Bedrock, which does not say; tried on 2026-12-28 with GPT-6.3 Astra:
 *   it scales a large image down (to about 12,000 tokens), but refuses one of more than some 178
 *   megapixels, and a request too large in all (53 MB went through, 64 did not). 600 images did.
 *
 * Both refuse a file cut short, though not every kind (`cut`).
 */

export const CLAUDE_IMAGES = {
  side: 8000, many: 20, manySide: 2000, cut: ['png', 'webp'],
};
export const GPT_IMAGES = {
  pixels: 178_000_000, total: 32_000_000, cut: ['png', 'jpeg'],
};

/** What the API of the Bedrock model `id` takes. */
export const imageLimits = (id) => (/(?:^|\.)openai\./.test(String(id || ''))
  ? GPT_IMAGES : CLAUDE_IMAGES);

const u16be = (b, i) => (b[i] << 8) | b[i + 1];
const u16le = (b, i) => b[i] | (b[i + 1] << 8);
const u24le = (b, i) => b[i] | (b[i + 1] << 8) | (b[i + 2] << 16);
const u32be = (b, i) => ((b[i] << 24) >>> 0) + ((b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]);
const u32le = (b, i) => u24le(b, i) + b[i + 3] * 2 ** 24;
const ascii = (b, i, n) => String.fromCharCode(...b.subarray(i, i + n));

/** The JPEG's size from its first frame header (SOF), or null. */
function jpegSize(b) {
  let i = 2;
  while (i + 9 < b.length) {
    if (b[i] !== 0xff) {
      return null;
    }
    const marker = b[i + 1];
    if (marker === 0xff) {
      i += 1;
    } else if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      i += 2;
    } else {
      // SOF0 to SOF15, except DHT (C4), JPG (C8) and DAC (CC).
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
        return { width: u16be(b, i + 7), height: u16be(b, i + 5) };
      }
      i += 2 + u16be(b, i + 2);
    }
  }
  return null;
}

/** The WebP's canvas size, or null. */
function webpSize(b) {
  const chunk = ascii(b, 12, 4);
  if (chunk === 'VP8X' && b.length >= 30) {
    return { width: u24le(b, 24) + 1, height: u24le(b, 27) + 1 };
  }
  if (chunk === 'VP8 ' && b.length >= 30) {
    return { width: u16le(b, 26) & 0x3fff, height: u16le(b, 28) & 0x3fff };
  }
  if (chunk === 'VP8L' && b.length >= 25) {
    const bits = b[21] | (b[22] << 8) | (b[23] << 16) | (b[24] << 24);
    return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
  }
  return null;
}

/**
 * An image's size in pixels from the start of its bytes, `{ width, height }`, or null when they
 * are not a PNG, JPEG, GIF or WebP it can read.
 */
export function imageSize(bytes) {
  const b = bytes;
  if (!b || b.length < 10) {
    return null;
  }
  if (b[0] === 0x89 && ascii(b, 1, 3) === 'PNG' && b.length >= 24) {
    return { width: u32be(b, 16), height: u32be(b, 20) };
  }
  if (b[0] === 0xff && b[1] === 0xd8) {
    return jpegSize(b);
  }
  if (ascii(b, 0, 3) === 'GIF') {
    return { width: u16le(b, 6), height: u16le(b, 8) };
  }
  if (ascii(b, 0, 4) === 'RIFF' && ascii(b, 8, 4) === 'WEBP' && b.length >= 16) {
    return webpSize(b);
  }
  return null;
}

/** The first bytes of base64 `data`, up to about `n`. */
function head(data, n) {
  const chars = Math.min(data.length, Math.ceil(n / 3) * 4);
  try {
    const s = atob(data.slice(0, chars - (chars % 4)));
    const out = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i += 1) {
      out[i] = s.charCodeAt(i);
    }
    return out;
  } catch {
    return new Uint8Array(0);
  }
}

/**
 * The size of a base64 image. A JPEG's frame header can come after its metadata (an EXIF
 * thumbnail, a color profile), so it reads further until it finds one.
 */
export function base64ImageSize(data) {
  const s = String(data || '');
  for (let n = 64 * 1024; ; n *= 4) {
    const size = imageSize(head(s, n));
    if (size || Math.ceil(n / 3) * 4 >= s.length) {
      return size;
    }
  }
}

/** Random access to an image's bytes, given as they are or as base64: `{ length, at(i, n) }`. */
function reader(data) {
  if (typeof data !== 'string') {
    return { length: data.length, at: (i, n) => data.subarray(i, i + n) };
  }
  const s = data.replace(/=+$/, '');
  return {
    length: Math.floor((s.length * 3) / 4),
    at: (i, n) => {
      const from = Math.floor(i / 3);
      const part = atob(s.slice(from * 4, Math.ceil((i + n) / 3) * 4));
      return Uint8Array.from(part, (c) => c.charCodeAt(0)).subarray(i - from * 3, i - from * 3 + n);
    },
  };
}

/** Whether a PNG ends before its IEND chunk. */
function cutPng({ length, at }) {
  let i = 8;
  while (i + 12 <= length) {
    const b = at(i, 8);
    if (ascii(b, 4, 4) === 'IEND') {
      return false;
    }
    i += 12 + u32be(b, 0);
  }
  return true;
}

const WINDOW = 48 * 1024;

/** Whether a JPEG has no end marker (EOI) after the start of its picture data (SOS). */
function cutJpeg({ length, at }) {
  let i = 2;
  let b = at(i, 4);
  while (b.length === 4 && b[0] === 0xff && b[1] !== 0xda) {
    i += b[1] === 0xff ? 1 : 2 + u16be(b, 2);
    b = at(i, 4);
  }
  if (b.length === 4 && b[0] !== 0xff) {
    return false;
  }
  // From the end, where it is, but for what a camera adds after it.
  for (let end = length; end > i; end -= WINDOW) {
    const from = Math.max(i, end - WINDOW);
    const w = at(from, end - from + 1);
    for (let k = w.length - 2; k >= 0; k -= 1) {
      if (w[k] === 0xff && w[k + 1] === 0xd9) {
        return false;
      }
    }
  }
  return true;
}

/** Whether a WebP is shorter than it says (but for a last padding byte). */
const cutWebp = ({ length, at }) => u32le(at(4, 4), 0) + 7 > length;

const CUT = { png: cutPng, jpeg: cutJpeg, webp: cutWebp };

function kindOf({ at }) {
  const b = at(0, 4);
  return { 0x89: 'png', 0xff: 'jpeg', 0x52: 'webp' }[b[0]] || 'gif';
}

/**
 * Why an API with these `limits` would refuse the image `data` (bytes or base64), or null:
 * `{ size, max }`, too large, with what it takes; or `{ damaged: true }`, not a picture it can
 * read, or cut short. `many`: whether the request has more than `limits.many` images.
 */
export function imageProblem(data, limits, { many = false } = {}) {
  const size = typeof data === 'string' ? base64ImageSize(data) : imageSize(data);
  if (!size) {
    return { damaged: true };
  }
  const side = many ? limits.manySide : limits.side;
  if (side && (size.width > side || size.height > side)) {
    return { size, max: `${side} pixels a side` };
  }
  if (limits.pixels && size.width * size.height > limits.pixels) {
    return { size, max: `${limits.pixels / 1e6} megapixels` };
  }
  const file = reader(data);
  const kind = kindOf(file);
  return limits.cut.includes(kind) && CUT[kind](file) ? { damaged: true } : null;
}

const leftOut = (why) => ({ type: 'text', text: `[image left out: ${why}]` });

const isImage = (c) => c?.type === 'image';
const contentOf = (m) => (Array.isArray(m.content) ? m.content : []);

/** Whether a request's messages have images. */
export const hasImages = (messages) => (messages || []).some((m) => contentOf(m).some(isImage));

/** `messages` with each image replaced by what `swap(image)` gives, where it gives something. */
const swapImages = (messages, swap) => messages.map((m) => (
  contentOf(m).some((c) => isImage(c) && swap(c))
    ? { ...m, content: m.content.map((c) => (isImage(c) && swap(c)) || c) } : m));

/** `messages` without any image, for a request that was refused for them. */
export const withoutImages = (messages) => {
  const note = leftOut('the model\'s API refused this conversation\'s images');
  return swapImages(messages, () => note);
};

/**
 * `messages` with every image an API with these `limits` would refuse replaced by a note saying
 * so; the same array when there is none. Where all together are more than `limits.total`
 * (characters of base64), the oldest go.
 */
export function fitImages(messages, limits = CLAUDE_IMAGES) {
  const images = (messages || []).flatMap((m) => contentOf(m).filter(isImage));
  const many = images.length > limits.many;
  const refused = new Map();
  let total = 0;
  for (const c of images.reverse()) {
    const no = imageProblem(String(c.data || ''), limits, { many });
    total += no ? 0 : c.data.length;
    if (no?.size) {
      refused.set(c, leftOut(`${no.size.width}×${no.size.height} pixels, larger than the ${no.max} the model takes`));
    } else if (no) {
      refused.set(c, leftOut('the file is damaged or incomplete'));
    } else if (limits.total && total > limits.total) {
      refused.set(c, leftOut('with the newer ones it is more than a request takes; look at it again if you need it'));
    }
  }
  return refused.size ? swapImages(messages, (c) => refused.get(c)) : messages;
}
