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
 * Topics: the topic map (src/topicmap.js) for every internal user (on an ops team, or `staff`
 * on none, who find what to follow here), over GET /api/topics
 * (src/topicsapi.js), with the areas (src/areas.js) the teams author and what the viewer follows:
 * a Follow on a person, customer, area or product (ui/follow.js, as everywhere; with who follows
 * it, for whom manages a team) puts its threads in their personal view, and
 * the admin team and team managers add, rename, describe and delete areas, and the topics the
 * teams' files put under them, with their status, in the panel. What
 * the channel threads are about, found from what was said in them (the topics), drawn in three
 * dimensions (ui/topicview.js) as three kinds of bubbles, each a hierarchy (ui/topicgraph.js):
 * the topics in their areas, the people in their teams (Adobe's) or their customers (the
 * others'), and the features of the tech stack in their products (Adobe's) or vendors (the
 * others'). The topics are where the map put them, by what their threads say once who said it,
 * about what and for whom is taken out; the people and products are pulled to the topics and to
 * each other by the threads they share (ui/topicspace.js). A bubble is as big as its threads.
 *
 * A click picks a bubble, and the panel beside the map says what it is: a topic's theme, a
 * group's children, the people, customers, areas and products of its threads, its threads (each
 * a link into the inbox), and how many of them Clef gave a tag at all, which is where Clef's
 * areas miss what the threads are about. A product or technology says what else the inbox knows of
 * it (GET /api/topics/tech, src/techinfo.js): its catalog entry, the knowledge bases' entries about
 * it, the extraction rules that detect it, who follows it and the customers whose stack has it,
 * each a link to where it is changed. What is picked offers its knowledge base's agent beside the
 * page (ui/kbchat.js, as on Teams' and Customers' pages): a product's is a team's whose catalog has
 * it. Holding a group pops it into its children; holding its
 * shell or a child folds it back. A double-click shows only a bubble's threads (`only`), and on
 * nothing all of them again. Without a pick the panel has its three tabs (below). The
 * filters (a team, the kinds shown, the threads a bubble needs), the groups opened, `only` and
 * the pick are the page's address; the header brings it back as it was left. A link that picks a
 * node (a team's overview links its people's areas and products here, ui/team.js) opens its group
 * and adds its line to the chart, as a click on it does; a team's and its people's panels link
 * back to the team's overview in Teams. Rebuild clusters
 * the threads again (POST /api/topics): once the topics were last proposed a day ago or more, it
 * proposes them again as the weekly cron does (src/topicrebuild.js), and the bar follows it until
 * it is done (GET /api/topics/rebuild); else it builds a map only, and says from when it would.
 *
 * Under the graph, how much the channels talk about what is picked, week by week, and what else is
 * compared (ui/trendview.js, its global `TrendView`); in the sidebar on the left (ui/sidenav.js,
 * as Teams' and Customers'), the areas with their topics or the products with their features, one
 * list at a time (Areas | Products), as trees that fold and open as the graph's bubbles do (the
 * same `open`), each with a meter of its share and its trend: trending, declining or peaked; the
 * quiet folded at the end, and a group shut says what moved in it. Its search field finds on the
 * map too. The panel lists the docs and links rising fastest across customers, and a topic's the
 * docs and links its threads share (src/topicmap.js `topicFacts`); a click puts one on the chart.
 *
 * The topics are the tree's (GET /api/topics `tree`, src/topicpage.js): a bubble per area, topic
 * and part of the teams' files, by path, placed and named from the files, its threads Clef's
 * answers; the map's clusters, which find the drafts, are a toggle away (Clusters,
 * `view=clusters`), and an address of one from before (`topic:<n>`) is read as the file it
 * matched (`legacyLinks`). Without a pick the panel has three tabs (`overview`): Overview (the
 * rising links, where topics are missing, the products no tech stack names), Review
 * (ui/topicnew.js, GET /api/topics/proposed: the decisions ready, and those still gathering data)
 * and Manage (the areas and their topics, to follow, change and add).
 *
 * The graph's data is ui/topicgraph.js (its global `TopicGraph`), its places ui/topicspace.js
 * (`TopicSpace`), its drawing ui/topicview.js (`TopicView`); the sidebar's two lists are
 * ui/topicnav.js (`TopicNav`).
 */
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[c]));

// The kinds shown, each a hierarchy (ui/topicgraph.js).
const TYPES = [
  { id: 'topic', label: 'Topics', title: 'What the threads are about, grouped by area' },
  { id: 'person', label: 'People', title: 'Who posted, grouped by team or customer' },
  { id: 'product', label: 'Products', title: 'Products the threads are about, grouped by vendor' },
];
const TYPE = Object.fromEntries(TYPES.map((t) => [t.id, t]));
// The lists of the panel: what a node's threads are joined to.
const RELATED = [
  { id: 'tag', label: 'Areas' }, { id: 'topic', label: 'Topics' }, { id: 'person', label: 'People' },
  { id: 'org', label: 'Customers' }, { id: 'product', label: 'Products' },
];
/** The threads a bubble needs to be drawn. */
const MIN = 5;
// What the trees show: everything, or only what is trending, declining or peaked (ui/trends.js).
const LISTS = [
  { id: '', label: 'All' },
  { id: 'trending', label: 'Trending', title: 'Up against the 12 weeks before' },
  { id: 'declining', label: 'Declining', title: 'Down against the 12 weeks before' },
  { id: 'peaked', label: 'Peaked', title: 'Peaked more than four weeks ago, far below the peak now' },
];
const THREADS_SHOWN = 30;
// S2's More icon (an ActionMenu's trigger), as ui/topicnew.js and ui/tour.js draw it.
const MORE_ICON = '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="3.5" cy="8" r="1.3"/><circle cx="8" cy="8" r="1.3"/><circle cx="12.5" cy="8" r="1.3"/></svg>';

const state = {
  me: null,
  latest: null,
  available: false,
  // Every team's areas (src/areas.js), and what the viewer may change; what they follow is
  // ui/follow.js's.
  areas: [],
  may: { areas: [], rebuild: false },
  // The area being added (`{ new: true }`) or changed (`{ team, id }`), and the answer to it.
  editArea: null,
  note: null,
  error: '',
  building: false,
  // What a Rebuild does now, and what the last reconcile came to (GET /api/topics `rebuild`,
  // src/topicrebuild.js `rebuildState`).
  rebuild: null,
  // Every team's name (GET /api/topics), for the bubbles of the teams.
  teams: {},
  // The teams each Adobe person is on (GET /api/topics), for their team bubbles.
  members: null,
  // The products' icons (GET /api/topics, src/techicon.js): by technology, and by product name.
  icons: { tech: {}, product: {} },
  // Which products are Adobe's and the layer of each (GET /api/topics `catalog`), for the
  // sidebar's Products (ui/topicnav.js); null when unknown.
  catalog: null,
  q: {
    team: '', hide: [], sel: '', open: [], tl: '', only: '', view: '', drafts: false, map: '',
  },
  // The tree (GET /api/topics `tree`, src/topicpage.js): every path, and the map's threads in each
  // by Clef's answers; what the map draws, unless the clusters are asked for (`view=clusters`).
  tree: null,
  // Which file each kept map's clusters stand for (`clusters`), for an address from before.
  clusters: {},
  // Which team's knowledge base Clef would put each topic in (GET /api/topics `teamPicks`,
  // src/topicteams.js), by path; the topic whose Move to <team> asks to be clicked again.
  teamPicks: {},
  transferAsk: null,
  // How much of each area its confirmed topics cover (GET /api/topics `coverage`,
  // src/topiccoverage.js), by area: `{ threads, asked, covered, topics }`; null when unknown.
  coverage: null,
  // New and proposed (GET /api/topics/proposed): null while it loads.
  proposed: null,
  // An action under way on a draft of it (`{ id, kind }`), and what came of the last; the draft
  // being written, whose buttons wait.
  newAct: null,
  newNote: null,
  newBusy: null,
  // What an address from before was read as, said once in the panel.
  legacy: null,
  // The folds of the panel opened (`details[data-keep]`: a decision's detail, its examples, the
  // rest of the areas missing topics), kept open as the panel is drawn again.
  folds: new Set(),
  // The week of the chart whose threads the panel lists, and the terms they are for.
  week: null,
  find: '',
  hover: '',
  graph: null,
  // The graph of the team, of all its threads (`only` aside).
  whole: null,
  more: false,
  // The node a link picked, whose line is added to the chart once the trends are here (`linked`).
  link: '',
  // What GET /api/topics/tech says of a product picked (src/techinfo.js), by its query: `{ data }`,
  // `{ error }`, or `{ loading: true }` while it is asked.
  tech: new Map(),
  // The knowledge bases you read (GET /api/kb), for the agent of a team, a customer or an area
  // picked: asked the first time one is.
  bases: null,
};

// ---- the address ------------------------------------------------------------------------

/*
 * The address (src/address.js): the node picked in the path (`/inbox/topics/<node>`), what the
 * map and its threads are narrowed to in the query (whose, the list, the chart's terms, the types
 * hidden, one node's threads only), and the groups opened on the map in the fragment (`#open=`).
 */
function fromUrl() {
  const at = Address.readTopics(location.href) || Address.readTopics(Address.topicsHref());
  const p = at.query;
  state.q = {
    team: p.get('team') || '',
    tl: LISTS.some((l) => l.id === p.get('tl')) ? p.get('tl') : '',
    hide: (p.get('hide') || '').split(',').filter((t) => TYPE[t]),
    sel: at.sel || '',
    // The groups opened (ui/topicgraph.js), as their ids.
    open: at.hash.getAll('open'),
    // Only the threads of this node (a double-click on it).
    only: p.get('only') || '',
    // The map's clusters instead of the tree's topics, the drafts on the map, and the map an
    // address of a cluster was made on (`topic:<n>` is a cluster of that map).
    view: p.get('view') === 'clusters' ? 'clusters' : '',
    drafts: p.get('drafts') === '1',
    map: /^\d+$/.test(p.get('map') || '') ? p.get('map') : '',
  };
  TrendView.fromUrl(p);
}

function toUrl({ push = true } = {}) {
  const { q } = state;
  const url = Address.topicsHref({
    sel: q.sel || null,
    query: [
      ...(q.team ? [['team', q.team]] : []),
      ...(q.tl ? [['tl', q.tl]] : []),
      ...TrendView.params(),
      ...(q.hide.length ? [['hide', q.hide.join(',')]] : []),
      ...(q.only ? [['only', q.only]] : []),
      ...(q.view ? [['view', q.view]] : []),
      ...(q.drafts ? [['drafts', '1']] : []),
      // A cluster's address says its map: next week's map numbers its clusters otherwise.
      ...(q.view === 'clusters' && state.latest?.id ? [['map', String(state.latest.id)]] : []),
    ],
    hash: q.open.map((id) => ['open', id]),
  });
  if (url !== `${location.pathname}${location.search}${location.hash}`) {
    history[push ? 'pushState' : 'replaceState'](null, '', url);
  }
  Header.remember();
}

// ---- the graph's data -------------------------------------------------------------------

const map = () => state.latest?.map;
/** The map's products (maps from before them have none). */
const products = () => map().products || {};
/** A thread's product id as the graph has it: the product its entry is part of, or itself. */
const productOf = (id) => TopicGraph.productOf(map(), id);
const isCustomer = (slug) => TopicGraph.isCustomer(map(), slug);
const orgName = (slug) => map().orgs[slug]?.name || slug;
const shownTypes = () => TYPES.map((t) => t.id).filter((id) => !state.q.hide.includes(id));

/**
 * The graph for the filters (ui/topicgraph.js). An area's name is what its file says now
 * (`state.areas`), not what it was when the map was built: a rename shows at once.
 */
function graphOf() {
  const { q } = state;
  const names = Object.fromEntries(areaList().map((a) => [a.id, a.name]));
  const m = { ...map(), tags: { ...(map().tags || {}), ...names } };
  const build = (threads) => TopicGraph.build({ ...m, threads }, {
    team: q.team, shown: shownTypes(), min: MIN, open: q.open, teamName: teamLabel, members: state.members, tree: treeOpt(),
  });
  const all = build(m.threads);
  // The trends name what they compare from it, which may be outside what is shown.
  state.whole = all;
  // Only the threads of one bubble (a double-click on it), with all that they are about.
  const of = q.only && all.all.get(q.only);
  if (!of) {
    // What only its threads were shown of is not in the team's.
    q.only = '';
    return all;
  }
  const keys = new Set(of.threads.map((t) => t.key));
  return build(m.threads.filter((t) => keys.has(t.key)));
}

/** Whether the map shows the tree's topics (the files), not the clusters of the map. */
const onTree = () => state.q.view !== 'clusters' && Boolean(state.tree);
/** The tree as TopicGraph.build takes it, or null for the clusters. */
const treeOpt = () => (onTree() ? { ...state.tree, drafts: state.q.drafts } : null);

/** A team's name, for the bubbles of the teams. */
const teamLabel = (slug) => state.teams[slug] || state.me.teams?.find((t) => t.slug === slug)?.name || slug;

// ---- the map: bubbles in a space (ui/topicspace.js), drawn in 3D (ui/topicview.js) ------

/**
 * Every node's place (TopicSpace.places), of the whole map: the same whatever the filters, so a
 * bubble is where it was when a team is picked or only some threads are shown.
 */
const space = { of: null, pos: null, key: '' };
function places() {
  const key = `${onTree() ? 'tree' : 'clusters'}|${state.q.drafts}`;
  if (space.of !== state.latest || !space.pos || space.key !== key) {
    const whole = TopicGraph.build(map(), {
      shown: TYPES.map((t) => t.id), min: 1, teamName: teamLabel, members: state.members, tree: treeOpt(),
    });
    space.of = state.latest;
    space.key = key;
    space.pos = TopicSpace.places(map(), whole);
  }
  return space.pos;
}

/** Draws the graph of the filters; `refit` flies to show all of it. */
async function drawGraph({ refit = false } = {}) {
  const host = $('graph');
  if (!host) return;
  const g = graphOf();
  state.graph = g;
  const shown = TopicSpace.drawn(g, { open: new Set(state.q.open), shown: shownTypes(), min: MIN });
  $('graphEmpty').hidden = shown.items.length > 0;
  const ok = await TopicView.mount(host, {
    onPick: clickNode, onFold: holdNode, onOnly: only, onHover: tip,
  });
  if (!ok) {
    $('graphEmpty').hidden = false;
    $('graphEmpty').textContent = 'The map needs WebGL, which this browser does not support.';
    return;
  }
  // A later draw may have taken its place while three.js loaded.
  if (state.graph !== g) return;
  TopicView.draw({
    graph: g, pos: places(), open: new Set(state.q.open), shown: shownTypes(), min: MIN, glow: trending(), refit,
  });
  focus();
}

/** What is trending (ui/trends.js), which glows on the map: their ids, once the trends are in. */
function trending() {
  const moving = TrendView.moving(trendCtx());
  return new Set((moving?.trending || []).map((x) => x.key));
}

/** Marks what is picked, and what it shares threads with, or what Find finds. */
function focus() {
  TopicView.focus({ sel: state.q.sel, find: state.find.trim() });
}

/** The tooltip of what is pointed at (`id`), with what holding it does (`hold`). */
let hovering = 0;
function tip(id, ev, hold) {
  const t = $('tip');
  const n = id && state.graph?.all.get(id);
  // What is pointed at, on the chart beside what is there, a moment after; gone after it.
  if ((n ? id : '') !== state.hover) {
    clearTimeout(hovering);
    hovering = setTimeout(() => TrendView.chart({ ...trendCtx(), hover: state.hover }), 150);
  }
  state.hover = n ? id : '';
  if (!n) {
    t.hidden = true;
    return;
  }
  const acts = [
    hold?.act === 'pop' && `Hold to expand ${n.children.length}`,
    hold?.act === 'fold' && `Hold to fold into ${hold.group.label}`,
    state.q.only === id ? 'Double-click to show all' : 'Double-click to isolate',
  ].filter(Boolean);
  t.innerHTML = `<b>${esc(n.label)}</b><span class="sub">${esc(n.one)}${n.gap ? ', not in the tech stack' : ''}, ${n.threads.length} thread${n.threads.length === 1 ? '' : 's'}</span><span class="sub">${esc(acts.join('. '))}</span>`;
  t.hidden = false;
  const box = $('graph').getBoundingClientRect();
  t.style.left = `${Math.min(ev.clientX - box.left + 14, box.width - t.offsetWidth - 8)}px`;
  t.style.top = `${ev.clientY - box.top + 14}px`;
}

// ---- the panel --------------------------------------------------------------------------

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const pct = (n, of) => (of ? `${Math.round((100 * n) / of)}%` : '–');
const tagged = (threads) => threads.filter((t) => t.tags && t.tags.length).length;

/** The color of node `n`'s dot: the one it is drawn in on the map and the chart. */
const dotType = (n) => TopicSpace.colorKey(n);

/** What the threads are joined to, of one kind, the most threads first. */
function related(threads, type) {
  const counts = new Map();
  const add = (key) => counts.set(key, (counts.get(key) || 0) + 1);
  const g = state.graph;
  for (const t of threads) {
    // On the tree, the topics and areas Clef put it in (ui/topicgraph.js); else its cluster's.
    const paths = g.pathsOf ? g.pathsOf(t) : null;
    if (type === 'topic') {
      if (paths) paths.filter((p) => p.depth > 1).forEach((p) => add(p.id));
      else add(String(t.topic));
    }
    if (type === 'person') Object.keys({ ...t.staff, ...t.customers }).forEach(add);
    // The area of its topic (ui/topicgraph.js).
    if (type === 'tag') {
      if (paths) {
        const areas = paths.filter((p) => p.depth === 1);
        if (areas.length) areas.forEach((p) => add(p.id));
        else add(TopicGraph.NONE);
      } else add(g.areas[t.topic] || TopicGraph.NONE);
    }
    if (type === 'product') new Set((t.products || []).map(productOf)).forEach(add);
    if (type === 'org' && isCustomer(t.org)) add(t.org);
  }
  return [...counts].map(([key, n]) => ({ id: `${type}:${key}`, node: g.all.get(`${type}:${key}`), n }))
    .filter((r) => r.node).sort((a, b) => b.n - a.n || a.node.label.localeCompare(b.node.label));
}

function relatedList(sel, type) {
  const rows = related(sel.threads, type).filter((r) => r.id !== sel.id
    && !(sel.children || []).includes(r.id) && r.id !== sel.parent);
  if (!rows.length) return '';
  const max = rows[0].n;
  // A topic's share of its own threads (the team's), so a tag says how much of a topic it covers.
  const of = (r) => (type === 'topic' ? ` <span class="sub">of ${r.node.threads.length}</span>` : '');
  const shown = rows.slice(0, 12);
  return `<section><h3>${esc(RELATED.find((r) => r.id === type).label)} <span class="sub">${rows.length}</span></h3>
    <ul class="rel">${shown.map((r) => `<li><button class="pickr" data-sel="${esc(r.id)}" data-type="${type}">
      ${nodeMark(r.node)}<span class="nm">${esc(r.node.label)}</span>
      <span class="meter"><span class="fill" data-w="${Math.round((100 * r.n) / max)}"></span></span>
      <span class="n">${r.n}${of(r)}</span></button></li>`).join('')}</ul>
    ${rows.length > shown.length ? `<div class="sub more">and ${rows.length - shown.length} more</div>` : ''}</section>`;
}

function threadList(threads) {
  const m = map();
  const list = [...threads].sort((a, b) => b.sim - a.sim);
  const shown = state.more ? list : list.slice(0, THREADS_SHOWN);
  const link = (t) => Address.threadHref({ team: t.team, thread: t.key, org: t.org });
  const g = state.graph;
  // What it is about: on the tree, the topics Clef put it in (its deepest), else its cluster.
  const about = (t) => {
    if (!g.pathsOf) return state.q.sel.startsWith('topic:') ? '' : m.topics[t.topic]?.label || '';
    const deepest = g.pathsOf(t).filter((p) => p.depth > 1 && `topic:${p.id}` !== state.q.sel);
    return deepest.map((p) => p.name).join(', ');
  };
  return `<section><h3>Threads <span class="sub">${list.length}</span></h3>
    <ol class="threads">${shown.map((t) => `<li><a href="${esc(link(t))}" target="_blank" rel="noopener">${esc(t.title || '(no title)')}</a>
      <div class="sub">${esc([orgName(t.org), t.team, plural(t.messages, 'message'), about(t)].filter(Boolean).join(', '))}${(t.tags || []).length ? '' : ', <span class="untagged">no tag</span>'}</div></li>`).join('')}</ol>
    ${list.length > shown.length ? `<button class="link" id="moreThreads">Show all ${list.length}</button>` : ''}</section>`;
}

/** The page as ui/trendview.js sees it. */
function trendCtx() {
  return {
    graph: state.whole || state.graph,
    map: map(),
    mapId: state.latest?.id,
    team: state.q.team,
    teamName: teamLabel,
    sel: state.q.sel,
    toUrl: () => toUrl(),
    pick,
    onWeek: showWeek,
  };
}

// ---- the sidebar (ui/sidenav.js) ----------------------------------------------------------

/** What a node's trend is, at the end of its row: up, down, or down from a peak. */
function trendMark(it) {
  if (!it || !it.list) return '';
  const s = it.stats;
  const lift = Math.round((s.lift - 1) * 100);
  const [cls, mark, title] = {
    trending: ['up', '↑', `Trending: ${lift >= 0 ? '+' : ''}${lift}% against the ${Trends.BASE} weeks before`],
    declining: ['down', '↓', `Declining: ${lift}% against the ${Trends.BASE} weeks before`],
    peaked: ['peak', '↓', `Peaked in the week of ${TrendView.data.weeks[s.peak.week]}, far below that now`],
  }[it.list];
  return `<span class="trend ${cls}" title="${esc(title)}">${mark}</span>`;
}

/** What moved in a fold, while it is shut: ↑ how many rising, ↓ how many falling or past a peak. */
function movedMarks({ up, down }) {
  if (!up && !down) return '';
  return `<span class="navmoves">${up ? `<span class="navmoved up" title="${up} rising in it">↑${up}</span>` : ''}${down ? `<span class="navmoved down" title="${esc(`${down} declining or past ${down === 1 ? 'its' : 'their'} peak`)} in it">↓${down}</span>` : ''}</span>`;
}

/**
 * The sidebar's rows (ui/topicnav.js): one of its two lists, Areas or Products (`lens`, kept in
 * the browser), the areas with their topics, the products with their features, as the graph has
 * them: a group of one is that one, and a group opens and folds as its bubble does (`open`).
 * Each with a meter of its share of the active channels (of the busiest in the list; the share
 * itself in its title) and its trend, the busiest first (or by name, the sort menu); a group shut
 * with what moved in it. Filtered (the footer), only what is trending, declining or peaked, the
 * strongest first; found (the search field), what is named so, wherever it is: one list of both.
 * `{ html, lenses }`, the SegmentedControl's segments, or none for one list.
 */
function navRows() {
  const g = state.graph;
  const moving = TrendView.moving(trendCtx());
  if (!moving) {
    return { html: `<div class="navempty">${TrendView.error ? `Trends: ${esc(TrendView.error)}` : 'Loading the trends…'}</div>`, lenses: null };
  }
  const byName = SideNav.sortOf('topics') === 'name';
  const item = (n) => moving.items.get(n.id);
  const recent = (n) => item(n)?.stats.recent || 0;
  const name = (n) => n.label;
  const order = (list) => SideNav.rank(list, byName ? 'name' : 'activity', { activity: recent, name });
  // A group of more than one, or a file's with any (the tree's areas and topics, `stays`).
  const shows = (n) => Boolean(n.children) && (n.children.length > 1 || (Boolean(n.stays) && n.children.length > 0));
  const kids = (n) => (n.children || []).map((id) => g.all.get(id)).filter(Boolean);
  const nav = {
    graph: g,
    item,
    activity: recent,
    order,
    busiest: (list) => SideNav.rank(list, 'activity', { activity: recent, name }),
    byName,
    catalog: state.catalog,
    sel: state.q.sel,
    isOpen: SideNav.isOpen,
  };
  // What the meters measure against: the busiest of the list on screen.
  let max = 0;
  const row = (n, depth, sub = '') => {
    const it = item(n);
    const few = n.type === 'topic' && n.threads.length && tagged(n.threads) / n.threads.length < 0.25;
    const share = it ? TrendView.pct(100 * it.stats.share) : '';
    const title = [n.label, n.one, plural(n.threads.length, 'thread'), few && 'few threads tagged',
      share && `${share} of active channels in the last ${Trends.RECENT} weeks`].filter(Boolean).join(', ');
    const folds = depth < 2 && shows(n);
    const chev = folds
      ? `<button class="chev" data-fold="${esc(n.id)}" aria-expanded="${Boolean(n.open)}" aria-label="${n.open ? 'Fold' : 'Open'} ${esc(n.label)}"></button>`
      : '<span class="chev none" aria-hidden="true"></span>';
    return `<li class="navrow d${depth}${state.q.sel === n.id ? ' on' : ''}">${chev}<button class="pick" data-sel="${esc(n.id)}" title="${esc(title)}"${state.q.sel === n.id ? ' aria-current="true"' : ''}>
      ${nodeMark(n)}<span class="nm">${esc(n.label)}${n.draft ? ' <span class="sub">draft</span>' : ''}${sub ? ` <span class="sub">${esc(sub)}</span>` : ''}</span>
      ${trendMark(it)}${folds && !n.open ? movedMarks(TopicNav.moved(nav, kids(n))) : ''}${SideNav.meter(it?.stats.share || 0, max)}</button></li>`;
  };
  // Opened, a group's children under it, and theirs under them (a topic's parts, on the tree).
  const branch = (n, depth) => row(n, depth) + (shows(n) && n.open
    ? order(kids(n)).map((k) => branch(k, depth + 1)).join('') : '');
  // A fold of the list's (its quiet ones, the rest past its cap, a layer of the stack): what is
  // in it at the depth it is, a layer's one deeper.
  const entry = (e, depth) => {
    if (e.node) return branch(e.node, depth);
    const f = e.fold;
    const head = `<li class="navrow d${depth} navfold ${f.kind}"><button class="pick" data-nav-group="${esc(f.key)}" aria-expanded="${f.open}"${f.holds ? ' aria-disabled="true"' : ''}${f.title ? ` title="${esc(f.title)}"` : ''}>
      <span class="chev" aria-hidden="true"></span><span class="nm">${esc(f.label)}</span>${f.open ? '' : movedMarks(f.moved)}</button></li>`;
    const inner = f.kind === 'layer' ? depth + 1 : depth;
    return head + (f.open ? f.rows.map((r) => entry(r, inner)).join('') : '');
  };
  const all = [...g.all.values()];
  // What it is in, or what is in it: two of the same name (the product Commerce, its feature
  // Commerce) are told apart.
  const what = { tag: 'topics', product: 'features' };
  const parentOf = (n) => (n.parent ? `in ${g.all.get(n.parent)?.label || ''}`
    : (n.children?.length ? `${n.children.length} ${what[n.type] || ''}` : ''));
  const found = state.find.trim().toLowerCase();
  if (found || state.q.tl) {
    // A group of one is its one, listed once (ui/topicgraph.js `distinct`).
    const keys = state.q.tl ? moving[state.q.tl].map((x) => x.key)
      : all.filter((n) => ['tag', 'topic', 'product'].includes(n.type)).map((n) => n.id);
    let listed = TopicGraph.distinct(g, keys).filter((n) => ['tag', 'topic', 'product'].includes(n.type)
      && (!found || n.label.toLowerCase().includes(found)));
    // Trending and the like are the strongest first already; what is found, the busiest.
    if (byName || !state.q.tl) listed = order(listed);
    max = Math.max(0, ...listed.map((n) => item(n)?.stats.share || 0));
    const none = found ? 'Nothing is named so.' : `Nothing ${esc(state.q.tl)} now.`;
    return { html: `<ul class="navtree">${listed.map((n) => row(n, 0, parentOf(n))).join('') || `<li class="navempty">${none}</li>`}</ul>`, lenses: null };
  }
  // The groups of more than one, and what is in none (a group of one is its one).
  const rootsOf = (group, leaf) => all.filter((n) => (n.type === group && shows(n))
    || (n.type === leaf && !n.parent && !n.children));
  // On the tree, every area, with topics or none; of the clusters, the areas with any.
  const areas = g.tree ? all.filter((n) => n.type === 'tag')
    : rootsOf('tag', 'topic').filter((n) => n.type !== 'tag' || n.children.length);
  const lists = TopicNav.lenses(nav, { areas, products: rootsOf('product', 'product') });
  const lens = SideNav.lensOf('topics', TopicNav.LENSES.map((l) => l.id));
  const list = lists[lens];
  ({ max } = list);
  const empty = { areas: 'No areas yet.', products: 'No products yet.' }[lens];
  const html = list.sections.map((sec) => `${sec.head ? SideNav.head(sec.head) : ''}<ul class="navtree">${sec.rows.map((e) => entry(e, 0)).join('')}</ul>`).join('')
    || `<div class="navempty">${empty}</div>`;
  return { html, lenses: TopicNav.LENSES.map((l) => ({ ...l, count: lists[l.id].count })) };
}

/** Draws the sidebar: its rows, and its footer (what it shows, how it is sorted). */
function renderNav() {
  if (!$('navList')) return;
  // Who changes a team's areas adds one here.
  if ((state.may.areas || []).length && !$('navAdd')) {
    $('nav').querySelector('.navtop').insertAdjacentHTML('beforeend', SideNav.add('New area'));
    $('navAdd').onclick = () => {
      pick('');
      // Its form is in Manage: the panel shows it, and keeps it after.
      SideNav.setLens('topicpanel', 'manage');
      state.editArea = { new: true };
      state.note = null;
      renderPanel();
      $('areaForm')?.scrollIntoView({ block: 'nearest' });
      $('afTeam')?.focus();
    };
  }
  if (!map() || !state.graph) {
    $('navList').innerHTML = state.error ? '' : '<div class="navempty">Loading…</div>';
    $('navFoot').innerHTML = '';
    return;
  }
  // A pick in the other list (on the map, or a link) shows that list.
  if (state.q.sel !== renderNav.sel) {
    renderNav.sel = state.q.sel;
    const lens = TopicNav.lensOf(state.graph.all.get(state.q.sel));
    if (lens) SideNav.setLens('topics', lens);
  }
  const { html, lenses } = navRows();
  $('navLens').innerHTML = lenses ? SideNav.lenses('topics', lenses) : '';
  $('navLens').hidden = !lenses;
  SideNav.fill($('navList'), html);
  const tl = LISTS.find((l) => l.id === state.q.tl) || LISTS[0];
  $('navFoot').innerHTML = SideNav.foot('topics', { filter: { label: tl.id ? tl.label : 'All trends', on: Boolean(tl.id) } });
  $('navFoot').querySelector('[data-nav-sort]').dataset.detail = 'share of channels';
  SideNav.wire($('nav'), renderNav);
  $('navFoot').querySelector('[data-nav-filter]').onclick = (e) => SideNav.menu(e.currentTarget, [{
    title: 'Show',
    items: LISTS.map((l) => ({ id: l.id || 'all', label: l.id ? l.label : 'All trends', checked: state.q.tl === l.id })),
  }], (id) => {
    state.q.tl = id === 'all' ? '' : id;
    toUrl();
    renderNav();
  });
  if (!renderNav.shown && state.q.sel) SideNav.reveal($('navList'));
  renderNav.shown = true;
}

/**
 * The panel's tab without a pick: the one picked last, kept in the browser (ui/sidenav.js), but
 * Manage while its areas' form is open (ui/topicnew.js `tabFor`).
 */
const panelTab = () => TopicNew.tabFor(SideNav.lensOf('topicpanel', TopicNew.TABS), { form: Boolean(state.editArea) });

/**
 * The panel without a pick: a SegmentedControl of three tabs (Overview | Review · N | Manage,
 * N the decisions ready, src/topicpage.js `decisionOf`), kept per browser as the sidebar keeps
 * its list; a pick on the map or in the sidebar shows its details instead, as ever.
 * - **Overview**: the rising links, where topics are missing, the products no tech stack names;
 * - **Review** (ui/topicnew.js): the decisions ready, and those still gathering data;
 * - **Manage**: the areas and their topics, to follow, change and add.
 */
function overview() {
  const tab = panelTab();
  const n = state.proposed && !state.proposed.error ? TopicNew.readyCount(state.proposed) : undefined;
  const tabs = SideNav.lenses('topicpanel', [
    { id: 'overview', label: 'Overview' },
    { id: 'review', label: 'Review', count: n },
    { id: 'manage', label: 'Manage' },
  ], { label: 'Panel', cls: 'paneltabs' });
  const body = {
    overview: () => `${TrendView.risingSection(trendCtx())}${missing()}${gaps()}`,
    review: () => TopicNew.render(newCtx()),
    manage: () => areasSection(),
  }[tab]();
  return `${tabs}${legacyNote()}<div class="panetab" data-tab="${tab}">${body}</div>`;
}

/** How many of an area's threads no topic covers yet: not asked yet, or all without a topic. */
const gapOf = (c) => (!c || !c.threads ? 0 : c.topics ? c.threads - c.asked : c.threads);
/** The areas shown at first in Where topics are missing, the rest behind "+N more". */
const MISSING_SHOWN = 8;

/**
 * Where topics are missing (`state.coverage`, src/topiccoverage.js): the areas by their gap, the
 * threads Clef was not asked about their confirmed topics yet, or all of an area's threads when
 * it has none; the first MISSING_SHOWN, the rest folded. A row picks its area.
 */
function missing() {
  const names = new Map(areaList().map((a) => [a.id, a.name]));
  const list = Object.entries(state.coverage || {}).filter(([id, c]) => names.has(id) && gapOf(c) > 0)
    .map(([id, c]) => ({ id, c, gap: gapOf(c) }))
    .sort((a, b) => b.gap - a.gap || names.get(a.id).localeCompare(names.get(b.id)));
  if (!state.coverage) return '';
  const head = '<h3 title="Of each area\'s threads of the last 26 weeks: those Clef has not been asked about its confirmed topics yet, or all of them where it has no topic">Where topics are missing</h3>';
  if (!list.length) return `<section class="missing">${head}<p class="hint">Every area's threads are asked about its topics.</p></section>`;
  const max = list[0].gap;
  const row = ({ id, c, gap }) => `<li><button class="pickr" data-sel="tag:${esc(id)}" data-type="tag" title="${esc(TopicNew.coverageTitle(c))}">
      <span class="dot" data-type="tag"></span><span class="nm">${esc(names.get(id))}<span class="sub">${c.topics
  ? `${esc(plural(gap, 'thread'))} not yet asked${c.asked ? ` · ${pct(c.covered, c.asked)} covered` : ''}`
  : `${esc(plural(c.threads, 'thread'))} · no topics yet`}</span></span>
      <span class="meter"><span class="fill${c.topics ? '' : ' none'}" data-w="${Math.round((100 * gap) / max)}"></span></span>
      <span class="n">${gap}</span></button></li>`;
  const rest = list.slice(MISSING_SHOWN);
  return `<section class="missing">${head}<ul class="rel">${list.slice(0, MISSING_SHOWN).map(row).join('')}</ul>
    ${rest.length ? `<details class="gaps" data-keep="missing"${state.folds.has('missing') ? ' open' : ''}><summary>+${rest.length} more</summary><ul class="rel">${rest.map(row).join('')}</ul></details>` : ''}</section>`;
}

/** What an address from before was read as (`legacyLinks`), until another pick. */
const legacyNote = () => (state.legacy ? `<p class="hint legacy">${esc(state.legacy)}</p>` : '');

// ---- New and proposed (ui/topicnew.js) -----------------------------------------------------

/** A draft's row of New and proposed, by its path. */
const newRow = (id) => state.proposed?.drafts?.find((d) => d.id === id) || null;

/** What ui/topicnew.js draws New and proposed from. */
function newCtx() {
  const tree = treeList();
  const byId = new Map(tree.map((a) => [a.id, a]));
  const moving = TrendView.moving(trendCtx());
  return {
    data: state.proposed,
    drafts: state.q.drafts,
    act: state.newAct,
    busy: state.newBusy,
    note: state.newNote,
    readonly: Boolean(state.me.readonly),
    may: mayArea,
    nameOf: (id) => byId.get(id)?.name || id || '',
    parentOf: (id) => byId.get(id)?.parent || (String(id).includes('/') ? String(id).slice(0, String(id).lastIndexOf('/')) : null),
    row: newRow,
    // Every path once, with the teams that have a file of it: a merge's target that is no draft.
    topics: tree,
    teamName: teamLabel,
    personName: (email) => email,
    orgName,
    threadHref: (x) => Address.threadHref({ team: x.team, thread: x.key, org: x.org }),
    spark: (id) => (moving ? TrendView.spark(moving.items.get(id)) : ''),
    follow: (d) => followButton({ kind: 'area', target: d.id }, d.name, { confirm: true }),
    reviewBy,
    // Where a topic may go (not under itself, nor where it is), three levels at most.
    parents: (d) => tree.filter((a) => (a.depth || 1) < 3 && a.id !== d.parent && a.id !== d.id
      && !a.id.startsWith(`${d.id}/`) && ['confirmed', 'draft'].includes(a.status || 'confirmed')),
    // Into what beside it: in the same knowledge base (one write), or in another the viewer may
    // change too (two writes, src/topicsapi.js mergeAcross), its own first.
    siblings: (d) => state.areas.filter((a) => a.parent === d.parent && a.id !== d.id
      && (a.team === d.team || mayArea(a.team)) && ['confirmed', 'draft'].includes(a.status || 'confirmed'))
      .sort((a, b) => Number(b.team === d.team) - Number(a.team === d.team)),
    agentFor: (f) => featureAgent(f),
    // The knowledge bases of a path's files: a balance proposal's agent's.
    teamsOf: (id) => byId.get(id)?.teams || [],
    // Who may change any team's areas (a balance proposal's Dismiss), and write a team's
    // knowledge base (a prepared change's Apply and Dismiss, src/kbaccess.js).
    mayChange: (state.may.areas || []).length > 0,
    mayWrite: (team) => {
      if (!state.bases) loadBases();
      return Boolean(state.bases?.find((b) => b.kind === 'team' && b.slug === team)?.write);
    },
    commitHref: (team, commit) => Address.adminHref({
      tab: 'teams', sel: team, section: 'history', hash: { commit: String(commit).slice(0, 12) },
    }),
    isOpen: (key) => state.folds.has(key),
    // How much of an area its confirmed topics cover now: what a draft under it would add to.
    coverage: (area) => state.coverage?.[area] || null,
  };
}

/** The knowledge base whose agent a Feature proposal asks: its catalog team's, yours first. */
function featureAgent(f) {
  if (!state.bases) {
    loadBases();
    return null;
  }
  const mine = new Set((state.me.teams || []).map((t) => t.slug));
  const teams = [...(f.teams || [])].sort((a, b) => Number(mine.has(b)) - Number(mine.has(a))
    || Number(b === 'admin') - Number(a === 'admin'));
  for (const t of teams) {
    const b = state.bases.find((x) => x.kind === 'team' && x.slug === t);
    if (b) return { ...b, about: `a Feature of ${f.name}` };
  }
  return null;
}

/** GET /api/topics/proposed, again: after a change, or a follow that confirmed a draft. */
async function loadProposed() {
  try {
    const res = await fetch('/api/topics/proposed', { credentials: 'same-origin' });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || `failed (${res.status})`);
    state.proposed = body;
  } catch (e) {
    state.proposed = { error: `Could not load what is new: ${e.message}` };
  }
  if (!state.q.sel && !state.week) renderPanel();
}

/** The page's topics again (the tree, the areas), after a change of the files. */
async function reloadTopics() {
  const res = await fetch('/api/topics', { credentials: 'same-origin' }).catch(() => null);
  const body = res && res.ok ? await res.json().catch(() => null) : null;
  if (body) {
    state.areas = body.areas || state.areas;
    state.tree = body.tree || state.tree;
    state.clusters = body.clusters || state.clusters;
    state.teamPicks = body.teamPicks || state.teamPicks;
    state.coverage = body.coverage || state.coverage;
    space.pos = null;
  }
}

/**
 * POST /api/areas/move or /merge, or PUT /api/areas (a rename, a dismissal, a confirmation):
 * `[ok, body]`.
 */
async function changeTopic(path, method, body) {
  const res = await fetch(path, {
    method, credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  }).catch(() => null);
  const out = res ? await res.json().catch(() => ({})) : {};
  return [Boolean(res && res.ok), out];
}

/**
 * An action of New and proposed, done: the files written, then the page read again. A Confirm
 * holds only over the draft the page saw (`from`): one a follow confirmed meanwhile is said so.
 */
async function newAction(kind, {
  team, id, value, intoTeam,
}) {
  const d = newRow(id);
  const calls = {
    confirm: () => changeTopic('/api/areas', 'PUT', {
      team, id, status: 'confirmed', from: 'draft',
    }),
    rename: () => changeTopic('/api/areas', 'PUT', { team, id, title: value }),
    dismiss: () => changeTopic('/api/areas', 'PUT', { team, id, status: 'dismissed' }),
    move: () => changeTopic('/api/areas/move', 'POST', { team, id, under: value }),
    merge: () => changeTopic('/api/areas/merge', 'POST', {
      team, id, into: value, intoTeam: intoTeam || team,
    }),
  };
  state.newNote = { text: 'Writing…' };
  state.newBusy = id;
  renderPanel();
  const [ok, out] = await calls[kind]();
  const name = d?.name || state.areas.find((a) => a.id === id)?.name
    || state.proposed?.merging?.find((m) => m.id === id)?.name || id;
  state.newAct = null;
  state.newBusy = null;
  state.newNote = ok ? {
    text: {
      confirm: out.already ? `${name} was confirmed already.` : `Confirmed ${name}: Clef asks it as a topic, and follows catch it.`,
      rename: `Renamed ${name}.`, dismiss: `Dismissed ${name}: the inbox proposes it no more.`, move: `Moved ${name} to ${out.path}.`, merge: out.half ? out.note : `Merged ${name} into ${out.path}.`,
    }[kind],
  } : { err: true, text: out.error || 'Could not change it.' };
  if (out.areas) state.areas = out.areas;
  await reloadTopics();
  await loadProposed();
  render();
}

/**
 * A change the agent prepared, applied or dismissed (`decide`: POST /api/topics/decisions, a
 * catalog proposal's, as of the prepared change the page saw, `at`: one prepared again since is
 * a 409), or a balance proposal dismissed (`balance`: POST /api/topics/balance/dismiss, which
 * proposes it no more); then Review read again.
 */
async function decideProposal(kind, { key, at, action }) {
  const d = state.proposed || {};
  const item = [...(d.features || []), ...(d.balance || [])].find((x) => x.key === key);
  const name = item?.name || 'it';
  state.newNote = { text: action === 'apply' ? 'Applying…' : 'Dismissing…' };
  state.newBusy = key;
  renderPanel();
  const [ok, out] = kind === 'balance'
    ? await changeTopic('/api/topics/balance/dismiss', 'POST', { key })
    : await changeTopic('/api/topics/decisions', 'POST', { key, at, action });
  state.newBusy = null;
  const done = action === 'apply' ? `Applied the change to ${name}${out.commit ? ` (commit ${String(out.commit).slice(0, 12)})` : ''}.`
    : `Dismissed ${name}: it is proposed no more.`;
  state.newNote = ok ? { text: done } : {
    err: true,
    text: out.error || (out.prepared ? 'The agent prepared it again since: read it again.' : 'Could not change it.'),
  };
  await loadProposed();
}

/** The products no tech stack entry names, by their threads: what to add to it. */
function gaps() {
  const all = [...state.graph.all.values()].filter((n) => n.type === 'product');
  if (!all.length) {
    return '<h3>Products</h3><p class="hint">No products yet.</p>';
  }
  const list = all.filter((n) => n.gap).sort((a, b) => b.threads.length - a.threads.length
    || a.label.localeCompare(b.label));
  // Maps built from Clef's answers name only technologies of the tech stack: no gaps. Maps built
  // before, from Clairic's product names, have them.
  if (!list.length) return '';
  const named = all.reduce((s, n) => s + (n.gap ? 0 : n.threads.length), 0);
  const missed = list.reduce((s, n) => s + n.threads.length, 0);
  // Named in two threads or more: by two customers or more first, as products to add; by one
  // customer, folded, as those are as likely a brand or a system of theirs. Names of one thread
  // only are counted.
  const customers = (n) => new Set(n.threads.map((t) => t.org).filter(isCustomer)).size;
  const several = list.filter((n) => n.threads.length > 1);
  const shown = several.filter((n) => customers(n) > 1).slice(0, 20);
  const one = several.filter((n) => customers(n) <= 1).slice(0, 30);
  const once = list.length - several.length;
  const past = several.length - shown.length - one.length;
  const max = Math.max(1, ...[...shown, ...one].map((n) => n.threads.length));
  const rows = (nodes) => `<ul class="rel">${nodes.map((n) => `<li><button class="pickr" data-sel="${esc(n.id)}" data-type="product">
      <span class="dot" data-type="product" data-gap></span><span class="nm">${esc(n.label)}</span>
      <span class="meter"><span class="fill" data-w="${Math.round((100 * n.threads.length) / max)}"></span></span>
      <span class="n" title="${plural(customers(n), 'customer')}">${n.threads.length}</span></button></li>`).join('')}</ul>`;
  return `<h3>Not in the tech stack <span class="sub">${list.length}</span></h3>
    <p class="hint">${pct(missed, missed + named)} of the products found. Add them to a team's catalog, or as aliases of an entry.</p>
    ${shown.length ? rows(shown) : '<p class="sub">None that two customers name.</p>'}
    ${one.length ? `<details class="gaps"><summary>Named by one customer <span class="sub">${one.length}</span></summary>${rows(one)}</details>` : ''}
    ${past ? `<div class="sub more">and ${past} more named in several threads</div>` : ''}
    ${once ? `<div class="sub more">and ${once} named in one thread each</div>` : ''}`;
}

/** A group's children (its topics, people or features), by their threads; a click picks one. */
function childList(n) {
  const g = state.graph;
  const rows = (n.children || []).map((id) => g.all.get(id)).filter(Boolean)
    .sort((a, b) => b.threads.length - a.threads.length || a.label.localeCompare(b.label));
  if (!rows.length) return '';
  const max = rows[0].threads.length;
  const what = { tag: 'Topics', team: 'People', org: 'People', topic: 'Parts' }[n.type] || 'Features';
  return `<section><h3>${what} <span class="sub">${rows.length}</span></h3>
    <ul class="rel">${rows.map((c) => `<li><button class="pickr" data-sel="${esc(c.id)}" data-type="${c.type}">
      ${nodeMark(c)}<span class="nm">${esc(c.label)}</span>
      <span class="meter"><span class="fill" data-w="${Math.round((100 * c.threads.length) / max)}"></span></span>
      <span class="n">${c.threads.length}</span></button></li>`).join('')}</ul></section>`;
}

/** Open or fold: a group drawn opens, one opened folds, a child folds into its group. */
function foldButton(n) {
  const g = state.graph;
  const parent = n.parent && g.all.get(n.parent);
  if (n.children?.length && (n.type === 'org' || n.children.length > 1)) {
    return `<button class="fold" data-fold="${esc(n.id)}">${n.open ? 'Fold' : `Expand ${n.children.length}`}</button>`;
  }
  if (parent && parent.open) {
    return `<button class="fold" data-fold="${esc(parent.id)}" title="Fold back into ${esc(parent.label)}">Fold into ${esc(parent.label)}</button>`;
  }
  return '';
}

// ---- following and areas ---------------------------------------------------------------

/** What following node `n` is (PUT /api/follows): `{ kind, target }`, or null for a topic. */
function followOf(n) {
  // A person of D1 (an id); someone known only by their account (`a:<identity key>`, a customer's
  // person) by that account.
  if (n.type === 'person') {
    if (/^\d+$/.test(n.key)) return { kind: 'person', target: n.key };
    return n.key.startsWith('a:') ? { kind: 'account', target: n.key.slice(2) } : null;
  }
  if (n.type === 'org') return { kind: 'org', target: n.key };
  if (n.type === 'tag' && n.key !== TopicGraph.NONE) return { kind: 'area', target: n.key };
  // A topic of the tree by its path, as an area is (a draft's follow confirms it); a cluster none.
  if (n.type === 'topic' && n.path) return { kind: 'area', target: n.path, confirm: n.status === 'draft' };
  if (n.type === 'product' && n.key.startsWith('tech:')) return { kind: 'tech', target: n.key.slice(5) };
  return null;
}

/**
 * Node `n`'s Follow (ui/follow.js), as everywhere it is shown: '' for a topic, or before
 * /api/topics; `confirm` for a draft, which a follow confirms (Follow and confirm).
 */
const followButton = (f, label, { confirm = false } = {}) => (f ? Follow.button({ kind: f.kind, id: f.target, name: label }, { confirm: confirm || Boolean(f.confirm) }) : '');

/**
 * A draft that a follow confirmed (PUT /api/follows' `confirmed`, src/topicconfirm.js): its row
 * as the file says now, without waiting for /api/topics. Whether anything changed.
 */
function confirmedArea(c) {
  if (!c || c.pending || !c.status) return false;
  let changed = false;
  state.areas = state.areas.map((a) => {
    if (a.id !== c.path || a.team !== c.team || a.status === c.status) return a;
    changed = true;
    return {
      ...a,
      status: c.status,
      ...(c.by ? { confirmed: { by: c.by, at: c.at, via: c.via, ...(c.name ? { name: c.name } : {}) } } : {}),
    };
  });
  return changed;
}

/**
 * Every area and topic once, as Clef asks it: the admin team's, else the first team's, that is on;
 * `teams` the knowledge bases that have a file of its path (src/areas.js).
 */
function treeList() {
  const by = new Map();
  for (const a of state.areas) {
    const had = by.get(a.id);
    if (!had || (!had.enabled && a.enabled)) by.set(a.id, { ...a, teams: [...(had?.teams || []), a.team] });
    else had.teams.push(a.team);
  }
  return [...by.values()].sort((x, y) => x.name.localeCompare(y.name));
}

/** The areas, the top of the tree (the map's areas are these). */
const areaList = () => treeList().filter((a) => (a.depth || 1) === 1);

/** The statuses of a topic (src/areas.js STATUSES), as the form offers them. */
const STATUSES = ['confirmed', 'draft', 'dismissed', 'retired'];

/** May the viewer change team `team`'s areas. */
const mayArea = (team) => (state.may.areas || []).includes(team);

function areaForm() {
  const e = state.editArea;
  if (!e) return '';
  const def = e.new ? {} : state.areas.find((a) => a.team === e.team && a.id === e.id) || {};
  const teams = state.may.areas || [];
  // A topic goes under an area or a topic of any team's tree, three levels at most.
  const parents = treeList().filter((a) => (a.depth || 1) < 3);
  const status = def.status || 'confirmed';
  return `<form class="areaform" id="areaForm" autocomplete="off">
    <h3>${e.new ? 'New area or topic' : `Change ${esc(def.name || e.id)}`}</h3>
    ${e.new ? `<label class="fld"><span>In the knowledge base of</span><select id="afTeam">${teams.map((t) => `<option value="${esc(t)}">${esc(teamLabel(t))}</option>`).join('')}</select></label>
      <label class="fld"><span>Under</span><select id="afUnder"><option value="">Nothing: an area</option>${parents.map((a) => `<option value="${esc(a.id)}">${esc(a.id)}: ${esc(a.name)}</option>`).join('')}</select></label>
      <label class="fld"><span>Id (lowercase letters, digits and -)</span><input id="afId" required pattern="[a-z][a-z0-9-]*" maxlength="40"></label>` : ''}
    <label class="fld"><span>Status</span><select id="afStatus">${STATUSES.map((x) => `<option value="${x}"${x === status ? ' selected' : ''}>${x}</option>`).join('')}</select></label>
    <label class="fld"><span>Name</span><input id="afTitle" required maxlength="80" value="${esc(def.name || '')}"></label>
    <label class="fld"><span>Threads about…</span><textarea id="afWhat" rows="3" required maxlength="500">${esc(def.what || '')}</textarea></label>
    ${e.new ? '' : `<label class="only"><input type="checkbox" id="afOn"${def.enabled === false ? '' : ' checked'}> On</label>`}
    <p class="hint">Changes apply as threads are labeled again.</p>
    <div class="acts"><button class="primary" type="submit">${e.new ? 'Add' : 'Save'}</button>
      <button type="button" id="afCancel">Cancel</button>
      ${e.new ? '' : `<button type="button" class="danger" id="afDelete"${e.confirm ? ' data-confirm' : ''}>${e.confirm ? 'Delete for good' : 'Delete'}</button>`}</div>
  </form>`;
}

async function saveArea(method, body) {
  const res = await fetch('/api/areas', {
    method, credentials: 'same-origin', redirect: 'manual', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  }).catch(() => null);
  const out = res ? await res.json().catch(() => ({})) : {};
  if (res && res.ok) {
    state.areas = out.areas || state.areas;
    state.editArea = null;
    state.note = { text: method === 'DELETE' ? 'Deleted.' : 'Saved.' };
    // The bubbles take the areas' names as they are now: drawn again.
    render();
    return;
  }
  state.note = { err: true, text: out.error || 'Could not save.' };
  renderPanel();
}

/** What the agent changed in a review, as the Topics page says it (src/topicreviews.js). */
const REVIEW_SAYS = [
  ['question', 'The agent changed the question'],
  ['merged', 'The agent merged a draft into it'],
  ['moved', 'The agent moved it here'],
  ['title', 'The agent renamed it'],
];

/**
 * The line beside a draft its knowledge base's agent reviewed (`a.review`): what it changed,
 * linking its commit in the knowledge base's history, or that it is reviewing it, or that it
 * left it as it was; its closing sentences in the title.
 */
function reviewBy(a) {
  const r = a.review;
  if (!r) return '';
  if (r.state === 'open') return ' <span class="sub">the agent is reviewing it</span>';
  const says = REVIEW_SAYS.find(([k]) => (r.changed || []).includes(k));
  const note = [r.from ? `Was ${r.from}.` : '', r.note || ''].filter(Boolean).join(' ');
  if (says && r.commit) {
    const href = Address.adminHref({
      tab: 'teams', sel: a.team, section: 'history', hash: { commit: r.commit.slice(0, 12) },
    });
    return ` <a class="sub" href="${esc(href)}" title="${esc(`Commit ${r.commit.slice(0, 12)}, ${String(r.at || '').slice(0, 10)}. ${note}`)}">${esc(says[1])}</a>`;
  }
  if (r.state === 'done') {
    return ` <span class="sub" title="${esc(note || 'Left as it was')}">reviewed by the agent</span>`;
  }
  return '';
}

/**
 * Where Clef would put topic `a` (`state.teamPicks`, src/topicteams.js), when that is the knowledge
 * base of a team that has no file of it: `{ team, p, runner, runner_p, by }`, or null.
 */
function pickOf(a) {
  const p = (a.depth || 1) > 1 ? state.teamPicks?.[a.id] : null;
  return p && p.team && !(a.teams || [a.team]).includes(p.team) ? p : null;
}

/** Why Clef would put topic `a` in another team's knowledge base (`pickOf`), said in full. */
function pickWhy(p) {
  const n = (x) => (typeof x === 'number' ? x.toFixed(2) : '?');
  const why = p.by === 'clef'
    ? `Clef answered ${n(p.p)} that it is the work of ${teamLabel(p.team)}${p.runner ? `, ${n(p.runner_p)} of ${teamLabel(p.runner)}` : ''}`
    : `Most of its threads are filed under ${teamLabel(p.team)}, and Clef was sure of no other`;
  return `Clef would put this in ${teamLabel(p.team)}: ${why}. Decided ${String(p.at || '').slice(0, 10)}; nothing moves by itself.`;
}

/**
 * Move to <team>, for who may change the topics of both teams (src/topicsapi.js transferArea): an
 * item of the row's More actions menu that asks, and in the row then Move for good, which moves
 * its file, and Cancel (`state.transferAsk`).
 */
function moveTo(a) {
  const p = pickOf(a);
  if (!p || state.me.readonly || !mayArea(a.team) || !mayArea(p.team)) return { item: '', ask: '' };
  const attr = `data-transfer="${esc(a.team)}|${esc(a.id)}|${esc(p.team)}"`;
  const title = `Its file goes from ${poss(teamLabel(a.team))} knowledge base to ${poss(teamLabel(p.team))}, at the same path: its follows and Clef's answers stay`;
  return {
    item: `<button type="button" role="menuitem" ${attr} title="${esc(title)}">Move to ${esc(teamLabel(p.team))}…</button>`,
    ask: state.transferAsk === a.id ? `<span class="askmove"><button type="button" class="danger" ${attr} data-again title="${esc(title)}">Move for good</button>
      <button type="button" data-transfer-cancel>Cancel</button></span>` : '',
  };
}

/** Moves topic `id` of `team`'s knowledge base to `to`'s (POST /api/areas/transfer). */
async function transferArea(team, id, to) {
  state.transferAsk = null;
  state.note = { text: 'Moving…' };
  renderPanel();
  const [ok, out] = await changeTopic('/api/areas/transfer', 'POST', { team, id, to });
  const name = state.areas.find((a) => a.id === id)?.name || id;
  state.note = ok ? { text: `Moved ${name} to ${poss(teamLabel(to))} knowledge base.` }
    : { err: true, text: out.error || 'Could not move it.' };
  // Said in Review too, whose Move again to finish it may have been.
  state.newNote = state.note;
  if (out.areas) state.areas = out.areas;
  await reloadTopics();
  await loadProposed();
  render();
}

/**
 * Where a topic came from, a line each, for its row's title in Manage: who confirmed it, the
 * cluster the inbox found it in, the agent's review, and where Clef would put it.
 */
function provenance(a) {
  const day = (x) => String(x || '').slice(0, 10);
  const out = [];
  if ((a.status || 'confirmed') === 'confirmed' && a.confirmed?.by) {
    out.push(`Confirmed by ${a.confirmed.name || a.confirmed.by} on ${day(a.confirmed.at)}${a.confirmed.via === 'follow' ? ', by following it' : ''}`);
  }
  // A topic the cron proposed (src/topicdrafts.js): how many threads and customers its cluster had.
  if (a.found) {
    out.push(`Found by the inbox on ${day(a.found.at)}, ${plural(a.found.threads, 'thread')}, ${plural(a.found.customers, 'customer')} (the last map that found it)`);
  }
  const r = a.review;
  if (r?.state === 'open') out.push('The agent is reviewing it');
  else if (r) {
    const says = REVIEW_SAYS.find(([k]) => (r.changed || []).includes(k));
    const note = [r.from ? `Was ${r.from}.` : '', r.note || ''].filter(Boolean).join(' ');
    out.push(`${says ? says[1] : 'Reviewed by the agent, left as it was'}${r.at ? ` on ${day(r.at)}` : ''}${note ? `: ${note}` : ''}`);
  }
  const p = pickOf(a);
  if (p) out.push(pickWhy(p));
  return out;
}

/**
 * Manage: the areas, and under each the topics the teams' files put under it (src/areas.js),
 * their threads on this map, how much of each area its confirmed topics cover (`state.coverage`),
 * their status, and where each came from in its name's title (`provenance`); on each row a
 * compact Follow, and a More actions menu of what the viewer may do with it: Change, Move to
 * <team>, and the agent's change in its knowledge base's history. A topic under no team's area
 * is listed at the end, orphaned. New area or topic under it.
 */
function areasSection() {
  const g = state.graph;
  const count = (id) => g.all.get(`tag:${id}`)?.threads.length || 0;
  const topics = (id) => g.all.get(`tag:${id}`)?.children?.length || 0;
  const tree = treeList();
  const list = areaList();
  const may = (state.may.areas || []).length;
  const note = state.note ? `<p class="hint${state.note.err ? ' err' : ''}">${esc(state.note.text)}</p>` : '';
  const under = (id) => tree.filter((a) => a.parent === id);
  const confirmed = (a) => (a.status || 'confirmed') === 'confirmed';
  const flags = (a) => [
    [a.enabled ? '' : 'off', 'Off: Clef does not ask it'],
    [confirmed(a) ? '' : a.status, `Its status is ${a.status}`],
    [a.orphaned ? 'orphaned' : '', `No team has ${a.parent}, the area it is under`],
  ].filter(([f]) => f).map(([f, title]) => ` <span class="chip" title="${esc(title)}">${esc(f)}</span>`).join('');
  const row = (a) => {
    const team = a.teams.find(mayArea);
    const depth = a.depth || 1;
    const title = [depth === 1 ? a.what : `${a.id}: ${a.what}`, ...provenance(a)].filter(Boolean).join('\n');
    const name = depth === 1
      ? `<button class="link pickr-a" data-sel="tag:${esc(a.id)}" title="${esc(title)}">${esc(a.name)}</button>`
      : `<span title="${esc(title)}">${esc(a.name)}</span>`;
    const cls = [a.enabled && confirmed(a) ? '' : 'off', depth > 1 ? `nested d${depth}` : ''].filter(Boolean).join(' ');
    // A follow of a draft confirms it; a dismissed or retired topic is in no follow (src/follows.js).
    const draft = a.status === 'draft';
    const follow = (confirmed(a) || draft) && a.enabled
      ? Follow.button({ kind: 'area', id: a.id, name: a.name }, { confirm: draft, compact: true }) : '';
    const move = moveTo(a);
    const r = a.review;
    const says = r?.commit && REVIEW_SAYS.find(([k]) => (r.changed || []).includes(k));
    const items = [
      team ? `<button type="button" role="menuitem" data-edit-area="${esc(team)}|${esc(a.id)}">Change…</button>` : '',
      move.item,
      says ? `<a role="menuitem" href="${esc(Address.adminHref({
        tab: 'teams', sel: a.team, section: 'history', hash: { commit: r.commit.slice(0, 12) },
      }))}">See the agent's change</a>` : '',
    ].filter(Boolean);
    const menu = `areamenu-${esc(a.id)}`;
    const more = items.length ? `<button type="button" class="newmore" popovertarget="${menu}" aria-haspopup="menu"
        aria-label="${esc(`More actions for ${a.name}`)}" title="More actions">${MORE_ICON}</button>
      <div class="newmenu" id="${menu}" popover role="menu" aria-label="${esc(`More actions for ${a.name}`)}">${items.join('')}</div>` : '';
    return `<tr${cls ? ` class="${cls}"` : ''} data-topic="${esc(a.id)}"><td>${name}${flags(a)}${move.ask}</td>
      <td class="n">${depth === 1 ? topics(a.id) || '–' : '–'}</td>
      <td class="n"${depth === 1 && count(a.id) ? '' : ' title="No threads on this map"'}>${depth === 1 ? count(a.id) || '–' : '–'}</td>
      <td class="n">${(depth === 1 && TopicNew.coverage(state.coverage?.[a.id])) || '–'}</td>
      <td class="acts"><span class="rowacts">${follow}${more}</span></td></tr>${under(a.id).map(row).join('')}`;
  };
  const orphans = tree.filter((a) => a.orphaned);
  return `<h3>Areas <span class="sub">${list.length}</span></h3>
    ${note}${areaForm()}
    <table class="topics areas"><thead><tr><th>Area</th><th class="n">Topics</th><th class="n">Threads</th><th class="n" title="Of each area's threads of the last 26 weeks that Clef was asked about its confirmed topics, the share it put in one">Covered</th><th aria-label="Actions"></th></tr></thead><tbody>${list.map(row).join('')}${orphans.map(row).join('')}</tbody></table>
    ${may && !state.editArea ? '<button id="newArea">New area or topic</button>' : ''}`;
}

// ---- a product: its catalog, knowledge, extraction rules and agent (src/techinfo.js) -----

/** The technologies of product node `n` (its own, or its features'), and its name: the query. */
function techQuery(n) {
  if (n.type !== 'product') return null;
  const own = (x) => (x.key.startsWith('tech:') ? [x.key.slice(5)] : []);
  const kids = (n.children || []).map((id) => state.graph.all.get(id)).filter(Boolean);
  const tech = [...new Set([...own(n), ...kids.flatMap(own)])].sort();
  const q = new URLSearchParams();
  for (const id of tech) q.append('tech', id);
  q.set('name', n.label);
  return { tech, key: q.toString() };
}

/** What the panel has of product node `n`: asked once (and again after the agent answers). */
function techOf(n) {
  const query = techQuery(n);
  if (!query) return null;
  const had = state.tech.get(query.key);
  if (had) return had;
  const entry = { loading: true };
  state.tech.set(query.key, entry);
  fetch(`/api/topics/tech?${query.key}`, { credentials: 'same-origin', redirect: 'manual' })
    .then(async (res) => {
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error || `failed (${res.status})`);
      return body;
    })
    .then((data) => Object.assign(entry, { loading: false, data }))
    .catch((e) => Object.assign(entry, { loading: false, error: e.message }))
    .then(() => {
      if (state.tech.get(query.key) !== entry) return;
      const sel = state.q.sel && state.graph?.all.get(state.q.sel);
      if (sel && techQuery(sel)?.key === query.key) renderPanel();
    });
  return entry;
}

/** A page of Teams or Customers (ui/admin.js): an overview, or a section of it. */
function adminHref(kind, slug, { section = null, path = null } = {}) {
  return Address.adminHref({
    tab: kind === 'org' ? 'orgs' : 'teams', sel: slug, section, path,
  });
}
/** A file of a knowledge base, in its editor. */
const kbHref = (kind, slug, path) => adminHref(kind, slug, { section: 'kb', path });
const linkTo = (href, text, title = '') => (href
  ? `<a href="${esc(href)}"${title ? ` title="${esc(title)}"` : ''}>${esc(text)}</a>` : esc(text));

/** What the agent is asked from the panel: questions about product `name`, and its asks. */
function productAsks(n, info) {
  const name = n.label;
  const ids = (info?.tech || []).map((t) => t.tech);
  return {
    examples: {
      write: [
        `What does the knowledge base say about ${name}, and what is missing?`,
        `Read the recent threads about ${name} and add what the knowledge base does not have yet.`,
        `Which known issues of ${name} come up again and again, and are they written down?`,
      ],
      read: [
        `What does the knowledge base say about ${name}?`,
        `Which customers use ${name}, and what do they ask about it?`,
        `What are the most common problems with ${name}, and their fixes?`,
      ],
    },
    rule: `Suggest an extraction rule that detects ${name}${ids.length ? ` (${ids.join(', ')})` : ''} in messages: a link, a hostname, a header or an error that only it has. Try it on its recent threads before you add it.`,
    entry: `Read the recent threads about ${name} and write what the knowledge base is missing about it: its known issues, how customers set it up, and who knows it.`,
    // The record of it: its catalog file, written out (its frontmatter is what Clef is asked).
    record: (path, team) => `Write ${path}, the catalog entry for ${name} in ${team}'s knowledge base, as the record of what we know of it: what it is and what customers use it for with Adobe's products, how it is usually set up, its known issues and their fixes, who knows it best, and links to the entries of the knowledge base about it. Read the recent threads about ${name} first. Keep its frontmatter as it is.`,
    catalog: `${name} comes up in threads but no catalog entry names it. Find the threads that name it, and add it to the catalog (products/) as what it is, or its name to the aliases of the entry that covers it.`,
  };
}

/** The knowledge base whose agent the panel offers for node `n`, with what it is about. */
function agentOf(n) {
  if (!n) return null;
  if (n.type === 'product') {
    const t = techOf(n);
    const a = t?.data?.agents?.[0];
    return a ? { ...a, about: n.label, examples: productAsks(n, t.data).examples } : null;
  }
  if (!state.bases) {
    loadBases();
    return null;
  }
  const find = (kind, slug) => state.bases.find((b) => b.kind === kind && b.slug === slug);
  // A team's and a customer's own, by the name the map has.
  if (['team', 'org'].includes(n.type)) {
    const b = find(n.type, n.key);
    return b ? { ...b, name: n.label } : null;
  }
  if (n.type === 'tag') {
    // An area is in the knowledge base of the teams that have its file: yours first.
    const teams = areaList().find((a) => a.id === n.key)?.teams || [];
    const mine = new Set((state.me.teams || []).map((t) => t.slug));
    const slug = [...teams].sort((a, b) => Number(mine.has(b)) - Number(mine.has(a)))
      .find((t) => find('team', t));
    const b = slug && find('team', slug);
    return b ? { ...b, about: `the area ${n.label}` } : null;
  }
  return null;
}

/** The knowledge bases you read (GET /api/kb), once. */
let basesAsked = false;
function loadBases() {
  if (basesAsked) return;
  basesAsked = true;
  fetch('/api/kb', { credentials: 'same-origin', redirect: 'manual' })
    .then((res) => (res.ok ? res.json() : { bases: [] }))
    .catch(() => ({ bases: [] }))
    .then((body) => {
      state.bases = (body.bases || []).map((b) => ({
        repo: b.repo, kind: b.kind, slug: b.slug, name: b.name, write: Boolean(b.write ?? b.may),
      }));
      renderPanel();
    });
}

/**
 * The agent's sidebar (ui/kbchat.js), as the pick has one: the knowledge base of what is picked;
 * a pick without one (a topic, a person) keeps the one before, and its conversation.
 */
function syncAgent(n) {
  const a = agentOf(n);
  if (a) KbChat.show(a);
}

/** Its Ask: the agent's sidebar opened, about it. */
function askButton(n) {
  const a = agentOf(n);
  if (!a) return '';
  const title = `Ask ${a.name}'s knowledge-base agent${a.about ? ` about ${a.about}` : ''}`;
  return `<button class="ask" id="askAgent" title="${esc(title)}">
    <svg viewBox="0 0 16 16" aria-hidden="true" fill="currentColor"><path d="M3 2.5h10a1.5 1.5 0 0 1 1.5 1.5v5.5A1.5 1.5 0 0 1 13 11H8l-3.2 2.6V11H3a1.5 1.5 0 0 1-1.5-1.5V4A1.5 1.5 0 0 1 3 2.5z"/></svg>Ask the agent</button>`;
}
/**
 * A button that opens the agent with `text` in its box: a change to its knowledge base, so only
 * for who may have it changed (its team, src/kbaccess.js `mayWrite`).
 */
const askFor = (n, text, label) => (agentOf(n)?.write
  ? `<button class="link askfor" data-ask="${esc(text)}">${esc(label)}</button>` : '');

/** "Edge ops'", "Admin's". */
const poss = (name) => `${name}${/s$/i.test(name) ? '\'' : '\'s'}`;

// A catalog entry that says no more than the tech stack did, before the catalog (src/catalog.js).
const STUB = /as the tech stack had it before the catalog\.?/i;
/** Whether a catalog entry's markdown says little: what an agent should write. */
const thin = (body) => String(body || '').replace(STUB, '').replace(/[#*_`>\-\s]+/g, ' ').trim().length < 160;

/** Where a link of file `from` in a knowledge base goes: another of its files, or null for elsewhere. */
function kbLink(href, from) {
  if (!href || /^[a-z][a-z0-9+.-]*:|^\/\/|^#/i.test(href)) return null;
  const [path] = href.split('#');
  if (!/\.(md|dot)$/i.test(path)) return null;
  // Rooted (`/reference/x.md`, or `products/…` as the catalog writes them), else beside it.
  const top = path.startsWith('/') || /^(products|issues|reference|playbooks|decisions|incidents|contacts|sites|projects|customer|tech-stack|product-areas|areas)\//.test(path);
  const segs = top ? [] : from.split('/').slice(0, -1);
  for (const seg of path.replace(/^\//, '').split('/')) {
    if (seg === '..') segs.pop();
    else if (seg && seg !== '.') segs.push(seg);
  }
  return segs.join('/');
}

/**
 * A knowledge base's file as the panel shows it: its markdown rendered as a file is (its lines
 * wrapped, ui/markdown.js `soft`), its links to other files of it into its editor, no images
 * (theirs are paths of the knowledge base).
 */
function fileHtml(body, { kind, slug, path }) {
  if (!globalThis.Markdown) return `<p>${esc(body)}</p>`;
  return Markdown.render(String(body || '').replace(/^#[ \t]+.*(?:\r?\n)+/, ''), { soft: true })
    .replace(/<img\b[^>]*>/g, '')
    .replace(/<a [^>]*href="([^"]*)"[^>]*>/g, (m, href) => {
      const to = kbLink(href.replace(/&amp;/g, '&'), path);
      return to ? `<a href="${esc(kbHref(kind, slug, to))}" title="${esc(to)}">` : m;
    });
}

/**
 * What a team's catalog file of it says, the record of it in that knowledge base: its markdown,
 * folded past a few lines, and where it is. `ask`: what the agent is asked when it says little.
 */
function record(team, entry, { n, ask }) {
  const path = entry.path || team.path;
  const where = `${linkTo(adminHref('team', team.team), team.name, `${poss(team.name)} overview`)}${/s$/i.test(team.name) ? '\'' : '\'s'} catalog: ${linkTo(kbHref('team', team.team, path), path, `Open in ${team.name}'s knowledge base`)}`;
  const little = thin(entry.body);
  const body = little && STUB.test(entry.body) ? '' : fileHtml(entry.body, { kind: 'team', slug: team.team, path });
  return `<div class="tk-record">
    <p class="sub tk-where">${where}${team.enabled === false ? ' (off there)' : ''}</p>
    ${body ? `<div class="tk-md${little ? '' : ' folded'}" id="rec-${esc(team.team)}">${body}</div>
      ${little ? '' : `<button class="link tk-more" data-unfold="rec-${esc(team.team)}">Show all</button>`}
      ${entry.truncated ? `<p class="sub">${linkTo(kbHref('team', team.team, path), 'Open the full entry')}</p>` : ''}` : ''}
    ${little ? `<p class="hint">${body ? 'This entry is short.' : 'This entry is empty.'} ${ask ? askFor(n, ask, 'Ask the agent to write the entry') : ''}</p>` : ''}
  </div>`;
}

/** The teams whose catalog has it, with their records: the agent's own first. */
/**
 * The team whose record of it the panel shows first: the one that says the most, of those that
 * say something; else the agent's, to have it written; else the first.
 */
function firstRecord(teams, agent, entryOf = (t) => t.entry) {
  const withEntry = teams.filter((t) => entryOf(t));
  const said = withEntry.filter((t) => !thin(entryOf(t).body))
    .sort((a, b) => entryOf(b).body.length - entryOf(a).body.length);
  return said[0] || withEntry.find((t) => t.team === agent?.slug) || withEntry[0] || null;
}

function records(n, teams, { agent, ask, entryOf = (t) => t.entry }) {
  const withEntry = teams.filter((t) => entryOf(t));
  const first = firstRecord(teams, agent, entryOf);
  if (!first) {
    // Files of knowledge bases the viewer does not read: whose they are, no more.
    return teams.length ? `<p class="sub facts">In the catalog of ${teams.map((t) => esc(t.name)).join(', ')}</p>` : '';
  }
  const others = withEntry.filter((t) => t !== first);
  const unread = teams.filter((t) => !entryOf(t) && t !== first);
  // The record the agent asked writes is its own knowledge base's.
  return `${record(first, entryOf(first), { n, ask: first.team === agent?.slug ? ask(first) : null })}
    ${others.map((t) => `<details class="tk-other"><summary>${esc(poss(t.name))} entry</summary>${record(t, entryOf(t), { n, ask: null })}</details>`).join('')}
    ${unread.length ? `<p class="sub facts">Also in the catalog of ${unread.map((t) => esc(t.name)).join(', ')}</p>` : ''}`;
}

/** What the catalog says of it: what Clef is asked, its names, and the teams' records of it. */
function catalogSection(n, info, asks) {
  const leaf = info.tech.length === 1 && !n.children?.length ? info.tech[0] : null;
  const agent = info.agents?.[0];
  if (leaf) {
    const names = leaf.aliases.filter((a) => a.toLowerCase() !== leaf.name.toLowerCase());
    const facts = [
      leaf.kind && leaf.kind.toLowerCase(),
      leaf.vendor && leaf.vendor !== leaf.name && `by ${leaf.vendor}`,
      leaf.product && leaf.product !== leaf.name && `in ${leaf.product}`,
      leaf.layer && `${leaf.layer} layer`,
    ].filter(Boolean);
    // What Clef is asked, as the record shown words it: each team's file of it is its own.
    const shown = firstRecord(leaf.teams, agent) || leaf.teams[0];
    const asked = shown.description || leaf.description;
    return `<section class="tk-cat"><h3>In the catalog</h3>
      ${records(n, leaf.teams, { agent, ask: (t) => asks.record(t.path, t.name) })}
      ${asked ? `<p class="theme">${esc(asked)}${leaf.teams.length > 1 ? ` <span class="sub">(${esc(poss(shown.name))} description)</span>` : ''}</p>` : ''}
      ${names.length ? `<p class="chips facts"><span class="sub">Also called</span>${names.map((a) => `<span class="ps-chip tech">${esc(a)}</span>`).join('')}</p>` : ''}
      ${facts.length ? `<p class="sub facts">${esc(facts.join(', '))}</p>` : ''}</section>`;
  }
  if (!info.tech.length) return '';
  // A product of features: its record, and whose catalogs its features are in.
  const teams = new Map();
  for (const t of info.tech) {
    for (const x of t.teams) {
      const had = teams.get(x.team) || { ...x, n: 0 };
      had.n += 1;
      teams.set(x.team, had);
    }
  }
  const p = info.product;
  const pTeam = p && {
    team: p.team, name: p.teamName, readable: p.readable, path: p.path, enabled: true,
  };
  return `<section class="tk-cat"><h3>In the catalog <span class="sub">${plural(info.tech.length, 'technology', 'technologies')}</span></h3>
    ${p ? records(n, [pTeam], { agent, ask: (t) => asks.record(t.path, t.name), entryOf: () => p.entry }) : ''}
    ${p?.description && p.description !== p.title ? `<p class="theme">${esc(p.description)}</p>` : ''}
    <p class="sub facts">Features in the catalog of ${[...teams.values()].sort((a, b) => b.n - a.n)
    .map((t) => `${linkTo(adminHref('team', t.team), t.name)} <span class="n">${t.n}</span>`).join(', ')}</p></section>`;
}

/** The knowledge bases' entries about it, as the search finds them. */
function knowledgeSection(n, info, asks) {
  const rows = info.knowledge;
  const head = `<h3>Knowledge base <span class="sub">${rows.length}</span></h3>`;
  if (!rows.length) {
    return `<section class="tk-kb">${head}<p class="hint">No entries yet.
      ${askFor(n, asks.entry, 'Ask the agent to write what is missing')}</p></section>`;
  }
  return `<section class="tk-kb">${head}<ul class="kbhits">${rows.map((k) => `<li>
      ${linkTo(kbHref(k.kind, k.slug, k.path), k.title || k.path, k.path)}
      <div class="sub">${esc([k.type, k.kind === 'org' ? `${k.name}, a customer` : k.name].filter(Boolean).join(', '))}</div>
      ${k.description ? `<div class="sub desc">${esc(k.description)}</div>` : ''}</li>`).join('')}</ul></section>`;
}

/** The extraction rules that detect it, each a link to its team's rules. */
function rulesSection(n, info, asks) {
  const { rules } = info;
  const hidden = info.hiddenRules ? `<div class="sub more">and ${plural(info.hiddenRules, 'rule')} of teams whose knowledge base you do not read</div>` : '';
  const head = `<h3>Extraction rules <span class="sub">${rules.length}</span></h3>`;
  if (!rules.length) {
    return `<section class="tk-rules">${head}<p class="hint">No rules yet.
      ${info.tech.length ? askFor(n, asks.rule, 'Ask the agent for one') : ''}</p>${hidden}</section>`;
  }
  return `<section class="tk-rules">${head}<ul class="rules">${rules.map((r) => `<li${r.enabled ? '' : ' class="off"'}>
      ${linkTo(adminHref('team', r.team, { section: 'extraction' }), r.name, `${r.teamName}'s extraction rules`)}
      <span class="sub">${esc(r.teamName)}${r.enabled ? '' : ', off'}</span>
      ${r.pattern === null ? '<div class="sub">a script</div>' : `<code title="${esc(`/${r.pattern}/${r.flags}`)}">/${esc(r.pattern)}/${esc(r.flags)}</code>`}</li>`).join('')}</ul>${hidden}</section>`;
}

/** Who follows it, and the customers whose stack drawing has it. */
function whoSection(info) {
  const { follows, stacks } = info;
  const teams = follows.teams.map((t) => `<a class="ps-chip" href="${esc(adminHref('team', t.team))}">${esc(t.name)}</a>`);
  const followed = teams.length || follows.people ? `<section class="tk-who"><h3>Followed by</h3>
    <p class="chips">${teams.join('')}${follows.people ? `<span class="sub">${teams.length ? 'and ' : ''}${plural(follows.people, 'person', 'people')}</span>` : ''}</p></section>` : '';
  const drawn = stacks.length ? `<section class="tk-stacks"><h3>In customers' stacks <span class="sub">${stacks.length + info.moreStacks}</span></h3>
    <p class="chips">${stacks.map((s) => `<a class="ps-chip" href="${esc(adminHref('org', s.org))}" title="${esc(s.parts.map((x) => x.name).join(', '))}">${esc(s.name)}</a>`).join('')}
      ${info.moreStacks ? `<span class="sub">and ${info.moreStacks} more</span>` : ''}</p></section>` : '';
  return followed + drawn;
}

/** A product's sections: the catalog, the knowledge bases, the rules, who follows and uses it. */
function productSections(n) {
  const t = techOf(n);
  if (!t) return '';
  if (t.loading) return '<p class="sub tk-wait">Reading the catalog and the knowledge bases…</p>';
  if (t.error) return `<p class="hint err">Could not load the catalog: ${esc(t.error)}</p>`;
  const info = t.data;
  const asks = productAsks(n, info);
  const gap = !info.tech.length ? `<p class="hint gap">Not in any catalog.
    ${askFor(n, asks.catalog, 'Ask the agent to add to the catalog')}</p>` : '';
  // A rule detects a technology of the catalog: none without one.
  const rules = info.tech.length || info.rules.length ? rulesSection(n, info, asks) : '';
  return `${gap}${catalogSection(n, info, asks)}${knowledgeSection(n, info, asks)}${rules}${whoSection(info)}`;
}

/** A product node's icon (src/techicon.js): a technology's, or the product a group is; or none. */
function iconOf(n) {
  if (n?.type !== 'product' || n.gap) return null;
  const url = n.key.startsWith('tech:') ? state.icons.tech?.[n.key.slice(5)]
    : n.key.startsWith('group:') && state.icons.product?.[n.key.slice(6)];
  return /^\/api\/tech-icon\/[a-z0-9-]+\/[0-9a-f]{40}$/.test(url || '') ? url : null;
}

/** A node's mark in the lists: its type's dot, or a product's icon where it has one. */
function nodeMark(n) {
  const url = iconOf(n);
  if (url) return `<img class="dot pico" src="${esc(url)}" alt="" loading="lazy" data-type="product">`;
  return `<span class="dot" data-type="${dotType(n)}"${n.gap ? ' data-gap' : ''}></span>`;
}

function details(n) {
  const m = map();
  const topic = n.type === 'topic' ? m.topics[Number(n.key)] : null;
  const org = n.type === 'org' ? m.orgs[n.key] : null;
  const parentOf = n.parent && map() && state.graph.all.get(n.parent);
  const facts = [
    `${n.one}${parentOf ? ` in ${parentOf.label}` : ''}`,
    plural(n.threads.length, 'thread'),
    ...(topic ? [`cohesion ${topic.cohesion}`] : []),
    ...(org ? [org.type] : []),
    ...(n.type === 'product' && n.gap ? ['not in the tech stack'] : []),
    ...(n.type === 'product' && !n.gap && !n.key.startsWith('group:') ? [`tech stack: ${products()[n.key]?.name}`] : []),
    ...(n.type === 'tag' ? [] : [`${pct(tagged(n.threads), n.threads.length)} tagged`]),
  ];
  const others = RELATED.map((t) => t.id).filter((t) => t !== n.type || t === 'person');
  // An area's file, and on the tree a topic's: what Clef asks, its status, who changes it.
  const area = n.type === 'tag' || (state.graph.tree && n.type === 'topic')
    ? treeList().find((a) => a.id === n.key) : null;
  const team = area && area.teams.find(mayArea);
  const parent = n.parent && map() && state.graph.all.get(n.parent);
  // A team, and an Adobe person on one, have the team's overview in Teams (ui/team.js).
  const teamSlug = n.type === 'team' ? n.key : (n.type === 'person' && parent?.type === 'team' ? parent.key : null);
  const teamLink = teamSlug && !teamSlug.startsWith('_')
    ? `<p class="sub facts"><a href="${esc(adminHref('team', teamSlug))}">${esc(n.type === 'team' ? 'The team\'s overview in Teams' : `${teamLabel(teamSlug)}'s overview in Teams`)}</a></p>` : '';
  const head = iconOf(n) ? `<img class="pico big" src="${esc(iconOf(n))}" alt="">` : `<span class="dot" data-type="${dotType(n)}"></span>`;
  return `<div class="head">${head}<div>
      <h2>${esc(n.label)}</h2></div><button class="close" id="unpick" aria-label="Back to the topics" title="Back to the topics">✕</button></div>
    ${legacyNote()}
    ${followButton(followOf(n), n.label) || foldButton(n) || team || askButton(n) ? `<div class="acts">${followButton(followOf(n), n.label)}${foldButton(n)}${team ? `<button data-edit-area="${esc(team)}|${esc(area.id)}">Change</button>` : ''}${askButton(n)}</div>` : ''}
    ${area && state.editArea && !state.editArea.new && state.editArea.id === area.id ? areaForm() : ''}
    ${area?.what ? `<p class="theme">Threads about ${esc(area.what)}</p>` : ''}
    ${area && (area.status || 'confirmed') !== 'confirmed' ? `<p class="sub facts">A ${esc(area.status)} topic${area.status === 'draft' ? ': in no follow\'s catch and no count until it is confirmed' : ''}</p>` : ''}
    ${topic && topic.theme ? `<p class="theme">${esc(topic.theme)}</p>` : ''}
    <p class="sub facts">${facts.map(esc).join(', ')}</p>
    ${teamLink}
    ${TrendView.summary(TrendView.moving(trendCtx())?.items.get(n.id), n.id)}
    ${topic ? TrendView.factsSection(topic.facts, trendCtx()) : ''}

    ${n.type === 'topic' && !tagged(n.threads) ? '<p class="hint gap">None of these threads has a tag.</p>' : ''}
    ${n.type === 'product' ? '' : childList(n)}
    ${n.type === 'product' ? `${productSections(n)}${childList(n)}` : ''}
    ${others.map((t) => relatedList(n, t)).join('')}
    ${threadList(n.threads)}`;
}

function renderPanel() {
  const panel = $('panel');
  if (!panel) return;
  // Another pick fades in (ui/app.js); the panel is made again with the page's body.
  Swap.watch(panel, () => state.q.sel);
  const n = state.q.sel && state.graph.all.get(state.q.sel);
  // The same subject made again (a group opened or folded, a list switched) stays where it was
  // scrolled to; another starts at its top.
  const subject = state.week ? `week:${state.week.week}` : state.q.sel || `tab:${panelTab()}`;
  const same = panel.dataset.subject === subject;
  const top = panel.scrollTop;
  panel.dataset.subject = subject;
  if (state.week) {
    renderNav();
    panel.innerHTML = state.week.html || '<div class="empty">Loading…</div>';
    panel.scrollTop = same ? top : 0;
    return;
  }
  renderNav();
  panel.innerHTML = n ? details(n) : overview();
  syncAgent(n);
  // The meters' fill, as wide as its share: a class per tenth (ui/spectrum-topics.css).
  for (const f of panel.querySelectorAll('.fill[data-w]')) f.classList.add(`w${Math.max(1, Math.round(Number(f.dataset.w) / 10))}`);
  panel.scrollTop = same ? top : 0;
}

// ---- the page ---------------------------------------------------------------------------

function pick(id) {
  state.legacy = null;
  // A draft picked (New and proposed) while the drafts are off the map: on it, then picked.
  if (id && onTree() && !state.graph?.all.has(id) && !state.q.drafts
    && state.tree.paths.some((p) => Address.topicNode(p.id) === id && p.status === 'draft')) {
    state.q.drafts = true;
    state.q.sel = id;
    toUrl();
    render();
    return;
  }
  state.q.sel = id;
  state.more = false;
  // A child picked in the panel or found shows: its group opens.
  const n = id && state.graph?.all.get(id);
  const parent = n?.parent && state.graph.all.get(n.parent);
  const opened = parent && !parent.open;
  if (opened) state.q.open = [...state.q.open, parent.id];
  state.week = null;
  // Its line joins the chart's, and stays when another is picked (ui/trendview.js).
  if (id && TrendView.data) TrendView.add(id, trendCtx());
  toUrl();
  if (opened) drawGraph();
  renderPanel();
  focus();
  TrendView.chart(trendCtx());
}

/** The threads of a week of the chart, in the panel; Back or a pick ends it. */
async function showWeek(week, terms) {
  state.week = { week };
  renderPanel();
  try {
    const html = await TrendView.weekThreads(week, terms, trendCtx());
    if (state.week?.week === week) state.week.html = html;
  } catch (e) {
    if (state.week?.week === week) state.week.html = `<div class="hint err">${esc(e.message)}</div>`;
  }
  renderPanel();
}

/** Opens group `id`, or folds it back. */
function fold(id) {
  const { q } = state;
  q.open = q.open.includes(id) ? q.open.filter((x) => x !== id) : [...q.open, id];
  // What was in it folds with it.
  if (!q.open.includes(id)) {
    const kids = new Set(state.graph.all.get(id)?.children || []);
    if (kids.has(q.sel)) q.sel = id;
  }
  toUrl();
  drawGraph();
  renderPanel();
}

/** A click on the map: a bubble is picked, or unpicked; nothing unpicks. */
function clickNode(id) {
  pick(id && id !== state.q.sel ? id : '');
}

/** A bubble held: a group opens (and is picked), or an opened one folds (TopicView). */
function holdNode(id, act) {
  if (act === 'pop') {
    state.q.sel = id;
    if (TrendView.data) TrendView.add(id, trendCtx());
  }
  fold(id);
  if (act === 'pop') TrendView.chart(trendCtx());
}

/**
 * A double-click: only the threads of node `id`, with all they are about (a group opened, to show
 * what is in it); none, all of them again.
 */
function only(id) {
  const { q } = state;
  if (!id && !q.only) return;
  q.only = id;
  const n = id && state.graph.all.get(id);
  if (n && TopicSpace.opens(n) && !q.open.includes(id)) q.open = [...q.open, id];
  if (id) q.sel = id;
  state.week = null;
  toUrl();
  render({ refit: true });
}

function renderBar() {
  const m = map();
  $('bar').hidden = !m && !state.available;
  // Every team (GET /api/topics), by name; one with no thread in the map (none with
  // MIN_MESSAGES, or none since it was built) is there, but not to be picked.
  const inMap = new Set(m ? m.threads.map((t) => t.team) : []);
  const teams = [...new Set([...Object.keys(state.teams), ...inMap])]
    .sort((a, b) => teamLabel(a).localeCompare(teamLabel(b), undefined, { sensitivity: 'base' }));
  $('team').innerHTML = `<option value="">All teams</option>${teams.map((t) => {
    const none = !inMap.has(t) && t !== state.q.team;
    return `<option value="${esc(t)}"${t === state.q.team ? ' selected' : ''}${none ? ' disabled' : ''}>${esc(teamLabel(t))}${none ? ' (no threads in this map)' : ''}</option>`;
  }).join('')}`;
  $('team').disabled = !m;
  $('types').innerHTML = TYPES.map((t) => `<button data-type="${t.id}" aria-pressed="${!state.q.hide.includes(t.id)}" title="${esc(t.title)}"${m ? '' : ' disabled'}>
    <span class="dot" data-type="${t.id}"></span>${esc(t.label)}</button>`).join('');
  // The clusters of the map, instead of the tree's topics: what finds the drafts.
  $('view').hidden = !m || !state.tree;
  $('view').setAttribute('aria-pressed', String(state.q.view === 'clusters'));
  const of = state.q.only && state.graph?.all.get(state.q.only);
  $('only').hidden = !of;
  $('only').innerHTML = of ? `<span class="dot" data-type="${dotType(of)}"></span>Only ${esc(of.label)}<span class="s2-cross" aria-hidden="true"></span>` : '';
  $('only').title = 'Show all the threads again (or double-click on nothing in the map)';
  $('find').disabled = !m;
  $('names').innerHTML = m && state.graph ? [...state.graph.all.values()].map((n) => `<option value="${esc(n.label)}">${esc(n.one)}</option>`).join('') : '';
  const built = state.latest;
  $('built').textContent = built ? `Built ${ago(built.built_at)}${built.built_by === 'cron' ? '' : ` by ${built.built_by}`}` : '';
  const r = state.rebuild;
  const [said, more] = reconcileText(r);
  $('reconcile').textContent = said;
  $('reconcile').title = more;
  $('reconcile').hidden = !said;
  $('rebuild').hidden = !state.may.rebuild;
  $('rebuild').disabled = state.building || !state.available || Boolean(r?.asked);
  const verb = built ? 'Rebuild' : 'Build';
  let text = verb;
  let title = 'Topic maps are not set up for this inbox';
  if (state.building) {
    text = 'Building…';
  } else if (r?.asked) {
    text = 'Proposing topics…';
    title = `A rebuild ${r.asked.by ? `${r.asked.by} asked for ` : ''}${ago(r.asked.at)} builds a map, reconciles it and splits its big topics`;
  } else if (state.available && r?.reconciles) {
    text = `${verb} and propose topics`;
    title = 'Builds a new topic map, then reconciles it with the topic files and splits the big topics, as the weekly cron does: it proposes draft topics. It takes a few minutes.';
  } else if (state.available && r) {
    text = `${verb} map only`;
    title = `Builds a new topic map only (about 30 s): topics were proposed ${r.last ? `from a map ${ago(r.last.at)}` : 'lately'}, and a rebuild proposes them again ${until(r.next)} (${new Date(r.next).toLocaleString()}).${r.cron ? ` The weekly cron proposes them ${until(r.cron)}.` : ''}`;
  } else if (state.available) {
    title = 'Rebuild the topic map (about 30 s)';
  }
  $('rebuild').textContent = text;
  $('rebuild').title = title;
  $('rebuild').classList.toggle('primary', !built);
}

/**
 * What the bar says of the topics proposed (`r`, GET /api/topics `rebuild`): `[text, title]`. A
 * Rebuild under way, the reconcile of the newest reconciled map while it runs, then what it came
 * to (the drafts written since, as the cron writes them), or a Rebuild that came to nothing.
 */
function reconcileText(r) {
  if (!r) return ['', ''];
  const last = r.last;
  if (r.asked && !r.asked.map) return ['Proposing topics: building the map…', `Asked ${ago(r.asked.at)}`];
  if (last?.state === 'splitting') {
    return ['Splitting the big topics…', `Reconciled ${ago(last.at)}: ${plural(last.report?.candidates || 0, 'candidate')}. The big topics are split in a job of their own: the page says what it came to once it is done`];
  }
  if (r.asked || last?.state === 'reconciling') {
    return ['Reconciling…', 'The map is reconciled with the topic files, then its big topics split: the page says what it came to once it is done'];
  }
  if (r.failed) return [`The last rebuild proposed no topics: ${r.failed.error}`, `Ended ${ago(r.failed.at)}`];
  if (!last) return ['', ''];
  if (last.state === 'unfinished') {
    return [`No report of the last reconcile, of the map of ${ago(last.built_at)}`, 'Its reconcile did not finish, or the map is from before reconciles were reported'];
  }
  const rep = last.report || {};
  const split = rep.split || {};
  const parts = [
    plural(rep.candidates || 0, 'candidate'),
    last.state === 'unsplit' ? 'the split did not run' : plural(split.split || 0, 'split'),
    `${plural(last.written, 'draft')} written${last.pending ? ` (${last.pending} in the works)` : ''}`,
  ];
  const title = [
    `Reconciled ${ago(last.at)}: ${rep.matched ?? 0} clusters matched a topic file, ${rep.missed ?? 0} drafts matched none, ${rep.once ?? 0} clusters found once (a candidate the next time), ${(rep.proposed || 0)} proposed as Features.`,
    last.state === 'unsplit' ? `The split did not run: ${split.error || 'its job stopped before it'}.` : `${plural(split.candidates || 0, 'topic')} split into draft parts, ${plural(split.proposed || 0, 'technology', 'technologies')} into proposed Features.`,
    rep.ms != null ? `The reconcile took ${rep.ms} ms${split.ms != null ? `, the split ${split.ms} ms` : ''}.` : '',
  ].filter(Boolean).join(' ');
  return [`Topics proposed ${ago(last.at)}: ${parts.join(', ')}`, title];
}

/** How long until `iso`, said as `ago` says how long since. */
function until(iso) {
  const s = (Date.parse(iso) - Date.now()) / 1000;
  if (s < 60) return 'now';
  if (s < 5400) return `in ${Math.round(s / 60)} minutes`;
  if (s < 129600) return `in ${Math.round(s / 3600)} hours`;
  return `in ${Math.round(s / 86400)} days`;
}

/**
 * While a Rebuild or a reconcile is under way, its state again every POLL_MS (GET
 * /api/topics/rebuild, without the map); once it is done, the page again, with the new map.
 */
const POLL_MS = 10000;
let watching = 0;
function watchRebuild() {
  const busy = (r) => Boolean(r?.asked || ['reconciling', 'splitting'].includes(r?.last?.state));
  clearTimeout(watching);
  if (!busy(state.rebuild)) return;
  watching = setTimeout(async () => {
    const res = await fetch('/api/topics/rebuild', { credentials: 'same-origin' }).catch(() => null);
    const body = res && res.ok ? await res.json().catch(() => null) : null;
    if (body?.rebuild) {
      const was = state.rebuild;
      state.rebuild = body.rebuild;
      renderBar();
      if (busy(was) && !busy(body.rebuild)) {
        load();
        return;
      }
    }
    watchRebuild();
  }, POLL_MS);
}

function ago(iso) {
  const s = (Date.now() - Date.parse(iso)) / 1000;
  if (s < 90) return 'just now';
  if (s < 5400) return `${Math.round(s / 60)} minutes ago`;
  if (s < 129600) return `${Math.round(s / 3600)} hours ago`;
  return `${Math.round(s / 86400)} days ago`;
}

function render({ refit = false } = {}) {
  const body = $('body');
  if (state.error && !map()) {
    body.innerHTML = `<div class="empty err">${esc(state.error)}</div>`;
    renderBar();
    renderNav();
    return;
  }
  if (!map()) {
    body.innerHTML = state.available
      ? '<div class="empty">No topic map yet.</div>'
      : '<div class="empty">Topic maps are not set up for this inbox.</div>';
    renderBar();
    renderNav();
    return;
  }
  if (!$('graph')) {
    body.innerHTML = `<div class="split">
      <div class="col"><div class="card graph" id="graph"><div class="empty" id="graphEmpty" hidden>Nothing to draw: show more kinds, or fewer shared threads.</div>
        <p class="sub how">Drag to rotate, scroll to zoom, hold a bubble to expand.</p>
        <div class="tip" id="tip" hidden></div>
        ${TrendView.card()}</div></div>
      <aside class="card panel" id="panel"></aside></div>
      ${state.error ? `<div class="hint err">${esc(state.error)}</div>` : ''}`;
    TrendView.wire(trendCtx);
    // The chart is as wide as the map: drawn again as that changes, the agent's sidebar opening
    // or closing beside the page too (not only the window).
    let sizing = 0;
    new ResizeObserver(() => {
      cancelAnimationFrame(sizing);
      sizing = requestAnimationFrame(() => {
        if (map()) TrendView.drawChart(trendCtx());
      });
    }).observe($('graph'));
  }
  drawGraph({ refit });
  if (state.q.sel && !state.graph.all.has(state.q.sel)) state.q.sel = '';
  // What is picked shows on the map: a link here to a feature or a person (a team's overview,
  // ui/team.js) opens its group, as a pick in the panel does.
  const picked = state.q.sel && state.graph.all.get(state.q.sel);
  const group = picked?.parent && state.graph.all.get(picked.parent);
  if (group && !group.open) {
    state.q.open = [...state.q.open, group.id];
    toUrl({ push: false });
    drawGraph();
  }
  linked();
  renderBar();
  renderPanel();
  TrendView.chart(trendCtx());
}

/**
 * A link that picks a node (`sel` without `tq`, from a team's overview): its line joins the chart's
 * once both the map and the trends are here, as a pick's does. Once.
 */
function linked() {
  if (!state.link || !TrendView.data || !state.graph) return;
  const id = state.link;
  state.link = '';
  if (state.q.sel === id) {
    TrendView.add(id, trendCtx());
    toUrl({ push: false });
  }
}

async function load() {
  state.link = new URLSearchParams(location.search).has('tq') ? '' : state.q.sel;
  // The trends come along; the map is drawn without waiting for them.
  TrendView.load().then(() => {
    linked();
    if (map() && $('panel')) {
      renderPanel();
      TrendView.chart(trendCtx());
      TopicView.trending(trending());
    }
  });
  try {
    const res = await fetch('/api/topics', { credentials: 'same-origin', redirect: 'manual' });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || `failed (${res.status})`);
    state.latest = body.latest;
    state.available = body.available;
    state.areas = body.areas || [];
    Follow.set(body.follows || null);
    state.may = body.may || state.may;
    state.teams = body.teams || {};
    state.members = body.members || null;
    state.icons = body.icons || { tech: {}, product: {} };
    state.catalog = body.catalog || null;
    state.tree = body.tree || null;
    state.clusters = body.clusters || {};
    state.coverage = body.coverage || null;
    state.rebuild = body.rebuild || null;
    state.teamPicks = body.teamPicks || {};
    state.error = '';
    legacyLinks();
    watchRebuild();
  } catch (e) {
    state.error = e.message;
  }
  render({ refit: true });
  loadProposed();
}

/** Whether `id` is a cluster's (`topic:3`), as the page's addresses named them before the tree. */
const clusterId = (id) => Address.clusterOf(id) !== null;

/**
 * The addresses from before the tree, and of the clusters (`topic:<n>`, in the pick, `only`,
 * `open` and the chart's terms): each read as the file its cluster matched (src/topicpage.js
 * `clusterPaths`), of the map the address says (`map`) or else the newest, the one the page has
 * always read a cluster's number of; one with none shows the map's clusters (`view=clusters`),
 * where it is. A cluster of a map no longer kept, and none now, is not picked: never another one.
 */
function legacyLinks() {
  const { q } = state;
  const ids = [q.sel, q.only, ...q.open, ...String(TrendView.terms || '').split(',').map((t) => t.trim())]
    .filter(clusterId);
  if (!ids.length || !state.latest) return;
  const newest = String(state.latest.id);
  const of = q.map || newest;
  // An address of the clusters themselves (`view=clusters`) of the newest map is what it says.
  if (q.view === 'clusters' && of === newest) return;
  const matched = state.clusters[of] || {};
  const pathOf = (id) => matched[Address.clusterOf(id)]?.path || null;
  const known = state.tree ? new Set(state.tree.paths.map((p) => p.id)) : new Set();
  const to = (id) => {
    if (!clusterId(id)) return id;
    const p = pathOf(id);
    if (p && known.has(p)) {
      const row = state.tree.paths.find((x) => x.id === p);
      if (row && !row.counted) q.drafts = true;
      return Address.topicNode(p);
    }
    return of === newest ? id : null;
  };
  const unresolved = ids.filter((id) => {
    const t = to(id);
    return t && clusterId(t);
  });
  const gone = ids.filter((id) => to(id) === null);
  if (unresolved.length) {
    // Clusters of the newest map no file stands for: shown as the clusters they are.
    q.view = 'clusters';
    state.legacy = 'This address is of a cluster of the topic map, which no topic file stands for: it is shown on the map\'s clusters (Clusters, above). They are found again every week.';
    return;
  }
  q.view = '';
  q.sel = q.sel ? to(q.sel) || '' : '';
  q.only = q.only ? to(q.only) || '' : '';
  q.open = q.open.map(to).filter(Boolean);
  TrendView.mapTerms((t) => to(t));
  q.map = '';
  state.legacy = gone.length
    ? 'This address is of a cluster of a topic map that is gone: it is no topic now, and nothing is picked for it.'
    : 'This address was of a cluster of the topic map: it is shown as the topic file that cluster matched.';
  toUrl({ push: false });
}

async function rebuild() {
  // One that proposes topics is a queue job's (src/topicrebuild.js): asked, then followed.
  const proposes = Boolean(state.rebuild?.reconciles);
  state.building = true;
  renderBar();
  if (!proposes) $('body').classList.add('busy');
  try {
    const res = await fetch('/api/topics', { method: 'POST', credentials: 'same-origin' });
    const body = await res.json().catch(() => ({}));
    if (body.rebuild) state.rebuild = body.rebuild;
    if (res.status === 202 || res.status === 409) {
      state.building = false;
      renderBar();
      watchRebuild();
      return;
    }
    if (!res.ok) throw new Error(body.error || `failed (${res.status})`);
    state.latest = body.latest;
    state.error = '';
    // Its threads have other topics now.
    TrendView.reload().then(() => render());
    // A new map: its clusters are other ones, so are the places (the tree's topics stay).
    space.pos = null;
    if (clusterId(state.q.sel)) state.q.sel = '';
    if (clusterId(state.q.only)) state.q.only = '';
    toUrl({ push: false });
  } catch (e) {
    if (proposes) {
      state.rebuild = { ...state.rebuild, failed: { at: new Date().toISOString(), error: e.message } };
    } else {
      state.error = `Could not build the map: ${e.message}`;
    }
  }
  state.building = false;
  $('body').classList.remove('busy');
  $('body').innerHTML = '';
  render({ refit: true });
}

function change(fn) {
  fn(state.q);
  toUrl();
  render();
}

function wire() {
  $('team').onchange = (ev) => change((q) => { q.team = ev.target.value; });
  $('types').onclick = (ev) => {
    const b = ev.target.closest('button[data-type]');
    if (!b) return;
    change((q) => {
      const t = b.dataset.type;
      q.hide = q.hide.includes(t) ? q.hide.filter((x) => x !== t) : [...q.hide, t];
      if (q.hide.length === TYPES.length) q.hide = q.hide.filter((x) => x !== t);
    });
  };
  // One search: what it names lights up on the map as you type, a name picked from the list is
  // picked, and Enter puts it on the chart (words, ~a phrase, names, separated by commas).
  $('find').oninput = (ev) => {
    state.find = ev.target.value;
    const exact = state.graph && [...state.graph.all.values()].find((n) => n.label === state.find);
    if (exact) {
      state.find = '';
      ev.target.value = '';
      pick(exact.id);
    } else {
      focus();
    }
    renderNav();
  };
  $('find').onkeydown = (ev) => {
    if (ev.key !== 'Enter' || !ev.target.value.trim()) return;
    TrendView.compare(ev.target.value, trendCtx());
    state.find = '';
    ev.target.value = '';
    focus();
    renderNav();
  };
  $('rebuild').onclick = rebuild;
  $('only').onclick = () => only('');
  // The map's clusters, or the tree's topics: picks, groups opened and lines of the other go.
  $('view').onclick = () => change((q) => {
    q.view = q.view === 'clusters' ? '' : 'clusters';
    // A topic of the tree is no cluster, nor the other way round; an area is a bubble of both.
    const other = (id) => /^topic:/.test(id || '') && (q.view === 'clusters' ? !clusterId(id) : clusterId(id));
    if (other(q.sel)) q.sel = '';
    if (other(q.only)) q.only = '';
    q.open = q.open.filter((id) => !other(id));
    TrendView.mapTerms((t) => (other(t) ? null : t));
    space.pos = null;
  });

  // The sidebar: a row picks, its chevron opens or folds the group (as holding its bubble does).
  $('nav').addEventListener('click', (ev) => {
    const folding = ev.target.closest('button[data-fold]');
    if (folding) {
      fold(folding.dataset.fold);
      return;
    }
    const target = ev.target.closest('button[data-sel]');
    if (target) pick(target.dataset.sel);
  });
  $('body').addEventListener('click', (ev) => {
    const target = ev.target.closest('[data-sel]');
    if (target && !target.closest('svg')) pick(target.dataset.sel);
    if (ev.target.closest('#unpick')) pick('');
    // A doc or a link of the panel's: on the chart, as a term (ui/trendview.js).
    const term = ev.target.closest('.docs button[data-term]');
    if (term) TrendView.compare(term.dataset.term, trendCtx());
    // The agent's sidebar, about what is picked: opened, or with a question in its box.
    if (ev.target.closest('#askAgent')) KbChat.open();
    const unfold = ev.target.closest('button[data-unfold]');
    if (unfold) {
      $(unfold.dataset.unfold)?.classList.remove('folded');
      unfold.remove();
    }
    const asking = ev.target.closest('button[data-ask]');
    if (asking) KbChat.ask(asking.dataset.ask);
    if (ev.target.closest('#unweek')) {
      state.week = null;
      renderPanel();
    }
    if (ev.target.closest('#moreThreads')) {
      state.more = true;
      renderPanel();
    }
    const folding = ev.target.closest('button[data-fold]');
    if (folding) {
      const id = folding.dataset.fold;
      fold(id);
      // Its button, made again, keeps the focus, and the page stays where it was.
      $('panel')?.querySelector(`button.fold[data-fold="${CSS.escape(id)}"]`)?.focus({ preventScroll: true });
    }
    const transfer = ev.target.closest('button[data-transfer]');
    if (transfer) {
      const [team, id, to] = transfer.dataset.transfer.split('|');
      if (state.transferAsk === id || 'again' in transfer.dataset) {
        transferArea(team, id, to);
      } else {
        state.transferAsk = id;
        renderPanel();
      }
    }
    if (ev.target.closest('[data-transfer-cancel]')) {
      state.transferAsk = null;
      renderPanel();
    }
    const edit = ev.target.closest('button[data-edit-area]');
    if (edit) {
      const [team, id] = edit.dataset.editArea.split('|');
      state.editArea = { team, id };
      state.note = null;
      renderPanel();
    }
    // New and proposed (ui/topicnew.js): an action opened (from its More actions menu, or
    // Dismiss), cancelled, or done at once (Confirm). An opened one's form has the focus.
    const act = ev.target.closest('button[data-new-act]');
    if (act) {
      state.newAct = { id: act.dataset.id, kind: act.dataset.newAct };
      state.newNote = null;
      renderPanel();
      $('newActForm')?.querySelector('input, select, button[type="submit"]')?.focus();
    }
    const confirming = ev.target.closest('button[data-new-confirm]');
    if (confirming && !confirming.disabled) {
      state.newAct = null;
      newAction('confirm', { team: confirming.dataset.team, id: confirming.dataset.newConfirm });
    }
    if (ev.target.closest('[data-new-cancel]')) {
      state.newAct = null;
      renderPanel();
    }
    const merging = ev.target.closest('button[data-new-merge]');
    if (merging) {
      newAction('merge', {
        team: merging.dataset.team, id: merging.dataset.newMerge, value: merging.dataset.into, intoTeam: merging.dataset.intoTeam,
      });
    }
    const askingNew = ev.target.closest('button[data-new-ask]');
    if (askingNew) {
      // A catalog proposal's agent, or a balance proposal's (of the knowledge bases of its path).
      const key = askingNew.dataset.newAsk;
      const f = (state.proposed?.features || []).find((x) => x.key === key);
      const b = !f && (state.proposed?.balance || []).find((x) => x.key === key);
      // The team whose agent prepared it first, then the knowledge bases of its path.
      const by = String(b?.decision?.prepared?.by || '').replace(/^agent:/, '');
      const teams = b ? [...new Set([...(by ? [by] : []), ...(treeList().find((a) => a.id === b.path)?.teams || [])])] : null;
      const base = f ? featureAgent(f) : b && featureAgent({ teams, name: b.name || b.path });
      if (base) {
        KbChat.show(base);
        const p = b?.decision?.prepared;
        KbChat.ask(f ? TopicNew.featureAsk(f) : p ? TopicNew.applyAsk(p, `the topics under ${b.level || 'the areas'}`)
          : `The Topics page proposes evening out the topics under ${b.level || 'the areas'}: ${b.kind === 'merge' ? 'a merge' : 'a split'} of ${b.name || b.path}. Read the topics and their threads, and say whether it should be done. Name no customer in what you write.`);
      }
    }
    // A prepared change applied or dismissed, and a balance proposal dismissed.
    const deciding = ev.target.closest('button[data-new-decide]');
    if (deciding && !deciding.disabled) {
      decideProposal('decide', { key: deciding.dataset.key, at: deciding.dataset.at, action: deciding.dataset.newDecide });
    }
    const unbalancing = ev.target.closest('button[data-new-balance-dismiss]');
    if (unbalancing && !unbalancing.disabled) {
      decideProposal('balance', { key: unbalancing.dataset.newBalanceDismiss, action: 'dismiss' });
    }
    // The panel's tabs (Overview | Review | Manage), kept in the browser: the other, from its top.
    const tab = ev.target.closest('button[data-nav-lens="topicpanel"]');
    if (tab && tab.getAttribute('aria-pressed') !== 'true') {
      // Another tab leaves the areas' form that held the panel on Manage.
      state.editArea = null;
      SideNav.setLens('topicpanel', tab.dataset.id);
      renderPanel();
      $('panel')?.querySelector(`[data-nav-lens="topicpanel"][data-id="${CSS.escape(tab.dataset.id)}"]`)?.focus({ preventScroll: true });
    }
    if (ev.target.closest('#newArea')) {
      state.editArea = { new: true };
      state.note = null;
      renderPanel();
    }
    if (ev.target.closest('#afCancel')) {
      state.editArea = null;
      renderPanel();
    }
    if (ev.target.closest('#afDelete')) {
      const e = state.editArea;
      // Asked in the page, not a native dialog: a second click deletes.
      if (!e.confirm) {
        e.confirm = true;
        renderPanel();
      } else {
        saveArea('DELETE', { team: e.team, id: e.id });
      }
    }
  });
  // The More actions menu of a draft (ui/topicnew.js), S2's Menu: its first item has the focus
  // when it opens, the arrow keys, Home and End move it (Escape closes it, as a popover).
  $('body').addEventListener('toggle', (ev) => {
    if (ev.target.matches?.('.newmenu') && ev.newState === 'open') ev.target.querySelector('[role="menuitem"]')?.focus();
    // A fold of the panel opened or shut stays so as the panel is drawn again.
    const keep = ev.target.matches?.('details[data-keep]') && ev.target.dataset.keep;
    if (keep) {
      if (ev.target.open) state.folds.add(keep);
      else state.folds.delete(keep);
    }
  }, true);
  $('body').addEventListener('keydown', (ev) => {
    const menu = ev.target.closest?.('.newmenu');
    if (!menu || !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(ev.key)) return;
    const items = [...menu.querySelectorAll('[role="menuitem"]')];
    const i = items.indexOf(ev.target);
    const to = {
      ArrowDown: (i + 1) % items.length, ArrowUp: (i - 1 + items.length) % items.length, Home: 0, End: items.length - 1,
    }[ev.key];
    ev.preventDefault();
    items[to]?.focus();
  });
  // The drafts on the map, the chart and the sidebar, or not.
  $('body').addEventListener('change', (ev) => {
    if (ev.target.id !== 'showDrafts') return;
    change((q) => { q.drafts = ev.target.checked; });
  });
  $('body').addEventListener('submit', (ev) => {
    if (ev.target.id === 'newActForm') {
      ev.preventDefault();
      const f = ev.target.dataset;
      // A merge's target is `team:path` (ui/topicnew.js): it may be another knowledge base's.
      const into = /^([^:]*):(.*)$/.exec($('naInto')?.value || '');
      const value = {
        rename: $('naName')?.value.trim(), move: $('naUnder')?.value, merge: into?.[2],
      }[f.kind];
      if (f.kind !== 'dismiss' && !value) return;
      newAction(f.kind, {
        team: f.team, id: f.id, value, intoTeam: into?.[1] || f.team,
      });
      return;
    }
    if (ev.target.id !== 'areaForm') return;
    ev.preventDefault();
    const e = state.editArea;
    const title = $('afTitle').value.trim();
    const what = $('afWhat').value.trim();
    const status = $('afStatus').value;
    if (e.new) {
      const id = [$('afUnder').value, $('afId').value.trim()].filter(Boolean).join('/');
      saveArea('POST', {
        team: $('afTeam').value, id, title, what, status,
      });
    } else {
      saveArea('PUT', {
        team: e.team, id: e.id, title, what, enabled: $('afOn').checked, status,
      });
    }
  });
  window.addEventListener('popstate', () => {
    fromUrl();
    render();
  });
  let resizing = 0;
  window.addEventListener('resize', () => {
    cancelAnimationFrame(resizing);
    resizing = requestAnimationFrame(() => {
      if (map()) TrendView.drawChart(trendCtx());
    });
  });
  window.addEventListener('opspile:signedin', () => load());
}

(async () => {
  const res = await fetch('/api/me', { credentials: 'same-origin' }).catch(() => null);
  const me = res && res.ok ? await res.json().catch(() => null) : null;
  if (!me) {
    $('body').innerHTML = '<div class="empty">Not signed in.</div>';
    return;
  }
  state.me = me;
  // What they follow (ui/follow.js): every Follow button here, and your menu's Following.
  Follow.init({ me, readonly: Boolean(me.readonly) });
  Follow.set(me.follows || null);
  // A draft a follow confirmed shows as confirmed, by whom, at once.
  Follow.on((c) => {
    if (c.kind === 'area' && c.follow && confirmedArea(c.confirmed)) {
      renderPanel();
      // It is no draft now: out of New and proposed, and a topic of the tree.
      reloadTopics().then(loadProposed).then(() => render());
    }
  });
  Header.user(me, Header.role(me));
  // Your menu's keys here (ui/menu.js): the search field's.
  Header.init(me, { menu: { keys: [['Compare on the chart, in the search field', 'Enter']] } });
  if (!me.teams?.length && !me.staff) {
    $('body').innerHTML = `<div class="empty">The topic map is for Adobe's people. <a href="${esc(Header.href('inbox'))}">Back to the inbox</a></div>`;
    return;
  }
  TrendView.setEsc(esc);
  TopicNew.setEsc(esc);
  // The agent of what is picked (ui/kbchat.js): offered, never shown by itself here. What it
  // answered may have changed what the panel says of a product: asked again.
  KbChat.init({
    auto: false,
    onAnswer: () => {
      state.tech.clear();
      renderPanel();
    },
  });
  fromUrl();
  toUrl({ push: false });
  wire();
  renderBar();
  load();
})();
