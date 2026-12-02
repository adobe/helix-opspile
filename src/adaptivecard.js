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

/**
 * A Teams Adaptive Card (what bots, Workflows and apps post: a Graph message's attachment of
 * `contentType` `application/vnd.microsoft.card.adaptive`, its `content` the card's JSON) to
 * markdown, through a syntax tree written by src/mdast.js. Its body says what Teams shows:
 * text blocks (their text is markdown), rich text, fact sets as `**Title** value` lines,
 * tables, images and code, in containers and columns read top to bottom; the buttons that open
 * a page are links. What waits for a click (inputs, submit buttons, a card shown on a click)
 * and what Teams does not show (`isVisible: false`) is left out. A card that shows nothing
 * else is its `fallbackText`, if it has one.
 */

/* eslint-disable no-use-before-define -- elements and their children call each other */

import { readMarkdown, writeMarkdown } from './mdast.js';

export const ADAPTIVE_CARD = 'application/vnd.microsoft.card.adaptive';

const text = (value) => ({ type: 'text', value });
const paragraph = (children) => ({ type: 'paragraph', children });
const link = (url, children) => ({
  type: 'link', url: String(url), title: null, children,
});
const BREAK = { type: 'break' };

/** `<at>Name</at>` (a mention in a card's markdown, raw HTML there) as the text `@Name`. */
function mentions(nodes) {
  const out = [];
  for (let i = 0; i < nodes.length; i += 1) {
    const n = nodes[i];
    const close = n.type === 'html' && /^<at\b[^>]*>$/i.test(n.value)
      ? nodes.findIndex((m, j) => j > i && m.type === 'html' && /^<\/at>$/i.test(m.value)) : -1;
    if (close > i) {
      const name = nodes.slice(i + 1, close).map((m) => m.value || '').join('');
      out.push(text(`@${name}`));
      i = close;
    } else {
      out.push(n.children ? { ...n, children: mentions(n.children) } : n);
    }
  }
  return out;
}

/** Card markdown (a text block's, a fact's value) as block nodes. */
const blocks = (md) => mentions(readMarkdown(String(md ?? '')).children);

/** The lines of block nodes, each its phrasing: what a line of a fact or a table cell shows. */
function lines(nodes) {
  return nodes.flatMap((n) => {
    if (n.type === 'paragraph' || n.type === 'heading') {
      return [n.children];
    }
    if (n.type === 'code') {
      return [[{ type: 'inlineCode', value: n.value }]];
    }
    return n.children ? lines(n.children) : [];
  });
}

/** The phrasing of block nodes, one line each. */
const phrasing = (nodes) => lines(nodes).flatMap((l, i) => [...(i ? [BREAK] : []), ...l]);

const BIG = new Set(['large', 'extralarge']);

/** A text block: bold when Teams shows it as a heading (bolder, large, or `style: heading`). */
function textBlock(e) {
  const nodes = blocks(e.text);
  const strong = /^bolder$/i.test(e.weight || '') || /^heading$/i.test(e.style || '')
    || BIG.has(String(e.size || '').toLowerCase());
  return strong && nodes.length === 1 && nodes[0].type === 'paragraph'
    ? [paragraph([{ type: 'strong', children: nodes[0].children }])] : nodes;
}

/** A rich text block's runs, each plain text with its own style. */
function richText(e) {
  const runs = (Array.isArray(e.inlines) ? e.inlines : []).map((r) => {
    if (typeof r === 'string') {
      return text(r);
    }
    if (!r || r.type !== 'TextRun' || !r.text) {
      return null;
    }
    let node = text(String(r.text));
    if (r.strikethrough) {
      node = { type: 'delete', children: [node] };
    }
    if (r.italic) {
      node = { type: 'emphasis', children: [node] };
    }
    if (/^bolder$/i.test(r.weight || '')) {
      node = { type: 'strong', children: [node] };
    }
    const action = r.selectAction;
    return action && action.type === 'Action.OpenUrl' && action.url ? link(action.url, [node]) : node;
  }).filter(Boolean);
  return runs.length ? [paragraph(runs)] : [];
}

function factSet(e) {
  const facts = (Array.isArray(e.facts) ? e.facts : []).filter((f) => f && (f.title || f.value));
  return facts.length ? [paragraph(facts.flatMap((f, i) => [
    ...(i ? [BREAK] : []),
    ...(f.title ? [{ type: 'strong', children: [text(String(f.title))] }, text(' ')] : []),
    ...phrasing(blocks(f.value)),
  ]))] : [];
}

/** A table, its first row the header (as Teams shows it unless `firstRowAsHeaders` is false). */
function table(e) {
  const rows = (Array.isArray(e.rows) ? e.rows : []).filter((r) => r && Array.isArray(r.cells));
  const width = Math.max(0, ...rows.map((r) => r.cells.length));
  if (!rows.length || !width) {
    return [];
  }
  const cell = (c) => ({ type: 'tableCell', children: phrasing(elements(c && c.items)) });
  const row = (cells) => ({ type: 'tableRow', children: cells });
  const body = rows.map((r) => [...r.cells, ...Array(width - r.cells.length).fill(null)].map(cell));
  const align = (Array.isArray(e.columns) ? e.columns : []).map((c) => {
    const a = String((c && c.horizontalCellContentAlignment) || '').toLowerCase();
    return ['left', 'center', 'right'].includes(a) ? a : null;
  });
  const header = e.firstRowAsHeaders === false || e.firstRowAsHeader === false
    ? [Array(width).fill(null).map(() => ({ type: 'tableCell', children: [] }))] : [];
  return [{ type: 'table', align, children: [...header, ...body].map(row) }];
}

const image = (e) => (e && e.url ? [paragraph([link(e.url, [text(e.altText || 'image')])])] : []);

/** The buttons that open a page, as links on one line. */
function actions(list) {
  const links = (Array.isArray(list) ? list : [])
    .filter((a) => a && a.type === 'Action.OpenUrl' && a.url && a.isVisible !== false)
    .map((a) => link(a.url, [text(a.title || a.url)]));
  return links.length ? [paragraph(links.flatMap((l, i) => [...(i ? [text(' · ')] : []), l]))] : [];
}

function element(e) {
  if (!e || typeof e !== 'object' || e.isVisible === false) {
    return [];
  }
  switch (e.type) {
    case 'TextBlock': return textBlock(e);
    case 'RichTextBlock': return richText(e);
    case 'FactSet': return factSet(e);
    case 'Table': return table(e);
    case 'Container':
    case 'Column': return elements(e.items);
    case 'ColumnSet': return (Array.isArray(e.columns) ? e.columns : []).flatMap(element);
    case 'Image': return image(e);
    case 'ImageSet': return (Array.isArray(e.images) ? e.images : []).flatMap(image);
    case 'ActionSet': return actions(e.actions);
    case 'CodeBlock': return e.codeSnippet ? [{
      type: 'code', lang: e.language && e.language !== 'PlainText' ? String(e.language).toLowerCase() : null, meta: null, value: String(e.codeSnippet),
    }] : [];
    default: return [];
  }
}

function elements(list) {
  return (Array.isArray(list) ? list : []).flatMap(element);
}

/**
 * The markdown of an Adaptive Card, or '' when it shows nothing. `card` is the card, or its
 * JSON as Graph gives it (an attachment's `content`); what is not a card is ''.
 *
 * @param {object|string} card
 */
export function adaptiveCardMarkdown(card) {
  let c = card;
  if (typeof c === 'string') {
    try {
      c = JSON.parse(c);
    } catch {
      return '';
    }
  }
  if (!c || typeof c !== 'object' || c.type !== 'AdaptiveCard') {
    return '';
  }
  const md = writeMarkdown({ type: 'root', children: [...elements(c.body), ...actions(c.actions)] });
  return md || String(c.fallbackText || '').trim();
}
