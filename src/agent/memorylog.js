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

import { insertRows } from './memorydb.js';

/**
 * What an agent writes to its memory database (src/agent/memorydb.js): the rows of `entries`,
 * from pi's commits (`entryRow`), and of `spans`, from piTracing's OTLP requests (`spanRows`),
 * held in memory a moment (`MemoryLog`) and inserted together. What the agent is, its team and
 * thread (`meta`) is asked when they are written, from its target (src/agent/agent.js).
 *
 * A row is keyed by what it records (the agent, the conversation and the entry; the trace and
 * the span), so writing it again changes nothing: a backfill of what was written already, or a
 * commit pi publishes again after a restart. What is held when the object is evicted is lost;
 * the backfill (`backfillRows`) writes it again.
 */

/** How long rows are held before they are inserted together. */
export const FLUSH_DELAY_MS = 2000;
/** Past these, a row's text and JSON are cut, and the rows held are dropped. */
export const MAX_TEXT = 200_000;
export const MAX_RAW = 500_000;
export const MAX_HELD = 5000;

const cut = (s, n) => {
  const v = String(s ?? '');
  return v.length > n ? `${v.slice(0, n)}\n[… cut]` : v;
};
const iso = (ms) => new Date(Number.isFinite(ms) ? ms : Date.now()).toISOString();
const json = (v) => (v === undefined ? '' : JSON.stringify(v));

/** Text blocks joined; an image as `[image]`. */
function textOf(content) {
  if (typeof content === 'string') {
    return content;
  }
  return (Array.isArray(content) ? content : []).map((c) => {
    if (c && c.type === 'text') {
      return c.text;
    }
    return c && c.type === 'image' ? '[image]' : '';
  }).filter(Boolean).join('\n\n');
}

/** A value with its images' bytes left out, for `raw`. */
function withoutImages(value) {
  return JSON.parse(JSON.stringify(value ?? null, (k, v) => {
    if (v && typeof v === 'object' && v.type === 'image' && typeof v.data === 'string') {
      return { type: 'image', mimeType: v.mimeType, bytes: Math.floor((v.data.length * 3) / 4) };
    }
    return v;
  }));
}

/** Where a row belongs: the agent's team, the teams who read it, its customer and thread. */
function place(meta) {
  return {
    team: meta.team || '',
    individual: Boolean(meta.individual),
    teams: meta.teams || [],
    org: meta.org || '',
    thread: meta.thread || '',
    ...(meta.channel !== undefined ? { channel: meta.channel || '' } : {}),
    ...(meta.source !== undefined ? { source: meta.source || '' } : {}),
  };
}

/** One transcript entry as a row of `entries`, with the agent's `meta`. */
export function entryRow(entry, meta, now = Date.now()) {
  const m = (entry.model || [])[0] || {};
  const content = Array.isArray(m.content) ? m.content : [];
  const calls = content.filter((c) => c && c.type === 'toolCall');
  const usage = m.usage || {};
  const raw = json(withoutImages({
    kind: entry.kind, model: entry.model, data: entry.data, head: entry.head,
  }));
  return {
    agent: meta.agent,
    conversation_id: entry.conversationId,
    entry_id: entry.id,
    at: iso(Number(m.timestamp) || now),
    kind: entry.kind,
    role: m.role || '',
    text: cut(m.role === 'assistant'
      ? content.filter((c) => c && c.type === 'text').map((c) => c.text).join('\n\n')
      : textOf(m.content ?? (typeof entry.data === 'string' ? entry.data : '')), MAX_TEXT),
    thinking: cut(content.filter((c) => c && c.type === 'thinking').map((c) => c.thinking)
      .join('\n\n'), MAX_TEXT),
    tool_calls: calls.map((c) => ({
      id: c.id || '', name: c.name || '', arguments: cut(json(c.arguments ?? {}), MAX_TEXT),
    })),
    tool_call_id: m.toolCallId || '',
    tool_name: m.toolName || '',
    is_error: Boolean(m.isError || m.stopReason === 'error'),
    nested_calls: m.nestedCalls ? cut(json(withoutImages(m.nestedCalls)), MAX_TEXT) : '',
    model: m.model || '',
    stop_reason: m.stopReason || '',
    input_tokens: usage.input || 0,
    output_tokens: usage.output || 0,
    cache_read_tokens: usage.cacheRead || 0,
    cache_write_tokens: usage.cacheWrite || 0,
    cost: (usage.cost && usage.cost.total) || 0,
    duration_ms: Math.max(0, Math.round(m.durationMs || 0)),
    raw: raw.length > MAX_RAW ? json({ kind: entry.kind, cut: raw.length }) : raw,
    ...place(meta),
  };
}

/** An OTLP attribute value as a string: scalars as they are, lists as JSON. */
function valueOf(v) {
  if (!v) {
    return '';
  }
  if ('stringValue' in v) {
    return v.stringValue;
  }
  if ('intValue' in v) {
    return String(v.intValue);
  }
  if ('doubleValue' in v) {
    return String(v.doubleValue);
  }
  if ('boolValue' in v) {
    return String(v.boolValue);
  }
  if ('arrayValue' in v) {
    return JSON.stringify((v.arrayValue.values || []).map(valueOf));
  }
  return '';
}

/** Unix nanoseconds (a decimal string) as an ISO time with microseconds. */
function nanoIso(nanos) {
  const n = BigInt(nanos || 0);
  const ms = Number(n / 1_000_000n);
  const micros = Number((n / 1000n) % 1000n);
  return new Date(ms).toISOString().replace('Z', `${String(micros).padStart(3, '0')}Z`);
}

/** The spans of an OTLP/JSON trace request as rows of `spans`, with the agent's `meta`. */
export function spanRows(payload, meta) {
  const rows = [];
  for (const rs of (payload && payload.resourceSpans) || []) {
    for (const ss of rs.scopeSpans || []) {
      for (const s of ss.spans || []) {
        const attributes = Object.fromEntries((s.attributes || [])
          .map((a) => [a.key, cut(valueOf(a.value), MAX_TEXT)]));
        const code = s.status && s.status.code;
        rows.push({
          trace_id: s.traceId,
          span_id: s.spanId,
          parent_span_id: s.parentSpanId || '',
          name: s.name,
          operation: attributes['gen_ai.operation.name'] || '',
          start: nanoIso(s.startTimeUnixNano),
          end: nanoIso(s.endTimeUnixNano),
          duration_ms: Number(BigInt(s.endTimeUnixNano || 0) - BigInt(s.startTimeUnixNano || 0))
            / 1e6,
          status: ['unset', 'ok', 'error'][code] || 'unset',
          status_message: (s.status && s.status.message) || '',
          attributes,
          agent: meta.agent,
          conversation: attributes['gen_ai.conversation.id'] || '',
          team: meta.team || '',
          individual: Boolean(meta.individual),
          teams: meta.teams || [],
          org: meta.org || '',
          thread: meta.thread || '',
        });
      }
    }
  }
  return rows;
}

/**
 * The rows held for one agent: `entries(changes)` takes a commit's changes, `ingest(payload)`
 * is piTracing's exporter, and both are inserted `FLUSH_DELAY_MS` after the first, in the
 * background (`waitUntil`). `meta()` resolves the agent's place when they are; null (an agent
 * with no team) writes nothing.
 */
export class MemoryLog {
  constructor(env, meta, { waitUntil = () => {}, fetch: fetchFn, delayMs = FLUSH_DELAY_MS } = {}) {
    this.env = env;
    this.meta = meta;
    this.waitUntil = waitUntil;
    this.fetch = fetchFn;
    this.delayMs = delayMs;
    this.held = { entries: [], spans: [] };
    this.timer = null;
  }

  /** A commit's entries (pi's `observeCommits`): what it stored, in its order. */
  entries(changes) {
    const now = Date.now();
    for (const c of changes || []) {
      if (c.type === 'entry' && c.value) {
        this.hold('entries', { entry: c.value, now });
      }
    }
  }

  /** piTracing's exporter: the OTLP `ingest()` of the `otlp` binding's shape. */
  async ingest(payload) {
    this.hold('spans', { payload });
    return new Response(null, { status: 202 });
  }

  hold(table, item) {
    if (this.held.entries.length + this.held.spans.length >= MAX_HELD) {
      return;
    }
    this.held[table].push(item);
    if (!this.timer) {
      this.timer = new Promise((resolve) => {
        setTimeout(resolve, this.delayMs);
      })
        .then(() => this.flush());
      this.waitUntil(this.timer);
    }
  }

  /** Inserts what is held. A failure is logged with its code, never what it quotes, and dropped. */
  async flush() {
    const { entries, spans } = this.held;
    this.held = { entries: [], spans: [] };
    this.timer = null;
    if (!entries.length && !spans.length) {
      return { entries: 0, spans: 0 };
    }
    const meta = await this.meta().catch(() => null);
    if (!meta) {
      return { entries: 0, spans: 0 };
    }
    const rows = {
      entries: entries.map((e) => entryRow(e.entry, meta, e.now)),
      spans: spans.flatMap((s) => spanRows(s.payload, meta)),
    };
    const written = { entries: 0, spans: 0 };
    await Promise.all(Object.entries(rows).filter(([, r]) => r.length).map(async ([table, r]) => {
      try {
        await insertRows(this.env, table, r, this.fetch ? { fetch: this.fetch } : {});
        written[table] = r.length;
      } catch (e) {
        console.log(JSON.stringify({
          route: 'agent', memory: 'insert', table, rows: r.length, error: String(e.message || e),
        }));
      }
    }));
    return written;
  }
}

async function conversationIds(harness, context) {
  const ids = [];
  let next;
  do {
    const from = next;
    // eslint-disable-next-line no-await-in-loop
    const page = await harness.commit(
      (tx) => tx.scanConversations({ order: 'ascending' }, 200, from),
      context,
    );
    ids.push(...page.items.map((c) => c.id));
    next = page.next;
  } while (next);
  return ids.sort((a, b) => a - b);
}

/**
 * Entries of the conversations in `harness`, for the backfill: `{ entries, cursor }`, up to
 * `limit` of them from `cursor` (`{ conversation, after }`: the conversation, and the last entry
 * id done in it), the conversations in id order, each oldest first and fork-aware (pi's
 * `Conversation.entries()`; a fork's inherited entries keep their own conversation, so their
 * rows are the same rows). `cursor` is null once every conversation is done.
 */
export async function backfillEntries(harness, context, { cursor = null, limit = 500 } = {}) {
  const out = [];
  const ids = (await conversationIds(harness, context))
    .filter((c) => !cursor || c >= cursor.conversation);
  for (const id of ids) {
    let after = cursor && cursor.conversation === id ? cursor.after : undefined;
    // eslint-disable-next-line no-await-in-loop
    const conversation = await harness.conversation(id, context);
    for (;;) {
      const query = {
        order: 'ascending', ...(after !== undefined ? { minEntryId: after + 1 } : {}),
      };
      const page = conversation
        // eslint-disable-next-line no-await-in-loop
        ? await conversation.entries(query, limit - out.length, undefined, context)
        : { items: [] };
      out.push(...page.items);
      if (page.items.length) {
        after = page.items[page.items.length - 1].id;
      }
      if (out.length >= limit) {
        const more = page.next || page.items.length;
        return { entries: out, cursor: more ? { conversation: id, after } : null };
      }
      if (!page.next || !page.items.length) {
        break;
      }
    }
  }
  return { entries: out, cursor: null };
}
