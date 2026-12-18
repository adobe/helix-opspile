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
 * The Topics page's Review (ui/topics.js draws the page, and this in the panel's Review tab), as
 * the global `TopicNew`: what GET /api/topics/proposed says (src/topicpage.js `proposedTopics`),
 * drawn as decisions. No state and no requests of its own: the page passes what it knows (`ctx`)
 * and handles the buttons, which say what they do in their `data-new-*` attributes.
 * test/ui-topicpage.test.js checks it.
 *
 * Every item carries its `decision` (src/topicpage.js `decisionOf`): **Ready to decide** lists
 * those a person can decide now, each saying what would change ("Merge A into B"), the agent's
 * prepared summary of it where it has one, its counts and its actions, its example threads
 * folded; **Upcoming decisions, gathering more data** the others, a row each with what it waits
 * for, its detail folded. The items:
 *
 * - **Drafts**: the cron's ("found by the inbox") and people's, each with its threads and
 *   customers (Clef's answers), its sparkline (the trends'), Clef's check, the agent's review,
 *   examples the viewer may see (a thread they may not is counted, never named) and what may be
 *   done with it: Follow and confirm (anyone internal); Confirm and Dismiss, its decision, and
 *   Rename, Move under and Merge into in its More actions menu (the admin team and the team's
 *   managers, as they change areas), so that the row's actions stay on one line.
 * - **Splits**: a topic the cron split, its parts under it, drafts or still to be written.
 * - A draft, or a split's parts, under an area: how much of the area its confirmed topics cover
 *   now (`coverage`, which the page's list of the areas shows too), what confirming it adds to.
 * - **Merges**: a draft and a topic beside it that Clef answers alike, or two confirmed topics,
 *   each named with its knowledge base where they are two; and the merges across two knowledge
 *   bases half done, with a Merge again that finishes one.
 * - **Catalog**: one product's cluster, or a part of a technology, proposed as a Feature: a link
 *   to its catalog team's agent with the question (or the prepared change) in its box; nothing
 *   is written here.
 * - **Balance** (src/topicbalance.js): a merge or a split that evens out a level of the tree,
 *   with its evenness before and after; the agent's to apply, and Dismiss for who changes areas.
 */
globalThis.TopicNew = (() => {
  let esc = (s) => String(s ?? '');
  const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
  const and = (list) => (list.length > 1 ? `${list.slice(0, -1).join(', ')} and ${list.at(-1)}` : list[0] || '');
  // S2's More icon (an ActionMenu's trigger), as ui/tour.js draws it.
  const MORE = '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="3.5" cy="8" r="1.3"/><circle cx="8" cy="8" r="1.3"/><circle cx="12.5" cy="8" r="1.3"/></svg>';
  /** The edits of a draft that open a form under it, as its More actions menu lists them. */
  const EDITS = [['rename', 'Rename'], ['move', 'Move under'], ['merge', 'Merge into']];
  /** The states of a part not written yet (src/topicsplit.js), as the page says them. */
  const PART_STATES = {
    new: 'to be named',
    named: 'named, to be checked by Clef',
    checked: 'checked, to be written',
    writing: 'being written',
    waiting: 'waiting: a split of it is open',
    later: 'waiting: other splits first',
    once: 'found in one map: proposed if the next finds it too',
    no: 'not proposed',
  };
  /** The reasons a path was split (src/topicsplit.js splitReasons). */
  const WHY = {
    share: 'a big share of its parent',
    threads: 'many threads',
    cohesion: 'spread out',
    covered: 'a cluster inside it',
  };

  /**
   * How much of an area its confirmed topics cover (GET /api/topics `coverage`, src/topiccoverage.js
   * `areaCoverage`: `{ threads, asked, covered, topics }` of its threads of 26 weeks), as a short
   * text, the counts in its title, or '' for none. `to ask`: those Clef has not answered every
   * confirmed topic of it on yet (the backfill's), which count neither way.
   */
  function coverage(c) {
    if (!c || !c.threads) return '';
    if (!c.topics) {
      return `<span class="cov none" title="${esc(coverageTitle(c))}">no topics</span>`;
    }
    const left = c.threads - c.asked;
    const pct = c.asked ? `${Math.round((100 * c.covered) / c.asked)}%` : 'not asked yet';
    return `<span class="cov" title="${esc(coverageTitle(c))}">${esc(pct)}${c.asked && left ? `<span class="sub">${esc(left)} to ask</span>` : ''}</span>`;
  }

  /** What area coverage `c` counted, said in full: a title. */
  function coverageTitle(c) {
    if (!c.topics) return `No confirmed topic under it: none of its ${plural(c.threads, 'thread')} of the last 26 weeks is in one`;
    const left = c.threads - c.asked;
    return `Of its ${plural(c.threads, 'thread')} of the last 26 weeks, Clef was asked about every confirmed topic of it on ${c.asked}, and put ${c.covered} of those in one${left ? `; ${left} not asked yet, which the backfill asks` : ''}`;
  }

  /**
   * The area a topic under `parent` would cover, a draft's or a split's part: an area's coverage
   * now, or '' under a topic (its part's threads are its topic's already).
   */
  function covers(parent, ctx) {
    const area = String(parent || '');
    const c = area && !area.includes('/') && ctx.coverage ? ctx.coverage(area) : null;
    if (!c || !c.threads) return '';
    const name = esc(ctx.nameOf(area));
    let now = 'which has no confirmed topic yet';
    if (c.topics && !c.asked) now = 'whose topics Clef has not been asked about yet';
    else if (c.topics) now = `of which its topics cover ${Math.round((100 * c.covered) / c.asked)}% now`;
    return `<p class="sub facts cover" title="${esc(coverageTitle(c))}">Would cover threads of ${name}, ${esc(now)}</p>`;
  }

  /** Clef's check of a cron draft: of its own most typical threads, and of its area's others. */
  function check(c) {
    if (!c) return '';
    const [ownYes, ownOf] = String(c.own).split('/');
    const [othYes, othOf] = String(c.others).split('/');
    const title = `Clef was asked the draft's question on ${ownOf} of its most typical threads and ${othOf} of its area's others, ${String(c.at || '').slice(0, 10)}`;
    return `<span class="sub ck${c.pass ? ' pass' : ''}" title="${esc(title)}">Clef's check: ${esc(ownYes)} of ${esc(ownOf)} of its own, ${esc(othYes)} of ${esc(othOf)} of the others</span>`;
  }

  /** A row's examples, the viewer's to see; those of an individual channel they do not work counted. */
  function examples(row, ctx) {
    const list = row.examples || [];
    if (!list.length && !row.unseen) return '';
    return `<ul class="examples">${list.map((x) => `<li><a href="${esc(ctx.threadHref(x))}" target="_blank" rel="noopener">${esc(x.title || '(no title)')}</a>
      <span class="sub">${esc([ctx.orgName(x.org), String(x.at || '').slice(0, 10)].filter(Boolean).join(', '))}</span></li>`).join('')}
      ${row.unseen ? `<li class="sub unseen">and ${plural(row.unseen, 'thread')} of an individual channel you do not work, not shown</li>` : ''}</ul>`;
  }

  /** The inline form of an action under way on draft `d` (`ctx.act`: `{ id, kind }`). */
  function form(d, ctx) {
    const a = ctx.act;
    if (!a || a.id !== d.id) return '';
    let field = '';
    if (a.kind === 'rename') {
      field = `<label class="fld"><span>Name</span><input id="naName" required maxlength="80" value="${esc(d.name)}"></label>`;
    } else if (a.kind === 'move') {
      const under = ctx.parents(d).map((p) => `<option value="${esc(p.id)}">${esc(p.id)}: ${esc(p.name)}</option>`);
      field = under.length ? `<label class="fld"><span>Under</span><select id="naUnder">${under.join('')}</select></label>`
        : '<p class="hint">No other area or topic to move it under.</p>';
    } else if (a.kind === 'merge') {
      // Beside it in its own knowledge base, or in another's the viewer may write too (two writes).
      const into = ctx.siblings(d).map((p) => `<option value="${esc(p.team)}:${esc(p.id)}">${esc(p.name)}${p.status === 'draft' ? ' (draft)' : ''}${p.team !== d.team ? ` (${esc(ctx.teamName(p.team))}'s knowledge base)` : ''}</option>`);
      field = into.length ? `<label class="fld"><span>Into</span><select id="naInto">${into.join('')}</select></label>
        <p class="hint">It goes, and the topic it goes into keeps its own question; its follows and Clef's answers move there.</p>`
        : '<p class="hint">No topic beside it to merge it into, in a knowledge base you may change.</p>';
    } else if (a.kind === 'dismiss') {
      field = '<p class="hint">Dismissed, it is kept as a file so that the cron proposes it no more, asked no more, and in no follow.</p>';
    }
    const label = {
      rename: 'Rename', move: 'Move', merge: 'Merge', dismiss: 'Dismiss',
    }[a.kind];
    return `<form class="areaform newact" id="newActForm" data-team="${esc(d.team)}" data-id="${esc(d.id)}" data-kind="${esc(a.kind)}" autocomplete="off">
      ${field}<div class="acts"><button class="primary" type="submit">${label}</button><button type="button" data-new-cancel>Cancel</button></div></form>`;
  }

  /**
   * A draft's actions, S2's ActionButtons as an ActionGroup: its decision (Confirm, Dismiss) and a
   * More actions menu of its edits, for who may change its team's areas, and its Follow at the
   * end, for anyone. `ctx.busy`: the draft being written, whose buttons wait.
   */
  function actions(d, ctx) {
    if (ctx.readonly) return '';
    const id = esc(d.id);
    const wait = ctx.busy === d.id ? ' disabled' : '';
    const follow = ctx.follow(d);
    const may = ctx.may(d.team);
    const menu = `newmenu-${id}`;
    const decide = may ? `<button type="button" data-new-confirm="${id}" data-team="${esc(d.team)}"${wait}
        title="${esc(`Confirm ${d.name} as you, without following it: Clef asks it as a topic, and follows catch it`)}">Confirm</button>
      <button type="button" data-new-act="dismiss" data-id="${id}"${wait}>Dismiss</button>
      <button type="button" class="newmore" popovertarget="${menu}" aria-haspopup="menu"${wait}
        aria-label="${esc(`More actions for ${d.name}`)}" title="More actions">${MORE}</button>
      <div class="newmenu" id="${menu}" popover role="menu" aria-label="${esc(`More actions for ${d.name}`)}">${EDITS.map(([kind, label]) => `<button type="button" role="menuitem" data-new-act="${kind}" data-id="${id}">${label}</button>`).join('')}</div>` : '';
    if (!decide && !follow) return '';
    return `<div class="acts">${decide}${follow ? `<span class="newfollow">${follow}</span>` : ''}</div>`;
  }

  /** What a decision is when the page has none for it (src/topicpage.js `decisionOf`). */
  const UNDECIDED = { state: 'gathering', waiting: null, prepared: null };
  /** Each kind, as its card's Detail names it, in the order the lists take them. */
  const KINDS = {
    half: 'Merge half done',
    balance: 'Balance',
    catalog: 'Catalog',
    merge: 'Merge',
    split: 'Split',
    draft: 'New topic',
  };
  const ORDER = Object.keys(KINDS);

  /**
   * Every decision of `d` (GET /api/topics/proposed), once: `[{ kind, key, x, decision }]`, `x`
   * the item as the API has it, the drafts of a split under their split, not apart. In the order
   * of KINDS, the most threads first in each.
   */
  function items(d) {
    if (!d || d.error) return [];
    const inSplit = new Set((d.splits || []).flatMap((s) => s.drafts || []));
    const list = [
      ...(d.merging || []).map((x) => ({ kind: 'half', key: `half:${x.team}:${x.id}`, x })),
      ...(d.balance || []).filter((x) => x.state !== 'no').map((x) => ({ kind: 'balance', key: x.key, x })),
      ...(d.features || []).map((x) => ({ kind: 'catalog', key: x.key, x })),
      ...(d.merges || []).map((x) => ({ kind: 'merge', key: `merge:${x.from}>${x.into}`, x })),
      ...(d.splits || []).map((x) => ({ kind: 'split', key: `split:${x.path}`, x })),
      ...(d.drafts || []).filter((x) => !inSplit.has(x.id)).map((x) => ({ kind: 'draft', key: `draft:${x.id}`, x })),
    ].map((it) => ({ ...it, decision: it.x.decision || UNDECIDED }));
    return list.sort((a, b) => ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind)
      || (Number(b.x.threads) || 0) - (Number(a.x.threads) || 0));
  }

  /** How many of `d`'s decisions a person can make now: the Review tab's count. */
  const readyCount = (d) => items(d).filter((it) => it.decision.state === 'ready').length;

  /** A part of a change, by name: a path's (`nameOf`), or a name as it is. */
  const partName = (p, ctx) => (typeof p === 'string' ? p : p?.name || (p?.path ? ctx.nameOf(p.path) : ''));

  /**
   * What a change does, said as a person would ("Merge A and B into C"), of the agent's prepared
   * change (`decision.prepared.change`, src/topicpage.js): its paths named from the tree; a kind
   * this does not know, its `title`, or ''. A change's own `title` comes first where it has one
   * (a split of an area into new areas says what they are).
   */
  function changeText(c, ctx) {
    if (!c || typeof c !== 'object') return '';
    if (c.title) return String(c.title);
    const name = (p) => ctx.nameOf(p) || p || '';
    const list = (v) => (Array.isArray(v) ? v : [v]).filter(Boolean);
    switch (c.kind) {
      case 'feature': return `Make ${c.name} a Feature of ${c.of || c.product || 'its Product'}`;
      case 'product': return `Make ${c.name} a Product of its own${list(c.features).length ? `, with the Features ${and(list(c.features))}` : ''}`;
      case 'merge': return `Merge ${and(list(c.from).map(name))} into ${name(c.into)}`;
      case 'split': return `Split ${name(c.path)} into: ${list(c.parts).map((p) => partName(p, ctx)).filter(Boolean).join(', ')}`;
      case 'move': return `Move ${name(c.path)} under ${name(c.under)}`;
      case 'rename': return `Rename ${name(c.path)} to ${c.name}`;
      case 'confirm': return `Confirm ${name(c.path)}`;
      case 'dismiss': return `Dismiss ${name(c.path)}`;
      case 'keep': return `Leave it as it is${c.reason ? `: ${c.reason}` : ''}`;
      default: return '';
    }
  }

  /** The agent's prepared change: its summary, and who prepared it when, its commit linked. */
  function preparedLine(p, ctx) {
    const team = String(p.by || '').replace(/^agent:/, '');
    const who = team ? `${ctx.teamName(team)}'s agent` : 'the agent';
    const href = p.commit && team && ctx.commitHref ? ctx.commitHref(team, p.commit) : '';
    const when = String(p.at || '').slice(0, 10);
    return `<p class="summary">${esc(p.summary)}</p>
      <p class="sub facts">Prepared by ${esc(who)}${when ? ` on ${esc(when)}` : ''}${href ? ` · <a href="${esc(href)}">See the change</a>` : ''}</p>`;
  }

  /** A row's examples, folded behind "N example threads" (`ctx.isOpen` keeps it open). */
  function foldExamples(row, key, ctx) {
    const n = (row.examples || []).length;
    if (!n && !row.unseen) return '';
    const label = n ? plural(n, 'example thread') : `${plural(row.unseen, 'thread')} not shown`;
    const open = ctx.isOpen?.(`ex:${key}`) ? ' open' : '';
    return `<details class="newex" data-keep="ex:${esc(key)}"${open}><summary>${esc(label)}</summary>${examples(row, ctx)}</details>`;
  }

  /** What a draft's row has: its head, what is known of it, its actions and its open form. */
  function draftParts(d, ctx) {
    // Whose find it is (the cron's, wherever it went), and apart from it who changed it last.
    const who = d.by === 'inbox'
      ? `<span class="sub" title="${esc(d.found ? `Proposed ${String(d.found.at || '').slice(0, 10)} from the topic map` : 'Proposed from the topic map')}">found by the inbox</span>${d.who ? `, changed by ${esc(ctx.personName(d.who))}` : ''}`
      : `<span class="sub">written by ${esc(ctx.personName(d.who) || 'a person')}</span>`;
    const counts = `${plural(d.threads, 'thread')}, ${plural(d.customers, 'customer')}`;
    return {
      title: d.name,
      counts,
      head: `<span class="dot" data-type="topic" data-draft></span><button class="link pickr-a" data-sel="${esc(Address.topicNode(d.id))}" title="${esc(d.id)}">${esc(d.name)}</button>
        <span class="sub">in ${esc(ctx.nameOf(d.parent))}</span>${ctx.spark(Address.topicNode(d.id))}`,
      change: `Confirm ${d.name} as a topic of ${ctx.nameOf(d.parent)}`,
      body: `<p class="theme">Threads about ${esc(d.what)}</p>
        <p class="sub facts">${who}, ${esc(counts)}${d.found && d.by === 'inbox' ? ` <span class="sub" title="Counted by the last topic map that found it">(its cluster: ${esc(plural(d.found.threads, 'thread'))})</span>` : ''}</p>
        ${covers(d.parent, ctx)}
        ${d.check || d.review ? `<p class="sub facts">${check(d.check)}${d.check && d.review ? ' · ' : ''}${d.review ? ctx.reviewBy(d) : ''}</p>` : ''}
        ${d.review?.note ? `<p class="sub note" title="What the agent said of its review">${esc(d.review.note)}</p>` : ''}`,
      ex: d,
      acts: actions(d, ctx),
      form: form(d, ctx),
      holds: ctx.act?.id === d.id,
    };
  }

  /** A draft that is a part of a split, under it: all of a draft's, without a card of its own. */
  function draftRow(d, ctx) {
    const r = draftParts(d, ctx);
    return `<li class="newrow" data-topic="${esc(d.id)}"><div class="nh">${r.head}</div>
      ${r.body}${foldExamples(d, `draft:${d.id}`, ctx)}${r.acts}${r.form}</li>`;
  }

  /** A part of a split not written yet: its name if it has one, its counts and where it stands. */
  function partRow(p) {
    return `<li class="newrow part"><div class="nh"><span class="dot" data-type="topic" data-draft></span>${p.name ? `<b>${esc(p.name)}</b>` : '<span class="sub">A part not named yet</span>'}
      <span class="sub">${esc(plural(p.threads, 'thread'))}, ${esc(plural(p.customers, 'customer'))}: ${esc(PART_STATES[p.state] || p.state)}</span></div>
      ${p.what ? `<p class="theme">Threads about ${esc(p.what)}</p>` : ''}</li>`;
  }

  /** A split: its topic, why, its counts, its parts under it (drafts, and those still to come). */
  function splitParts(s, ctx) {
    const drafts = (s.drafts || []).map((id) => ctx.row(id)).filter(Boolean);
    const named = [...drafts.map((x) => x.name), ...(s.parts || []).filter((p) => p.name && p.state !== 'no').map((p) => p.name)];
    const unnamed = (s.parts || []).filter((p) => !p.name && p.state !== 'no').length;
    const into = [...named, ...(unnamed ? [`${plural(unnamed, 'part')} not named yet`] : [])];
    const why = (s.why || []).map((w) => WHY[w] || w).join(', ');
    const counts = `${plural(s.threads, 'thread')}, ${plural(s.customers, 'customer')}`;
    const rows = [...drafts.map((x) => draftRow(x, ctx)), ...(s.parts || []).map(partRow)];
    return {
      title: `${s.name} in ${s.k} parts`,
      counts,
      head: `<span class="dot" data-type="topic"></span><button class="link pickr-a" data-sel="${esc(Address.topicNode(s.path))}" title="${esc(s.path)}">${esc(s.name)}</button>
        <span class="sub">in ${esc(s.k)} parts${why ? `, ${esc(why)}` : ''}; ${esc(counts)}</span>`,
      change: into.length ? `Split ${s.name} into: ${into.join(', ')}` : '',
      body: `${covers(s.path, ctx)}${rows.length ? `<ul class="newlist newsplit">${rows.join('')}</ul>` : ''}`,
      ex: s,
      holds: Boolean(ctx.act && drafts.some((x) => x.id === ctx.act.id)),
    };
  }

  /** Who says a pair is alike, and how, as a merge's row says it. */
  const ALIKE = {
    answers: ['Clef answers them alike', 'Jaccard of the threads Clef put in each'],
    shared: ['Clef puts the smaller\'s threads in both', 'Of the threads Clef asked both, the share of the smaller topic\'s that are the other\'s too'],
    centre: ['their threads read alike', 'Cosine of their centres in the topic map'],
  };

  /**
   * A pair alike enough to merge, and its Merge where the viewer may: of one knowledge base (one
   * write), or of two they may both change (two), each topic named with its knowledge base then.
   */
  function mergeOf(m, ctx) {
    // A draft of the list, else the topic of the tree it goes into (a confirmed one, mostly).
    const rowOf = (id) => ctx.row(id) || (ctx.topics || []).find((a) => a.id === id) || null;
    const from = rowOf(m.from);
    const into = rowOf(m.into);
    const one = from && into && (from.teams || [from.team]).find((t) => (into.teams || []).includes(t) && ctx.may(t));
    const fromTeam = one || m.fromTeam || from?.team;
    const intoTeam = one || m.intoTeam || into?.team;
    const two = !one && fromTeam && intoTeam && fromTeam !== intoTeam;
    const may = one || (two && ctx.may(fromTeam) && ctx.may(intoTeam));
    const button = may && !ctx.readonly ? `<button data-new-merge="${esc(m.from)}" data-into="${esc(m.into)}" data-team="${esc(fromTeam)}" data-into-team="${esc(intoTeam)}">Merge ${esc(ctx.nameOf(m.from))} into ${esc(ctx.nameOf(m.into))}</button>` : '';
    return {
      from, fromTeam, intoTeam, two, button,
    };
  }

  function mergeParts(m, ctx) {
    const {
      from, fromTeam, intoTeam, two, button,
    } = mergeOf(m, ctx);
    const [by, how] = ALIKE[m.by] || ALIKE.centre;
    const kb = (t) => (two ? ` <span class="sub">of ${esc(ctx.teamName(t))}'s knowledge base</span>` : '');
    const draft = (r) => (r?.status === 'draft' || ctx.row(r?.id) ? ' data-draft' : '');
    return {
      title: `${ctx.nameOf(m.from)} and ${ctx.nameOf(m.into)}`,
      counts: '',
      head: `<span class="dot" data-type="topic"${draft(from)}></span>
        <b>${esc(ctx.nameOf(m.from))}</b>${kb(fromTeam)} <span class="sub">and</span> <b>${esc(ctx.nameOf(m.into))}</b>${kb(intoTeam)}`,
      change: `Merge ${ctx.nameOf(m.from)} into ${ctx.nameOf(m.into)}`,
      body: `<p class="sub facts" title="${esc(how)}">${esc(by)} (${esc(m.score)}), under ${esc(ctx.nameOf(ctx.parentOf(m.from)))}${two ? ': a merge of two knowledge bases, in two writes' : ''}</p>`,
      acts: button ? `<div class="acts">${button}</div>` : '',
    };
  }

  /**
   * A merge across knowledge bases half done (GET /api/topics/proposed `merging`): the merged
   * file deleted, the target not written or not compiled yet; its threads and follows keep their
   * rows, counted. Merge again finishes it, for who may change both.
   */
  function halfParts(h, ctx) {
    const may = ctx.may(h.team) && ctx.may(h.intoTeam) && !ctx.readonly;
    // A move to another team's knowledge base at the same path (src/topicsapi.js transferArea):
    // Move again finishes it; its threads and follows are of the path, and stay.
    if (h.into === h.id) {
      return {
        kind: 'Move half done',
        title: h.name,
        counts: '',
        head: `<span class="dot" data-type="topic"></span>
          <b>${esc(h.name)}</b> <span class="sub">from ${esc(ctx.teamName(h.team))}'s knowledge base to ${esc(ctx.teamName(h.intoTeam))}'s</span>`,
        change: `Finish moving ${h.name} to ${ctx.teamName(h.intoTeam)}'s knowledge base`,
        body: `<p class="sub facts">Half moved ${esc(String(h.at || '').slice(0, 10))}: its file is deleted, and not written to ${esc(ctx.teamName(h.intoTeam))}'s knowledge base yet.</p>`,
        acts: may ? `<div class="acts"><button data-transfer="${esc(h.team)}|${esc(h.id)}|${esc(h.intoTeam)}" data-again>Move again to finish</button></div>` : '',
      };
    }
    const kept = [h.threads ? plural(h.threads, 'thread') : '', h.follows ? plural(h.follows, 'follow') : '']
      .filter(Boolean).join(' and ');
    return {
      title: h.name,
      counts: '',
      head: `<span class="dot" data-type="topic"></span>
        <b>${esc(h.name)}</b> <span class="sub">of ${esc(ctx.teamName(h.team))}'s knowledge base, into</span> <b>${esc(ctx.nameOf(h.into))}</b> <span class="sub">of ${esc(ctx.teamName(h.intoTeam))}'s</span>`,
      change: `Finish merging ${h.name} into ${ctx.nameOf(h.into)}`,
      body: `<p class="sub facts">Half merged ${esc(String(h.at || '').slice(0, 10))}: its file is deleted, and ${esc(ctx.nameOf(h.into))} does not take it in yet.${kept ? ` Its ${esc(kept)} wait under ${esc(h.id)}.` : ''}</p>`,
      acts: may ? `<div class="acts"><button data-new-merge="${esc(h.id)}" data-into="${esc(h.into)}" data-team="${esc(h.team)}" data-into-team="${esc(h.intoTeam)}">Merge again to finish</button></div>` : '',
    };
  }

  /**
   * What the agent of a catalog or balance proposal is asked: about the proposal, or, prepared,
   * to apply the change it prepared if it still holds. `what` names the proposal.
   */
  function applyAsk(p, what, ctx = { nameOf: (x) => x }) {
    const change = changeText(p.change, ctx);
    return `The Topics page has a change you prepared for ${what}: ${p.summary}${change ? ` (${change})` : ''}. Apply it if it still holds, or say why not. Name no customer in what you write.`;
  }

  /** The question a Feature proposal asks its catalog team's agent, or its prepared change. */
  function featureAsk(f) {
    const prepared = f.decision?.prepared;
    if (prepared) return applyAsk(prepared, `the catalog entry of ${f.name} (${f.tech})`);
    const what = f.kind === 'feature'
      ? `a part of ${f.name} the inbox found apart from the rest of its threads`
      : `a cluster of threads that are all about ${f.name}`;
    return `The Topics page proposes a Feature for the catalog: ${what}, ${f.threads} threads of ${f.customers} customers. Read its threads (the most typical: ${(f.examples || []).map((x) => x.title).filter(Boolean).slice(0, 3).join('; ') || 'on the Topics page'}) and the catalog entry of ${f.name} (${f.tech}), and say whether it should be a Feature beside it${f.product ? ` in ${f.product}` : ''}, or ${f.name} a Product of its own with its parts as Features (moved_from). Name no customer in what you write.`;
  }

  /** The agent's button of a proposal (`item`, of `key`): about it, or to apply its change. */
  function askAgent(item, key, prepared, ctx) {
    const base = ctx.agentFor(item);
    if (!base?.write) {
      return `<span class="sub">${item.teams?.length ? `In the knowledge base of ${esc(item.teams.map(ctx.teamName).join(', '))}: their agent decides` : 'In no knowledge base you may change'}</span>`;
    }
    return `<button class="link askfor" data-new-ask="${esc(key)}">${prepared ? `Ask ${esc(base.name)}'s agent to apply it` : `Ask ${esc(base.name)}'s agent about it`}</button>`;
  }

  /** A Feature proposal: its technology, its counts and examples, and its catalog team's agent. */
  function catalogParts(f, ctx, decision) {
    const counts = `${plural(f.threads, 'thread')}, ${plural(f.customers, 'customer')}`;
    const title = f.kind === 'feature' ? `A part of ${f.name}` : `About ${f.name} alone`;
    return {
      title,
      counts,
      head: `<span class="dot" data-type="product"></span><b>${esc(title)}</b> <span class="sub">${esc(counts)}</span>`,
      change: f.kind === 'feature' ? `A Feature beside ${f.name}, or ${f.name} a Product of its own` : `A Feature of ${f.name}`,
      body: decision.prepared ? '' : `<p class="sub facts">${esc(f.kind === 'feature' ? 'Its threads split in two maps in a row: a Feature beside it, or it a Product of its own' : 'A cluster of one product\'s threads: a Feature of it, as the catalog has no drafts yet')}</p>`,
      ex: f,
      acts: ctx.readonly ? '' : `<div class="acts">${decideButtons(f.key, decision.prepared, ctx)}${decision.prepared?.change?.kind === 'keep' ? '' : askAgent(f, f.key, decision.prepared, ctx)}</div>`,
    };
  }

  /**
   * Apply and Dismiss of a change the agent prepared (POST /api/topics/decisions, the catalog's),
   * for who may write the knowledge base of the team whose agent prepared it; of a `keep`, only
   * its Dismiss ("Agree, keep it"), as there is nothing to apply.
   */
  function decideButtons(key, p, ctx) {
    const team = String(p?.by || '').replace(/^agent:/, '');
    if (!p || !team || ctx.readonly || !ctx.mayWrite?.(team)) return '';
    const wait = ctx.busy === key ? ' disabled' : '';
    // The agent would leave it as it is: nothing to write, so agreeing is dismissing it.
    if (p.change?.kind === 'keep') {
      return `<button type="button" class="primary" data-new-decide="dismiss" data-key="${esc(key)}" data-at="${esc(p.at || '')}"${wait}
        title="Leave it as it is: it is proposed no more">Agree, keep it</button>`;
    }
    return `<button type="button" class="primary" data-new-decide="apply" data-key="${esc(key)}" data-at="${esc(p.at || '')}"${wait}
        title="${esc(`Write it to ${ctx.teamName(team)}'s catalog, in one commit`)}">Apply</button>
      <button type="button" data-new-decide="dismiss" data-key="${esc(key)}" data-at="${esc(p.at || '')}"${wait}>Dismiss</button>`;
  }

  /** Why the balance engine proposes it (src/topicbalance.js `why`), as the page says it. */
  const BALANCE_WHY = {
    size: 'too big for its level',
    spread: 'its threads are spread out',
    'few topics': 'its level has few topics',
    answers: 'Clef answers them alike',
    shared: 'Clef puts the smaller\'s threads in both',
    centre: 'their threads read alike',
  };

  /** A number of evenness (src/topicbalance.js), as short as it says enough. */
  const num = (v) => (typeof v === 'number' ? String(Math.round(v * 100) / 100) : '?');

  /** A balance proposal's evenness, before it and after: its level's topics and their spread. */
  function evenness(b, ctx) {
    const { before: x, after: y } = b;
    if (!x || !y) return '';
    const level = b.level ? ctx.nameOf(b.level) : 'the areas';
    const title = `Of the threads of the ${x.n} under ${level}: coefficient of variation ${num(x.cv)} → ${num(y.cv)}, Gini ${num(x.gini)} → ${num(y.gini)}, cost ${num(x.cost)} → ${num(y.cost)} (lower is more even)`;
    return `<p class="sub facts even" title="${esc(title)}">Under ${esc(level)}: ${esc(plural(x.n, 'topic'))} → ${esc(y.n)}, their spread ${esc(num(x.cv))} → ${esc(num(y.cv))}, Gini ${esc(num(x.gini))} → ${esc(num(y.gini))}</p>`;
  }

  /**
   * A balance proposal (src/topicbalance.js): a merge of topics beside each other or a split, to
   * even out its level, with its evenness before and after; the agent's to apply, and Dismiss
   * (POST /api/topics/balance/dismiss) for who may change areas, which proposes it no more.
   */
  function balanceParts(b, ctx, decision) {
    const name = b.name || ctx.nameOf(b.path) || b.path || '';
    const counts = b.threads !== undefined ? `${plural(Number(b.threads) || 0, 'thread')}, ${plural(Number(b.customers) || 0, 'customer')}` : '';
    const from = (Array.isArray(b.from) ? b.from : [b.from]).filter(Boolean);
    const parts = (b.parts || []).map((p) => partName(p, ctx)).filter(Boolean);
    const n = (b.parts || []).length;
    const pieces = parts.length ? `: ${parts.join(', ')}` : ` ${n > 1 ? `${n} parts` : 'parts'}`;
    const change = b.kind === 'merge'
      ? `Merge ${and((from.length ? from : [b.path]).map((p) => ctx.nameOf(p) || p))} into ${ctx.nameOf(b.into) || b.into || ''}`
      : `Split ${name}${b.kind === 'split-area' ? ', making areas beside it,' : ''} into${pieces}`;
    const why = (Array.isArray(b.why) ? b.why : [b.why]).filter((w) => typeof w === 'string' && w)
      .map((w) => BALANCE_WHY[w] || w);
    // What it is about; why it is proposed is said under it (`why`).
    const title = b.kind === 'merge' ? `${name} and ${plural(from.length, 'topic')} beside it` : name;
    const dismiss = ctx.mayChange && !ctx.readonly
      ? `<button type="button" data-new-balance-dismiss="${esc(b.key)}"${ctx.busy === b.key ? ' disabled' : ''} title="It is proposed no more">Dismiss</button>` : '';
    // A merge the page does itself (its Merge, of each topic that goes), once it is a decision.
    const into = decision.prepared?.change?.kind === 'merge' ? decision.prepared.change : b;
    const merges = b.kind === 'merge' && decision.state === 'ready' && into.into
      ? (Array.isArray(into.from) ? into.from : [into.from]).filter(Boolean)
        .map((f) => mergeOf({ from: f, into: into.into }, ctx).button).join('') : '';
    // The agent of the team that prepared it, else of the knowledge bases of its path.
    const by = String(decision.prepared?.by || '').replace(/^agent:/, '');
    const teams = [...new Set([...(by ? [by] : []), ...(ctx.teamsOf ? ctx.teamsOf(b.path) : [])])];
    const ask = ctx.readonly || merges ? '' : askAgent({ teams, name }, b.key, decision.prepared, ctx);
    return {
      title,
      counts,
      head: `<span class="dot" data-type="topic"></span><b>${esc(title)}</b>${counts ? ` <span class="sub">${esc(counts)}</span>` : ''}`,
      change,
      body: `${why.length ? `<p class="sub facts">${esc(why.join(', '))}</p>` : ''}${evenness(b, ctx)}`,
      acts: merges || dismiss || ask ? `<div class="acts">${merges}${ask}${dismiss}</div>` : '',
    };
  }

  const PARTS = {
    draft: (x, ctx) => draftParts(x, ctx),
    split: (x, ctx) => splitParts(x, ctx),
    merge: (x, ctx) => mergeParts(x, ctx),
    half: (x, ctx) => halfParts(x, ctx),
    catalog: (x, ctx, decision) => catalogParts(x, ctx, decision),
    balance: (x, ctx, decision) => balanceParts(x, ctx, decision),
  };

  /**
   * A decision, `it` of `items`: ready, a card that says what would change (the agent's prepared
   * change, else what the item proposes), the agent's summary, what is known of it, its example
   * threads folded and its actions; gathering, one row with what it waits for, its detail folded
   * (open while an action of it is under way, or once opened: `ctx.isOpen`).
   */
  function card(it, ctx) {
    const r = PARTS[it.kind](it.x, ctx, it.decision);
    const p = it.decision.prepared;
    const change = (p && changeText(p.change, ctx)) || r.change;
    const body = `${change ? `<p class="change">${esc(change)}</p>` : ''}${p ? preparedLine(p, ctx) : ''}
      ${r.body || ''}${r.ex ? foldExamples(r.ex, it.key, ctx) : ''}${r.acts || ''}${r.form || ''}`;
    const kind = `<p class="detail">${esc(r.kind || KINDS[it.kind])}</p>`;
    const attr = it.kind === 'draft' ? ` data-topic="${esc(it.x.id)}"` : '';
    if (it.decision.state === 'ready') {
      return `<li class="newrow decide"${attr}>${kind}<div class="nh">${r.head}</div>${body}</li>`;
    }
    const open = r.holds || ctx.isOpen?.(`wait:${it.key}`) ? ' open' : '';
    return `<li class="newrow wait"${attr}><details data-keep="wait:${esc(it.key)}"${open}>
      <summary><span class="nm"><b>${esc(r.title)}</b>${r.counts ? ` <span class="sub">${esc(r.counts)}</span>` : ''}</span><span class="chip wait">${esc(it.decision.waiting || 'gathering')}</span></summary>
      <div class="waitbody">${kind}<div class="nh">${r.head}</div>${body}</div></details></li>`;
  }

  /**
   * The Review tab, of `ctx.data` (GET /api/topics/proposed; null while it loads, `{ error }`): its
   * toggle of the drafts on the map and the chart (`ctx.drafts`), what a change came to
   * (`ctx.note`), and its two lists: Ready to decide, and the decisions still gathering data.
   */
  function render(ctx) {
    const d = ctx.data;
    const toggle = `<label class="only" title="The drafts as bubbles on the map, lines on the chart and rows in the sidebar"><input type="checkbox" id="showDrafts"${ctx.drafts ? ' checked' : ''}> Drafts on the map</label>`;
    const head = (n) => `<div class="newhead"><h3>Ready to decide${n === undefined ? '' : ` <span class="sub">${n}</span>`}</h3>${toggle}</div>`;
    if (!d) return `<section class="newprop">${head()}<p class="sub">Loading…</p></section>`;
    if (d.error) return `<section class="newprop">${head()}<p class="hint err">${esc(d.error)}</p></section>`;
    const all = items(d);
    const ready = all.filter((it) => it.decision.state === 'ready');
    const waiting = all.filter((it) => it.decision.state !== 'ready');
    const note = ctx.note ? `<p class="hint${ctx.note.err ? ' err' : ''}">${esc(ctx.note.text)}</p>` : '';
    if (!all.length) {
      return `<section class="newprop">${head(0)}${note}<p class="hint">Nothing new: the inbox proposes topics from each week's map, and people write drafts.</p></section>`;
    }
    return `<section class="newprop">${head(ready.length)}${note}
      ${ready.length ? `<ul class="newlist">${ready.map((it) => card(it, ctx)).join('')}</ul>` : '<p class="hint">Nothing to decide now. What is still gathering data is below.</p>'}
      ${waiting.length ? `<h3 class="waithead">Upcoming decisions, gathering more data <span class="sub">${waiting.length}</span></h3>
        <ul class="newlist waits">${waiting.map((it) => card(it, ctx)).join('')}</ul>` : ''}</section>`;
  }

  /** The panel's tabs without a pick (ui/topics.js), Overview first. */
  const TABS = ['overview', 'review', 'manage'];

  /**
   * Which tab the panel shows without a pick: Manage while a form of the areas is open there
   * (`form`: New area or topic, from the sidebar's add button or Manage's, or a Change), whatever
   * tab was kept, so the form is always on show; else the one kept in the browser (`kept`).
   */
  const tabFor = (kept, { form: editing = false } = {}) => {
    if (editing) return 'manage';
    return TABS.includes(kept) ? kept : TABS[0];
  };

  return {
    TABS, tabFor, render, items, readyCount, changeText, featureAsk, applyAsk, coverage, coverageTitle, PART_STATES,
    setEsc(fn) { esc = fn; },
  };
})();
