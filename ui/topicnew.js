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
 * The Topics page's New and proposed (ui/topics.js draws the page), as the global `TopicNew`:
 * what GET /api/topics/proposed says (src/topicpage.js `proposedTopics`), drawn. No state and no
 * requests of its own: the page passes what it knows (`ctx`) and handles the buttons, which say
 * what they do in their `data-new-*` attributes. test/ui-topicnew.test.js checks it.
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
 * - **Alike enough to merge**: a draft and a topic beside it that Clef answers alike, or two
 *   confirmed topics, each named with its knowledge base where they are two; and the merges
 *   across two knowledge bases half done, with a Merge again that finishes one.
 * - **For the catalog**: one product's cluster, or a part of a technology, proposed as a Feature:
 *   a link to its catalog team's agent with the question in its box; nothing is written.
 */
globalThis.TopicNew = (() => {
  let esc = (s) => String(s ?? '');
  const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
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

  /** A draft's row: what it is, its counts, its check and review, examples and actions. */
  function draftRow(d, ctx) {
    // Whose find it is (the cron's, wherever it went), and apart from it who changed it last.
    const who = d.by === 'inbox'
      ? `<span class="sub" title="${esc(d.found ? `Proposed ${String(d.found.at || '').slice(0, 10)} from the topic map` : 'Proposed from the topic map')}">found by the inbox</span>${d.who ? `, changed by ${esc(ctx.personName(d.who))}` : ''}`
      : `<span class="sub">written by ${esc(ctx.personName(d.who) || 'a person')}</span>`;
    const counts = `${plural(d.threads, 'thread')}, ${plural(d.customers, 'customer')}`;
    return `<li class="newrow" data-topic="${esc(d.id)}">
      <div class="nh"><span class="dot" data-type="topic" data-draft></span><button class="link pickr-a" data-sel="${esc(Address.topicNode(d.id))}" title="${esc(d.id)}">${esc(d.name)}</button>
        <span class="sub">in ${esc(ctx.nameOf(d.parent))}</span>${ctx.spark(Address.topicNode(d.id))}</div>
      <p class="theme">Threads about ${esc(d.what)}</p>
      <p class="sub facts">${who}, ${esc(counts)}${d.found && d.by === 'inbox' ? ` <span class="sub" title="Counted by the last topic map that found it">(its cluster: ${esc(plural(d.found.threads, 'thread'))})</span>` : ''}</p>
      ${covers(d.parent, ctx)}
      ${d.check || d.review ? `<p class="sub facts">${check(d.check)}${d.check && d.review ? ' · ' : ''}${d.review ? ctx.reviewBy(d) : ''}</p>` : ''}
      ${d.review?.note ? `<p class="sub note" title="What the agent said of its review">${esc(d.review.note)}</p>` : ''}
      ${examples(d, ctx)}
      ${actions(d, ctx)}
      ${form(d, ctx)}</li>`;
  }

  /** A part of a split not written yet: its name if it has one, its counts and where it stands. */
  function partRow(p) {
    return `<li class="newrow part"><div class="nh"><span class="dot" data-type="topic" data-draft></span>${p.name ? `<b>${esc(p.name)}</b>` : '<span class="sub">A part not named yet</span>'}
      <span class="sub">${esc(plural(p.threads, 'thread'))}, ${esc(plural(p.customers, 'customer'))}: ${esc(PART_STATES[p.state] || p.state)}</span></div>
      ${p.what ? `<p class="theme">Threads about ${esc(p.what)}</p>` : ''}</li>`;
  }

  /** The question a Feature proposal asks its catalog team's agent. */
  function featureAsk(f) {
    const what = f.kind === 'feature'
      ? `a part of ${f.name} the inbox found apart from the rest of its threads`
      : `a cluster of threads that are all about ${f.name}`;
    return `The Topics page proposes a Feature for the catalog: ${what}, ${f.threads} threads of ${f.customers} customers. Read its threads (the most typical: ${(f.examples || []).map((x) => x.title).filter(Boolean).slice(0, 3).join('; ') || 'on the Topics page'}) and the catalog entry of ${f.name} (${f.tech}), and say whether it should be a Feature beside it${f.product ? ` in ${f.product}` : ''}, or ${f.name} a Product of its own with its parts as Features (moved_from). Name no customer in what you write.`;
  }

  /** A Feature proposal: its technology, its counts and examples, and its catalog team's agent. */
  function featureRow(f, ctx) {
    const base = ctx.agentFor(f);
    const ask = base?.write
      ? `<button class="link askfor" data-new-ask="${esc(f.key)}">Ask ${esc(base.name)}'s agent about it</button>`
      : `<span class="sub">${f.teams.length ? `In the catalog of ${esc(f.teams.map(ctx.teamName).join(', '))}: their agent decides` : 'In no team\'s catalog'}</span>`;
    return `<li class="newrow feature"><div class="nh"><span class="dot" data-type="product"></span>
      <b>${esc(f.kind === 'feature' ? `A part of ${f.name}` : `About ${f.name} alone`)}</b>
      <span class="sub">${esc(plural(f.threads, 'thread'))}, ${esc(plural(f.customers, 'customer'))}</span></div>
      <p class="sub facts">${esc(f.kind === 'feature' ? 'Its threads split in two maps in a row: a Feature beside it, or it a Product of its own' : 'A cluster of one product\'s threads: a Feature of it, as the catalog has no drafts yet')}</p>
      ${examples(f, ctx)}<div class="acts">${ask}</div></li>`;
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
  function mergeRow(m, ctx) {
    // A draft of the list, else the topic of the tree it goes into (a confirmed one, mostly).
    const rowOf = (id) => ctx.row(id) || (ctx.topics || []).find((a) => a.id === id) || null;
    const from = rowOf(m.from);
    const into = rowOf(m.into);
    const one = from && into && from.teams.find((t) => (into.teams || []).includes(t) && ctx.may(t));
    const fromTeam = one || m.fromTeam || from?.team;
    const intoTeam = one || m.intoTeam || into?.team;
    const two = !one && fromTeam && intoTeam && fromTeam !== intoTeam;
    const may = one || (two && ctx.may(fromTeam) && ctx.may(intoTeam));
    const [by, how] = ALIKE[m.by] || ALIKE.centre;
    const kb = (t) => (two ? ` <span class="sub">of ${esc(ctx.teamName(t))}'s knowledge base</span>` : '');
    const draft = (r) => (r?.status === 'draft' || ctx.row(r?.id) ? ' data-draft' : '');
    return `<li class="newrow merge"><div class="nh"><span class="dot" data-type="topic"${draft(from)}></span>
      <b>${esc(ctx.nameOf(m.from))}</b>${kb(fromTeam)} <span class="sub">and</span> <b>${esc(ctx.nameOf(m.into))}</b>${kb(intoTeam)}</div>
      <p class="sub facts" title="${esc(how)}">${esc(by)} (${esc(m.score)}), under ${esc(ctx.nameOf(ctx.parentOf(m.from)))}${two ? ': a merge of two knowledge bases, in two writes' : ''}</p>
      ${may && !ctx.readonly ? `<div class="acts"><button data-new-merge="${esc(m.from)}" data-into="${esc(m.into)}" data-team="${esc(fromTeam)}" data-into-team="${esc(intoTeam)}">Merge ${esc(ctx.nameOf(m.from))} into ${esc(ctx.nameOf(m.into))}</button></div>` : ''}</li>`;
  }

  /**
   * A merge across knowledge bases half done (GET /api/topics/proposed `merging`): the merged
   * file deleted, the target not written or not compiled yet; its threads and follows keep their
   * rows, counted. Merge again finishes it, for who may change both.
   */
  function halfRow(h, ctx) {
    const may = ctx.may(h.team) && ctx.may(h.intoTeam) && !ctx.readonly;
    // A move to another team's knowledge base at the same path (src/topicsapi.js transferArea):
    // Move again finishes it; its threads and follows are of the path, and stay.
    if (h.into === h.id) {
      return `<li class="newrow merge half"><div class="nh"><span class="dot" data-type="topic"></span>
        <b>${esc(h.name)}</b> <span class="sub">from ${esc(ctx.teamName(h.team))}'s knowledge base to ${esc(ctx.teamName(h.intoTeam))}'s</span></div>
        <p class="sub facts">Half moved ${esc(String(h.at || '').slice(0, 10))}: its file is deleted, and not written to ${esc(ctx.teamName(h.intoTeam))}'s knowledge base yet.</p>
        ${may ? `<div class="acts"><button data-transfer="${esc(h.team)}|${esc(h.id)}|${esc(h.intoTeam)}" data-again>Move again to finish</button></div>` : ''}</li>`;
    }
    const kept = [h.threads ? plural(h.threads, 'thread') : '', h.follows ? plural(h.follows, 'follow') : '']
      .filter(Boolean).join(' and ');
    return `<li class="newrow merge half"><div class="nh"><span class="dot" data-type="topic"></span>
      <b>${esc(h.name)}</b> <span class="sub">of ${esc(ctx.teamName(h.team))}'s knowledge base, into</span> <b>${esc(ctx.nameOf(h.into))}</b> <span class="sub">of ${esc(ctx.teamName(h.intoTeam))}'s</span></div>
      <p class="sub facts">Half merged ${esc(String(h.at || '').slice(0, 10))}: its file is deleted, and ${esc(ctx.nameOf(h.into))} does not take it in yet.${kept ? ` Its ${esc(kept)} wait under ${esc(h.id)}.` : ''}</p>
      ${may ? `<div class="acts"><button data-new-merge="${esc(h.id)}" data-into="${esc(h.into)}" data-team="${esc(h.team)}" data-into-team="${esc(h.intoTeam)}">Merge again to finish</button></div>` : ''}</li>`;
  }

  /**
   * The section, of `ctx.data` (GET /api/topics/proposed; null while it loads, `{ error }`): its
   * toggle of the drafts on the map and the chart (`ctx.drafts`), and its four lists.
   */
  function render(ctx) {
    const d = ctx.data;
    const head = `<div class="newhead"><h3>New and proposed</h3>
      <label class="only" title="The drafts as bubbles on the map, lines on the chart and rows in the sidebar"><input type="checkbox" id="showDrafts"${ctx.drafts ? ' checked' : ''}> Drafts on the map</label></div>`;
    if (!d) return `<section class="newprop">${head}<p class="sub">Loading…</p></section>`;
    if (d.error) return `<section class="newprop">${head}<p class="hint err">${esc(d.error)}</p></section>`;
    const inSplit = new Set((d.splits || []).flatMap((s) => s.drafts));
    const drafts = (d.drafts || []).filter((x) => !inSplit.has(x.id))
      .sort((a, b) => b.threads - a.threads || a.name.localeCompare(b.name));
    const byId = new Map((d.drafts || []).map((x) => [x.id, x]));
    const note = ctx.note ? `<p class="hint${ctx.note.err ? ' err' : ''}">${esc(ctx.note.text)}</p>` : '';
    const parts = [];
    if (drafts.length) {
      parts.push(`<h4>Drafts <span class="sub">${drafts.length}</span></h4><ul class="newlist">${drafts.map((x) => draftRow(x, ctx)).join('')}</ul>`);
    }
    for (const s of d.splits || []) {
      const rows = [...s.drafts.map((id) => byId.get(id)).filter(Boolean).map((x) => draftRow(x, ctx)), ...s.parts.map(partRow)];
      if (rows.length) {
        parts.push(`<h4>${esc(s.name)} in ${esc(s.k)} parts <span class="sub">${esc(s.why.map((w) => WHY[w] || w).join(', '))}; ${esc(plural(s.threads, 'thread'))}, ${esc(plural(s.customers, 'customer'))}</span></h4>
          ${covers(s.path, ctx)}<ul class="newlist newsplit">${rows.join('')}</ul>`);
      }
    }
    if ((d.merging || []).length) {
      parts.push(`<h4>Half merged <span class="sub">${d.merging.length}</span></h4><ul class="newlist">${d.merging.map((h) => halfRow(h, ctx)).join('')}</ul>`);
    }
    if ((d.merges || []).length) {
      parts.push(`<h4>Alike enough to merge <span class="sub">${d.merges.length}</span></h4><ul class="newlist">${d.merges.map((m) => mergeRow(m, ctx)).join('')}</ul>`);
    }
    if ((d.features || []).length) {
      parts.push(`<h4>For the catalog <span class="sub">${d.features.length}</span></h4><ul class="newlist">${d.features.map((f) => featureRow(f, ctx)).join('')}</ul>`);
    }
    return `<section class="newprop">${head}${note}
      ${parts.join('') || '<p class="hint">Nothing new: the inbox proposes topics from each week\'s map, and people write drafts.</p>'}</section>`;
  }

  return {
    render, featureAsk, coverage, PART_STATES, setEsc(fn) { esc = fn; },
  };
})();
