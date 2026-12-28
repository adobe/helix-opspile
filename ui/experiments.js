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

/*
 * COGS' Experiments (/inbox/cogs/experiments, src/address.js `experimentsHref`), for the admin
 * team, over GET /api/admin/cogs/experiments (src/cogs/experiments.js; docs/ARCHITECTURE.md, "The
 * Experiments page"). Every experiment over its own window, not the COGS dashboard's period:
 *
 * - the list: a timeline of every experiment (its window, the days before it that it is set
 *   against, a pinned one's threads kept in their arm after it, its amendments, and the events
 *   that changed every arm at once, with today), the running ones' scorecards (the primary
 *   metric's change against the baseline with its interval, the guardrails), which ran at once
 *   and whether that mattered (a matrix of the pairs), the ended ones with what came of them,
 *   and the events;
 * - an experiment: its plan as registered and amended, where the code does otherwise, every
 *   metric it names, the primary metric day by day, each experiment it crossed (the 2×2), the
 *   days before it, and the arms' tables as the window's totals have them;
 * - the metrics: the catalog the plans name, each a ratio of facts the code counts;
 * - the impact: how opspile gets cases moving (GET /api/admin/cogs/impact, src/impact.js), five
 *   questions answered for the cases worked with opspile against those without, then for each
 *   experiment's arm and each agent tool, over a period of its own (`days`).
 *
 * The plans, the metrics and the events are the register's (src/experimentplans.js): written here,
 * a new version on every save. The customers and teams picked on COGS come along (`org`, `team`).
 */
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[c]));
const DAY_MS = 86400000;

const state = {
  me: null,
  view: 'list',
  id: null,
  q: { org: [], team: [], days: null },
  data: null,
  error: '',
  edit: null,
  saving: false,
  formError: '',
  confirm: null,
};

// ---- formatting ---------------------------------------------------------------------------

/** Dollars, with as many digits as a small amount needs. */
function usd(v) {
  if (v === null || v === undefined || !Number.isFinite(v)) return '–';
  if (v === 0) return '$0';
  const a = Math.abs(v);
  if (a >= 1000) return `$${Math.round(v).toLocaleString('en-US')}`;
  if (a >= 1) return `$${v.toFixed(2)}`;
  if (a >= 0.01) return `$${v.toFixed(3)}`;
  return `$${v.toPrecision(2)}`;
}
const num = (v) => {
  if (!Number.isFinite(v)) return '–';
  const a = Math.abs(v);
  if (a >= 1e9) return `${(v / 1e9).toFixed(a >= 1e10 ? 0 : 1)}B`;
  if (a >= 1e6) return `${(v / 1e6).toFixed(a >= 1e7 ? 0 : 1)}M`;
  if (a >= 1e4) return `${(v / 1e3).toFixed(0)}k`;
  if (a >= 1000) return `${(v / 1e3).toFixed(1)}k`;
  return a >= 10 || Number.isInteger(v) ? String(Math.round(v)) : v.toFixed(1);
};
/** A quantity in its unit, tokens counted. */
const quantity = (q, unit) => `${num(q)} ${unit}`;
/** A metric's value in its format (src/experimentmetrics.js FORMATS). */
function valueOf(v, format) {
  if (v === null || v === undefined || !Number.isFinite(v)) return '–';
  if (format === 'usd') return usd(v);
  if (format === 'pct') return `${(v * 100).toFixed(v >= 0.1 ? 0 : 1)}%`;
  return v >= 10 ? v.toFixed(1) : v.toFixed(2);
}
/** A day, as the page writes it: 12-09; with the year when not this one's. */
function md(t) {
  if (!t) return '–';
  const s = new Date(Date.parse(t)).toISOString();
  return s.slice(0, 4) === new Date().toISOString().slice(0, 4) ? s.slice(5, 10) : s.slice(0, 10);
}
/** A window's last day: the day before `until` (exclusive). */
const lastDay = (until) => new Date(Date.parse(until) - 1).toISOString();
/** A customer's or team's name, as the answer has them. */
const orgName = (slug) => state.data?.names?.orgs?.[slug] || slug;
const teamName = (slug) => state.data?.names?.teams?.[slug] || slug;
const unitWords = { thread: ['thread', 'threads'], org: ['customer', 'customers'], channel: ['channel', 'channels'] };

/** A change against the default arm: "+12%", "−8%". */
function pctChange(v) {
  if (v === null || v === undefined || !Number.isFinite(v)) return '–';
  const pct = Math.round(v * 100);
  return pct > 0 ? `+${pct}%` : `${pct < 0 ? '−' : '±'}${Math.abs(pct)}%`;
}

/**
 * An experiment's arms side by side, as the window's totals have them (src/cogs/report.js
 * `experimentsOf`): for one judged by drafts or replies, `draftArms`; for the cache experiment,
 * what the agents' model read and cost in each. The prompt does not depend on the cache policy, so
 * its cost per million tokens compares the arms however the threads fell.
 */
function armsTables(x) {
  const base = x.arms.find((a) => a.id === x.default);
  const vs = (a) => (a === base ? '<span class="sub">baseline</span>' : `<span class="${a.vs < 0 ? 'better' : 'worse'}">${pctChange(a.vs)}</span>`);
  if (x.measure === 'drafts' || x.measure === 'replies') return draftArms(x, vs);
  const writes = (a) => (a.metrics.cache_write_tokens?.quantity || 0)
    + (a.metrics.cache_write_1h_tokens?.quantity || 0);
  const writesUsd = (a) => (a.metrics.cache_write_tokens?.usd || 0)
    + (a.metrics.cache_write_1h_tokens?.usd || 0);
  const rows = x.arms.map((a) => {
    const pct = a.hitRate === null ? '–' : `${Math.round(a.hitRate * 100)}%`;
    return `<tr><td>${esc(a.label)}</td>
      <td class="n">${quantity(a.prompt, 'tokens')}</td><td class="n">${pct}</td>
      <td class="n">${quantity(writes(a), 'tokens')}<div class="sub">${usd(writesUsd(a))}</div></td>
      <td class="n">${quantity(a.output, 'tokens')}</td>
      <td class="n">${usd(a.usd)}</td><td class="n">${usd(a.perMPrompt)}</td><td class="n">${vs(a)}</td></tr>`;
  }).join('');
  return `<div class="scroll"><table>
      <thead><tr><th>Arm</th><th class="n" title="What the model read: input, cache reads and cache writes. The cache policy does not change it">Prompt</th><th class="n" title="The share of the prompt read from the cache">From cache</th><th class="n" title="Prompt tokens written to the cache, and what that cost">Cache writes</th><th class="n">Output</th><th class="n" title="What the agents' model cost in this arm, in what is selected">Bedrock</th><th class="n" title="What the prompt cost per million prompt tokens: input, cache reads and writes">Per M prompt</th><th class="n" title="Per M prompt against the baseline">Change</th></tr></thead>
      <tbody>${rows}</tbody></table></div>`;
}

/** The kinds of turns an arm let pass (`turns.kinds`, src/cogs/report.js), as people say them. */
const TURN_KINDS = [['assigned', 'assignments'], ['messages', 'new messages'], ['idle', 'wrap-ups'],
  ['wakeup', 'wake-ups'], ['watch', 'watches'], ['related', 'link notes']];

/**
 * The turns of an arm of an experiment that counts them (the quiet one's): those it took, in a
 * quiet channel too, those it let pass (by kind), and what the model cost after those taken in a
 * quiet channel, of what it cost after all of them. Three cells, dashes for an arm without any.
 */
function turnCells(a, pct) {
  const t = a.turns;
  if (!t) return '<td class="n">–</td><td class="n">–</td><td class="n">–</td>';
  // The two kinds it let pass most under the count, all of them in its tooltip.
  const kinds = TURN_KINDS.filter(([k]) => t.kinds?.[k]?.passed)
    .sort(([p], [q]) => t.kinds[q].passed - t.kinds[p].passed)
    .map(([k, name]) => `${num(t.kinds[k].passed)} ${name}`);
  const most = kinds.length > 2 ? `${kinds.slice(0, 2).join(', ')}, …` : kinds.join(', ');
  return `<td class="n">${num(t.turns)}<div class="sub">${num(t.quiet)} in quiet channels</div></td>
      <td class="n"${kinds.length ? ` title="${esc(kinds.join(', '))}"` : ''}>${num(t.passed)}${most ? `<div class="sub">${esc(most)}</div>` : ''}</td>
      <td class="n">${usd(t.quietUsd)}<div class="sub">${pct(t.usd ? t.quietUsd / t.usd : null)} of ${usd(t.usd)}</div></td>`;
}

/**
 * An experiment judged by the cost per accepted draft, or per reply (an accepted draft or an
 * agent's own post): per arm, what became of the drafts its threads' agents started, the models it
 * ran (more than one: the arm's fell back), the share of its agents' tool calls that failed, what
 * they cost, and per accepted draft or reply, with the interval a count of so many leaves. One
 * that counts its turns (the quiet one) has them too. Then what the arms' agents did
 * (`actionArms`).
 */
function draftArms(x, vs) {
  const replies = x.measure === 'replies';
  const per = replies
    ? { name: 'Per reply', title: 'Bedrock per reply (an accepted draft or an agent\'s post), and the 95% interval of so few replies', of: (a) => a.perReply }
    : { name: 'Per accepted draft', title: 'Bedrock per accepted draft, and the 95% interval of so few accepted drafts', of: (a) => a.perAccepted };
  const pct = (v) => (v === null || v === undefined ? '–' : `${Math.round(v * 100)}%`);
  const errors = (a) => (a.toolCalls
    ? `${(a.toolErrorRate * 100).toFixed(1)}%<div class="sub">${num(a.toolErrors)} of ${num(a.toolCalls)}</div>` : '–');
  const turns = x.arms.some((a) => 'turns' in a);
  const rows = x.arms.map((a) => {
    const r = a.drafts;
    const models = Object.entries(a.models || {}).sort((p, q) => q[1] - p[1]);
    // An arm of the model experiment that ran another model fell back; any other ran the models
    // its threads were pinned to.
    const all = models.map(([m, v]) => `${esc(m)} ${usd(v)}`).join(', ');
    let ran = `<div class="sub">${esc(models[0]?.[0] || '')}</div>`;
    if (a.requestedModel && models.length && !models.some(([id]) => id === a.requestedModel)) {
      ran = `<div class="sub worse">Fallback only: ${all}</div>`;
    } else if (models.length > 1) ran = `<div class="sub${x.models ? ' worse' : ''}">${all}</div>`;
    const margin = a.margin === null ? '' : `<div class="sub">± ${Math.round(a.margin * 100)}%</div>`;
    return `<tr><td>${esc(a.label)}${ran}</td>
      <td class="n">${num(r.started)}</td>
      <td class="n">${num(a.accepted)}<div class="sub">${num(r.sent)} as they were, ${num(r.edited)} edited</div></td>
      <td class="n">${num(r.discarded)}<div class="sub">${num(r.withdrawn)} withdrawn</div></td>
      <td class="n">${pct(a.acceptance)}</td><td class="n">${num(r.posts)}</td>
      ${turns ? turnCells(a, pct) : ''}
      <td class="n">${errors(a)}</td>
      <td class="n">${usd(a.usd)}</td><td class="n">${usd(per.of(a))}${margin}</td><td class="n">${vs(a)}</td></tr>`;
  }).join('');
  const turnHeads = turns ? '<th class="n" title="Turns the agents took, and of those, in a channel nobody who uses the inbox posted in for a week">Turns</th><th class="n" title="Turns the agents let pass in such a channel">Let pass</th><th class="n" title="What the model cost after the turns taken in such a channel, of what it cost after all of them (pi\'s catalog prices): in the baseline, about what the other arm saves">In quiet channels</th>' : '';
  return `<div class="scroll"><table>
    <thead><tr><th>Arm</th><th class="n" title="Drafts the agents of the arm's threads started">Drafts</th><th class="n" title="Of those, the drafts a person sent, as they were or edited, whenever they did">Accepted</th><th class="n" title="Drafts a person discarded, and drafts the agent withdrew itself">Discarded</th><th class="n" title="Accepted of the drafts decided: sent, discarded or withdrawn">Acceptance</th><th class="n" title="Replies the agents posted themselves">Agent posts</th>${turnHeads}<th class="n" title="The share of the arm's agents' tool calls that failed: a wrong argument, a refusal, a tool that was not there, a script that threw">Tool errors</th><th class="n" title="What the agents' model cost in this arm, in what is selected">Bedrock</th><th class="n" title="${esc(per.title)}">${per.name}</th><th class="n" title="${per.name} against the baseline">Change</th></tr></thead>
    <tbody>${rows}</tbody></table></div>
    <p class="hint">Differences inside the intervals are not significant.</p>${actionArms(x)}${pastArms(x)}`;
}

/** What a follow-up of the agents' is called, in a cell's line (src/agentactions.js). */
const FOLLOWUPS = {
  ask_teammate: 'asked',
  sidebar_followup: 'sidebar',
  wakeup_after: 'wake-ups',
  wakeup_after_idle: 'idle wake-ups',
  request_membership: 'membership',
};

/**
 * What the agents of each arm did (src/cogs/report.js `experimentActions`), per thread of the arm
 * with a message in the window: knowledge filed, threads resolved, follow-ups, each against the
 * baseline with its interval; and how the arm's threads stood at the latest count, for an
 * experiment that keeps it. An arm that pays less for doing less is not better: the cost per reply
 * is read with these. Nothing where none of it was counted.
 */
function actionArms(x) {
  if (!x.arms.some((a) => a.actions)) return '';
  const stated = x.arms.some((a) => a.actions?.state);
  const perThread = (v) => (Number.isFinite(v) ? v.toFixed(v >= 10 ? 1 : 2) : '–');
  const pct = (v) => (Number.isFinite(v) ? `${Math.round(v * 100)}%` : '–');
  const cell = (a, k, line) => {
    const c = a.actions?.[k];
    if (!c) return '<td class="n">–</td>';
    const against = a.id === x.default ? 'baseline' : pctChange(c.vs);
    const margin = c.margin === null ? '' : `, ± ${Math.round(c.margin * 100)}%`;
    return `<td class="n">${perThread(c.perThread)}<div class="sub">${esc(against)}${margin}</div><div class="sub">${esc(line(c))}</div></td>`;
  };
  const rows = x.arms.map((a) => {
    const st = a.actions?.state;
    const standing = !stated ? '' : `<td class="n">${st ? pct(st.openShare) : '–'}<div class="sub">${st ? `${num(st.open)} of ${num(st.threads)}, ${esc(st.day.slice(5))}` : ''}</div></td>
      <td class="n">${st ? pct(st.waitingShare) : '–'}<div class="sub">${st ? num(st.waiting) : ''}</div></td>`;
    return `<tr><td>${esc(a.label)}</td><td class="n">${num(a.actions?.threads)}</td>
      ${cell(a, 'knowledge', (c) => `${num(c.count)} commits, ${num(c.files)} files`)}
      ${cell(a, 'resolutions', (c) => `${num(c.count)} resolved, ${num(c.takenBack)} taken back, ${num(c.labels)} labeled`)}
      ${cell(a, 'followups', (c) => Object.entries(FOLLOWUPS).map(([k, name]) => `${num(c.by?.[k] || 0)} ${name}`).join(', '))}${standing}</tr>`;
  }).join('');
  const since = x.actionsSince
    ? ` Counted from ${esc(x.actionsSince.slice(0, 10))}, when the agents' actions were first recorded.` : '';
  const heads = stated
    ? '<th class="n" title="Of the arm\'s threads with a message in the window so far, those not resolved (no ✅, no agent\'s resolution, not by Clef), at the latest hourly count of the period">Open</th><th class="n" title="Of them, those waiting on the team, at that count">Waiting on us</th>'
    : '';
  return `<h3>What the agents did, per thread</h3><div class="scroll"><table>
    <thead><tr><th>Arm</th><th class="n" title="The arm's threads with a message in the window, in a channel with an agent: what the counts are per">Threads</th><th class="n" title="Commits to the knowledge bases (kb_write, draw_stack) per thread, against the baseline, with the 95% interval of so few">Knowledge</th><th class="n" title="Threads the agents resolved (resolve_thread) per thread, against the baseline; those taken back, and the labels corrected (label_thread)">Resolutions</th><th class="n" title="Follow-ups per thread: questions to colleagues (ask_teammate), words to whoever asked in the sidebar (sidebar_followup), wake-ups set, membership requests">Follow-ups</th>${heads}</tr></thead>
    <tbody>${rows}</tbody></table></div>
    <p class="hint">Read the cost per reply with these: an arm that does less pays less.${since}</p>`;
}

/** The quiet experiment's strata (`past.strata`, src/cogs/report.js); the others have `all` only. */
const PAST_STRATA = [
  ['all', 'All their channels', 'Every turn and reply of the arm\'s channels'],
  ['quiet', 'While quiet', 'Turns and replies while nobody who uses the inbox had posted in the channel for a week: where the arms differ'],
  ['awake', 'While awake', 'Turns and replies while someone who uses the inbox had posted in the channel in the week before: both arms work them alike'],
];

/** What an experiment's arms are split by (`past.unit`), one and many. */
const PAST_UNITS = {
  thread: ['thread', 'threads'],
  org: ['customer', 'customers'],
  channel: ['channel', 'channels'],
};

/** The tools whose calls stand for what the agents did, in the days before (ACTION_TOOLS). */
const PAST_ACTIONS = [
  ['knowledge', 'Knowledge', 'Calls of kb_write and draw_stack that did not fail, a day'],
  ['resolutions', 'Resolutions', 'Calls of resolve_thread that did not fail (an undo too), a day'],
  ['followups', 'Follow-ups', 'Calls of ask_teammate, sidebar_followup, wakeup_after, wakeup_after_idle and request_membership that did not fail, a day'],
];

/** A change with its 95% interval: "−12%" and "−30% to +8%" under it; "–" for none. */
function changeHtml(c, { judged = false } = {}) {
  if (!c) return '–';
  const interval = c.lo === null ? 'no interval' : `${pctChange(c.lo)} to ${pctChange(c.hi)}`;
  // Judged by cost (or failures): green or red where the interval leaves out no change, else plain.
  let cls = '';
  if (judged && c.hi !== null && c.hi < 0) cls = ' class="better"';
  if (judged && c.lo !== null && c.lo > 0) cls = ' class="worse"';
  return `<span${cls}>${pctChange(c.change)}</span><div class="sub">${esc(interval)}</div>`;
}
const changeCell = (c, options) => `<td class="n">${changeHtml(c, options)}</td>`;

/** A customer's name, as the comparison names a unit's (none for an internal channel). */
const customer = (slug) => (slug ? orgName(slug) : 'no customer');
/** A share, as a whole percent. */
const asShare = (v) => (Number.isFinite(v) ? `${Math.round(v * 100)}%` : '–');
/** A share to a tenth of a percent. */
const asRate = (v) => (Number.isFinite(v) ? `${(v * 100).toFixed(1)}%` : '–');
/** A small number a day. */
const perDay = (v) => (Number.isFinite(v) ? v.toFixed(v >= 10 ? 1 : 2) : '–');

/**
 * Why an experiment with a comparison with its past has none (`past.missing`), or why it is not
 * built again (no memory any more), in a hint; '' for neither.
 */
function pastNote(p) {
  if (p.missing === 'memory') return '<p class="hint">Not set against its past: that comparison reads the agents\' transcripts in their memory, which is not set up.</p>';
  if (p.missing) return '<p class="hint">Its comparison with its past is built within the hour.</p>';
  return '';
}

/**
 * An experiment against its past (`x.past`, src/cogs/report.js `pastOf`): per stratum (the quiet
 * experiment's: all of the arms' channels, while quiet, while awake; the others' all their units),
 * each arm's units before and in the window, its cost and turns per unit and day, its share of
 * failed tool calls and its cost per reply (or accepted draft) in the window so far, what they were
 * in the days before and how they changed, with intervals; the other arm's change over the
 * baseline's (the difference in differences), and the same without each arm's largest unit. Then
 * the tool calls that stand for what the agents did, the same way; how much of each arm's cost its
 * largest unit and customer carried; and what the past lacks.
 */
function pastArms(x) {
  const p = x.past;
  if (!p) return '';
  if (p.missing) return pastNote(p);
  const [one, many] = PAST_UNITS[p.unit] || PAST_UNITS.thread;
  const label = (id) => x.arms.find((a) => a.id === id)?.label || id;
  const other = Object.keys(p.strata.all.arms).find((id) => id !== x.default);
  const drafts = p.measure === 'drafts';
  const per = drafts
    ? { name: 'Per accepted draft', of: (s) => s.perAccepted, title: 'The cost per accepted draft: a draft a person sent, by when it was started' }
    : { name: 'Per reply', of: (s) => s.perReply, title: 'The cost per reply: a draft a person sent, or a post of the agent\'s own, by when it was started' };
  // The window's, what it was before, and the change.
  const cell = (now, was, c) => `<td class="n">${now}<div class="sub">was ${esc(was)}</div><div class="sub">${c ? `${pctChange(c.change)}${c.lo === null ? '' : ` (${pctChange(c.lo)} to ${pctChange(c.hi)})`}` : '–'}</div></td>`;
  const strata = PAST_STRATA.filter(([id]) => p.strata[id]);
  const headed = strata.length > 1;
  const leftOut = (s) => Object.entries(s.left || {}).filter(([, l]) => l)
    .map(([arm, l]) => `${label(arm)}: ${customer(l.org)}, ${asShare(l.share)}`).join('; ');
  const didRows = (s, cells) => `<tr class="did"><td>The difference<div class="sub">${esc(label(other))}: its change over the baseline's</div></td>${cells(s.did)}</tr>
      <tr class="did"><td>Without each arm's largest ${esc(one)}<div class="sub">${esc(leftOut(s) || 'none')}</div></td>${cells(s.without)}</tr>`;
  const body = strata.map(([id, name, title]) => {
    const s = p.strata[id];
    const arms = Object.entries(s.arms).map(([arm, a]) => `<tr><td>${esc(label(arm))}</td>
        <td class="n">${num(a.units)}<div class="sub">${num(a.past.units)} before, ${num(a.window.units)} in it</div></td>
        ${cell(usd(a.window.usdPerUnitDay), usd(a.past.usdPerUnitDay), a.change.usd)}
        ${cell(perDay(a.window.turnsPerUnitDay), perDay(a.past.turnsPerUnitDay), a.change.turns)}
        ${cell(asRate(a.window.errorRate), asRate(a.past.errorRate), a.change.errors)}
        ${cell(usd(per.of(a.window)), usd(per.of(a.past)), a.change.per)}</tr>`).join('');
    const head = headed ? `<tr class="stratum"><th colspan="6" title="${esc(title)}">${esc(name)}</th></tr>` : '';
    return `${head}${arms}
      ${didRows(s, (d) => `<td></td>${changeCell(d.usd, { judged: true })}${changeCell(d.turns)}${changeCell(d.errors, { judged: true })}${changeCell(d.per, { judged: true })}`)}`;
  }).join('');
  // What the agents did, from their tool calls, over all their units.
  const all = p.strata.all;
  const actions = Object.entries(all.arms).map(([arm, a]) => `<tr><td>${esc(label(arm))}</td>
      ${PAST_ACTIONS.map(([k]) => cell(perDay(a.window.perDay?.[k]), perDay(a.past.perDay?.[k]), a.change[k])).join('')}</tr>`).join('');
  const actionDid = didRows(all, (d) => PAST_ACTIONS.map(([k]) => changeCell(d[k])).join(''));
  // Who carried each arm's cost in the stratum the verdict reads, before and in the window. Of an
  // experiment by customer, its largest unit is its largest customer.
  const judged = p.strata[p.judged] || all;
  const byOrg = p.unit === 'org';
  const carried = (q) => (q ? `${asShare(q.share)}<div class="sub">${esc(customer(q.org))}</div>` : '–');
  const carriedCells = (s) => `<td class="n">${usd(s.usd)}</td><td class="n">${carried(s.largest)}</td>${byOrg ? '' : `<td class="n">${carried(s.largestOrg)}</td>`}`;
  const carriers = Object.entries(judged.arms).map(([arm, a]) => `<tr><td>${esc(label(arm))}</td>
      ${carriedCells(a.past)}${carriedCells(a.window)}</tr>`).join('');
  const largestHeads = (name, period) => `<th class="n" title="What the arm's agents cost ${period}">${name}</th><th class="n" title="The share of it the arm's largest ${esc(one)} carried, and its customer">Largest ${esc(one)}</th>${byOrg ? '' : '<th class="n" title="The share of it the arm\'s largest customer carried">Largest customer</th>'}`;
  const mmdd = (t) => esc(String(t || '').slice(5, 10));
  const built = p.at ? ` Built ${esc(p.at.slice(0, 16).replace('T', ' '))} UTC.` : '';
  const failed = p.failed ? ` ${num(p.failed)} of ${num(p.teams)} teams' transcripts could not be read: their ${esc(many)} are short.` : '';
  const stale = p.stale ? ' The agents\' memory is not set up any more: this is the last build, not built again.' : '';
  // What the days before do not have: what is counted for the window only.
  const lacks = ['no counts of what the agents did as above (only the tool calls that stand for them)', 'no labels'];
  if (x.arms.some((a) => 'turns' in a)) lacks.unshift('no turns let pass');
  if (x.arms.some((a) => a.actions?.state)) lacks.push('no thread states');
  const listed = `${lacks.slice(0, -1).join(', ')} and ${lacks.at(-1)}`;
  const quiet = headed ? ' Quiet is to the hour, from the messages and app posts of the people who use the inbox now, in both periods alike.' : '';
  return `<h3>Against their own past <span class="sub">the window so far (${mmdd(p.window.from)} – ${mmdd(p.window.until)}), the arms' ${esc(many)} the ${num(p.past.days)} days before</span></h3>
    <div class="scroll"><table class="past">
      <thead><tr><th>Arm</th><th class="n" title="The arm's ${esc(many)} with a turn or a reply, before or in the window, and how many of them in each: a ${esc(one)} with nothing in a period counts there as none">${esc(many[0].toUpperCase() + many.slice(1))}</th><th class="n" title="What the agents' model cost a ${esc(one)} a day in the window so far (pi's catalog prices), what it did before, and the change, with its 95% interval">Cost a ${esc(one)} a day</th><th class="n" title="What the agents were told a ${esc(one)} a day: their turns, from their transcripts">Turns a ${esc(one)} a day</th><th class="n" title="The share of the agents' tool calls that failed, from their transcripts">Tool errors</th><th class="n" title="${esc(per.title)}">${per.name}</th></tr></thead>
      <tbody>${body}</tbody></table></div>
    <p class="hint">Each arm against its own ${esc(many)}' past, then the one's change over the other's: what the arms differed in before the experiment did anything cancels out, and so does what changed for everyone. The intervals count each ${esc(one)} once, both periods together.</p>
    <h3>What their tool calls did <span class="sub">a day, all their ${esc(many)}</span></h3><div class="scroll"><table class="past">
      <thead><tr><th>Arm</th>${PAST_ACTIONS.map(([, name, title]) => `<th class="n" title="${esc(title)}">${name}</th>`).join('')}</tr></thead>
      <tbody>${actions}${actionDid}</tbody></table></div>
    <h3>Who carried the cost${headed ? ' while quiet' : ''} <span class="sub">the largest ${esc(one)}${byOrg ? '' : ' and customer'} of each arm</span></h3><div class="scroll"><table class="past">
      <thead><tr><th>Arm</th>${largestHeads('Before', 'before the window')}${largestHeads('In the window', 'in the window so far')}</tr></thead>
      <tbody>${carriers}</tbody></table></div>
    <p class="hint">Turns, cost and tool calls are the agents' transcripts' (the agents' memory), not the numbers above, and replies are counted by when the draft was started; the same way in both periods.${quiet} The days before have ${esc(listed)}: those are the window's only.${built}${failed}${stale}</p>`;
}

// ---- the address and the answer -----------------------------------------------------------

const csv = (v) => String(v || '').split(',').map((s) => s.trim()).filter(Boolean);
const filters = () => ({
  org: state.q.org.join(',') || null,
  team: state.q.team.join(',') || null,
  ...(state.view === '_impact' && state.q.days ? { days: state.q.days } : {}),
});
/** This page's address of a view: the list, an experiment (`id`), the metrics. */
const hrefOf = ({ id = null, view = null } = {}) => Address.experimentsHref({ id, view, query: filters() });

/** The view, the experiment and the filters, from the address. */
function fromUrl() {
  const r = Address.readExperiments(location.href) || { view: 'list', id: null, query: new URLSearchParams() };
  state.view = r.view;
  state.id = r.id;
  state.q.org = csv(r.query.get('org'));
  state.q.team = csv(r.query.get('team'));
  state.q.days = /^\d+$/.test(r.query.get('days') || '') ? r.query.get('days') : null;
}

/** Which answer a view reads: the metrics' review, or the experiments. */
const kindOf = (view) => ({ _models: 'models', _metrics: 'metrics', _impact: 'impact' }[view] || 'experiments');

/** The answer for the view on screen (an experiment's every table with `id`). */
async function load() {
  const p = new URLSearchParams();
  if (state.q.org.length) p.set('org', state.q.org.join(','));
  if (state.q.team.length) p.set('team', state.q.team.join(','));
  if (state.view === 'experiment' && state.id) p.set('id', state.id);
  // The metrics' view has its review (src/metricreview.js), the others the experiments.
  const kind = kindOf(state.view);
  $('body').classList.add('busy');
  try {
    // The Impact view's period (src/impact.js PERIODS), from the address.
    if (kind === 'impact' && state.q.days) p.set('days', state.q.days);
    const path = { models: 'experiments/models', metrics: 'experiments/metrics', impact: 'impact' }[kind] || 'experiments';
    const res = await fetch(`/api/admin/cogs/${path}?${p}`, { credentials: 'same-origin' });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
    if (kindOf(state.view) !== kind) return;
    state.data = { ...body, kind };
    state.error = '';
  } catch (e) {
    state.error = `Could not load the experiments: ${e.message}`;
  }
  $('body').classList.remove('busy');
  render();
}

/** Goes to an address of this page. */
function go(url, { push = true } = {}) {
  if (push) history.pushState(null, '', url);
  else history.replaceState(null, '', url);
  Header.remember();
  fromUrl();
  state.edit = null;
  state.formError = '';
  render();
  load();
}

const byId = (id) => state.data?.experiments?.find((x) => x.id === id) || null;
const titleOf = (id) => byId(id)?.title || id;
const armLabel = (x, id) => x.arms.find((a) => a.id === id)?.label || id;
const otherArm = (x) => x.arms.find((a) => a.id !== x.baseline)?.id;
/** The scorecards of an experiment, one for each arm against the baseline: `{ arm, scorecard }`. */
const cardsOf = (x) => [{ arm: otherArm(x), scorecard: x.scorecard || [] }, ...(x.others || [])];
const primaryIn = (scorecard) => scorecard.find((m) => m.role === 'primary');

// ---- the bar: COGS' views and what is picked ----------------------------------------------

function renderBar() {
  $('bar').hidden = false;
  const views = [
    ['costs', 'Costs', `/inbox/cogs${Address.query(filters())}`, false],
    ['list', 'Experiments', hrefOf(), state.view === 'list' || state.view === 'experiment'],
    ['_models', 'Models', hrefOf({ view: '_models' }), state.view === '_models'],
    ['_metrics', 'Metrics', hrefOf({ view: '_metrics' }), state.view === '_metrics'],
    ['_impact', 'Impact', hrefOf({ view: '_impact' }), state.view === '_impact'],
  ];
  $('views').innerHTML = views.map(([id, label, href, on]) => `<a href="${esc(href)}" data-view="${id}"${on ? ' aria-current="page"' : ''}>${label}</a>`).join('');
  const chips = [
    ...state.q.org.map((o) => ({ k: 'org', v: o, label: orgName(o) })),
    ...state.q.team.map((t) => ({ k: 'team', v: t, label: `Team ${teamName(t)}` })),
  ];
  $('chips').innerHTML = chips.map((c) => `<span class="chip">${esc(c.label)}<button type="button" data-drop="${c.k}" data-value="${esc(c.v)}" aria-label="Remove ${esc(c.label)}">×</button></span>`).join('');
}

// ---- small parts ----------------------------------------------------------------------------

const STATUS = {
  running: 'Running', ended: 'Ended', scheduled: 'Scheduled', planned: 'Planned', off: 'Off here',
};
const OUTCOME = {
  ship: 'Shipped', drop: 'Dropped', tie: 'A tie', extend: 'Extended',
};
const VERDICT = {
  better: 'Better', worse: 'Worse', unclear: 'Unclear', none: 'No interval',
};
const GUARD = {
  held: 'Held', breached: 'Breached', unclear: 'Unclear', none: 'No interval',
};
const badge = (text, cls = '') => `<span class="badge${cls ? ` ${cls}` : ''}">${esc(text)}</span>`;
const statusBadge = (x) => badge(x.holding ? 'Ended, arms held' : STATUS[x.status] || x.status, `st-${x.status}`);

/** A change with its interval: "−18%" and "−42% to +16%". */
function changeText(c) {
  if (!c) return '–';
  return `${pctChange(c.change)}${c.lo === null ? '' : ` <span class="sub">${pctChange(c.lo)} to ${pctChange(c.hi)}</span>`}`;
}

/** How far the forest plots reach: ±25%, ±50% or ±100%, the least that holds what is shown. */
function reachOf(changes) {
  const ends = changes.filter(Boolean).flatMap((c) => [c.lo, c.hi, c.change])
    .filter(Number.isFinite).map(Math.abs);
  const most = Math.max(0, ...ends);
  return [0.25, 0.5, 1].find((r) => r >= most) || 1;
}

/**
 * A change and its interval as a forest plot's row: no change in the middle, the interval a bar,
 * the estimate a tick on it; past the reach, the bar ends in an arrow. `tone` colors it.
 */
function forest(c, tone, reach) {
  const x = (v) => Math.max(0, Math.min(200, 100 + (v / reach) * 100));
  if (!c) return '<svg class="ci" viewBox="0 0 200 16" preserveAspectRatio="none" aria-hidden="true"><line class="zero" x1="100" x2="100" y1="0" y2="16"/></svg>';
  const lo = c.lo === null ? c.change : c.lo;
  const hi = c.hi === null ? c.change : c.hi;
  return `<svg class="ci ${tone}" viewBox="0 0 200 16" preserveAspectRatio="none" role="img" aria-label="${esc(pctChange(c.change))}"><line class="zero" x1="100" x2="100" y1="0" y2="16"/>${c.lo === null ? '' : `<rect class="band" x="${x(lo)}" y="6" width="${Math.max(0.5, x(hi) - x(lo))}" height="4"/>`}<rect class="est" x="${x(c.change) - 1}" y="2" width="2" height="12"/></svg>`;
}

/** Which tone a scorecard's row has: its verdict's, or its guardrail's. */
const toneOf = (m) => {
  if (m.guard === 'breached' || m.verdict === 'worse') return 'worse';
  if (m.guard === 'held' || m.verdict === 'better') return 'better';
  return 'unclear';
};
/** How a row of the scorecard is judged, in words. */
const judgedBy = (m) => (m.by === 'cuped' ? 'per unit, adjusted for its own past' : 'from the counts');

// ---- the timeline ---------------------------------------------------------------------------

/** What the timeline draws: every experiment, the earliest first. */
const timelineRows = (d) => [...d.experiments].sort((a, b) => String(a.from).localeCompare(String(b.from)));

/**
 * The timeline, in the card's width (`#timeline`): an experiment a row, its name at the left, its
 * window a bar by its status (an ended one's by what came of it), the days before it that it is
 * set against outlined, a pinned one's threads held in their arm after it hatched, its amendments
 * diamonds on it; the events lines across every row, and today's. A row opens its experiment.
 */
function drawTimeline() {
  const box = $('timeline');
  const d = state.data;
  if (!box || !d) return;
  const rows = timelineRows(d);
  const width = Math.max(320, box.clientWidth);
  const label = Math.round(Math.min(300, Math.max(140, width * 0.26)));
  const rowH = 28;
  const top = 22;
  const now = Date.parse(d.now);
  const times = rows.flatMap((x) => [x.pre?.from, x.from, x.until, x.released].filter(Boolean).map(Date.parse));
  const t0 = Math.min(now, ...times) - 2 * DAY_MS;
  const t1 = Math.max(now, ...times) + 3 * DAY_MS;
  const X = (t) => label + ((Date.parse(t) - t0) / (t1 - t0)) * (width - label - 8);
  const height = top + rows.length * rowH + 6;
  const parts = [];
  // A tick a week, on Mondays.
  const first = new Date(t0);
  first.setUTCHours(0, 0, 0, 0);
  first.setUTCDate(first.getUTCDate() + ((8 - first.getUTCDay()) % 7));
  for (let t = first.getTime(); t < t1; t += 7 * DAY_MS) {
    const at = new Date(t).toISOString();
    parts.push(`<line class="grid" x1="${X(at)}" x2="${X(at)}" y1="${top - 4}" y2="${height}"/><text class="tick" x="${X(at)}" y="12">${esc(md(at))}</text>`);
  }
  rows.forEach((x, i) => {
    const y = top + i * rowH;
    const cls = x.status === 'ended' && x.plan?.plan?.outcome ? `o-${x.plan.plan.outcome}` : `s-${x.status}`;
    const g = [];
    g.push(`<rect class="row" x="0" y="${y}" width="${width}" height="${rowH}"/>`);
    if (x.pre) g.push(`<rect class="pre" x="${X(x.pre.from)}" y="${y + 7}" width="${Math.max(1, X(x.pre.until) - X(x.pre.from))}" height="${rowH - 14}"><title>The ${esc(String(Math.round((Date.parse(x.pre.until) - Date.parse(x.pre.from)) / DAY_MS)))} days it is set against</title></rect>`);
    g.push(`<rect class="win ${cls}" x="${X(x.from)}" y="${y + 6}" width="${Math.max(2, X(x.until) - X(x.from))}" height="${rowH - 12}" rx="3"><title>${esc(x.title)}: ${esc(md(x.from))} – ${esc(md(lastDay(x.until)))}</title></rect>`);
    if (x.extension) g.push(`<rect class="ext" x="${X(x.until)}" y="${y + 6}" width="${Math.max(1, X(x.extension) - X(x.until))}" height="${rowH - 12}" rx="3"><title>Extended to ${esc(md(lastDay(x.extension)))} in its plan, waiting for the code</title></rect>`);
    if (x.pinned && x.released && x.released > x.until) g.push(`<rect class="held" x="${X(x.until)}" y="${y + 6}" width="${Math.max(1, X(x.released) - X(x.until))}" height="${rowH - 12}"><title>Its threads kept their arm until ${esc(md(x.released))}</title></rect>`);
    for (const a of x.plan?.amendments || []) {
      const cx = X(a.at);
      g.push(`<path class="amend" d="M${cx} ${y + 3} l4 4 l-4 4 l-4 -4 z"><title>Amended ${esc(md(a.at))}: ${esc(a.why)}</title></path>`);
    }
    if (x.plan?.deviations?.some((v) => !(x.extension && v.field === 'until'))) g.push(`<circle class="dev" cx="${label - 8}" cy="${y + rowH / 2}" r="3"><title>The code does otherwise than its plan</title></circle>`);
    g.push(`<text class="name" x="6" y="${y + rowH / 2 + 4}">${esc(fit(x.title, label - 20))}</text>`);
    parts.push(`<g class="exp" data-go="${esc(x.id)}" tabindex="0" role="link" aria-label="${esc(x.title)}">${g.join('')}</g>`);
  });
  for (const e of d.events) {
    if (Date.parse(e.at) >= t0 && Date.parse(e.at) <= t1) {
      parts.push(`<g class="event"><line x1="${X(e.at)}" x2="${X(e.at)}" y1="${top - 6}" y2="${height}"/><path d="M${X(e.at) - 4} ${top - 8} h8 l-4 5 z"/><title>${esc(md(e.at))}: ${esc(e.title)}${e.note ? ` (${esc(e.note)})` : ''}</title></g>`);
    }
  }
  parts.push(`<g class="today"><line x1="${X(d.now)}" x2="${X(d.now)}" y1="${top - 6}" y2="${height}"/><title>Now</title></g>`);
  box.innerHTML = `<svg width="${width}" height="${height}" role="group" aria-label="The experiments on a timeline">${parts.join('')}</svg>`;
}

/** `text` cut to about `w` pixels, with an ellipsis. */
function fit(text, w) {
  const most = Math.max(4, Math.floor(w / 7));
  return text.length > most ? `${text.slice(0, most - 1)}…` : text;
}

// ---- the list -------------------------------------------------------------------------------

/** What an experiment's registration says, as badges: pre-registered or late, amended, deviating. */
function registration(x) {
  const p = x.plan;
  if (!p) return badge('Not registered', 'warn');
  const out = [p.late ? badge('Registered late', 'warn') : badge('Pre-registered', 'good')];
  if (x.fallbacks) out.push(badge(x.fallbacks.some((f) => f.how === 'all') ? 'Fallback only' : 'Some fallback', 'warn'));
  if (p.amendments.length) out.push(badge(`${p.amendments.length} amendment${p.amendments.length > 1 ? 's' : ''}`));
  // An extension the plan registered and the code does not have yet is not a deviation of its own.
  const differs = p.deviations.filter((v) => !(x.extension && v.field === 'until'));
  if (x.extension) out.push(badge(`Extension to ${md(lastDay(x.extension))} pending`, 'warn'));
  if (differs.length) out.push(badge(`Code differs: ${differs.map((v) => v.field).join(', ')}`, 'bad'));
  const primary = x.scorecard?.find((m) => m.role === 'primary');
  if (!x.extension && x.status === 'running' && primary?.power && !primary.power.enough) {
    out.push(badge(primary.power.reachable ? `Underpowered: needs until ${md(lastDay(primary.power.until))}` : 'Underpowered: no extension reaches it', 'warn'));
  }
  return out.join(' ');
}

/** The day of the window it is: "day 3 of 14". */
function dayOfWindow(x, now) {
  const days = Math.round((Date.parse(x.until) - Date.parse(x.from)) / DAY_MS);
  const n = Math.min(days, Math.max(0, Math.floor((Date.parse(now) - Date.parse(x.from)) / DAY_MS) + 1));
  return `day ${n} of ${days}`;
}

/**
 * An experiment's rows in a list of scorecards, one for each arm against the baseline: its primary
 * metric, and its guardrails' chips. Of several arms, each says which it is.
 */
function scoreRows(x, reach, now) {
  const when = x.status === 'running' ? dayOfWindow(x, now) : `${md(x.from)} – ${md(lastDay(x.until))}`;
  const [, many] = unitWords[x.unit] || unitWords.thread;
  const chip = (m) => `<span class="chip-g g-${m.guard}" title="${esc(`${m.label}: ${GUARD[m.guard]}, may get ${Math.round((m.margin || 0) * 100)}% worse; ${judgedBy(m)}`)}">${esc(m.label)} ${esc(GUARD[m.guard])}</span>`;
  const cards = cardsOf(x);
  return cards.map(({ arm, scorecard }, i) => {
    const primary = primaryIn(scorecard);
    const guards = scorecard.filter((m) => m.role === 'guardrail');
    const which = cards.length > 1 ? `<div class="sub">${esc(armLabel(x, arm))}</div>` : '';
    const name = i ? which : `<a href="${esc(hrefOf({ id: x.id }))}">${esc(x.title)}</a>${which}<div class="sub">${esc(when)}, by ${esc(many)}</div><div class="badges">${registration(x)}</div>`;
    return `<tr class="pick" data-go="${esc(x.id)}">
    <td>${name}</td>
    <td>${primary ? `${esc(primary.label)}<div class="sub">${esc(judgedBy(primary))}</div>` : '–'}</td>
    <td class="plot">${primary ? forest(primary.judged, toneOf(primary), reach) : ''}</td>
    <td class="n">${primary ? changeText(primary.judged) : '–'}<div class="sub">${primary ? esc(VERDICT[primary.verdict] || '') : ''}</div></td>
    <td>${guards.map(chip).join(' ') || '<span class="sub">none</span>'}</td></tr>`;
  }).join('');
}

function runningCard(d) {
  const running = d.experiments.filter((x) => x.status === 'running');
  const coming = d.experiments.filter((x) => x.status === 'scheduled' || x.status === 'planned');
  const reach = reachOf(running.flatMap(cardsOf).map((c) => primaryIn(c.scorecard)?.judged));
  const rows = running.map((x) => scoreRows(x, reach, d.now)).join('');
  const next = coming.map((x) => `<li><a href="${esc(hrefOf({ id: x.id }))}">${esc(x.title)}</a> <span class="sub">${esc(md(x.from))} – ${esc(md(lastDay(x.until)))}</span> ${statusBadge(x)} ${registration(x)}</li>`).join('');
  return `<div class="card"><h2 class="split"><span>Running <span class="sub">the primary metric, each other arm against the baseline, 95%</span></span><span><a href="${esc(hrefOf({ view: '_models' }))}" data-view="_models">Compare models</a> · <button type="button" class="link" data-edit="new">Register an experiment</button></span></h2>
    ${rows ? `<div class="scroll"><table class="score">
      <thead><tr><th>Experiment</th><th>Primary metric</th><th class="plot"><span class="axis"><span>−${Math.round(reach * 100)}%</span><span>0</span><span>+${Math.round(reach * 100)}%</span></span></th><th class="n">Change</th><th>Guardrails</th></tr></thead>
      <tbody>${rows}</tbody></table></div>` : '<p class="empty">None running.</p>'}
    ${next ? `<h3>Coming</h3><ul class="plain">${next}</ul>` : ''}
    <p class="hint">Green or red only where the interval leaves out no change; a metric not in the plan when the window opened is exploratory and judged by nothing. Where the units' own numbers are there, the change is per unit and adjusted for each unit's own past (CUPED); else it is the window's totals, as uncertain as their counts.</p></div>`;
}

/** The pairs that ran at once, and whether that mattered: a matrix of the experiments in one. */
function overlapsCard(d) {
  const pairs = d.overlaps.filter((o) => o.crossed);
  const ids = [...new Set(pairs.flatMap((o) => [o.a, o.b]))]
    .sort((a, b) => String(byId(a)?.from).localeCompare(String(byId(b)?.from)));
  if (!ids.length) return '';
  const pairOf = (r, c) => d.overlaps.find((o) => (o.a === r && o.b === c) || (o.a === c && o.b === r));
  const cell = (r, c) => {
    if (r === c) return '<td class="self"></td>';
    const o = pairOf(r, c);
    if (!o) return '<td class="none">–</td>';
    const days = `${num(o.days)}d`;
    if (!o.crossed) return `<td class="none" title="${esc(o.why === 'pinned' ? 'A pinned experiment: not crossed' : 'Not crossed')}">${days}</td>`;
    // Row r's arm against column c's effect on c's primary metric.
    const it = o.a === r ? o.onB : o.onA;
    const split = o.balance?.p !== null && o.balance?.p < 0.001;
    let what = '<span class="sub">–</span>';
    if (it) what = it.flagged ? '<span class="worse">interacts</span>' : '<span class="sub">no interaction</span>';
    const title = `${titleOf(r)}'s arm against ${titleOf(c)}'s effect: ${it ? `${pctChange(it.change)} (${pctChange(it.lo)} to ${pctChange(it.hi)})` : 'not by cell'}; the split's χ² p = ${o.balance?.p === null ? '–' : o.balance.p.toPrecision(2)} over ${num(o.balance?.n)} units`;
    return `<td class="pick${it?.flagged || split ? ' flag' : ''}" data-go="${esc(c)}" data-cross="${esc(r)}" title="${esc(title)}">${days}${split ? ' <span class="worse">split</span>' : ''}<div>${what}</div></td>`;
  };
  const head = ids.map((c) => `<th class="n" title="${esc(titleOf(c))}">${esc(c)}</th>`).join('');
  const body = ids.map((r) => `<tr><th title="${esc(titleOf(r))}">${esc(r)}</th>${ids.map((c) => cell(r, c)).join('')}</tr>`).join('');
  const tests = pairs.length * 2;
  return `<div class="card"><h2>Ran at once <span class="sub">does the row's arm change the column's effect on its primary metric?</span></h2>
    <div class="scroll"><table class="matrix"><thead><tr><th></th>${head}</tr></thead><tbody>${body}</tbody></table></div>
    <p class="hint">The days they shared; a dash where the column's metric is not counted by cell (what the agents did, how threads stood) or the pair is pinned; <span class="worse">split</span> where their arms are not crossed as chance would cross them (χ², p under 0.001); <span class="worse">interacts</span> where the column's effect differs between the row's arms beyond the interval, corrected for the ${num(tests)} tests (each at ${esc(((d.level || 0.95) * 100).toFixed(2))}%). Interactions are rare: most pairs say none.</p></div>`;
}

function endedCard(d) {
  const ended = d.experiments.filter((x) => x.status === 'ended' || x.status === 'off')
    .sort((a, b) => String(b.until).localeCompare(String(a.until)));
  if (!ended.length) return '';
  const rows = ended.map((x) => {
    const primary = primaryIn(x.scorecard);
    const changes = cardsOf(x).map((c) => {
      const change = changeText(primaryIn(c.scorecard)?.judged);
      return x.others ? `<div>${esc(armLabel(x, c.arm))}: ${change}</div>` : change;
    }).join('');
    const outcome = x.plan?.plan?.outcome;
    return `<tr class="pick" data-go="${esc(x.id)}"><td><a href="${esc(hrefOf({ id: x.id }))}">${esc(x.title)}</a><div class="sub">${esc(md(x.from))} – ${esc(md(lastDay(x.until)))}</div></td>
      <td>${outcome ? badge(OUTCOME[outcome], `o-${outcome}`) : statusBadge(x)}${outcome || x.status === 'off' ? '' : ` ${badge('No decision recorded', 'warn')}`}</td>
      <td>${primary ? `${esc(primary.label)}<div class="sub">${esc(judgedBy(primary))}</div>` : '–'}</td>
      <td class="n">${primary ? changes : '–'}</td>
      <td class="wrap">${esc(x.plan?.plan?.conclusion || '')}</td></tr>`;
  }).join('');
  return `<div class="card"><h2>Ended</h2><div class="scroll"><table class="score">
    <thead><tr><th>Experiment</th><th>Outcome</th><th>Primary metric</th><th class="n">Change</th><th>What came of it</th></tr></thead><tbody>${rows}</tbody></table></div></div>`;
}

function eventsCard(d) {
  const rows = [...d.events].reverse().map((e) => `<tr><td class="when">${esc(md(e.at))}</td><td>${esc(e.title)}${e.note ? `<div class="sub">${esc(e.note)}</div>` : ''}</td><td class="sub">${esc(e.by || 'the register')}</td>
    <td class="n">${e.id ? `${state.confirm === `event:${e.id}` ? `<button type="button" class="danger" data-delete-event="${e.id}">Remove for good</button>` : `<button type="button" class="link" data-ask="event:${e.id}">Remove</button>`}` : ''}</td></tr>`).join('');
  return `<div class="card"><h2>Events <span class="sub">what changed for every arm at once: a figure across one is read as such</span></h2>
    ${rows ? `<div class="scroll"><table><tbody>${rows}</tbody></table></div>` : '<p class="empty">None.</p>'}
    <form class="form" id="eventForm"><label class="fld"><span>When (UTC)</span><input type="datetime-local" name="at" required></label>
      <label class="fld grow"><span>What changed</span><input name="title" required maxlength="120"></label>
      <label class="fld grow"><span>Note</span><input name="note" maxlength="1000"></label>
      <button class="primary"${state.saving ? ' disabled' : ''}>Add</button></form></div>`;
}

function listView(d) {
  return `${state.edit?.kind === 'plan' ? planForm(null) : ''}
    <div class="card"><h2>Timeline <span class="sub">each window, the days before it that it is set against outlined, the events that changed every arm dashed</span></h2><div class="timeline" id="timeline"></div>
      <p class="hint legend"><span class="key s-running"></span>running <span class="key o-ship"></span>shipped <span class="key o-drop"></span>dropped <span class="key s-ended"></span>ended <span class="key s-planned"></span>planned <span class="key held"></span>threads held in their arm <span class="key ext"></span>extension pending <span class="key pre"></span>the days before <span class="key amend"></span>amended</p></div>
    ${runningCard(d)}
    ${overlapsCard(d)}
    ${endedCard(d)}
    ${eventsCard(d)}`;
}

// ---- an experiment --------------------------------------------------------------------------

/** What a plan's field is called, where an amendment changed it. */
const FIELDS = {
  primary: 'the primary metric',
  secondary: 'the secondary metrics',
  guardrails: 'the guardrails',
  mde: 'the smallest effect',
  decision: 'the decision rule',
  hypothesis: 'the hypothesis',
  from: 'the start',
  until: 'the end',
  unit: 'the unit',
  arms: 'the arms',
  baseline: 'the baseline',
};

/** The plan as registered and amended, where the code does otherwise, and what came of it. */
function planCard(x) {
  const p = x.plan;
  const open = Date.parse(state.data.now) >= Date.parse(x.from);
  const closed = Date.parse(state.data.now) >= Date.parse(x.until);
  let action = 'Register its plan';
  if (p) action = open ? 'Amend the plan' : 'Edit the plan';
  if (p && closed) action = p.plan.outcome ? 'Amend what came of it' : 'Record what came of it';
  const button = `<button type="button" class="link" data-edit="plan">${action}</button>`;
  if (!p) {
    return `<div class="card"><h2 class="split"><span>Plan</span>${button}</h2><p class="empty">Not registered: judged by its measure's metric, with nothing named before it ran.</p></div>`;
  }
  const m = (id) => esc(p.plan.metrics?.[id]?.label || id);
  const registered = p.late
    ? `Registered ${esc(md(p.registered))}${p.by ? ` by ${esc(p.by)}` : ''}, after its window opened: what it is judged by was named once it ran.`
    : `Pre-registered ${esc(md(p.registered))}${p.by ? ` by ${esc(p.by)}` : ''}${p.locked ? `, locked at version ${num(p.locked)} when its window opened` : ''}.`;
  const amendments = p.amendments.map((a) => `<li><b>${esc(md(a.at))}</b>${a.by ? ` ${esc(a.by)}` : ''}: ${esc(a.why || '')}${a.changed.length ? ` <span class="sub">changed ${esc(a.changed.map((f) => FIELDS[f] || f).join(', '))}</span>` : ''}</li>`).join('');
  const deviations = p.deviations.map((v) => `<li><b>${esc(FIELDS[v.field] || v.field)}</b>: the plan says ${esc(JSON.stringify(v.plan))}, the code does ${esc(JSON.stringify(v.code))}</li>`).join('');
  const guards = (p.plan.guardrails || []).map((g) => `${m(g.metric)} no more than ${Math.round(g.margin * 100)}% worse`).join('; ');
  return `<div class="card"><h2 class="split"><span>Plan <span class="sub">version ${num(p.version)}</span></span>${button}</h2>
    <dl class="plan">
      <dt>Hypothesis</dt><dd>${esc(p.plan.hypothesis || '–')}</dd>
      <dt>Primary metric</dt><dd>${m(p.plan.primary)}</dd>
      <dt>Secondary</dt><dd>${(p.plan.secondary || []).map(m).join(', ') || '–'}</dd>
      <dt>Guardrails</dt><dd>${guards || '–'}</dd>
      <dt>Smallest effect</dt><dd>${p.plan.mde ? `${Math.round(p.plan.mde * 100)}%` : '–'}</dd>
      <dt>Decision rule</dt><dd>${esc(p.plan.decision || '–')}</dd>
      ${p.plan.outcome ? `<dt>What came of it</dt><dd>${badge(OUTCOME[p.plan.outcome], `o-${p.plan.outcome}`)} ${esc(p.plan.conclusion || '')}</dd>` : ''}
    </dl>
    <p class="hint${p.late ? ' warn' : ''}">${registered}</p>
    ${amendments ? `<h3>Amendments</h3><ul class="plain">${amendments}</ul>` : ''}
    ${deviations ? `<h3>Where the code does otherwise</h3><ul class="plain bad">${deviations}</ul>` : ''}</div>`;
}

/** Every metric the plan names: each arm's value, the change, how it is judged, what it says. */
function scorecardCard(x, other, scorecard) {
  const reach = reachOf(scorecard.map((m) => m.judged));
  const role = { primary: 'Primary', secondary: 'Secondary', guardrail: 'Guardrail' };
  const rows = scorecard.map((m) => {
    if (m.missing) return `<tr><td>${esc(m.id)}</td><td colspan="6" class="sub">Not in the catalog</td></tr>`;
    const val = (id) => valueOf(m.arms.find((a) => a.id === id)?.value, m.format);
    const said = m.role === 'guardrail'
      ? `${esc(GUARD[m.guard])}<div class="sub">at most ${Math.round((m.margin || 0) * 100)}% worse</div>`
      : esc(VERDICT[m.verdict]);
    const past = m.past ? `<tr class="past-row"><td></td><td colspan="6"><span class="sub">Before the window</span> ${changeText(m.past.before)} <span class="sub">· in it, per unit</span> ${changeText(m.past.within)} <span class="sub">· adjusted for each unit's past</span> ${changeText(m.past.adjusted)}${m.past.adjusted?.reduction ? ` <span class="sub">(the variance ${Math.round(m.past.adjusted.reduction * 100)}% less)</span>` : ''} <span class="sub">· counts</span> ${changeText(m.counts)}</td></tr>` : '';
    const final = m.final ? ` ${badge(`Final ${md(m.final)}`, 'warn')}` : '';
    return `<tr><td>${esc(m.label)}<div class="badges">${badge(role[m.role])} ${levelBadge(m)}${m.exploratory ? ` ${badge('Exploratory', 'warn')}` : ''}${final}</div></td>
      <td class="n">${val(x.baseline)}</td><td class="n">${val(other)}</td>
      <td class="plot">${forest(m.judged, m.exploratory ? 'unclear' : toneOf(m), reach)}</td>
      <td class="n">${changeText(m.judged)}<div class="sub">${esc(judgedBy(m))}</div></td>
      <td>${m.exploratory ? '<span class="sub">exploratory</span>' : said}</td></tr>${past}`;
  }).join('');
  return `<div class="card"><h2>Scorecard <span class="sub">${esc(armLabel(x, other))} against ${esc(armLabel(x, x.baseline))}, 95%</span></h2>
    <div class="scroll"><table class="score">
      <thead><tr><th>Metric</th><th class="n">${esc(armLabel(x, x.baseline))}</th><th class="n">${esc(armLabel(x, other))}</th><th class="plot"><span class="axis"><span>−${Math.round(reach * 100)}%</span><span>0</span><span>+${Math.round(reach * 100)}%</span></span></th><th class="n">Change</th><th>Says</th></tr></thead>
      <tbody>${rows}</tbody></table></div>
    <p class="hint">The arms' values are the window's totals. Where the comparison with the past has each unit's numbers, the change is read from those: before the window (the arms should be alike), in it per unit (each unit a cluster), and adjusted for each unit's own past (CUPED), which is what it is judged by; it never widens the interval. Else the change is from the totals, as uncertain as their counts.</p></div>`;
}

/** The primary metric's change as it added up, day by day, with its interval. */
function seriesCard(x) {
  if (!x.series?.length) return '';
  return `<div class="card"><h2>Day by day <span class="sub">the primary metric's change as the window added up</span></h2><div class="series" id="series"></div>
    <p class="hint">An estimate that keeps moving has not settled; one whose interval narrows around a value has. Peeking at it is no reason to stop early: the plan's window is.</p></div>`;
}

function drawSeries() {
  const box = $('series');
  const x = byId(state.id);
  if (!box || !x?.series?.length) return;
  const pts = x.series.filter((p) => Number.isFinite(p.change));
  if (!pts.length) {
    box.innerHTML = '<p class="empty">Not enough yet.</p>';
    return;
  }
  const width = Math.max(320, box.clientWidth);
  const height = 200;
  const left = 44;
  const pad = 18;
  const reach = reachOf(pts.map((p) => ({ lo: p.lo, hi: p.hi, change: p.change })));
  const days = x.series.length;
  const X = (i) => left + (i / Math.max(1, days - 1)) * (width - left - 8);
  const Y = (v) => pad + ((reach - Math.max(-reach, Math.min(reach, v))) / (2 * reach)) * (height - 2 * pad);
  const idx = (p) => x.series.indexOf(p);
  const band = pts.filter((p) => p.lo !== null);
  const area = band.length > 1 ? `<path class="band" d="M${band.map((p) => `${X(idx(p))},${Y(p.hi)}`).join(' L')} L${[...band].reverse().map((p) => `${X(idx(p))},${Y(p.lo)}`).join(' L')} Z"/>` : '';
  const line = `<path class="line" d="M${pts.map((p) => `${X(idx(p))},${Y(p.change)}`).join(' L')}"/>`;
  const ticks = [-reach, 0, reach].map((v) => `<line class="grid" x1="${left}" x2="${width}" y1="${Y(v)}" y2="${Y(v)}"/><text class="tick" x="${left - 6}" y="${Y(v) + 4}">${esc(pctChange(v))}</text>`).join('');
  const every = Math.max(1, Math.ceil(days / 8));
  const xt = x.series.map((p, i) => (i % every ? '' : `<text class="tick x" x="${X(i)}" y="${height - 2}">${esc(md(p.day))}</text>`)).join('');
  box.innerHTML = `<svg width="${width}" height="${height}" role="img" aria-label="The primary metric's change day by day">${ticks}${area}${line}${xt}</svg>`;
}

/** Each experiment it ran at once with: the 2×2, how the split crossed, whether they interact. */
function crossCard(x) {
  const mine = state.data.overlaps.filter((o) => o.a === x.id || o.b === x.id);
  if (!mine.length) return '';
  const parts = mine.map((o) => {
    const y = byId(o.a === x.id ? o.b : o.a);
    const head = `<h3 id="cross-${esc(y.id)}"><a href="${esc(hrefOf({ id: y.id }))}">${esc(y.title)}</a> <span class="sub">${num(o.days)} days together, ${esc(md(o.from))} – ${esc(md(lastDay(o.until)))}</span></h3>`;
    if (!o.crossed) return `${head}<p class="hint">${o.why === 'pinned' ? 'Pinned: its arms are its threads\' pins, not their hash, so it is not crossed here.' : 'Not crossed yet.'}</p>`;
    const [a, b] = o.a === x.id ? [x, y] : [y, x];
    const cells = o.cells || {};
    const bal = o.balance || {};
    const rows = a.arms.map((ra) => `<tr><th>${esc(ra.label)}</th>${b.arms.map((rb) => {
      const c = cells[ra.id]?.[rb.id];
      return `<td class="n">${num(bal.cells?.[ra.id]?.[rb.id])}<div class="sub">${c ? `${usd(c.usd)}, ${num(c.replies)} replies` : ''}</div></td>`;
    }).join('')}</tr>`).join('');
    const said = (it, of, by) => {
      if (!it) return `<li>The effect of “${esc(of.title)}” by the arms of “${esc(by.title)}”: not counted by cell.</li>`;
      const within = Object.entries(it.within).map(([arm, c]) => `with ${esc(armLabel(by, arm))} ${changeText(c)}`).join(', ');
      return `<li class="${it.flagged ? 'bad' : ''}">The effect of “${esc(of.title)}” on its primary metric: ${within}. The difference: ${changeText(it)}${it.flagged ? ', beyond the corrected interval' : ''}.</li>`;
    };
    return `${head}<div class="scroll"><table class="cells"><thead><tr><th></th>${b.arms.map((rb) => `<th class="n">${esc(rb.label)}</th>`).join('')}</tr></thead><tbody>${rows}</tbody></table></div>
      <ul class="plain">
        <li class="${bal.p !== null && bal.p < 0.001 ? 'bad' : ''}">The split: ${num(bal.n)} units, χ² ${bal.chi2 === null ? '–' : bal.chi2.toFixed(2)}, p = ${bal.p === null ? '–' : bal.p.toPrecision(2)}${bal.p !== null && bal.p < 0.001 ? ': not crossed as chance would cross them' : ''}.</li>
        ${said(o.onB, b, a)}${said(o.onA, a, b)}
      </ul>`;
  }).join('');
  return `<div class="card"><h2>Ran at once <span class="sub">each pair's units by cell, and what they cost and replied</span></h2>${parts}
    <p class="hint">Intervals corrected for every pair's two tests (each at ${esc(((state.data.level || 0.95) * 100).toFixed(2))}%).</p></div>`;
}

/** The days before the window it is set against, what else ran or changed in them. */
function preCard(x) {
  if (!x.pre) return '';
  const events = x.pre.events.map((e) => `<li>${esc(md(e.at))}: ${esc(e.title)}</li>`).join('');
  const running = x.pre.running.map((id) => `<a href="${esc(hrefOf({ id }))}">${esc(titleOf(id))}</a>`).join(', ');
  const primary = x.scorecard.find((m) => m.role === 'primary');
  const before = primary?.past?.before;
  const persist = primary?.past?.persist;
  const [one, many] = unitWords[x.unit] || unitWords.thread;
  const alike = before && before.lo !== null && (before.lo > 0 || before.hi < 0)
    ? `<li class="bad">Its arms were not alike before it did anything: ${changeText(before)} on its primary metric. The plain comparison would carry that; the adjusted one takes it out.</li>`
    : `<li>Its arms were alike before it did anything, as far as the interval says: ${changeText(before)}.</li>`;
  const kept = Number.isFinite(persist)
    ? `<li${persist < 0.5 ? ' class="bad"' : ''}>${Math.round(persist * 100)}% of the window's ${esc(many)} were there before${persist < 0.5 ? `: most ${esc(one)}s have no past, so the past says little about them and the difference in differences mostly adds its noise` : ''}.</li>` : '';
  return `<div class="card"><h2>The days before <span class="sub">${esc(md(x.pre.from))} – ${esc(md(lastDay(x.pre.until)))}, which each arm is set against</span></h2>
    <ul class="plain">${before ? alike : '<li>Not set against them yet: its comparison with the past is not built.</li>'}${kept}
      ${events ? `<li>What changed for every arm in them:<ul>${events}</ul></li>` : '<li>Nothing changed for every arm in them.</li>'}
      ${running ? `<li>Running in them too: ${running}.</li>` : ''}</ul></div>`;
}

/** The arms' tables as the window's totals have them, and the difference in differences, folded. */
function totalsCard(x) {
  if (!x.summary?.arms?.length) return '';
  return `<details class="card experiment"><summary>The arms' totals, what the agents did, and the difference in differences</summary>${armsTables({ ...x.summary, default: x.baseline })}</details>`;
}

/** The change a metric finds, the way it is sought: "−18%" for a fall, "+18%" for a rise. */
const findsText = (v, better) => (Number.isFinite(v) ? `${better === 'higher' ? '+' : '−'}${Math.round(v * 100)}%` : '–');

/**
 * Whether the window lets each metric find what the plan means to (src/experimentpower.js), from
 * its noise, never from what it shows: what it finds by the window's end, what the plan means to
 * find (a guardrail its margin), and the window it needs. For the primary metric of a running
 * experiment that has too short a one, **Extend** opens the plan with the end that reaches it and
 * its reason; an extension the plan has and the code does not yet says the line to change.
 */
function powerCard(x, other, scorecard) {
  const rows = scorecard.filter((m) => m.power);
  if (!rows.length && !x.extension) return '';
  const days = (n) => `${num(n)} day${n === 1 ? '' : 's'}`;
  const length = Math.round((Date.parse(x.until) - Date.parse(x.from)) / DAY_MS);
  const ended = x.status !== 'running' && x.status !== 'scheduled';
  const body = rows.map((m) => {
    const p = m.power;
    let needs = `<span class="better">enough</span><div class="sub">${esc(days(p.needs))} of ${esc(days(length))}</div>`;
    if (!p.enough) {
      needs = p.reachable
        ? `${esc(days(p.needs))}<div class="sub">to ${esc(md(lastDay(p.until)))}, ${p.factor.toFixed(1)}× the window</div>`
        : `<span class="worse">more than ${num(Math.min(4 * length, 90))} days</span><div class="sub">${p.factor.toFixed(1)}× the window</div>`;
    }
    const action = m.role === 'primary' && !p.enough && p.reachable && x.status === 'running' && !x.extension && !x.plan?.plan.modelTest
      ? `<button type="button" class="link" data-extend>Extend to ${esc(md(lastDay(p.until)))}</button>` : '';
    return `<tr><td>${esc(m.label)}<div class="badges">${badge({ primary: 'Primary', secondary: 'Secondary', guardrail: 'Guardrail' }[m.role])} ${levelBadge(m)}</div></td>
      <td class="n">${findsText(p.finds, p.seeks)}</td><td class="n">${findsText(p.target, p.seeks)}<div class="sub">${m.role === 'guardrail' ? 'worse, its margin' : 'the plan\'s smallest effect'}</div></td>
      <td class="n">${needs}</td><td>${action}</td></tr>`;
  }).join('');
  const units = rows.some((m) => m.power.units)
    ? `<p class="hint warn">Split by ${esc(unitWords[x.unit][1])}: more days add less than these say, as the ${esc(unitWords[x.unit][1])}' own differences do not shrink. More ${esc(unitWords[x.unit][1])}, or a larger effect, help more.</p>` : '';
  const primary = primaryIn(scorecard);
  const first = other === otherArm(x);
  const tooFar = primary?.power && !primary.power.enough && !primary.power.reachable
    ? '<p class="hint warn">No extension within four times the window (90 days at most) lets its primary metric find what the plan means to: aim for a larger effect, or judge by a metric that finds it (Metrics).</p>' : '';
  const pending = x.extension && first
    ? `<div class="pending"><b>Extension to ${esc(md(lastDay(x.extension)))} registered, waiting for the code.</b> The agents follow the window in <code>src/experiments.js</code>: set this experiment's <code>until: '${esc(x.extension.replace('.000Z', 'Z'))}'</code> there and deploy. Until then it ends ${esc(md(lastDay(x.until)))}.</div>` : '';
  return `<div class="card"><h2>Power <span class="sub">${x.others ? `${esc(armLabel(x, other))}: ` : ''}${ended ? 'what its window let each metric find' : 'whether its window will let each metric find what the plan means to, by its end'}</span></h2>
    ${pending}
    ${rows.length ? `<div class="scroll"><table class="score"><thead><tr><th>Metric</th><th class="n" title="The smallest change it finds by the window's end, at 80% power and 95% both sided, from its noise so far">Finds by the end</th><th class="n">Means to find</th><th class="n" title="The window it needs to find that, at the rate its data come">Needs</th><th></th></tr></thead><tbody>${body}</tbody></table></div>` : ''}
    ${units}${tooFar}
    <p class="hint">From each metric's noise so far, which shrinks with the square root of its days, never from what it shows: an extension decided this way keeps the 95% the interval promises, where running until the interval leaves out no change, looking every day, does not. An extension is an amendment of the plan, with its reason.</p></div>`;
}

function experimentView() {
  const x = byId(state.id);
  if (!x) return `<div class="empty">No experiment ${esc(state.id)}. <a href="${esc(hrefOf())}">All the experiments</a></div>`;
  const [, many] = unitWords[x.unit] || unitWords.thread;
  const arms = x.arms.map((a) => `${esc(a.label)}${a.id === x.baseline ? ' <span class="sub">(baseline)</span>' : ''}`).join(' · ');
  return `<p class="back"><a href="${esc(hrefOf())}">← Experiments</a></p>
    <div class="card"><h2 class="split"><span>${esc(x.title)} ${statusBadge(x)}</span><span class="sub">${esc(md(x.from))} – ${esc(md(lastDay(x.until)))} (UTC), split by ${esc(many)}${x.pinned ? ', pinned' : ''}</span></h2><p>${arms}</p></div>
    ${state.edit?.kind === 'plan' ? planForm(x) : planCard(x)}
    ${(x.fallbacks || []).map((f) => `<p class="hint warn">${f.how === 'all' ? `Only the fallback ran in the arm of ${esc(armLabel(x, f.arm))}. Its results do not compare the two models.` : `Some requests of ${esc(armLabel(x, f.arm))} ran on the fallback. Check the models in the arm totals before interpreting the scorecard.`}</p>`).join('')}
    ${cardsOf(x).map((c) => scorecardCard(x, c.arm, c.scorecard)).join('')}
    ${cardsOf(x).map((c) => powerCard(x, c.arm, c.scorecard)).join('')}
    ${seriesCard(x)}
    ${crossCard(x)}
    ${preCard(x)}
    ${totalsCard(x)}`;
}

// ---- the models -----------------------------------------------------------------------------

const ROLE = { base: ['Base', 'good'], split: ['In the split', ''], retired: ['Retired', ''] };
const modelIn = (d, key) => d.models.find((m) => m.key === key)?.name || key;
const day = (t) => esc(md(t));

/** The models that work now, or the form that changes them. */
function lineupCard(d) {
  if (state.edit?.kind === 'lineup') return lineupForm(d);
  const { models, base, at, by } = d.lineup;
  const share = models.length > 1 ? `1 in ${num(models.length)}` : 'all';
  const phase = d.phases.find((p) => p.lineup === d.lineup.version);
  const rows = models.map((m) => `<tr><td>${esc(m.name)}<div class="sub"><code>${esc(m.model)}</code></div></td>
      <td>${badge(...ROLE[m.model === base ? 'base' : 'split'])}</td><td class="n">${share}</td>
      <td class="n">${num(phase?.arms.find((a) => a.model === m.key)?.threads || 0)}</td></tr>`).join('');
  return `<div class="card"><h2 class="split"><span>Working now <span class="sub">${at ? `since ${day(at)}${by ? `, set by ${esc(by)}` : ''}` : 'as deployed'}</span></span>${d.problem ? '' : '<button type="button" class="link" data-edit-lineup>Change the models</button>'}</h2>
    ${d.problem ? `<p class="hint warn">Agents are off: ${esc(d.problem)}.</p>` : ''}
    <div class="scroll"><table><thead><tr><th>Model</th><th>Role</th><th class="n">New threads</th><th class="n">Started since</th></tr></thead><tbody>${rows}</tbody></table></div>
    <p class="hint">The base runs every thread that is pinned to no other model, and the knowledge bases. New threads are split equally between all of them, and keep their model while it is here. A model that does not answer falls back to ${esc(d.fallback)}.</p></div>`;
}

/** What the lineup is to become: which models, which of them the base, and why. */
function lineupForm(d) {
  const { models, base } = state.edit;
  const known = (id) => d.candidates.find((c) => c.model === id)?.name || id;
  const rows = models.map((m) => `<tr><td>${esc(known(m.model))}<div class="sub"><code>${esc(m.model)}</code></div></td>
      <td><label class="check"><input type="radio" name="base" value="${esc(m.model)}"${m.model === base ? ' checked' : ''}${m.model.includes('.anthropic.') ? '' : ' disabled title="The topics’ namer cannot ask a GPT"'}> Base</label></td>
      <td class="n">${m.model === base ? '' : `<button type="button" class="link" data-drop-model="${esc(m.model)}" aria-label="Remove ${esc(known(m.model))}">Remove</button>`}</td></tr>`).join('');
  const rates = [['input', 'Input'], ['output', 'Output'], ['cacheRead', 'Cache read'], ['cacheWrite', 'Cache write']];
  const listed = d.candidates.filter((c) => !models.some((m) => m.model === c.model));
  return `<form class="card form" id="lineupForm"><h2>Change the models <span class="sub">at once, for every agent</span></h2>
    <div class="scroll"><table><tbody>${rows}</tbody></table></div>
    ${models.length < d.max ? `<div class="row"><label class="fld grow"><span>Add a model · Bedrock profile</span><input name="add" list="profiles" maxlength="100" autocomplete="off"></label><button type="button" data-add-model>Add</button></div>
    <datalist id="profiles">${listed.map((c) => `<option value="${esc(c.model)}">${esc(c.name)}</option>`).join('')}</datalist>
    <details><summary>Not in the list?</summary><p class="hint">For a new Claude or GPT profile in the same geography, enter its prices too, in USD per million tokens, before you add it.</p>
      <div class="row">${rates.map(([k, label]) => `<label class="fld"><span>${label}</span><input type="number" name="${k}" min="0" step="any"></label>`).join('')}</div></details>` : ''}
    <div class="row"><label class="fld grow"><span>Why</span><input name="why" maxlength="1000" value="${esc(state.edit.why || '')}"></label></div>
    <p class="hint">A new model is asked once first, and refused if this account cannot use it. Threads of a model you remove go on with the base. To compare a new base with everything before it, keep the old one in the split for a while: models that never ran beside a common one cannot be compared.</p>
    ${state.formError ? `<p class="hint err" role="alert">${esc(state.formError)}</p>` : ''}
    <div class="actions"><button class="primary"${state.saving ? ' disabled' : ''}>${state.saving ? 'Asking the new models…' : 'Save and switch'}</button><button type="button" data-cancel>Cancel</button></div></form>`;
}

/** Every model against one of them, over all the phases (src/modelhistory.js `network`). */
function againstCard(d) {
  const base = d.models.find((m) => m.role === 'base')?.key;
  const ref = d.models.some((m) => m.key === state.ref) ? state.ref : base;
  const cell = (m, k) => {
    const c = d.against[k.id]?.[ref]?.[m.key];
    if (m.key === ref) return '<td class="n sub">reference</td>';
    if (!c) return '<td class="n sub">–</td>';
    const tone = { better: 'better', worse: 'worse' }[c.verdict] || '';
    return `<td class="n"><span class="${tone}">${pctChange(c.change)}</span><div class="sub">${pctChange(c.lo)} to ${pctChange(c.hi)}</div></td>`;
  };
  const how = (m) => {
    if (m.key === ref) return '';
    const seen = d.metrics.map((k) => d.against[k.id]?.[ref]?.[m.key]).filter(Boolean);
    if (!seen.length) return 'Nothing to compare yet';
    const n = Math.max(...seen.map((c) => c.direct));
    return n ? `Side by side in ${num(n)} phase${n === 1 ? '' : 's'}` : 'Through others';
  };
  const order = { base: 0, split: 1, retired: 2 };
  const rows = [...d.models].sort((a, b) => order[a.role] - order[b.role] || String(b.first).localeCompare(String(a.first)))
    .map((m) => `<tr><td>${esc(m.name)}<div class="badges">${badge(...ROLE[m.role])}</div></td><td class="n">${num(m.threads)}</td>${d.metrics.map((k) => cell(m, k)).join('')}<td>${how(m)}</td></tr>`).join('');
  return `<div class="card"><h2 class="split"><span>Every model <span class="sub">against ${esc(modelIn(d, ref))}, 95%</span></span><label class="fld inline"><span>Against</span><select id="modelRef">${d.models.map((m) => `<option value="${esc(m.key)}"${m.key === ref ? ' selected' : ''}>${esc(m.name)}</option>`).join('')}</select></label></h2>
    <div class="scroll"><table class="score"><thead><tr><th>Model</th><th class="n">Threads</th>${d.metrics.map((k) => `<th class="n" title="${esc(k.description)}">${esc(k.label)}<div class="sub">${k.better === 'higher' ? 'higher' : 'lower'} is better</div></th>`).join('')}<th>Compared</th></tr></thead><tbody>${rows}</tbody></table></div>
    <p class="hint">Only what ran at the same time is compared, phase by phase, and put together. “Through others”: the two never ran at once, and are compared by the models both ran beside, so less surely. The intervals come from the counts of replies, drafts, calls and commits; looking often finds a difference by chance sooner than they say. Claude is counted at its base list price and GPT at its US one, which makes GPT look about 10% dearer than it is.</p></div>`;
}

/** The phases, the latest first: what each model came to while they worked side by side. */
function phasesCard(d) {
  const parts = d.phases.map((p) => {
    const rows = p.arms.map((a) => `<tr><td>${esc(modelIn(d, a.model))}${a.model === p.base ? ' <span class="sub">(base)</span>' : ''}${a.fallback ? `<div class="sub warn">${Math.round(a.fallback * 100)}% ran on the fallback${a.counted ? '' : ': not compared'}</div>` : ''}</td>
      <td class="n">${num(a.threads)}</td><td class="n">${num(a.replies)}</td><td class="n">${usd(a.usd)}</td>${d.metrics.map((k) => `<td class="n">${valueOf(a.values[k.id]?.value, k.format)}</td>`).join('')}</tr>`).join('');
    return `<tbody><tr><th colspan="${4 + d.metrics.length}">${day(p.from)} – ${p.until ? day(p.until) : 'now'}${p.why ? ` <span class="sub">${esc(p.why)}</span>` : ''}</th></tr>${rows}</tbody>`;
  }).join('');
  return `<div class="card"><h2>Phases <span class="sub">the time between two changes: the threads that started in it, while it lasted</span></h2>
    <div class="scroll"><table><thead><tr><th>Model</th><th class="n">Threads</th><th class="n">Replies</th><th class="n">Bedrock</th>${d.metrics.map((k) => `<th class="n">${esc(k.label)}</th>`).join('')}</tr></thead>${parts}</table></div>
    <p class="hint">Compare the rows of a phase with each other, not with another phase's: the threads, the prompts and the tools were others.</p></div>`;
}

const modelsView = (d) => `${lineupCard(d)}${againstCard(d)}${phasesCard(d)}`;

// ---- the metrics ----------------------------------------------------------------------------

/**
 * The levels of the hierarchy (src/experimentmetrics.js LEVELS), as the page names them, and what
 * each is for.
 */
const LEVEL = {
  outcome: ['Outcome', 'What became of the threads: decide by it where the experiment is large enough'],
  value: ['Agent value', 'What the agent\'s work came to: close to the outcome, and noisier'],
  leading: ['Leading', 'What moves first and often: it checks the mechanism, and decides nothing'],
  guardrail: ['Guardrail', 'Clear-cut: it vetoes, whatever the primary metric says'],
};
const levelOf = (m) => (LEVEL[m?.level] ? m.level : 'leading');
const levelBadge = (m) => `<span class="badge lv-${levelOf(m)}" title="${esc(LEVEL[levelOf(m)][1])}">${esc(LEVEL[levelOf(m)][0])}</span>`;

/** What the review says of a metric (src/metricreview.js), as a badge. */
const REVIEW = {
  useful: ['Useful', 'good'],
  duplicate: ['Duplicate', 'bad'],
  redundant: ['Redundant', 'bad'],
  noisy: ['Too noisy', 'warn'],
  unused: ['Unused', ''],
  unknown: ['Not measured yet', ''],
  retired: ['Retired', ''],
};
const rhoText = (v) => (Number.isFinite(v) ? v.toFixed(2).replace('-', '−') : '–');
const plusMinus = (v) => (Number.isFinite(v) ? `±${Math.round(v * 100)}%` : '–');
/** The smallest change a metric could find, the way it is sought: a fall, or a rise. */
const finds = (v, better) => (Number.isFinite(v) ? `${better === 'higher' ? '+' : '−'}${Math.round(v * 100)}%` : '–');
const sourceText = (w) => (w.source === 'units'
  ? `${num(w.n)} units of ${num(w.of)} experiment${w.of === 1 ? '' : 's'}`
  : `${num(w.n)} days of ${num(w.of)} experiment${w.of === 1 ? '' : 's'}`);

/** The best candidate that would find what the plans mean to, for the noisy metric `id`. */
function insteadOf(d, id) {
  const m = d.metrics.find((x) => x.id === id);
  return (d.candidates || []).find((c) => c.status === 'useful' && c.better === m?.better) || null;
}

/**
 * Where most metrics are too noisy, what that says: not that they measure the wrong thing, but
 * that the experiments are too small for the effects the plans mean to find; and what would help.
 */
function noiseCard(d) {
  const all = Object.values(d.review).filter((v) => v.status !== 'retired');
  const noisy = all.filter((v) => v.status === 'noisy');
  if (noisy.length < Math.max(2, all.length / 2)) return '';
  const target = d.candidates?.[0]?.target;
  const good = (d.candidates || []).filter((c) => c.status === 'useful');
  return `<div class="card"><h2>Why ${num(noisy.length)} of ${num(all.length)} metrics are too noisy</h2>
    <p>Not because they measure the wrong thing: the experiments are too small for them. Most of them divide by what is rare. The agents' replies and accepted drafts are a few a day, almost all from one team, and a ratio over a few dozen counts cannot tell ${target ? `a ${Math.round(target * 100)}% change` : 'a small change'} from chance in two weeks. A few threads also carry most of the cost.</p>
    <ul class="plain">
      <li><b>Divide by what is plentiful.</b> Turns, tool calls and the units themselves come in hundreds or thousands${good.length ? `: ${good.slice(0, 3).map((c) => `${esc(c.label)} would find ${finds(c.mde.median, c.better)}`).join(', ')} (below)` : ''}. Keep the cost per reply as the outcome's guardrail, not as the primary metric.</li>
      <li><b>Run longer, or on more.</b> The smallest change found falls with the square root of the data: four times the days, or the threads, halve it.</li>
      <li><b>Mean to find more.</b> A plan that means to find 20% where its metric can find 50% will end unclear whatever happens. Say a larger smallest effect, or use a metric that can find yours.</li>
    </ul></div>`;
}

/** The metrics the catalog could have, each with what it would find and what it overlaps. */
function candidatesCard(d, label) {
  const FINDS = {
    useful: ['Would find it', 'good'], noisy: ['Too noisy too', 'warn'], redundant: ['Measures the same', 'bad'], unknown: ['Not measured', ''],
  };
  const facts = Object.fromEntries(d.facts.map((f) => [f.id, f]));
  const rows = d.candidates.map((c) => {
    const [text, tone] = FINDS[c.status] || FINDS.unknown;
    const overlap = c.with.slice(0, 2).map((w) => `${esc(label(w.id))} ${rhoText(w.rho)}`).join(', ');
    const action = c.status === 'redundant' ? `<span class="sub">as ${esc(label(c.keep))}</span>` : `<button type="button" class="link" data-add-metric="${esc(c.id)}">Add</button>`;
    return `<tr><td>${esc(c.label)}<div class="sub">${esc(c.id)}</div></td><td>${badge(text, tone)}${overlap ? `<div class="sub">with ${overlap}</div>` : ''}</td>
      <td class="n">${finds(c.mde.median, c.better)}<div class="sub">${c.mde.source === 'units' ? 'per unit' : ''}</div></td>
      <td>${esc(facts[c.num]?.label || c.num)} <span class="sub">over</span> ${esc(facts[c.den]?.label || c.den)}<div class="sub">${esc(c.better)} is better</div></td>
      <td class="wrap sub">${esc(c.description)}</td><td class="n">${action}</td></tr>`;
  }).join('');
  const target = d.candidates[0]?.target;
  return `<div class="card"><h2>Metrics the catalog could have <span class="sub">what each would find in the same experiments${target ? `, against the ${Math.round(target * 100)}% the plans mean to find` : ''}</span></h2>
    <div class="scroll"><table class="score"><thead><tr><th>Metric</th><th>Finds it?</th><th class="n">Finds</th><th>Ratio</th><th>What it is</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>
    <p class="hint">From the units of the experiments that ran, by their windows' end. Add one to the catalog, then name it in a plan: one that has begun keeps what it registered, so a new metric there is exploratory.</p></div>`;
}

/**
 * What to drop, and why: the duplicates and the redundant first (each with the one to keep, how
 * much they move together and over what), then the too noisy, then the unused; a button retires
 * each. Nothing where every metric says something the others do not.
 */
function dropCard(d, label, defs) {
  const r = d.review || {};
  const order = ['duplicate', 'redundant', 'noisy', 'unused'];
  const list = Object.entries(r).filter(([, v]) => order.includes(v.status))
    .sort(([a, p], [b, q]) => order.indexOf(p.status) - order.indexOf(q.status) || a.localeCompare(b));
  if (!list.length) {
    return '<div class="card"><h2>What to drop</h2><p class="empty">Nothing: every metric tells something the others do not.</p></div>';
  }
  const plans = (u) => (u.named ? `${num(u.named)} plan${u.named === 1 ? '' : 's'} name it${u.open ? `, ${num(u.open)} not ended: they keep their copy` : ''}` : 'no plan names it');
  const leans = (u) => (u.primary ? `the primary metric of ${num(u.primary)} plan${u.primary === 1 ? '' : 's'}` : `named by ${num(u.named)} plan${u.named === 1 ? '' : 's'}`);
  const items = list.map(([id, v]) => {
    // Its own link into the group it measures the same as (`via`), and the one the group keeps.
    const via = v.via && v.with.find((w) => w.id === v.via);
    const k = v.keep && r[v.keep];
    const through = v.via && v.via !== v.keep ? `, which measures what ${esc(label(v.keep))} does` : '';
    let why = '';
    if (v.status === 'duplicate') {
      why = `is ${esc(label(v.via))} by definition: the same ratio of the same counts${through}. Keep ${esc(label(v.keep))}, ${esc(leans(k.uses))}.`;
    } else if (v.status === 'redundant') {
      why = `measures what ${esc(label(v.via))} does${through}: what an experiment estimates of the two moves together, ρ ${rhoText(via.rho)} (at least ${rhoText(via.least)}), over ${esc(sourceText(via))}. Keep ${esc(label(v.keep))}, ${esc(leans(k.uses))}${Number.isFinite(k.mde.median) ? `, which finds ${finds(k.mde.median, defs[v.keep]?.better)} where this finds ${finds(v.mde.median, defs[id]?.better)}` : ''}.`;
    } else if (v.status === 'noisy') {
      const outcome = v.level === 'outcome' ? ' Outcomes are noisy: keep it, read it as context where the experiment is too small, and judge such experiments by the agent\'s value.' : '';
      const lean = outcome || (v.uses.primary ? ` It is the primary metric of ${num(v.uses.primary)} plan${v.uses.primary === 1 ? '' : 's'}: their windows are too short for what they mean to find, or their units too few.` : ' Count it over more, or keep it as context only.');
      const instead = insteadOf(d, id);
      why = `finds no change smaller than ${finds(v.mde.median, defs[id]?.better)} in the median experiment by its window's end (80% power, from ${v.mde.source === 'units' ? 'its units' : 'its counts'}), more than the plans naming it mean to find.${lean}${instead ? ` ${esc(instead.label)} would find ${finds(instead.mde.median, instead.better)}, below.` : ''}`;
    } else {
      why = `is named by no plan${Number.isFinite(v.mde.median) ? `, though it would find ${finds(v.mde.median, defs[id]?.better)}: a candidate for the next plan, or for retiring` : ''}.`;
    }
    // A primary metric too noisy for its plans wants longer windows, not retiring.
    let button = state.confirm === `retire:${id}`
      ? `<button type="button" class="danger" data-retire="${esc(id)}">Retire ${esc(label(id))}</button> <button type="button" data-ask="">Cancel</button>`
      : `<button type="button" class="link" data-ask="retire:${esc(id)}">Retire</button>`;
    if (v.status === 'noisy' && (v.uses.primary || v.level === 'outcome')) button = '';
    return `<li class="drop"><div>${badge(REVIEW[v.status][0], REVIEW[v.status][1])} <b>${esc(label(id))}</b> ${why} <span class="sub">${esc(plans(v.uses))}.</span></div><div class="act">${button}</div></li>`;
  }).join('');
  return `<div class="card"><h2>What to drop <span class="sub">a metric that says what another does, or nothing, only lengthens the scorecards</span></h2>
    <ul class="plain drops">${items}</ul>
    <p class="hint">Redundant: the two metrics' estimated changes correlate at |ρ| ${rhoText(d.thresholds.redundant)} or more at the near end of the 95% interval, per unit (the comparison with the past) where both are counted per unit, else per day. Too noisy: the smallest change it could find is over the largest of what the plans naming it mean to find (${plusMinus(d.thresholds.noisy)} where none says). Of metrics that measure the same, through one another too, one is kept. A retired metric stays in the plans that named it; new plans are not offered it.</p></div>`;
}

/** How the metrics move together: a matrix of every pair's correlation, the strong ones shaded. */
function matrixCard(d, label) {
  const ids = Object.entries(d.review || {}).filter(([, v]) => v.status !== 'retired').map(([id]) => id).sort();
  if (ids.length < 2) return '';
  const pair = (a, b) => d.pairs.find((p) => (p.a === a && p.b === b) || (p.a === b && p.b === a));
  const cell = (a, b) => {
    if (a === b) return '<td class="self"></td>';
    const p = pair(a, b);
    if (p?.same) return `<td class="h3" title="${esc(`${label(a)} and ${label(b)}: the same definition`)}">=</td>`;
    if (!Number.isFinite(p?.rho)) return '<td class="none">·</td>';
    const w = d.review[a].with.find((x) => x.id === b);
    const least = w?.least ?? 0;
    let level = '';
    if (least >= d.thresholds.redundant) level = 'h3';
    else if (least >= d.thresholds.overlaps) level = 'h2';
    else if (Math.abs(p.rho) >= d.thresholds.overlaps) level = 'h1';
    return `<td class="${level}" title="${esc(`${label(a)} and ${label(b)}: ρ ${rhoText(p.rho)} over ${sourceText(p)}`)}">${rhoText(p.rho)}<sub>${p.source === 'units' ? 'u' : 'd'}</sub></td>`;
  };
  return `<div class="card"><h2>How they move together <span class="sub">the correlation of what an experiment estimates of each two</span></h2>
    <div class="scroll"><table class="matrix heat"><thead><tr><th></th>${ids.map((c) => `<th class="n" title="${esc(label(c))}">${esc(c)}</th>`).join('')}</tr></thead>
    <tbody>${ids.map((r) => `<tr><th title="${esc(label(r))}">${esc(r)}</th>${ids.map((c) => cell(r, c)).join('')}</tr>`).join('')}</tbody></table></div>
    <p class="hint">u: per unit, over the units of the comparison with the past; d: per day, over the experiments' days (fewer points: a high one may be chance, which the shade discounts). Shaded where even the near end of the interval overlaps (dark: redundant), lightly where only the estimate does; a dot where the two are not counted alike.</p></div>`;
}

function metricsView(d) {
  const facts = Object.fromEntries(d.facts.map((f) => [f.id, f]));
  const defs = Object.fromEntries([...(d.candidates || []), ...d.metrics].map((m) => [m.id, m]));
  const label = (id) => defs[id]?.label || id;
  const review = d.review || {};
  const ORDER = ['duplicate', 'redundant', 'noisy', 'unused', 'unknown', 'useful'];
  const rank = (m) => ORDER.indexOf(review[m.id]?.status ?? 'useful');
  const order = Object.keys(LEVEL);
  const live = d.metrics.filter((m) => !m.retired)
    .sort((a, b) => order.indexOf(levelOf(a)) - order.indexOf(levelOf(b)) || rank(a) - rank(b)
      || a.label.localeCompare(b.label));
  const retired = d.metrics.filter((m) => m.retired);
  const row = (m) => {
    const v = review[m.id];
    const overlaps = (v?.with || []).slice(0, 2).map((w) => `${esc(label(w.id))} ${w.same ? '=' : rhoText(w.rho)}`).join(', ');
    const u = v?.uses;
    return `<tr>
    <td>${esc(m.label)}<div class="sub">${esc(m.id)}</div></td>
    <td>${v ? badge(REVIEW[v.status][0], REVIEW[v.status][1]) : ''}${overlaps ? `<div class="sub">with ${overlaps}</div>` : ''}</td>
    <td class="n">${finds(v?.mde?.median, m.better)}<div class="sub">${Number.isFinite(v?.mde?.now) && v.mde.now !== v.mde.median ? `${finds(v.mde.now, m.better)} so far` : ''}${v?.mde?.source === 'units' ? ' per unit' : v?.mde?.source ? ' from counts' : ''}</div></td>
    <td class="n">${u ? `${num(u.primary)} / ${num(u.named)}` : '–'}</td>
    <td>${esc(facts[m.num]?.label || m.num)} <span class="sub">over</span> ${esc(facts[m.den]?.label || m.den)}${m.scale !== 1 ? ` <span class="sub">× ${num(m.scale)}</span>` : ''}<div class="sub">${esc(m.type)}, ${esc(m.better)} is better</div></td>
    <td class="wrap sub">${esc(m.description)}</td>
    <td class="n">v${num(m.version)}<div class="sub">${esc(md(m.at))}${m.by ? ` ${esc(m.by)}` : ''}</div></td>
    <td class="n">${m.retired ? `<button type="button" class="link" data-restore="${esc(m.id)}">Restore</button>` : `<button type="button" class="link" data-edit-metric="${esc(m.id)}">Edit</button>`}</td></tr>`;
  };
  // The catalog by level, a heading row each: from the outcomes down.
  const grouped = order.map((lv) => {
    const of = live.filter((m) => levelOf(m) === lv);
    return of.length ? `<tr class="stratum"><th colspan="8" title="${esc(LEVEL[lv][1])}">${esc(LEVEL[lv][0])} <span class="sub">${esc(LEVEL[lv][1])}</span></th></tr>${of.map(row).join('')}` : '';
  }).join('');
  const head = '<thead><tr><th>Metric</th><th>Useful?</th><th class="n" title="The smallest change it could find in the median experiment by the end of its window (and so far): 80% power, 95% both sided, a fall where lower is better">Finds</th><th class="n" title="Plans naming it as their primary metric, and at all">Plans</th><th>Ratio</th><th>What it is</th><th class="n">Version</th><th></th></tr></thead>';
  return `${state.edit?.kind === 'metric' ? metricForm(d) : ''}
    ${state.formError && state.edit?.kind !== 'metric' ? `<p class="hint err">${esc(state.formError)}</p>` : ''}
    ${d.review ? noiseCard(d) : ''}
    ${d.review ? dropCard(d, label, defs) : ''}
    ${d.candidates?.length ? candidatesCard(d, label) : ''}
    <div class="card"><h2 class="split"><span>Metrics <span class="sub">what the plans judge by, each a ratio of what the code counts</span></span><button type="button" class="link" data-edit-metric="">New metric</button></h2>
    <div class="scroll"><table class="score levels">${head}<tbody>${grouped}</tbody></table></div>
    <p class="hint">A plan's primary metric is the highest of these the experiment is large enough for, its finds against the effect it means to find: an outcome where it can, else the agent's value. Its leading metrics check how it got there, and its guardrails veto. A save is a new version; a plan keeps the definitions it was saved with, so a change here does not change what a plan said. A share (proportion) counts a part of its denominator.</p></div>
    ${d.review ? matrixCard(d, label) : ''}
    ${retired.length ? `<div class="card"><h2>Retired <span class="sub">kept for the plans that name them, offered to no new one</span></h2><div class="scroll"><table class="score">${head}<tbody>${retired.map(row).join('')}</tbody></table></div></div>` : ''}
    <div class="card"><h2>What the code counts <span class="sub">per arm</span></h2><div class="scroll"><table><tbody>${d.facts.map((f) => `<tr><td>${esc(f.label)}<div class="sub">${esc(f.id)}</div></td><td>${esc({ count: 'a count', usd: 'dollars', tokens: 'tokens', units: 'the arm\'s units' }[f.kind] || f.kind)}</td><td class="sub">${f.daily ? 'by day' : ''}</td><td class="sub">${f.past ? 'per unit, before and in the window' : ''}</td></tr>`).join('')}</tbody></table></div></div>`;
}

/** A metric's definition, to save a version of it as it is but `retired`. */
const definitionOf = (m, retired) => ({
  id: m.id,
  label: m.label,
  description: m.description,
  num: m.num,
  den: m.den,
  type: m.type,
  better: m.better,
  format: m.format,
  scale: m.scale,
  level: m.level,
  retired,
});

// ---- the impact: how opspile gets cases moving (src/impact.js) ---------------------------

/** The views beside the list and an experiment's. */
const EXTRA_VIEWS = ['_models', '_metrics', '_impact'];

/** Hours as a duration: minutes, hours or days. */
function duration(h) {
  if (h === null || h === undefined || !Number.isFinite(h)) return '–';
  if (h < 1) return `${Math.max(1, Math.round(h * 60))} min`;
  if (h < 48) return `${h.toFixed(h < 10 ? 1 : 0)} h`;
  return `${(h / 24).toFixed(1)} d`;
}
const share = (v) => (v === null || v === undefined || !Number.isFinite(v) ? '–' : `${Math.round(v * 100)}%`);

/** A pace's effect: "1.6× as fast" and its interval; a share's or a count's: "+12%". */
function effectText(q, c) {
  if (!c) return '–';
  if (q.kind !== 'pace') return changeText(c);
  const x = (v) => `${(1 + v).toFixed(2)}×`;
  return `${x(c.change)}${c.lo === null ? '' : ` <span class="sub">${x(c.lo)} to ${x(c.hi)}</span>`}`;
}

/** What a question's verdict answers. */
const ANSWER = {
  better: ['Yes', 'better'],
  worse: ['No: the opposite', 'worse'],
  unclear: ['Not shown', ''],
  none: ['Not enough data', ''],
};

/** A side of a question: its figures with opspile or without it. */
function sideText(q, g) {
  if (!g || !g.n) return '<span class="sub">none</span>';
  if (q.kind === 'share') return `${share(g.week)} <span class="sub">${num(g.n)} cases, ${num(g.events)} resolved</span>`;
  if (q.kind === 'count') return `${g.mean === null ? '–' : g.mean.toFixed(2)} <span class="sub">customers a day, ${num(g.n)} days</span>`;
  if (q.id === 'response') return `${duration(g.median)} <span class="sub">median wait, ${num(g.n)} answers</span>`;
  return `${g.median === null ? `${share(g.week)} in a week` : duration(g.median)} <span class="sub">${g.median === null ? 'median not reached' : 'median'}, ${num(g.n)} cases, ${num(g.events)} ${q.id === 'deescalate' ? 'calmed' : 'resolved'}</span>`;
}

/** What a question's effect means, in words. */
const MEANS = {
  pace: 'At any moment, how much likelier a case still waiting is to get there next with opspile than without: above 1× sooner, below later.',
  share: 'How much more often it happens with opspile than without.',
  count: 'How many more customers a person reaches on a day with opspile than on one without.',
};

function questionCard(q) {
  const [label, cls] = ANSWER[q.verdict] || ANSWER.none;
  return `<div class="card impact-q"><h2 class="split"><span>${esc(q.title)} <span class="sub">${esc(q.measure)}</span></span>${badge(label, cls)}</h2>
    <div class="kpis">
      <div class="kpi"><div class="k">With opspile</div><div class="v">${sideText(q, q.groups.with)}</div></div>
      <div class="kpi"><div class="k">Without</div><div class="v">${sideText(q, q.groups.without)}</div></div>
      <div class="kpi"><div class="k">Difference</div><div class="v ${q.verdict === 'better' ? 'better' : q.verdict === 'worse' ? 'worse' : ''}">${effectText(q, q.effect)}</div><p class="s">${esc(MEANS[q.kind])} 95% interval, by ${q.id === 'response' || q.id === 'reach' ? 'person' : 'customer'}.</p></div>
    </div></div>`;
}

/** A driver's cell: its effect on one question, coloured by its verdict. */
function driverCell(q, e) {
  if (!e) return '<td class="n sub">–</td>';
  const cls = e.verdict === 'better' ? 'better' : e.verdict === 'worse' ? 'worse' : '';
  return `<td class="n ${cls}" title="${esc(`${num(e.n[1])} against ${num(e.n[0])}`)}">${e.effect ? effectText(q, e.effect) : '<span class="sub">too few</span>'}</td>`;
}

function impactView(d) {
  const qs = d.questions;
  const u = d.usage;
  const head = `<thead><tr><th></th>${qs.map((q) => `<th class="n" title="${esc(q.measure)}">${esc({
    faster: 'Faster resolution', likely: 'Resolved in a week', deescalate: 'De-escalation', response: 'Response', reach: 'Customers reached',
  }[q.id])}</th>`).join('')}</tr></thead>`;
  const rows = (list, name) => list.map((r) => `<tr><td>${name(r)}</td>${qs.map((q) => driverCell(q, r.effects[q.id])).join('')}</tr>`).join('');
  const experiments = rows(d.drivers.experiments, (x) => `<a href="${esc(hrefOf({ id: x.id }))}" data-go="${esc(x.id)}">${esc(x.title)}</a><div class="sub">${esc(x.arm.label)} against ${esc(x.baseline.label)}, ${num(x.cases)} cases, ${esc(md(x.from))} to ${esc(md(lastDay(x.until)))}</div>`);
  const tools = rows(d.drivers.tools, (t) => `<code>${esc(t.tool)}</code><div class="sub">used in ${num(t.cases)} cases</div>`);
  const periods = (d.periods || []).map((n) => `<button type="button" data-days="${n}" aria-pressed="${Number(d.days) === n}">${Math.round(n / 7)} weeks</button>`).join('');
  const inferred = d.signinsSince && d.from < d.signinsSince;
  return `<div class="card"><h2 class="split"><span>How opspile gets cases moving <span class="sub">the cases whose first message came ${esc(md(d.from))} to ${esc(md(d.to))}</span></span><div class="seg" role="group" aria-label="Period">${periods}</div></h2>
    <div class="kpis">
      <div class="kpi"><div class="k">Cases</div><div class="v">${num(u.cases)}</div><p class="s">${num(u.answered)} answered by Adobe</p></div>
      <div class="kpi"><div class="k">Worked with opspile</div><div class="v">${share(u.answered ? u.worked / u.answered : null)}</div><p class="s">${num(u.worked)} of the answered, at any time</p></div>
      <div class="kpi"><div class="k">People using opspile</div><div class="v">${num(u.people)}</div><p class="s">signed in on a day of the period</p></div>
      <div class="kpi"><div class="k">Posts sent from opspile</div><div class="v">${num(u.postsFromOpspile)}</div><p class="s">of ${num(u.posts)} Adobe posts in customers' channels</p></div>
    </div>
    <p class="hint">Using opspile is a day (UTC) its person signed in: loaded a page, did something there, or called a tool from an MCP client. A case is worked with opspile from the first time anyone from Adobe did, whenever that came: a post on a day they used it, a post sent from it or by the agent, a message to its agent, a decision on its draft. Its time before that counts as without opspile, its time after as with it, so every engagement counts and a case that stays open longer gets no credit for the hours before it was worked. Cases are followed from Adobe's first reply (de-escalation from when they were first high or critical), for up to 30 days. ${inferred ? `Sign-ins are recorded from ${esc(md(d.signinsSince))}: the days before are inferred from what people did in the inbox, and miss some.` : ''} The people, customers and cases that come to opspile may differ in other ways: these compare, they do not prove.</p></div>
    ${qs.map(questionCard).join('')}
    <div class="card"><h2>What moves it <span class="sub">each experiment's arm against its baseline, and each agent tool</span></h2>
    <div class="scroll"><table class="score">${head}<tbody>
      <tr class="stratum"><th colspan="${qs.length + 1}">Experiments <span class="sub">assigned at random: what the arm did</span></th></tr>
      ${experiments || `<tr><td colspan="${qs.length + 1}" class="sub">None ran in the period.</td></tr>`}
      <tr class="stratum"><th colspan="${qs.length + 1}">Agent tools <span class="sub">a case's time once its agent used the tool, against its time before (with its agent at work): an association, not a cause</span></th></tr>
      ${tools || `<tr><td colspan="${qs.length + 1}" class="sub">No tool was used on enough cases.</td></tr>`}
    </tbody></table></div>
    <p class="hint">Resolution and de-escalation are paces, as above; a week's share (from each group's curve, its interval from the customers resampled) and the customers reached are changes. For the experiments and the tools, response is the pace of the case's first reply; customers reached is a person's, which arms and tools are not. An interval that leaves out no change is coloured. Hover a cell for how many cases it compares.</p></div>`;
}

// ---- the forms --------------------------------------------------------------------------------

const opt = (v, label, on) => `<option value="${esc(v)}"${on ? ' selected' : ''}>${esc(label)}</option>`;
const dateOf = (t) => (t ? new Date(Date.parse(t)).toISOString().slice(0, 10) : '');

/** A plan's form: a new experiment's (`x` null), or a version of `x`'s. */
function planForm(x) {
  const d = state.data;
  const p = x?.plan?.plan || {};
  const supported = new Set(d.facts.filter((f) => f.daily && f.id !== 'prompt_usd').map((f) => f.id));
  // A retired metric only where the plan names it already (src/metricreview.js).
  const named = new Set([p.primary, ...(p.secondary || []), ...(p.guardrails || []).map((g) => g.metric)]);
  const metrics = [...d.metrics].filter((m) => !m.retired || named.has(m.id))
    .filter((m) => !p.modelTest || (supported.has(m.num) && supported.has(m.den)))
    .sort((a, b) => a.label.localeCompare(b.label));
  const inCode = x && x.status !== 'planned';
  const now = Date.parse(d.now);
  const open = x && now >= Date.parse(x.from);
  const closed = x && now >= Date.parse(x.until);
  const arms = p.arms || x?.arms || [{ id: 'off', label: '' }, { id: 'on', label: '' }];
  const guards = [...(p.guardrails || []), { metric: '', margin: '' }, { metric: '', margin: '' }].slice(0, Math.max(2, (p.guardrails || []).length + 1));
  // Extending for power: the plan's new end, which the code then follows (powerCard).
  const extend = state.edit?.extend;
  const ends = extend ? `<div class="row"><label class="fld"><span>Ends (UTC), the day after its last</span><input type="date" name="until" value="${esc(dateOf(extend.until))}" min="${esc(dateOf(x.until))}" required></label></div>` : '';
  const window = p.modelTest
    ? '<p class="hint">The comparison’s models and dates are fixed. You can amend its plan.</p>'
    : inCode
      ? `<p class="hint">Its window, unit and arms are set in the code: ${esc(md(x.from))} – ${esc(md(lastDay(x.until)))}, by ${esc(x.unit)}.${x.extension ? ` Its plan extends it to ${esc(md(lastDay(x.extension)))}.` : ''}</p>${ends}`
      : `<div class="row"><label class="fld"><span>Id</span><input name="id" value="${esc(x?.id || '')}" pattern="[a-z][a-z0-9-]{1,31}" required${x ? ' readonly' : ''}></label>
      <label class="fld"><span>From (UTC)</span><input type="date" name="from" value="${esc(dateOf(p.from))}" required></label>
      <label class="fld"><span>Until (UTC)</span><input type="date" name="until" value="${esc(dateOf(p.until))}" required></label>
      <label class="fld"><span>Split by</span><select name="unit">${['thread', 'org', 'channel'].map((u) => opt(u, unitWords[u][0], (p.unit || 'thread') === u)).join('')}</select></label></div>
      <div class="row">${arms.map((a, i) => `<label class="fld"><span>Arm ${i + 1}</span><input name="arm${i}" value="${esc(a.id)}" pattern="[a-z0-9][a-z0-9_-]{0,31}" required></label><label class="fld grow"><span>Its label</span><input name="label${i}" value="${esc(a.label)}" required></label>`).join('')}
      <label class="fld"><span>Baseline</span><select name="baseline">${arms.map((a, i) => opt(String(i), `Arm ${i + 1}`, a.id === (p.baseline || arms[0].id))).join('')}</select></label></div>`;
  return `<form class="card form plan" id="planForm">
    <h2>${x ? `The plan of ${esc(x.title)}` : 'Register an experiment'} <span class="sub">${open ? 'its window is open: this is an amendment' : 'before its window opens'}</span></h2>
    <div class="row"><label class="fld grow"><span>Title</span><input name="title" value="${esc(p.title || x?.title || '')}" required maxlength="120"></label></div>
    ${window}
    <div class="row"><label class="fld grow"><span>Hypothesis</span><textarea name="hypothesis" rows="2" maxlength="2000">${esc(p.hypothesis || '')}</textarea></label></div>
    <div class="row"><label class="fld"><span>Primary metric</span><select name="primary" required>${opt('', '–', !p.primary)}${Object.entries(LEVEL).map(([lv, [name]]) => {
  const of = metrics.filter((m) => levelOf(m) === lv);
  return of.length ? `<optgroup label="${esc(name)}">${of.map((m) => opt(m.id, m.label, m.id === p.primary)).join('')}</optgroup>` : '';
}).join('')}</select></label>
      <label class="fld"><span>Smallest effect worth finding (%)</span><input type="number" name="mde" min="1" max="500" step="1" value="${p.mde ? Math.round(p.mde * 100) : ''}"></label></div>
    <fieldset class="checks"><legend>Secondary metrics</legend>${metrics.map((m) => `<label class="check"><input type="checkbox" name="secondary" value="${esc(m.id)}"${(p.secondary || []).includes(m.id) ? ' checked' : ''}> ${esc(m.label)}</label>`).join('')}</fieldset>
    <div class="row">${guards.map((g, i) => `<label class="fld"><span>Guardrail ${i + 1}</span><select name="guard${i}">${opt('', '–', !g.metric)}${metrics.map((m) => opt(m.id, m.label, m.id === g.metric)).join('')}</select></label><label class="fld"><span>May get worse by (%)</span><input type="number" name="margin${i}" min="0" max="1000" step="1" value="${g.margin === '' ? '' : Math.round(g.margin * 100)}"></label>`).join('')}</div>
    <div class="row"><label class="fld grow"><span>Decision rule</span><textarea name="decision" rows="2" maxlength="1000">${esc(p.decision || '')}</textarea></label></div>
    ${closed ? `<div class="row"><label class="fld"><span>What came of it</span><select name="outcome">${opt('', '–', !p.outcome)}${Object.entries(OUTCOME).map(([k, v]) => opt(k, v, p.outcome === k)).join('')}</select></label>
      <label class="fld grow"><span>Conclusion</span><textarea name="conclusion" rows="2" maxlength="2000">${esc(p.conclusion || '')}</textarea></label></div>` : ''}
    ${open ? `<div class="row"><label class="fld grow"><span>Why it is amended</span><textarea name="why" rows="2" maxlength="1000" required>${esc(extend?.why || '')}</textarea></label></div>` : ''}
    ${state.formError ? `<p class="hint err">${esc(state.formError)}</p>` : ''}
    <div class="actions"><button class="primary"${state.saving ? ' disabled' : ''}>Save version ${num((x?.plan?.version || 0) + 1)}</button><button type="button" data-cancel>Cancel</button></div></form>`;
}

/** The plan in the form, as PUT /api/admin/cogs/experiments/plans takes it. */
function planOf(form, x) {
  const f = new FormData(form);
  const pct = (k) => (f.get(k) === '' || f.get(k) === null ? null : Number(f.get(k)) / 100);
  const plan = {
    title: f.get('title'),
    hypothesis: f.get('hypothesis'),
    primary: f.get('primary'),
    secondary: f.getAll('secondary'),
    guardrails: [0, 1, 2, 3, 4].filter((i) => f.get(`guard${i}`)).map((i) => ({ metric: f.get(`guard${i}`), margin: pct(`margin${i}`) ?? 0 })),
    mde: pct('mde'),
    decision: f.get('decision'),
    outcome: f.get('outcome') || null,
    conclusion: f.get('conclusion') || '',
  };
  if (x && x.status !== 'planned') {
    // Only an end the form sets, or an extension pending: else the code's, as checkPlan fills it,
    // so that a save brings a stale end back in line with the code rather than call it pending.
    const until = f.get('until') ? `${f.get('until')}T00:00:00Z` : x.extension;
    if (until) plan.until = until;
  }
  if (!x || x.status === 'planned') {
    const arms = [0, 1, 2, 3].filter((i) => f.get(`arm${i}`)).map((i) => ({ id: f.get(`arm${i}`), label: f.get(`label${i}`) }));
    Object.assign(plan, {
      from: `${f.get('from')}T00:00:00Z`,
      until: `${f.get('until')}T00:00:00Z`,
      unit: f.get('unit'),
      arms,
      baseline: arms[Number(f.get('baseline') || 0)]?.id,
    });
  }
  return {
    experiment: x ? x.id : f.get('id'), plan, version: x?.plan?.version || 0, why: f.get('why') || '',
  };
}

function metricForm(d) {
  const m = d.metrics.find((x) => x.id === state.edit.id) || state.edit.draft || {};
  const fresh = !d.metrics.some((x) => x.id === m.id);
  const facts = d.facts;
  const pick = (name, v) => `<select name="${name}" required>${facts.map((f) => opt(f.id, f.label, f.id === v)).join('')}</select>`;
  return `<form class="card form" id="metricForm"><h2>${fresh ? 'A new metric' : `${esc(m.label)} <span class="sub">version ${num(m.version + 1)}</span>`}</h2>
    <div class="row"><label class="fld"><span>Id</span><input name="id" value="${esc(m.id || '')}" pattern="[a-z][a-z0-9_]{1,47}" required${fresh ? '' : ' readonly'}></label>
      <label class="fld grow"><span>Label</span><input name="label" value="${esc(m.label || '')}" required maxlength="80"></label></div>
    <div class="row"><label class="fld"><span>Of</span>${pick('num', m.num)}</label><label class="fld"><span>Over</span>${pick('den', m.den)}</label>
      <label class="fld"><span>Times</span><input type="number" name="scale" min="0" step="any" value="${esc(m.scale ?? 1)}"></label></div>
    <div class="row"><label class="fld"><span>Type</span><select name="type">${opt('ratio', 'a ratio', m.type !== 'proportion')}${opt('proportion', 'a share of it', m.type === 'proportion')}</select></label>
      <label class="fld"><span>Better</span><select name="better">${opt('lower', 'lower', m.better !== 'higher')}${opt('higher', 'higher', m.better === 'higher')}</select></label>
      <label class="fld"><span>Level</span><select name="level">${Object.entries(LEVEL).map(([v, [name]]) => opt(v, name, levelOf(m) === v)).join('')}</select></label>
      <label class="fld"><span>Shown as</span><select name="format">${['usd', 'pct', 'number'].map((v) => opt(v, { usd: 'dollars', pct: 'a percentage', number: 'a number' }[v], (m.format || 'number') === v)).join('')}</select></label></div>
    <div class="row"><label class="fld grow"><span>What it is</span><textarea name="description" rows="2" maxlength="500">${esc(m.description || '')}</textarea></label></div>
    ${state.formError ? `<p class="hint err">${esc(state.formError)}</p>` : ''}
    <div class="actions"><button class="primary"${state.saving ? ' disabled' : ''}>Save</button><button type="button" data-cancel>Cancel</button></div></form>`;
}

/** What the lineup's form says so far, kept before the page is drawn again. */
function keepLineup() {
  const f = new FormData($('lineupForm'));
  state.edit.base = f.get('base') || state.edit.base;
  state.edit.why = f.get('why') || '';
  state.formError = '';
}

/** Adds the profile typed to the lineup's form, with its prices where they were given. */
function addModel() {
  const f = new FormData($('lineupForm'));
  const model = String(f.get('add') || '').trim();
  keepLineup();
  if (model && !state.edit.models.some((x) => x.model === model)) {
    const prices = Object.fromEntries(['input', 'output', 'cacheRead', 'cacheWrite'].map((k) => [k, f.get(k)]));
    state.edit.models.push({ model, ...(Object.values(prices).some(Boolean) ? { prices } : {}) });
  }
  render();
}

/** Sends a form's write, and loads the page again once it is saved. */
async function save(method, path, body) {
  if (state.saving) return null;
  state.saving = true;
  state.formError = '';
  const form = path === 'plans' && $('planForm');
  if (form) form.querySelector('button.primary').disabled = true;
  else render();
  try {
    const res = await fetch(`/api/admin/cogs/experiments/${path}`, {
      method, credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    const out = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(out.error || `HTTP ${res.status}`);
    state.edit = null;
    state.confirm = null;
    state.saving = false;
    await load();
    return out;
  } catch (e) {
    state.saving = false;
    state.formError = e.message;
    if (form) {
      form.querySelector('button.primary').disabled = false;
      const error = form.querySelector('.err') || document.createElement('p');
      error.className = 'hint err';
      error.setAttribute('role', 'alert');
      error.textContent = e.message;
      form.querySelector('.actions').before(error);
    } else render();
    return null;
  }
}

// ---- the page -------------------------------------------------------------------------------

function render() {
  renderBar();
  const d = state.data;
  if (state.error && !d) {
    $('body').innerHTML = `<div class="empty err">${esc(state.error)}</div>`;
    return;
  }
  if (!d) return;
  // The answer of another view, until this one's comes.
  if (d.kind !== kindOf(state.view)) {
    $('body').innerHTML = '<div class="empty">Loading…</div>';
    return;
  }
  let html;
  if (state.view === 'experiment') html = experimentView();
  else if (state.view === '_models') html = modelsView(d);
  else if (state.view === '_metrics') html = metricsView(d);
  else if (state.view === '_impact') html = impactView(d);
  else html = listView(d);
  $('body').innerHTML = `${state.error ? `<p class="hint err">${esc(state.error)}</p>` : ''}${html}`;
  drawTimeline();
  drawSeries();
  if (state.view === 'experiment' && location.hash.startsWith('#cross-')) {
    document.getElementById(location.hash.slice(1))?.scrollIntoView({ block: 'start' });
  }
}

function wire() {
  $('chips').addEventListener('click', (e) => {
    const b = e.target.closest('[data-drop]');
    if (!b) return;
    state.q[b.dataset.drop] = state.q[b.dataset.drop].filter((v) => v !== b.dataset.value);
    go(hrefOf({ id: state.view === 'experiment' ? state.id : null, view: EXTRA_VIEWS.includes(state.view) ? state.view : null }));
  });
  $('views').addEventListener('click', (e) => {
    const a = e.target.closest('a[data-view]');
    if (!a || a.dataset.view === 'costs' || e.metaKey || e.ctrlKey) return;
    e.preventDefault();
    go(a.getAttribute('href'));
  });
  $('body').addEventListener('click', (e) => {
    if (e.target.closest('a[href]') && (e.metaKey || e.ctrlKey || e.shiftKey)) return;
    const edit = e.target.closest('[data-edit]');
    if (edit) {
      state.edit = { kind: 'plan', id: edit.dataset.edit === 'plan' ? state.id : null };
      state.formError = '';
      render();
      $('planForm')?.scrollIntoView({ block: 'start' });
      return;
    }
    const ext = e.target.closest('[data-extend]');
    if (ext) {
      const x = byId(state.id);
      const m = x?.scorecard.find((s) => s.role === 'primary');
      if (x && m?.power) {
        state.edit = {
          kind: 'plan',
          id: x.id,
          extend: {
            until: m.power.until,
            why: `Extended for power: ${m.label}, its primary metric, would find ${findsText(m.power.finds, m.power.seeks)} by the window's end, and the plan means to find ${Math.round(m.power.target * 100)}%. At the rate its data come, that needs ${m.power.needs} days, to ${md(lastDay(m.power.until))} (UTC). Decided from the metric's noise, not from what it shows.`,
          },
        };
        state.formError = '';
        render();
        $('planForm')?.scrollIntoView({ block: 'start' });
      }
      return;
    }
    if (e.target.closest('[data-edit-lineup]')) {
      const { lineup } = state.data;
      state.edit = {
        kind: 'lineup', version: lineup.version, base: lineup.base, models: lineup.models.map((x) => ({ model: x.model })),
      };
      state.formError = '';
      render();
      return;
    }
    const drop = e.target.closest('[data-drop-model]');
    if (drop) {
      keepLineup();
      state.edit.models = state.edit.models.filter((x) => x.model !== drop.dataset.dropModel);
      render();
      return;
    }
    if (e.target.closest('[data-add-model]')) {
      addModel();
      return;
    }
    const add = e.target.closest('[data-add-metric]');
    if (add) {
      const draft = state.data.candidates.find((c) => c.id === add.dataset.addMetric);
      state.edit = { kind: 'metric', id: null, draft };
      state.formError = '';
      render();
      $('metricForm')?.scrollIntoView({ block: 'start' });
      return;
    }
    const metric = e.target.closest('[data-edit-metric]');
    if (metric) {
      state.edit = { kind: 'metric', id: metric.dataset.editMetric || null };
      state.formError = '';
      render();
      return;
    }
    if (e.target.closest('[data-cancel]')) {
      state.edit = null;
      state.formError = '';
      render();
      return;
    }
    const retire = e.target.closest('[data-retire], [data-restore]');
    if (retire) {
      const id = retire.dataset.retire || retire.dataset.restore;
      const m = state.data.metrics.find((x) => x.id === id);
      if (m) save('PUT', 'metrics', { metric: definitionOf(m, Boolean(retire.dataset.retire)), version: m.version });
      return;
    }
    const ask = e.target.closest('[data-ask]');
    if (ask) {
      state.confirm = ask.dataset.ask;
      render();
      return;
    }
    const del = e.target.closest('[data-delete-event]');
    if (del) {
      save('DELETE', 'events', { id: Number(del.dataset.deleteEvent) });
      return;
    }
    const period = e.target.closest('[data-days]');
    if (period) {
      e.preventDefault();
      state.q.days = period.dataset.days;
      go(hrefOf({ view: '_impact' }));
      return;
    }
    const target = e.target.closest('[data-go]');
    if (target) {
      e.preventDefault();
      const url = hrefOf({ id: target.dataset.go });
      go(target.dataset.cross ? `${url}#cross-${target.dataset.cross}` : url);
    }
  });
  $('body').addEventListener('keydown', (e) => {
    const target = e.target.closest('g[data-go]');
    if (target && (e.key === 'Enter' || e.key === ' ')) {
      e.preventDefault();
      go(hrefOf({ id: target.dataset.go }));
    }
  });
  $('body').addEventListener('submit', (e) => {
    e.preventDefault();
    const form = e.target;
    if (form.getAttribute('id') === 'planForm') {
      const x = state.edit?.id ? byId(state.edit.id) : null;
      const body = planOf(form, x);
      save('PUT', 'plans', body).then((out) => {
        if (out && !x) go(hrefOf({ id: body.experiment }));
      });
    } else if (form.getAttribute('id') === 'metricForm') {
      const f = new FormData(form);
      const old = state.data.metrics.find((m) => m.id === f.get('id'));
      save('PUT', 'metrics', {
        metric: Object.fromEntries(['id', 'label', 'num', 'den', 'type', 'better', 'format', 'scale', 'description', 'level'].map((k) => [k, f.get(k)])),
        version: old && state.edit?.id ? old.version : 0,
      });
    } else if (form.getAttribute('id') === 'lineupForm') {
      // A profile typed and not added is meant too.
      addModel();
      const {
        version, base, models, why,
      } = state.edit;
      save('PUT', 'models', {
        version, base, models, why,
      });
    } else if (form.getAttribute('id') === 'eventForm') {
      const f = new FormData(form);
      save('POST', 'events', { at: `${f.get('at')}:00Z`, title: f.get('title'), note: f.get('note') });
    }
  });
  $('body').addEventListener('change', (e) => {
    if (e.target.getAttribute('id') === 'modelRef') {
      state.ref = e.target.value;
      render();
    } else if (e.target.getAttribute('name') === 'base') {
      keepLineup();
      render();
    }
  });
  window.addEventListener('popstate', () => { fromUrl(); state.edit = null; render(); load(); });
  let resizing = 0;
  window.addEventListener('resize', () => {
    cancelAnimationFrame(resizing);
    resizing = requestAnimationFrame(() => { drawTimeline(); drawSeries(); });
  });
  window.addEventListener('opspile:signedin', () => load());
}

// ---- start ----------------------------------------------------------------------------------

(async () => {
  const res = await fetch('/api/me', { credentials: 'same-origin' }).catch(() => null);
  const me = res && res.ok ? await res.json().catch(() => null) : null;
  if (!me) {
    $('body').innerHTML = '<div class="empty">Not signed in.</div>';
    return;
  }
  state.me = me;
  Header.user(me, Header.role(me));
  Header.init(me);
  if (!me.admin) {
    $('body').innerHTML = `<div class="empty">The experiments are the admin team's. <a href="${esc(Header.href('inbox'))}">Back to the inbox</a></div>`;
    return;
  }
  fromUrl();
  wire();
  renderBar();
  load();
})();
