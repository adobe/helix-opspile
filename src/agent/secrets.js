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

import { entryOf } from '../drafts.js';
import { unseal } from '../post.js';
import { isHolding } from '../shares.js';
import { REFERER, threadReferer } from './referer.js';

/**
 * The secrets of the agents' computers (migration 0060): API keys and tokens of a team or a
 * customer that the agents use from their shell without ever holding them.
 *
 * The shell (src/agent/computer.js) has each as a variable, `$NAME`, whose value is only a
 * placeholder (`opspile-secret-NAME`). Every request the shell's programs make leaves through
 * the SLICC kernel's proxy and its transport (src/agent/kernel.js, `gatewayFetch`), which runs
 * `forward` on it, in the agent's own object:
 *
 * - a request that names no secret goes out as it is;
 * - one that names secrets, in its URL, its headers (a Basic `Authorization` decoded too) or a
 *   textual body of up to 1 MiB, gets their values in place of the placeholders, escaped as the
 *   place needs (percent-encoded in the URL and a form, in a JSON string or XML), but only over
 *   HTTPS to the hosts each secret lists, and without following redirects, so that the shell
 *   asks again, through here, for wherever it is sent next;
 * - one that names a secret it may not send there, or one there is none of, is refused (403)
 *   and nothing is sent;
 * - what comes back has the values replaced by their placeholders again, in its headers and
 *   its body, as they are or escaped, should the host repeat them.
 *
 * A request that names a secret also names the thread the agent works for, in its standard
 * `Referer`: the thread's address in the inbox (src/agent/referer.js), as the agent's requests
 * to its team's and customer's MCP servers do (src/agent/mcpclient.js), so that the host can
 * keep each thread to its own data. It replaces a Referer the shell set, which could name
 * another thread. An agent of no thread (a knowledge-base agent: its chat, its dreams) sends
 * none, the shell's neither; where the thread cannot be named (no PUBLIC_ORIGIN), the request
 * is refused, and nothing is sent. A request that names no secret keeps the Referer it has,
 * or has none.
 *
 * The gateway knows the agent by name only (set by the ThreadAgent object, never by the shell)
 * and reads its inbox entry (its team, customer and thread) and their secrets from D1 on every
 * request that names one, so a change, or a thread moved to another team or group, counts at
 * once. Values are sealed with TOKEN_KEY, unsealed only here, and never shown again: not to the
 * agent, not in the editor.
 *
 * Another team lends a thread its secrets while it works the thread (`lendersOf`): the thread is
 * in its inbox (its channel is shared with it, or it follows what the thread shows) and one of
 * its people posted in it (one on no other team that could lend, so it is clear whom they
 * posted for). Read on each request too, so the loan ends as soon as either stops holding. The
 * team the thread is filed under and the customer keep their names: a lent secret of the same
 * name is not lent, and one that two lending teams both have is lent by neither.
 */

export const PREFIX = 'opspile-secret-';
const FIND = /opspile-secret-([A-Z][A-Z0-9_]{0,63})/g;

export const NAME = /^[A-Z][A-Z0-9_]{1,63}$/;
/** Variables the shell has, or needs, itself. */
const RESERVED = new Set(['PATH', 'HOME', 'PWD', 'OLDPWD', 'SHELL', 'USER', 'IFS', 'TERM', 'LANG',
  'HOSTNAME', 'PS1', 'PS2', 'PS4', 'TMPDIR', 'OPTIND', 'OPTARG', 'RANDOM', 'SECONDS', 'LINENO']);
export const MAX_SECRETS = 30;
export const MAX_VALUE = 4096;
const MAX_HOSTS = 10;
const MAX_BODY = 1024 * 1024;
const HOST = /^(\*\.)?([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62}$/;
const TEXTUAL = /^(text\/|application\/(json|x-www-form-urlencoded|xml|graphql|[a-z0-9.+-]*\+(json|xml))\b)/i;
const NULL_BODY = new Set([101, 204, 205, 304]);

/** What the shell has in `$NAME`: the gateway puts the value in its place. */
export const placeholder = (name) => `${PREFIX}${name}`;

/** Why `name` cannot be a secret's, or null. */
export function nameProblem(name) {
  if (!NAME.test(name)) {
    return 'give the secret a name of capitals, digits and _, starting with a capital (ACME_API_KEY), at most 64';
  }
  if (name === 'NEW_RELIC_ACCOUNT_ID') {
    return 'set the visible Account ID on NEW_RELIC_API_KEY instead of a separate NEW_RELIC_ACCOUNT_ID';
  }
  if (RESERVED.has(name) || name.startsWith('BASH')) {
    return `${name} is a variable the shell has itself`;
  }
  return null;
}

/** Why `value` cannot be a secret's, or null. */
export function valueProblem(value) {
  if (!value || value.length > MAX_VALUE || /[\r\n]/.test(value)) {
    return `give the value on one line, at most ${MAX_VALUE} characters`;
  }
  if (value.includes(PREFIX)) {
    return 'that is a placeholder, not a value';
  }
  return null;
}

/**
 * The hosts of `input` (a list, or a string separated by commas or spaces), lowercased:
 * `{ hosts }`, or `{ error }`. A host is a name (`api.example.com`), or `*.` and a name of at
 * least two labels for any host below it (`*.example.com`, not `example.com` itself); a URL
 * stands for its host.
 */
export function parseHosts(input) {
  // A URL pasted in stands for its host.
  const bare = (h) => {
    const m = /^https?:\/\/([^/?#:@]+)(:\d+)?([/?#].*)?$/i.exec(h);
    return m ? m[1] : h;
  };
  const list = (Array.isArray(input) ? input : String(input ?? '').split(/[\s,]+/))
    .map((h) => bare(String(h || '').trim()).toLowerCase().replace(/\.$/, ''))
    .filter(Boolean);
  const hosts = [...new Set(list)];
  if (!hosts.length) {
    return { error: 'give the hosts it may be sent to: api.example.com, or *.example.com for any below it' };
  }
  if (hosts.length > MAX_HOSTS) {
    return { error: `at most ${MAX_HOSTS} hosts` };
  }
  const wrong = hosts.find((h) => !HOST.test(h) || h.length > 253
    || (h.startsWith('*.') && h.split('.').length < 3));
  if (wrong) {
    return { error: `${wrong} is not a host name (api.example.com, or *.example.com)` };
  }
  return { hosts };
}

/** Whether `hostname` is one of `hosts` (see parseHosts). */
export function hostAllowed(hostname, hosts) {
  const h = String(hostname || '').toLowerCase().replace(/\.$/, '');
  return hosts.some((p) => (p.startsWith('*.') ? h.endsWith(p.slice(1)) && h.length > p.length - 1 : h === p));
}

const hostsOf = (s) => String(s || '').split(',').filter(Boolean);

/**
 * The secrets of a team, a customer and the teams that lend theirs (`lenders`, lendersOf):
 * `Map<name, row>`, the team's winning over the customer's of the same name, both over a lent
 * one; a name two lenders have is left out. A lent row has `lent_by`, its team, and
 * `lender_name`. With `value`, sealed, only when `values` is set.
 */
async function secretRows(env, { team, org, lenders = [] }, { values = false } = {}) {
  const lent = (lenders || []).filter((t) => t && t !== team);
  if (!env.DB || (!team && !org && !lent.length)) {
    return new Map();
  }
  const { results } = await env.DB.prepare(`SELECT s.scope, s.slug, s.name, s.hosts, s.description,
      s.newrelic_account_id${values ? ', s.value' : ''},
      CASE WHEN s.scope = 'team' AND s.slug = ?1 THEN 0 WHEN s.scope = 'org' THEN 1 ELSE 2 END AS rank,
      (SELECT t.name FROM teams t WHERE t.slug = s.slug) AS team_name
    FROM agent_secrets s
    WHERE (s.scope = 'team' AND s.slug = ?1) OR (s.scope = 'org' AND s.slug = ?2)
      OR (s.scope = 'team' AND s.slug IN (SELECT value FROM json_each(?3)))
    ORDER BY rank, s.name, s.slug`).bind(team || '', org || '', JSON.stringify(lent)).all();
  const out = new Map();
  const clashed = new Set();
  for (const r of results || []) {
    const { rank, team_name: teamName, ...row } = r;
    const had = out.get(r.name);
    if (rank < 2) {
      if (!had) {
        out.set(r.name, { ...row, hosts: hostsOf(r.hosts) });
      }
    } else if (had?.lent_by) {
      // Two lending teams with the same name: neither is lent, rather than one by chance.
      out.delete(r.name);
      clashed.add(r.name);
    } else if (!had && !clashed.has(r.name)) {
      out.set(r.name, {
        ...row, hosts: hostsOf(r.hosts), lent_by: r.slug, lender_name: teamName || r.slug,
      });
    }
  }
  return out;
}

/**
 * What an agent of `target` (its team, customer and lenders, agentScope) may use: `[{ name,
 * scope, hosts, description, newRelicAccountId?, lentBy?, lenderName? }]`, by name, without
 * values.
 */
export async function secretsFor(env, target) {
  const rows = await secretRows(env, target || {});
  return [...rows.values()].map((r) => ({
    name: r.name,
    scope: r.scope,
    hosts: r.hosts,
    description: r.description || '',
    ...(r.newrelic_account_id != null ? { newRelicAccountId: r.newrelic_account_id } : {}),
    ...(r.lent_by ? { lentBy: r.lent_by, lenderName: r.lender_name } : {}),
  }));
}

/** Only the selected key's non-secret pin is visible. The gateway still replaces the key. */
export function shellEnv(list) {
  const env = Object.fromEntries(list.map((s) => [s.name, placeholder(s.name)]));
  const key = list.find((s) => s.name === 'NEW_RELIC_API_KEY');
  if (key?.newRelicAccountId != null) {
    env.NEW_RELIC_ACCOUNT_ID = String(key.newRelicAccountId);
  }
  return env;
}

/** What the agent is told about `list` (secretsFor), for the computer's section; '' for none. */
export function secretsNote(list) {
  if (!list.length) {
    return '';
  }
  const lines = list.map((s) => {
    const pin = s.newRelicAccountId != null ? ` (NEW_RELIC_ACCOUNT_ID=${s.newRelicAccountId})` : '';
    const lent = s.lentBy ? `, lent by ${s.lenderName || s.lentBy}` : '';
    return `- $${s.name}, sent to ${s.hosts.join(', ')}${pin}${lent}${s.description ? `: ${s.description}` : ''}`;
  });
  const loan = list.some((s) => s.lentBy)
    ? ' A secret lent by another team is that team\'s: it lends it while this thread is in its inbox and its people post in it, so it may be gone next time.'
    : '';
  return `Secrets: the team keeps API keys for you, as variables of your shell. Use them as they are, quoted, where the API wants the key: in a header (curl -H "Authorization: Bearer $NAME"), the URL, a JSON or form body, or curl -u, as $NAME and not encoded: the value is escaped for where it goes (the URL, a form, a JSON string). Your shell only has a placeholder (${PREFIX}NAME): the value is put in on the way out, in HTTPS requests to the hosts listed and nowhere else, and taken out again from what comes back. A request that names a secret for another host is refused, and nothing is sent. You never see a value, so do not try to find one out or ask anyone for it, and never write a placeholder into a draft or a note.${loan}
${lines.join('\n')}`;
}

/**
 * The other teams that lend thread `entry` (entryOf) their secrets: those whose inbox has it
 * (`entry.teams`: its channel is shared with them, or they follow what it shows) and one of whose
 * members posted in it, or in a thread of its group, themselves (a person's message, not deleted;
 * not the app's). Never the team it is filed under, nor a team that only holds channels (admin).
 * A post counts only when its author is on one of these teams: someone on two of them posted
 * for one, and we cannot tell which, so their post lends neither team's secrets, not both.
 */
export async function lendersOf(env, entry) {
  const others = (entry?.teams || []).filter((t) => t !== entry.team && !isHolding(t));
  if (!others.length || !env.DB) {
    return [];
  }
  const { results } = await env.DB.prepare(`SELECT MIN(tm.team) AS team FROM messages m
      JOIN team_members tm ON tm.person = m.person
        AND tm.team IN (SELECT value FROM json_each(?2))
    WHERE m.thread IN (SELECT value FROM json_each(?1)) AND m.counted = 1 AND m.deleted = 0
    GROUP BY m.person HAVING COUNT(DISTINCT tm.team) = 1`)
    .bind(JSON.stringify(entry.keys || [entry.key]), JSON.stringify(others)).all();
  const posted = new Set((results || []).map((r) => r.team));
  return others.filter((t) => posted.has(t));
}

/**
 * The team, customer and thread of the agent named `name` (its inbox entry's key, or
 * `kb:<team>:<org>`): `{ team, org, thread, lenders }`, `thread` the key of its inbox entry as it
 * is now (the one its target has, src/agent/agent.js, and its MCP servers are told), null for a
 * knowledge-base agent, which works for no thread, and for a name that is no entry's (the dev
 * computer's, which has no D1); `lenders` the teams that lend the thread their secrets
 * (lendersOf), none for an agent of no thread.
 */
export async function agentScope(env, name) {
  const kb = /^kb:([^:]*):(.*)$/.exec(String(name || ''));
  if (kb) {
    return {
      team: kb[1] || null, org: kb[2] || null, thread: null, lenders: [],
    };
  }
  const entry = name && env.DB ? await entryOf(env, name) : null;
  return entry ? {
    team: entry.team, org: entry.org, thread: entry.key, lenders: await lendersOf(env, entry),
  } : {
    team: null, org: null, thread: null, lenders: [],
  };
}

const namesIn = (s) => [...String(s || '').matchAll(FIND)].map((m) => m[1]);

const enc = new TextEncoder();
const b64 = (s) => btoa(String.fromCharCode(...enc.encode(s)));
const unb64 = (s) => new TextDecoder().decode(Uint8Array.from(atob(s), (c) => c.charCodeAt(0)));

/** The `user:password` of a Basic `Authorization`, or null. */
function basicOf(header) {
  const m = /^Basic\s+([A-Za-z0-9+/=]+)\s*$/i.exec(String(header || ''));
  if (!m) {
    return null;
  }
  try {
    return unb64(m[1]);
  } catch {
    return null;
  }
}

/** A textual body of up to MAX_BODY, read from a copy of `request`; null otherwise. */
async function bodyText(request) {
  if (!request.body || !TEXTUAL.test(request.headers.get('content-type') || '')) {
    return null;
  }
  const reader = request.clone().body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    // eslint-disable-next-line no-await-in-loop
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    size += value.byteLength;
    if (size > MAX_BODY) {
      // eslint-disable-next-line no-await-in-loop
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    all.set(c, at);
    at += c.byteLength;
  }
  return new TextDecoder().decode(all);
}

/**
 * A stream that replaces each `[from, to]` of `pairs` (strings) in the bytes going through it,
 * also where one is split between chunks.
 */
export function scrubber(pairs) {
  const needles = pairs.filter(([from]) => from)
    .map(([from, to]) => [enc.encode(from), enc.encode(to)]);
  const keep = Math.max(1, ...needles.map(([n]) => n.length)) - 1;
  const at = (buf, i, n) => {
    if (i + n.length > buf.length) {
      return false;
    }
    for (let k = 0; k < n.length; k += 1) {
      if (buf[i + k] !== n[k]) {
        return false;
      }
    }
    return true;
  };
  let carry = new Uint8Array(0);
  const run = (chunk, final, controller) => {
    const buf = new Uint8Array(carry.length + chunk.length);
    buf.set(carry);
    buf.set(chunk, carry.length);
    // A needle that starts before `limit` fits in `buf`; the rest waits for the next chunk.
    const limit = final ? buf.length : buf.length - keep;
    let start = 0;
    let i = 0;
    const hitAt = (j) => needles.find(([n]) => at(buf, j, n));
    while (i < limit) {
      const hit = hitAt(i);
      if (hit) {
        if (i > start) {
          controller.enqueue(buf.slice(start, i));
        }
        controller.enqueue(hit[1]);
        i += hit[0].length;
        start = i;
      } else {
        i += 1;
      }
    }
    const end = Math.min(Math.max(i, start), buf.length);
    if (end > start) {
      controller.enqueue(buf.slice(start, end));
    }
    carry = buf.slice(end);
  };
  return new TransformStream({
    transform(chunk, controller) {
      run(typeof chunk === 'string' ? enc.encode(chunk) : new Uint8Array(chunk), false, controller);
    },
    flush(controller) {
      run(new Uint8Array(0), true, controller);
    },
  });
}

/**
 * How a value is written where its placeholder was: as it is in a header, percent-encoded in
 * the URL and in a form body (a `+` would arrive as a space), escaped in a JSON string or XML.
 */
const ESCAPE = {
  raw: (v) => v,
  url: (v) => encodeURIComponent(v),
  json: (v) => JSON.stringify(v).slice(1, -1),
  xml: (v) => v.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`),
};

/** `value` as it is and as it may come back escaped, each spelling once. */
export const escapes = (value) => [...new Set(Object.values(ESCAPE).map((e) => e(value)))];

/** Whether `text` is a JSON object or array. */
const isJson = (text) => {
  try {
    return /^\s*[{[]/.test(text) && Boolean(JSON.parse(text));
  } catch {
    return false;
  }
};

/**
 * The escape of a body of `type` (a content type), `text`. curl sends `-d` as a form unless
 * told otherwise, so a "form" that is JSON is JSON.
 */
function bodyEscape(type, text) {
  const t = String(type || '').toLowerCase();
  if (t.startsWith('application/x-www-form-urlencoded')) {
    return isJson(text) ? 'json' : 'url';
  }
  if (/^application\/([a-z0-9.+-]*\+)?json\b/.test(t)) {
    return 'json';
  }
  return /xml\b/.test(t) ? 'xml' : 'raw';
}

const refuse = (host, why) => new Response(
  `opspile: nothing was sent to ${host}: ${why.join('; ')}.\n`,
  { status: 403, headers: { 'content-type': 'text/plain; charset=utf-8', 'x-opspile-secrets': 'refused' } },
);

/**
 * The secrets an agent of `scope` (agentScope: its team and customer) may use, from D1:
 * `Map<name, { hosts, value }>`, `value` a function that unseals it.
 */
async function agentSecrets(env, scope) {
  const rows = await secretRows(env, scope, { values: true });
  return new Map([...rows].map(([name, r]) => [name, {
    hosts: r.hosts, value: () => unseal(env, r.value),
  }]));
}

/**
 * The Referer of a request of the agent of `scope` (agentScope) that names a secret:
 * `{ referer }`, its thread's address (threadReferer), null for an agent of no thread, or
 * `{ error }` where the thread cannot be named, so that nothing goes out without it.
 */
function refererOf(env, scope) {
  if (!scope.thread) {
    return { referer: null };
  }
  try {
    return { referer: threadReferer(env, scope.thread) };
  } catch (e) {
    return { error: `a request with a secret names its thread (Referer), and ${e.message}` };
  }
}

/**
 * The gateway's answer to `request`, a request of the shell of the agent `props.agent`: sent
 * with the secrets it names put in, and its thread in the Referer, or refused (see above).
 * `props` is set by the agent's object, never by the shell; the agent's team, customer and
 * thread are read from its name (agentScope) when the request names a secret. `fetch` sends
 * it. `secrets` is where they come from, `async (scope) => Map<name, { hosts, value }>`
 * (`value` a function that gives it), by default the agent's team's and customer's in D1; the
 * dev computer, which has no D1, has its own (scripts/dev-computer/worker.mjs).
 */
export async function forward(env, props, request, {
  fetch: send = fetch, secrets = (scope) => agentSecrets(env, scope),
} = {}) {
  const headerList = [...request.headers];
  const basic = basicOf(request.headers.get('authorization'));
  const body = await bodyText(request);
  const named = new Set([
    ...namesIn(request.url),
    ...headerList.flatMap(([, v]) => namesIn(v)),
    ...namesIn(basic),
    ...namesIn(body),
  ]);
  if (!named.size) {
    return send(request);
  }
  const url = new URL(request.url);
  const scope = await agentScope(env, props && props.agent);
  const rows = await secrets(scope);
  const why = [];
  for (const name of named) {
    const s = rows.get(name);
    if (!s) {
      why.push(`there is no secret ${name} here`);
    } else if (url.protocol !== 'https:' || !hostAllowed(url.hostname, s.hosts)) {
      why.push(`${name} is only sent to ${s.hosts.join(', ')}, over HTTPS`);
    }
  }
  const { referer, error } = refererOf(env, scope);
  if (error) {
    why.push(error);
  }
  if (why.length) {
    console.log(JSON.stringify({ route: 'gateway', secrets: [...named], sent: false }));
    return refuse(url.host, why);
  }
  const values = new Map();
  for (const name of named) {
    // eslint-disable-next-line no-await-in-loop
    values.set(name, await rows.get(name).value());
  }
  const put = (s, how = 'raw') => s.replace(FIND, (m, name) => (values.has(name)
    ? ESCAPE[how](values.get(name)) : m));
  const headers = new Headers();
  for (const [k, v] of headerList) {
    headers.append(k, put(v));
  }
  if (basic && namesIn(basic).length) {
    headers.set('authorization', `Basic ${b64(put(basic))}`);
  }
  if (referer) {
    // Over the shell's own, whatever its case, so that the model cannot name another thread;
    // as the MCP clients set theirs (`withThread`, src/agent/mcpclient.js).
    headers.set(REFERER, referer);
  } else {
    // No thread: none, as the MCP clients send none then, so that a host reads a request
    // with a secret and no Referer as one for no thread, never as the one the shell named.
    headers.delete(REFERER);
  }
  const init = { method: request.method, headers, redirect: 'manual' };
  if (request.body) {
    if (body !== null && namesIn(body).length) {
      init.body = put(body, bodyEscape(request.headers.get('content-type'), body));
      headers.delete('content-length');
    } else {
      init.body = request.body;
      init.duplex = 'half';
    }
  }
  console.log(JSON.stringify({ route: 'gateway', secrets: [...named], sent: true }));
  const res = await send(new Request(put(request.url, 'url'), init));
  // The value, and how it may come back escaped: the longest first, as they may overlap.
  const back = [...values].flatMap(([name, value]) => escapes(value)
    .map((v) => [v, placeholder(name)]))
    .sort((x, y) => y[0].length - x[0].length);
  const scrub = (s) => back.reduce((out, [value, ph]) => out.split(value).join(ph), s);
  const out = new Headers();
  for (const [k, v] of res.headers) {
    out.append(k, scrub(v));
  }
  out.delete('content-length');
  const stream = res.body && !NULL_BODY.has(res.status)
    ? res.body.pipeThrough(scrubber(back)) : null;
  return new Response(stream, { status: res.status, statusText: res.statusText, headers: out });
}
