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
 * What the sidebar of the Topics page lists, as the global `TopicNav`: from the graph
 * (ui/topicgraph.js), each node's trend (ui/trends.js) and the catalog (GET /api/topics
 * `catalog`), its two lists, of which it shows one at a time (ui/sidenav.js `lenses`);
 * ui/topics.js draws them, and test/ui-topicnav.test.js checks them.
 *
 * - **Areas**: the areas, the busiest first; what is sorted into no area (ui/topicgraph.js
 *   `unsorted`: "Not in an area", or of the clusters a topic in none) apart, at the end.
 * - **Products**: Adobe's first; then the other companies' technologies, each in its layer of the
 *   stack (src/stack.js, the catalog's `layer`) when the catalog has two or more, and a layer a
 *   fold of its own; and what the tech stack does not have apart, at the end.
 *
 * What is quiet (under QUIET of the active channels, and nothing moving in it or under it) folds
 * behind one row at the end of its list, "+N quiet"; a list with a cap (CAP) shows its busiest
 * and folds the rest, "+N more". A fold of one is that one, and what is picked is never in one
 * (a layer that has it is open, and its header does nothing until the pick is elsewhere). A fold says what moved in it while it is shut (`moved`: how many
 * rising, how many declining or past their peak).
 */
globalThis.TopicNav = (() => {
  /** Under this share of the active channels, and not moving, a row is quiet. */
  const QUIET = 0.005;
  /** How many of a list it shows before "+N more": Adobe's, the others' unlayered, a layer's. */
  const CAP = { adobe: 8, others: 8, layer: 5 };
  /** The two lists, in their order. */
  const LENSES = [{ id: 'areas', label: 'Areas' }, { id: 'products', label: 'Products' }];

  const kids = (g, n) => (n.children || []).map((id) => g.all.get(id)).filter(Boolean);
  /** Everything under `n`, at any depth. */
  function under(g, n, out = []) {
    for (const k of kids(g, n)) {
      out.push(k);
      under(g, k, out);
    }
    return out;
  }

  /**
   * What moved among `nodes` and under them, each once: `{ up, down }`, how many are trending,
   * and how many declining or peaked.
   */
  function moved(ctx, nodes) {
    const seen = new Set();
    let up = 0;
    let down = 0;
    for (const n of nodes) {
      for (const x of [n, ...under(ctx.graph, n)]) {
        if (!seen.has(x.id)) {
          seen.add(x.id);
          const l = ctx.item(x)?.list;
          if (l === 'trending') up += 1;
          else if (l) down += 1;
        }
      }
    }
    return { up, down };
  }

  const share = (ctx, n) => ctx.item(n)?.stats?.share || 0;
  /** Whether `n` is quiet: under QUIET, and nothing in it or under it moving. */
  const quiet = (ctx, n) => {
    const m = moved(ctx, [n]);
    return share(ctx, n) < QUIET && !m.up && !m.down;
  };
  /** Whether `n` is what is picked, or has it under it. */
  const holds = (ctx, n) => Boolean(ctx.sel) && (n.id === ctx.sel || under(ctx.graph, n).some((x) => x.id === ctx.sel));

  /** A fold of `nodes` (the entries `rows`) under `key`: open when kept so, or holding the pick. */
  function fold(ctx, {
    key, label, kind, nodes, rows, title = '',
  }) {
    const has = nodes.some((n) => holds(ctx, n));
    // Holding the pick, it stays open: its header does nothing (ui/sidenav.js `wire`), and says so.
    const why = has ? 'It stays open while the selected row is in it.' : '';
    return {
      fold: {
        key, label, kind, title: [title, why].filter(Boolean).join('. '), rows, count: nodes.length, moved: moved(ctx, nodes), open: has || ctx.isOpen(key), holds: has,
      },
    };
  }

  /**
   * `list` as rows, in the sidebar's order (`ctx.order`): the busiest `cap` of what is not quiet,
   * then one fold of the rest under `key` ("+N quiet" when all of it is, else "+N more").
   */
  function capped(ctx, list, key, cap = Infinity) {
    const shown = new Set(ctx.busiest(list).filter((n) => !quiet(ctx, n)).slice(0, cap));
    // What is picked is never folded away.
    for (const n of list) if (holds(ctx, n)) shown.add(n);
    const rest = list.filter((n) => !shown.has(n));
    // A fold of one is that one.
    if (rest.length === 1) shown.add(rest.pop());
    const rows = ctx.order(list.filter((n) => shown.has(n))).map((node) => ({ node }));
    if (!rest.length) return rows;
    const all = rest.every((n) => quiet(ctx, n));
    return [...rows, fold(ctx, {
      key,
      label: `+${rest.length} ${all ? 'quiet' : 'more'}`,
      kind: all ? 'quiet' : 'more',
      title: all ? `${rest.length} under ${QUIET * 100}% of the active channels, with nothing moving` : `${rest.length} more, less busy`,
      nodes: rest,
      rows: ctx.order(rest).map((node) => ({ node })),
    })];
  }

  /** The technologies product node `n` stands for: its own, or its features'. */
  const techOf = (g, n) => [n, ...under(g, n)].filter((x) => x.key.startsWith('tech:')).map((x) => x.key.slice(5));

  /**
   * Whose product node `n` is: `adobe`, another company's (`other`), or what the tech stack does
   * not have (`gap`). Adobe's are what the graph says are (a product of Adobe's and its features,
   * src/catalog.js ids under adobe/) and what the catalog says are (`adobe`).
   */
  function makerOf(ctx, n) {
    if (n.gap) return 'gap';
    if ((n.children && n.one === 'Product') || n.one === 'Feature') return 'adobe';
    const adobe = new Set(ctx.catalog?.adobe || []);
    return techOf(ctx.graph, n).some((t) => adobe.has(t) || t.startsWith('adobe/')) ? 'adobe' : 'other';
  }

  /** The layer of product node `n`: its technologies' most common (of a tie the first), or null. */
  function layerOf(ctx, n) {
    const of = ctx.catalog?.layer || {};
    const order = (ctx.catalog?.layers || []).map((l) => l.id);
    const counts = new Map();
    for (const t of techOf(ctx.graph, n)) {
      if (of[t]) counts.set(of[t], (counts.get(of[t]) || 0) + 1);
    }
    return [...counts].sort((a, b) => b[1] - a[1] || order.indexOf(a[0]) - order.indexOf(b[0]))[0]?.[0] || null;
  }

  /** The others' technologies: in their layers (two or more), else one list with a cap. */
  function others(ctx, list) {
    const layers = ctx.catalog?.layers || [];
    const by = new Map();
    for (const n of list) {
      const l = layerOf(ctx, n) || 'other';
      if (!by.has(l)) by.set(l, []);
      by.get(l).push(n);
    }
    if (by.size < 2 || !layers.length) return capped(ctx, list, 'topics:more:others', CAP.others);
    const name = (id) => layers.find((l) => l.id === id)?.name || id;
    const activity = (nodes) => nodes.reduce((s, n) => s + (ctx.activity(n) || 0), 0);
    const groups = [...by].sort((a, b) => (ctx.byName ? 0 : activity(b[1]) - activity(a[1]))
      || name(a[0]).localeCompare(name(b[0])));
    return groups.map(([id, nodes]) => (nodes.length === 1 ? { node: nodes[0] } : fold(ctx, {
      key: `topics:layer:${id}`,
      label: name(id),
      kind: 'layer',
      title: `${nodes.length} technologies of this layer of the stack`,
      nodes,
      rows: capped(ctx, nodes, `topics:more:layer:${id}`, CAP.layer),
    })));
  }

  /**
   * The two lists, from the roots ui/topics.js lists (`areas`, `products`): `{ areas, products }`,
   * each `{ count, max, sections: [{ key, head, rows }] }`; a row is `{ node }` (with what is
   * under it, as the graph opens it) or `{ fold: { key, label, kind, title, count, moved, open,
   * rows } }`. `max` is the largest share of the list's roots, what its meters measure against.
   * `ctx`: `graph`, `item(n)` (its trend), `activity(n)`, `order(list)` (the sidebar's sort),
   * `busiest(list)`, `byName`, `catalog`, `sel` (the pick's id), `isOpen(key)`.
   */
  function lenses(ctx, { areas, products }) {
    const max = (list) => Math.max(0, ...list.map((n) => share(ctx, n)));
    const sorted = areas.filter((n) => !n.unsorted);
    const unsorted = areas.filter((n) => n.unsorted);
    const by = { adobe: [], other: [], gap: [] };
    for (const n of products) by[makerOf(ctx, n)].push(n);
    const sections = (list) => list.filter((s) => s.rows.length);
    return {
      areas: {
        count: sorted.length,
        max: max(areas),
        sections: sections([
          { key: 'areas', head: '', rows: capped(ctx, sorted, 'topics:quiet:areas') },
          { key: 'unsorted', head: 'Not sorted into an area', rows: ctx.order(unsorted).map((node) => ({ node })) },
        ]),
      },
      products: {
        count: products.length,
        max: max(products),
        sections: sections([
          { key: 'adobe', head: 'Adobe', rows: capped(ctx, by.adobe, 'topics:more:adobe', CAP.adobe) },
          { key: 'others', head: 'Third-party', rows: others(ctx, by.other) },
          { key: 'gaps', head: 'Not in the tech stack', rows: capped(ctx, by.gap, 'topics:quiet:gaps') },
        ]),
      },
    };
  }

  /** Which list node `n` is in: `areas`, `products`, or null (a person's, a customer's). */
  const lensOf = (n) => ({ topic: 'areas', product: 'products' }[n?.family] || null);

  return {
    QUIET, CAP, LENSES, lenses, lensOf, moved, quiet, makerOf, layerOf,
  };
})();
