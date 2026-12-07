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
 * The arguments agents get wrong when a script calls an MCP tool, repaired against the tool's
 * input schema before Pi validates them (the tool's `prepareArguments`, src/agent/mcp.js), for the
 * global servers whose definition asks for it (`repair` in src/agent/globals.js). FluffyJaws'
 * tools name one text `query`, `searchQueries`, `incidentId` or `problemStatement`, and the
 * agents' scripts called `fluffyjaws_chat({ message })`, `slack_search({ query })`,
 * `dynamics_ticket_search({ query })` and searches with five `searchQueries` where three are
 * allowed, each a script that failed and was written again.
 *
 * - A required property that is missing takes one the schema does not declare: one named like it
 *   (`incident_id` for `incidentId`), else, when only one is missing, the one text given (`message`
 *   for `query`), or of several the likeliest (STAND_INS). A list takes a text as a list of one; a
 *   text takes a list's items, a line each. What it was given under the other name is not sent.
 * - A list of texts loses its blank items, and keeps its first `maxItems`.
 *
 * A call that still lacks a required property is refused with what the tool takes and how to
 * call it; anything else is left to Pi's validation.
 */

// The names a text goes by in a call, likeliest first: which one stands in for a missing property
// when a call has several the schema does not declare.
const STAND_INS = ['query', 'searchQueries', 'queries', 'searchQuery', 'search', 'message',
  'question', 'prompt', 'q', 'text', 'input', 'problemStatement'];

const plain = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const key = (k) => String(k).toLowerCase().replace(/[^a-z0-9]/g, '');
const types = (p) => [].concat((p && p.type) || []);
const isText = (p) => types(p).includes('string');
const isTextList = (p) => types(p).includes('array')
  && (!plain(p.items) || !p.items.type || isText(p.items));
const missing = (v) => v === undefined || v === null;

/** `value` (a text, or a list of texts) as property `p` takes it; undefined when it cannot. */
function fitted(p, value) {
  const list = typeof value === 'string' ? [value] : value;
  if (!Array.isArray(list) || !list.length || !list.every((s) => typeof s === 'string')
    || !list.some((s) => s.trim())) {
    return undefined;
  }
  if (isTextList(p)) {
    return list;
  }
  return isText(p) ? list.join('\n') : undefined;
}

/** A property's type, as a declaration says it: `string`, `string[] (1 to 3)`. */
function typeOf(p) {
  if (isTextList(p)) {
    const n = [p.minItems, p.maxItems].filter((x) => x !== undefined);
    return `string[]${n.length === 2 ? ` (${n[0]} to ${n[1]})` : ''}`;
  }
  if (Array.isArray(p && p.enum)) {
    return p.enum.map((v) => JSON.stringify(v)).join(' | ');
  }
  return types(p).filter((t) => t !== 'null').join(' | ') || 'any';
}

/** A value of property `p` to show in a call: `"…"`, `["…"]`. */
const example = (p) => {
  if (isTextList(p)) {
    return '["…"]';
  }
  return isText(p) ? '"…"' : '…';
};

/**
 * What a tool takes, as `{ query: string, fluffyPackSlug?: string }`: its required properties,
 * then up to six others.
 */
export function signature(schema) {
  const props = plain(schema && schema.properties) ? schema.properties : {};
  const required = (schema && schema.required) || [];
  const others = Object.keys(props).filter((k) => !required.includes(k));
  const fields = [
    ...required.map((k) => `${k}: ${typeOf(props[k])}`),
    ...others.slice(0, 6).map((k) => `${k}?: ${typeOf(props[k])}`),
  ];
  return `{ ${fields.join(', ')}${others.length > 6 ? ', …' : ''} }`;
}

/**
 * `args` repaired for a tool of input schema `schema`, called `name` in scripts: a new object
 * (`args` is never changed), or `args` itself when it is not an object. `onRepair` hears what was
 * changed, as `['message → query', 'searchQueries: 3 of 5']`. Throws, saying how to call the tool,
 * when a required property is still missing.
 */
export function repairArguments(schema, args, name, onRepair = () => {}) {
  const props = plain(schema && schema.properties) ? schema.properties : null;
  if (!props || !plain(args)) {
    return args;
  }
  const out = { ...args };
  const fixes = [];
  const lacking = () => (schema.required || []).filter((k) => missing(out[k]));
  const loose = (p) => Object.keys(out)
    .filter((k) => !(k in props) && fitted(p, out[k]) !== undefined);
  const take = (to, from) => {
    const value = fitted(props[to], out[from]);
    out[to] = value === undefined ? out[from] : value;
    delete out[from];
    fixes.push(`${from} → ${to}`);
  };
  for (const k of lacking()) {
    // Named like it: moved whatever it is (a number for a text is validation's to coerce).
    const same = Object.keys(out).find((x) => !(x in props) && key(x) === key(k)
      && !missing(out[x]));
    if (same) {
      take(k, same);
    }
  }
  const left = lacking();
  if (left.length === 1) {
    const [k] = left;
    const given = loose(props[k]);
    const from = given.length === 1 ? given[0]
      : STAND_INS.find((s) => given.includes(s));
    if (from) {
      take(k, from);
    }
  }
  for (const [k, p] of Object.entries(props)) {
    if (isTextList(p) && Array.isArray(out[k]) && out[k].every((s) => typeof s === 'string')) {
      const kept = out[k].filter((s) => s.trim());
      const most = Number.isInteger(p.maxItems) ? p.maxItems : kept.length;
      if (kept.length > most || kept.length < out[k].length) {
        fixes.push(`${k}: ${Math.min(kept.length, most)} of ${out[k].length}`);
        out[k] = kept.slice(0, most);
      }
    }
  }
  const still = lacking();
  if (still.length) {
    const call = still.map((k) => `${k}: ${example(props[k])}`).join(', ');
    const got = Object.keys(args);
    throw new Error(`${name} needs ${still.join(' and ')}: it takes ${signature(schema)}, and got ${got.length ? `{ ${got.join(', ')} }` : 'nothing'}. Call it as tools.${name}({ ${call} }).`);
  }
  if (fixes.length) {
    onRepair(fixes);
  }
  return out;
}
