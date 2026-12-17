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

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  fromPreview, inboxPage, page, spectrumColor, spectrumTokens,
} from '../src/page.js';
import * as Address from '../src/address.js';
import { menuScript, PAGES, SCRIPTS } from './ui.js';

const NAMES = ['inbox', 'admin', 'cogs', 'experiments', 'topics', 'portal', 'portaladmin'];
/** The stylesheets a page links (ui/<name>.html), in order, but the built tokens. */
const linked = (name) => [...PAGES[`${name}.html`].matchAll(/<link rel="stylesheet" href="([\w.-]+)">/g)]
  .map((m) => m[1]).filter((f) => f !== 'spectrum-tokens.css');
const served = (name) => (name === 'inbox' ? inboxPage : page)(PAGES[`${name}.html`], SCRIPTS);
const STYLESHEETS = Object.keys(SCRIPTS).filter((f) => /^spectrum(-[a-z]+)?\.css$/.test(f) && f !== 'spectrum-fonts.css');

/** `list`'s selectors, split at its commas, but those in parentheses (`:is(a, b)`). */
function selectors(list) {
  const out = [''];
  let depth = 0;
  for (const c of list) {
    if (c === '(') {
      depth += 1;
    } else if (c === ')') {
      depth -= 1;
    }
    if (c === ',' && !depth) {
      out.push('');
    } else {
      out[out.length - 1] += c;
    }
  }
  return out.map((s) => s.trim().replace(/\s+/g, ' '));
}

/**
 * The rules of stylesheet `css`, `[selectors, declarations]` in the order they come, those in a
 * media query too (the rules of a block, not the block).
 */
const RULES = new Map();
function rules(css) {
  if (!RULES.has(css)) {
    const plain = css.replace(/\/\*[\s\S]*?\*\//g, '');
    RULES.set(css, [...plain.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, list, body]) => [
      selectors(list),
      [...body.matchAll(/(?:^|;)\s*([\w-]+)\s*:\s*([^;]+)/g)].map(([, p, v]) => [p, v.trim()]),
    ]));
  }
  return RULES.get(css);
}

/**
 * The values the stylesheets `sheets` declare `property` of `selector` as, in the order they
 * come: in the rules whose selector list names it, as the layout does (`.tag`) or as the look
 * does (`.spectrum .tag`), in a media query too.
 */
const declared = (sheets, selector, property) => sheets.flatMap(rules)
  .filter(([names]) => names.some((s) => s === selector || s === `.spectrum ${selector}`))
  .flatMap(([, body]) => body.filter(([p]) => p === property).map(([, v]) => v));

describe('Spectrum 2', () => {
  it('is every page\'s look: its stylesheets, the tokens they use, and nothing else', () => {
    for (const name of NAMES) {
      const html = served(name);
      assert.match(html, /^<!doctype html>\n<html lang="en" class="spectrum">/, name);
      assert.doesNotMatch(PAGES[`${name}.html`], /<style[\s>]|style="/, name);
      const fonts = html.indexOf(SCRIPTS['spectrum-fonts.css']);
      const shared = html.indexOf(SCRIPTS['spectrum.css']);
      const its = html.indexOf(SCRIPTS[`spectrum-${name}.css`]);
      assert.ok(fonts > 0 && shared > fonts && its > shared, name);
      assert.ok(its < html.indexOf('</head>'), name);
      // The tokens the stylesheets use, light and dark, between the fonts and the stylesheets.
      const tokens = spectrumTokens(linked(name).map((f) => SCRIPTS[f]).join('\n'));
      const at = html.indexOf(tokens);
      assert.ok(at > fonts && at < shared, name);
      assert.match(tokens, /--spectrum-background-base-color:/, name);
      // The browser's chrome: the app frame's layer, light and dark.
      assert.ok(html.includes(`<meta name="theme-color" content="${spectrumColor('spectrum-background-layer-1-color', 'dark').replace('rgba', 'rgb')}" media="(prefers-color-scheme: dark)">`), name);
      assert.ok(html.includes(`<meta name="theme-color" content="${spectrumColor('spectrum-background-layer-1-color', 'light').replace('rgba', 'rgb')}" media="(prefers-color-scheme: light)">`), name);
    }
  });

  it('keeps zero lengths that calc() adds to lengths', () => {
    for (const file of STYLESHEETS) {
      // A custom property set to a unitless 0 breaks every calc() that adds it to a length.
      assert.doesNotMatch(SCRIPTS[file], /--[a-z0-9-]+:\s*0\s*[;}]/, file);
    }
  });

  it('frames every page as Spectrum 2\'s app frame does: a content area on the frame\'s layer', () => {
    const shared = SCRIPTS['spectrum.css'];
    assert.match(shared, /--frame: var\(--spectrum-background-layer-1-color\);\s*--content: var\(--spectrum-background-base-color\);/);
    assert.match(shared, /:where\(\.spectrum\) body \{ background: var\(--frame\);/);
    // The header is part of the frame: no fill of its own, and no line under it.
    assert.match(shared, /\.spectrum header \{[^}]*background: transparent;\s*border-bottom: 0;/);
    // The inbox's list and thread are one container; a knowledge base's files and editor are
    // in the admin pages' content area, with a divider between them.
    assert.match(SCRIPTS['spectrum-inbox.css'], /\.spectrum main::before \{ content: ""; grid-row: 1; grid-column: [^;]+; background: var\(--content\);\s*border-radius: var\(--content-radius\); box-shadow: var\(--content-shadow\); \}/);
    assert.match(SCRIPTS['spectrum-agent.css'], /\.spectrum \.agent #files, \.spectrum \.agent #editor \{ background: transparent; \}/);
    assert.match(SCRIPTS['spectrum-agent.css'], /\.spectrum \.agent\.kb #editor \{ border-left: var\(--spectrum-border-width-100\) solid var\(--line\); \}/);
    assert.match(SCRIPTS['spectrum-admin.css'], /\.spectrum #detail \{[^}]*background: var\(--content\);\s*border-radius: var\(--content-radius\);\s*box-shadow: var\(--content-shadow\);/);
    // Nothing on a page hangs over another part of it at rest: the open thread's row is
    // selected where it is, and a filter group has no card or shadow until it slides out.
    assert.doesNotMatch(SCRIPTS['spectrum-inbox.css'], /#lift|--out\b/);
    assert.doesNotMatch(PAGES['inbox.html'], /id="lift"/);
    // Dashes are a DropZone's, and the agent's thought bubble's: not a card's edge.
    assert.doesNotMatch(SCRIPTS['spectrum-inbox.css'], /\.spectrum \.(draftbar|bashbar \.br|sidechat) \{[^}]*dashed/);
    // What deletes is a secondary Button on a page; the red fill confirms it in a dialog.
    assert.match(shared, /\.spectrum button\.danger \{[^}]*background: transparent;/);
    assert.match(shared, /\.spectrum dialog button\.danger \{[^}]*background: var\(--spectrum-negative-background-color-default\);/);
  });

  it('sends the preview\'s addresses, /spectrum…, to the same page under /inbox', () => {
    assert.equal(fromPreview('/spectrum', '?team=t&t=th1'), '/inbox?team=t&t=th1');
    assert.equal(fromPreview('/spectrum/'), '/inbox');
    assert.equal(fromPreview('/spectrum/kb', '?repo=r'), '/inbox/kb?repo=r');
    assert.equal(fromPreview('/spectrum/admin', '?tab=orgs'), '/inbox/admin?tab=orgs');
    assert.equal(fromPreview('/spectrum/cogs'), '/inbox/cogs');
    assert.equal(fromPreview('/spectrumx'), null);
    assert.equal(fromPreview('/spectrum/nope'), null);
    assert.equal(fromPreview('/inbox'), null);
  });

  it('puts in the tokens the stylesheets use and what they are made of, in both schemes and scales', () => {
    const tokens = {
      global: { 'spectrum-a': 'var(--spectrum-b)', 'spectrum-unused': '1px' },
      light: { 'spectrum-b': 'rgba(var(--spectrum-b-rgb))', 'spectrum-b-rgb': '1, 1, 1' },
      dark: { 'spectrum-b': 'rgba(var(--spectrum-b-rgb))', 'spectrum-b-rgb': '9, 9, 9' },
      medium: { 'spectrum-size': '14px' },
      large: { 'spectrum-size': '17px' },
    };
    const css = spectrumTokens('a { color: var(--spectrum-a); font-size: var(--spectrum-size); }', tokens);
    assert.equal(css, `:root {
  --spectrum-a: var(--spectrum-b);
  --spectrum-b: rgba(var(--spectrum-b-rgb));
  --spectrum-b-rgb: 1, 1, 1;
  --spectrum-size: 14px;
}
@media (prefers-color-scheme: dark) {
:root:not([data-scheme="light"]) {
  --spectrum-b: rgba(var(--spectrum-b-rgb));
  --spectrum-b-rgb: 9, 9, 9;
}
}
:root[data-scheme="dark"] {
  --spectrum-b: rgba(var(--spectrum-b-rgb));
  --spectrum-b-rgb: 9, 9, 9;
}
@media (hover: none) and (pointer: coarse) {
:root {
  --spectrum-size: 17px;
}
}
`);
    assert.throws(() => spectrumTokens('a { color: var(--spectrum-nope); }', tokens), /no Spectrum 2 token spectrum-nope/);
    assert.equal(spectrumColor('spectrum-a', 'dark', tokens), 'rgba(9, 9, 9)');
  });

  it('styles with Spectrum 2 tokens only: no raw colors, lengths or durations', () => {
    for (const file of STYLESHEETS) {
      // Comments say what the values are; the rules must not have them. A media or container
      // query's breakpoint, which no custom property can be, is the page's own.
      const css = SCRIPTS[file].replace(/\/\*[\s\S]*?\*\//g, '').replace(/@(media|container)[^{]*\{/g, '');
      const raw = [
        ...css.matchAll(/#[0-9a-f]{3,8}\b(?![^{]*\{)/gi),
        ...css.matchAll(/\b(?:rgba?|hsla?|oklch|lab|lch)\(\s*[\d.]/gi),
        // em is a size relative to the text, as a percentage is. A zero keeps its unit (`0px`):
        // a unitless 0 is a number, which calc() cannot add to a length.
        ...[...css.matchAll(/(?<![\w-])-?\d*\.?\d+(?:px|rem|ms|s)\b/g)].filter((m) => !/^-?0*\.?0+[a-z]+$/.test(m[0])),
        ...css.matchAll(/(?<![\w-])(?:white|black|red|blue|green|yellow|gray|grey|orange|purple|pink)\b(?=\s*[;!)])/g),
      ].map((m) => m[0]);
      assert.deepEqual(raw, [], file);
    }
  });

  it('sets code in --s2-code, never the bare Spectrum font token, which has no fallback', () => {
    // --spectrum-code-font-family is "Source Code Pro" alone: where that font is not loaded,
    // the field falls back to the browser's serif. --s2-code (ui/spectrum.css) ends in monospace.
    for (const file of STYLESHEETS) {
      const bare = rules(SCRIPTS[file]).flatMap(([list, body]) => body
        .filter(([p, v]) => p === 'font-family' && /var\(--spectrum-code-font-family\)/.test(v))
        .map(() => list.join(', ')));
      assert.deepEqual(bare, [], file);
    }
  });

  it('labels its fields, with no placeholder, and asks before a team is deleted', () => {
    const written = [...Object.entries(PAGES), ...Object.entries(SCRIPTS)].filter(([name]) => /\.(html|js)$/.test(name));
    for (const [name, text] of written) {
      // A placeholder is gone once you type and reads as a value until then: a field has a
      // label (`.fld`, a form's own <label>), a search field its magnifier and an aria-label.
      assert.doesNotMatch(text, /placeholder\s*[=:]/, name);
    }
    assert.match(SCRIPTS['admin.js'], /<label class="fld grow"><span>Name<\/span><input id="ntName" required><\/label>/);
    assert.match(SCRIPTS['admin.js'], /<label class="s2-search"><input class="search" id="filter" type="search" aria-label="Filter teams"/);
    assert.match(SCRIPTS['spectrum.css'], /\.spectrum \.s2-search::before \{[^}]*mask: var\(--s2-icon-search\)/);
    // The room for the magnifier is the search input's, `type="search"`: the rule outranks a
    // page's rule for every field (`.spectrum input:not(…)`), which would put the text under it.
    assert.match(SCRIPTS['spectrum.css'], /\.spectrum \.s2-search > input\[type="search"\] \{[^}]*padding-inline: calc\(/);
    for (const [name, text] of written) {
      for (const m of text.matchAll(/class="s2-search[^"]*">\s*<input[^>]*>/g)) {
        assert.match(m[0], /type="search"/, `${name}: ${m[0]}`);
      }
    }
    // Deleting a team is confirmed in an alert dialog; resetting an org is not.
    assert.match(SCRIPTS['admin.js'], /\$\('tDelete'\)\.onclick = async \(\) => \(await confirmFirst\(/);
    assert.match(SCRIPTS['admin.js'], /\$\('oDelete'\)\.onclick = \(\) => hold\(/);
    assert.match(SCRIPTS['admin.js'], /dlg\.setAttribute\('role', 'alertdialog'\)/);
  });

  it('moves a channel to the team picked under its name, in a Popover the table does not cut off', () => {
    const js = SCRIPTS['admin.js'];
    // The admin team's channel names open the list of teams; picking one moves, never shares.
    assert.match(js, /<button class="link chan" data-move="\$\{esc\(c\.channelId\)\}" aria-haspopup="dialog"/);
    assert.match(js, /el\.popover = 'auto';/);
    assert.match(js, /assignHere\(c, t\.slug, \{ move: true, target: 'team' \}\)/);
    assert.match(js, /target, value, channelId, source, \.\.\.\(move \? \{ move: true \} : \{\}\),/);
    // Only open is it displayed: a `display` of its own would show it closed too.
    assert.match(SCRIPTS['spectrum-admin.css'], /\.movepop:popover-open \{ display: flex; \}/);
    assert.doesNotMatch(SCRIPTS['spectrum-admin.css'], /\.movepop \{[^}]*display:/);
  });

  it('shows what a filter\'s value or a thread is with Spectrum 2\'s workflow icons, not emoji', () => {
    const js = SCRIPTS['inbox.js'];
    const css = SCRIPTS['spectrum-inbox.css'];
    const maps = [...js.matchAll(/const (?:KIND|URGENCY|STATUS|RESOLVED|DRAFT|WAITING|TYPE)_ICON = \{([^}]*)\};/g)];
    assert.equal(maps.length, 7);
    for (const [, body] of maps) {
      const names = [...body.matchAll(/: '([^']+)'/g)].map((m) => m[1]);
      assert.ok(names.length > 1);
      // Each is an icon the stylesheet has, by name; none is a character.
      for (const name of names) {
        assert.match(name, /^[a-z-]+$/);
        assert.ok(css.includes(`.spectrum .wf-${name} { --wf: `), name);
      }
    }
    assert.match(css, /\.spectrum \.wf \{[^}]*background: currentColor;\s*mask: var\(--wf\) center \/ contain no-repeat;/);
  });

  it('draws its icons and checkboxes itself, and its overlays arrive', () => {
    const shared = SCRIPTS['spectrum.css'];
    // A chevron or a menu's checkmark is Spectrum 2's icon, a mask in the text's color, on an
    // empty span: not a triangle or a check mark of the typeface, which a screen reader reads.
    for (const icon of ['chevron', 'checkmark', 'close']) {
      assert.match(shared, new RegExp(`--s2-icon-${icon}: url\\("data:image/svg\\+xml;base64,`));
    }
    const written = [...Object.entries(PAGES), ...Object.entries(SCRIPTS)].filter(([name]) => /\.(html|js)$/.test(name));
    for (const [name, text] of written) {
      assert.doesNotMatch(text.replace(/\/\*[\s\S]*?\*\/|\/\/.*/g, ''), /[▾▸▴◂]/, name);
      assert.doesNotMatch(text, /class="ck">|class="ck[^"]*"[^>]*>✓/, name);
    }
    assert.match(menuScript({ Address }).MARKUP, /<span class="ck s2-check" aria-hidden="true"><\/span>When someone mentions me/);
    // The header's mode (viewing as someone) is one row: icon, label, cross.
    assert.match(shared, /header \.mode \{ display: inline-flex; align-items: center;/);
    // The checkbox is drawn here, in tokens, in place of the browser's.
    assert.match(shared, /input:where\(\[type="checkbox"\]\) \{\s*appearance: none;/);
    // Popovers and dialogs fade in from where they come from, and out; not for reduced motion,
    // which sets every transition's duration to none.
    assert.match(shared, /@starting-style \{\s*\.spectrum \[popover\]:popover-open \{ opacity: 0;/);
    assert.match(shared, /@starting-style \{\s*\.spectrum dialog:not\(\.lightbox\)\[open\] \{ opacity: 0;/);
    assert.match(shared, /prefers-reduced-motion: reduce\) \{\s*\.spectrum \*, [^{]*\{ transition-duration: var\(--spectrum-animation-duration-0\) !important; \}/);
    assert.match(shared, /prefers-reduced-motion: reduce\) \{\s*[^{]*\.spectrum dialog::backdrop \{ transition-duration: var\(--spectrum-animation-duration-0\) !important; \}/);
    // A closed dialog stays until it has left (ui/app.js), and its underlay leaves with it: no
    // page pins the underlay's opacity (but the lightbox's, which animates itself), which would
    // keep it dark until the dialog is gone.
    assert.match(SCRIPTS['app.js'], /window\.Dialog = /);
    for (const name of ['admin.js', 'agent.js', 'inbox.js', 'table.js']) {
      assert.match(SCRIPTS[name], /Dialog\.remove\(dlg\)/, name);
    }
    const pageCss = Object.entries(SCRIPTS).filter(([n]) => /^spectrum-.*\.css$/.test(n));
    for (const [name, css] of pageCss) {
      assert.doesNotMatch(css, /dialog(?!\.lightbox)[^{},]*::backdrop \{[^}]*[\s;]opacity:/, name);
    }
    // Folds grow open and fold away, ease-out in and ease-in out; not for reduced motion.
    assert.match(shared, /\.spectrum details \{ interpolate-size: allow-keywords; \}/);
    assert.match(shared, /\.spectrum details::details-content \{\s*block-size: 0;\s*opacity: 0;[^}]*transition: block-size var\(--s2-out\)/);
    assert.match(shared, /\.spectrum details\[open\]::details-content \{\s*block-size: auto;\s*opacity: 1;\s*transition: block-size var\(--s2-pop-in\)/);
    assert.match(shared, /prefers-reduced-motion: reduce\) \{\s*\.spectrum details::details-content, \.spectrum details\[open\]::details-content \{\s*transition-duration: var\(--spectrum-animation-duration-0\);/);
    // New rows and messages do not slide in for reduced motion either.
    assert.match(SCRIPTS['spectrum-inbox.css'], /prefers-reduced-motion: reduce\) \{ \.t\.enter, \.msg\.enter, \.sys\.enter \{ animation: none; \} \}/);
  });

  it('centres a label\'s text beside a Follow button, which is taller: the cards\' Badge and Tag', () => {
    // The person card's row of labels, and the customer card's: the relation Badge, the
    // platform's Tag, and the Follow button (ui/follow.js), which is a control's height.
    const js = SCRIPTS['inbox.js'];
    assert.match(js, /<div class="chips"><span class="rel \$\{esc\(rel\)\}"[^\n]*\n\s*\$\{where \? `<span class="tag">\$\{where\}<\/span>` : ''\}\$\{follow\}<\/div>/);
    assert.match(js, /<div class="chips"><span class="rel \$\{rel\}">\$\{label\}<\/span>\$\{Follow\.button\(/);
    assert.match(SCRIPTS['spectrum.css'], /\.spectrum \.fo :is\(\.fo-b, \.fo-more, \.fo-mute\) \{[^}]*min-height: var\(--spectrum-component-height-75\);/);
    const inbox = linked('inbox').map((f) => SCRIPTS[f]);
    // A flex row stretches what is in it to its tallest by default: a label's box grows under
    // its text, which stays at its top. So the row centres them, wherever it is set.
    const centred = (sheets, row) => {
      const values = declared(sheets, row, 'align-items');
      assert.ok(values.length && values.every((v) => v === 'center'), `${row}: ${values.join(', ') || 'stretch'}`);
    };
    centred(inbox, '.pcard .chips');
    // So does every row that places a Follow button (`<row> .fo`), on every page.
    for (const name of NAMES) {
      const sheets = linked(name).map((f) => SCRIPTS[f]);
      const rows = sheets.flatMap(rules).flatMap(([names]) => names)
        .filter((s) => / \.fo$/.test(s) && s !== '.spectrum .fo').map((s) => s.replace(/ \.fo$/, ''));
      for (const row of rows) {
        centred(sheets, row);
      }
      if (name === 'inbox') {
        assert.ok(rows.includes('.pcard .chips'), rows.join());
      }
    }
    // No label stretches itself, and the Badge has the Tag's box beside it: its padding, a border
    // as wide (transparent), its type size and line height, so the two are as tall, their text on
    // one line.
    for (const label of ['.tag', '.pcard .rel']) {
      assert.deepEqual(declared(inbox, label, 'align-self'), [], label);
    }
    const last = (selector, property) => declared(inbox, selector, property).at(-1);
    for (const property of ['padding', 'font-size', 'line-height']) {
      assert.equal(last('.pcard .rel', property), last('.tag', property), property);
    }
    assert.equal(last('.pcard .rel', 'border').split(' ')[0], last('.tag', 'border').split(' ')[0]);
    assert.equal(last('.tag', 'padding'), 'var(--spectrum-border-width-100) calc(var(--spectrum-spacing-100) - var(--spectrum-border-width-100))');
  });
});
