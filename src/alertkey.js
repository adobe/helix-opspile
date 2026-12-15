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

import { readMarkdown } from './mdast.js';
import { sha256 } from './raw.js';

// A monitor is not an incident. Fold repeats until recovery, or two copies of a firing
// within a minute (one bare, the other with a service prefix).
const RECOVERY_MS = 6 * 3600 * 1000;
const MIRROR_MS = 60 * 1000;
const STATUS = /^(?:(ERROR|FIRING|TRIGGERED|RESOLVED|RECOVERED)(?:\s+[-–—]|:)\s+|(:boom:|💥|:white_check_mark:|✅)\s+)(.+)$/iu;

/** The inbox title, not Clef's. Never compare cut titles or drop a number from a rule name. */
function monitor(title) {
  const m = STATUS.exec(title || '');
  if (!m || title.endsWith('…')) {
    return null;
  }
  const clear = /^(?:resolved|recovered|:white_check_mark:|✅)$/iu.test(m[1] || m[2]);
  const full = m[3].trim().replace(/\s+/g, ' ');
  const name = full.replace(/^\\?\[[^\]]+\] .+? [-–—] /u, '');
  return name.length >= 12 ? { name, full, clear } : null;
}

// Only incident links, never the status homepage, log query, request id, or a URL in a sample.
function incidentLink(url) {
  if (!URL.canParse(url)) {
    return null;
  }
  const u = new URL(url);
  const id = /^\/incidents\/([\w-]{5,})\/?$/.exec(u.pathname)?.[1];
  return id && /\d/.test(id) && u.protocol === 'https:' ? `${u.host}/${id}` : null;
}

/** Read labelled ids and links before the skeleton strips them. Ignore example code blocks. */
function identifiers(body) {
  const ids = new Set();
  const links = new Set();
  function visit(node) {
    if (node.type === 'link') {
      const id = incidentLink(node.url);
      if (id) {
        links.add(id);
      }
    }
    if (node.type === 'text' || node.type === 'inlineCode') {
      return node.value;
    }
    return (node.children || []).map(visit).join('').concat(node.type === 'paragraph' ? '\n' : '');
  }
  const plain = visit(readMarkdown(body));
  for (const m of plain.matchAll(/\b(?:OC)?INC\d{5,}\b/gi)) {
    ids.add(m[0].toUpperCase());
  }
  for (const m of plain.matchAll(/(?:^|\n)\s*(incident|alert)[ _-]?id\s*[:=#]\s*([\w-]{4,})\s*(?=\n|$)/gi)) {
    if (/\d/.test(m[2]) && !/^(?:OC)?INC\d{5,}$/i.test(m[2])) {
      ids.add(`${m[1].toLowerCase()}:${m[2]}`);
    }
  }
  return ids.size ? ids : links;
}

/** A bot root's lookup key. Store a digest, not a second copy of an incident id or URL. */
export async function alertKey(title, body) {
  if (/\b(?:OC)?INC\d|(?:incident|alert)[ _-]?id|\/incidents\//i.test(body)) {
    const ids = identifiers(body);
    if (ids.size > 1) {
      return null;
    }
    if (ids.size) {
      return `incident:${await sha256([...ids][0])}`;
    }
  }
  const rule = monitor(title);
  return rule ? `monitor:${await sha256(rule.name)}` : null;
}

/**
 * null: not an identified alert, use ordinary re-threading. Otherwise the key decides, including
 * no match: a new incident must not join a similar old one via the skeleton, vectors or Clef.
 * A mixed channel qualifies only where the owning team declared it a signal source.
 */
export async function alertMatch(env, thread, windowMs) {
  const {
    source, tenant, channel_id: channel, kind, root_at: at,
  } = thread;
  if (!thread.alert_key) {
    return null;
  }
  if (kind === 'channel' && !(env.SIGNALS && await env.SIGNALS.prepare(`SELECT 1 FROM sources
    WHERE scope = ? AND channel = ? AND kind = 'channel' AND enabled = 1`)
    .bind(`team:${thread.team}`, `${source}:${tenant}:${channel}`).first())) {
    return null;
  }
  const incident = thread.alert_key.startsWith('incident:');
  const rule = !incident && monitor(thread.alert_title);
  const closing = rule && rule.clear && !thread.alert_edited;
  // Keep the ordinary alert window for repeats. Only look back six hours for a recovery
  // or in a mixed channel, where an old unanswered alert must not absorb a new assignment.
  const span = incident || (kind === 'alert' && !closing) ? windowMs : RECOVERY_MS;
  const { results } = await env.DB.prepare(`SELECT t.thread, m.title, m.author_key, m.edited, m.at
    FROM messages m JOIN threads t ON t.thread = m.thread AND t.root_id = m.id
    WHERE m.source = ? AND m.tenant = ? AND m.channel_id = ? AND m.alert_key = ?
      AND m.at >= ? AND m.at < ? AND m.deleted = 0 AND m.author_kind = 'bot'
      AND t.kind = ? AND t.team = ? AND t.org = ? AND t.logical_via IS NOT 'split'
    ORDER BY m.at ${incident ? 'ASC' : 'DESC'} LIMIT ${incident ? 1 : 32}`)
    .bind(
      source,
      tenant,
      channel,
      thread.alert_key,
      new Date(Date.parse(at) - span).toISOString(),
      at,
      kind,
      thread.team,
      thread.org,
    ).all();
  if (incident) {
    return { via: 'incident', thread: results[0]?.thread };
  }
  const separate = { via: 'monitor', thread: null };
  if (!rule || !thread.alert_author) {
    return separate;
  }
  // Only one possible mirror *within the minute*. Older posts do not make it ambiguous.
  // A bot may already have edited its original firing in place to say RESOLVED on replay.
  if (!closing) {
    const since = new Date(Date.parse(at) - MIRROR_MS).toISOString();
    const recent = results.filter((r) => r.at >= since);
    const copy = recent.length === 1 && recent[0];
    const other = copy && monitor(copy.title);
    if (other && copy.author_key && copy.author_key !== thread.alert_author
      && (other.full === rule.name) !== (rule.full === rule.name)
      && (!other.clear || copy.edited)) {
      return { via: 'monitor', thread: copy.thread };
    }
  }
  // The latest post with this bot and full title decides. Never skip over a recovery (even
  // an edit of the firing) to find an older firing for a new occurrence of the same rule.
  const last = results.find((r) => r.author_key === thread.alert_author
    && monitor(r.title)?.full === rule.full);
  return last && (!monitor(last.title).clear || (closing && last.edited))
    ? { via: 'monitor', thread: last.thread } : separate;
}
