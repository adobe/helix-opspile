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
 * A message's header (ui/inbox.js, `message`): who and when, each with its own hover, and the
 * quick reactions, which are the bubble's.
 *
 * - The time is the time of day: the day is in the day's divider, which stays on top of the
 *   thread. Only the thread's latest message says its day too ("Yesterday at 11:43 AM",
 *   "Nov 10 at 11:43 AM"): a date in every header was too much. Pointing at any shows the
 *   whole date.
 * - The quick reactions show for the pointer on the bubble, not on the message: over the header
 *   they hid the name (whose hover is the profile card) and the time.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { SCRIPTS } from './ui.js';

const js = SCRIPTS['inbox.js'];
const css = SCRIPTS['spectrum-inbox.css'];

/** A piece of the page's script, from the line starting with `from` up to `to`, run in Node. */
function piece(from, to, expose, globals = {}) {
  const a = js.indexOf(from);
  const b = js.indexOf(to, a);
  assert.ok(a >= 0 && b > a, `${from} … ${to} not found`);
  // eslint-disable-next-line no-new-func
  return new Function(...Object.keys(globals), `${js.slice(a, b)}\nreturn { ${expose} };`)(
    ...Object.values(globals),
  );
}

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[c]));

// The page formats for the browser's language; here, for U.S. English wherever the tests run.
function DateTimeFormat(_, opts) {
  return new Intl.DateTimeFormat('en-US', opts);
}
const dates = () => piece('const formatter = ', 'const PLATFORM = ', 'timeLabel, timeTag, dayLabel, nearDay, clock', {
  esc, Intl: { DateTimeFormat },
});

// Local times, as the page reads them: a Friday morning, and messages before it.
const NOW = new Date(2026, 10, 13, 9, 30);
const at = (...ymd) => new Date(...ymd).toISOString();

describe('message time', () => {
  const { timeLabel, dayLabel, nearDay } = dates();

  it('with its day, is the time alone today and says the day before that, as Slack does', () => {
    assert.equal(timeLabel(at(2026, 10, 13, 8, 5), NOW), '8:05 AM');
    assert.equal(timeLabel(at(2026, 10, 13, 0, 0), NOW), '12:00 AM');
    assert.equal(timeLabel(at(2026, 10, 12, 23, 59), NOW), 'Yesterday at 11:59 PM');
    assert.equal(timeLabel(at(2026, 10, 12, 11, 43), NOW), 'Yesterday at 11:43 AM');
    assert.equal(timeLabel(at(2026, 10, 10, 11, 43), NOW), 'Nov 10 at 11:43 AM');
    assert.equal(timeLabel(at(2026, 0, 2, 16, 0), NOW), 'Jan 2 at 4:00 PM');
  });

  it('says the year of another year', () => {
    assert.equal(timeLabel(at(2025, 10, 10, 11, 43), NOW), 'Nov 10, 2025 at 11:43 AM');
    // Early in January, the days before New Year are of last year.
    assert.equal(timeLabel(at(2025, 11, 30, 18, 0), new Date(2026, 0, 2, 9, 0)), 'Dec 30, 2025 at 6:00 PM');
    assert.equal(timeLabel(at(2025, 11, 31, 18, 0), new Date(2026, 0, 1, 9, 0)), 'Yesterday at 6:00 PM');
  });

  it('names yesterday by the calendar, not as 24 hours ago', () => {
    // Just after midnight, 23:59 was a moment ago and is yesterday's; so is yesterday's 00:00.
    const night = new Date(2026, 10, 13, 0, 10);
    assert.equal(nearDay(new Date(2026, 10, 12, 23, 59), night), 'Yesterday');
    assert.equal(nearDay(new Date(2026, 10, 12, 0, 0), night), 'Yesterday');
    assert.equal(nearDay(new Date(2026, 10, 11, 23, 59), night), '');
    assert.equal(nearDay(new Date(2026, 10, 13, 0, 0), night), 'Today');
    // The first of a month: the day before is the last of the month before.
    assert.equal(nearDay(new Date(2026, 9, 31, 12, 0), new Date(2026, 10, 1, 8, 0)), 'Yesterday');
  });

  it('agrees with the day\'s divider, which says the year of another year too', () => {
    assert.equal(dayLabel(at(2026, 10, 13, 8, 5), NOW), 'Today');
    assert.equal(dayLabel(at(2026, 10, 12, 11, 43), NOW), 'Yesterday');
    assert.equal(dayLabel(at(2026, 10, 10, 11, 43), NOW), 'Tuesday, November 10');
    assert.equal(dayLabel(at(2025, 10, 10, 11, 43), NOW), 'Monday, November 10, 2025');
    // The same day, seen from the next year: its label is not the one kept for this year.
    assert.equal(dayLabel(at(2026, 10, 10, 11, 43), new Date(2027, 0, 5)), 'Tuesday, November 10, 2026');
  });

  it('is a time element: the time of day, and the whole date for the pointer', () => {
    const { timeTag, clock } = dates();
    const iso = at(2026, 10, 10, 11, 43, 7);
    const [, datetime, title, text] = timeTag(iso).match(/^<time datetime="([^"]+)" title="([^"]+)">([^<]+)<\/time>$/);
    assert.equal(datetime, iso);
    // Weekday, date, time to the second, time zone.
    assert.match(title, /^Tuesday, November 10, 2026 at 11:43:07 AM \S+$/);
    // No day in it: that is the divider's.
    assert.equal(text, '11:43 AM');
    assert.equal(text, clock(iso));
  });

  it('says its day too where asked to (the latest message), with the same whole date', () => {
    const { timeTag, timeLabel: label } = dates();
    const iso = at(2025, 10, 10, 11, 43, 7);
    const [, title, text] = timeTag(iso, true).match(/^<time datetime="[^"]+" title="([^"]+)">([^<]+)<\/time>$/);
    assert.equal(text, label(iso));
    assert.match(text, /^Nov 10, 2025 at 11:43 AM$/);
    assert.match(title, /^Monday, November 10, 2025 at 11:43:07 AM \S+$/);
    // Today's latest message is the time alone, as every other.
    const now = new Date();
    const noon = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 12).toISOString();
    assert.match(timeTag(noon, true), />12:00 PM<\/time>$/);
  });

  it('does not throw on a date it cannot read', () => {
    const { timeTag } = dates();
    assert.equal(timeLabel('nonsense', NOW), 'Invalid Date');
    assert.match(timeTag('nonsense'), /^<time datetime="nonsense" title="Invalid Date">Invalid Date<\/time>$/);
    assert.match(timeTag('nonsense', true), />Invalid Date<\/time>$/);
  });
});

/** `message` and what it asks of the page: you may react, and edit your own. */
function page({ readonly = false, orgs = {} } = {}) {
  const { withOrg } = piece('/** Whether `org` is a customer of its own', '/** What GET /api/customers/profile', 'withOrg', { esc });
  const state = {
    profiles: new Map(), editing: null, data: { me: { readonly } }, me: { name: 'Dana Ops' },
  };
  const emoji = (n) => `:${n}:`;
  return piece('/** Whether `m` goes on from `prev`', '// ---------------------------------------------------------------- the thread agent', 'message, continues', {
    esc,
    state,
    emoji,
    md: (body) => `<p>${esc(body)}</p>`,
    dayLabel: (iso) => iso.slice(0, 10),
    timeTag: (iso, dated) => `<time datetime="${iso}" title="whole">${dated ? 'day and time' : 'time'}</time>`,
    profileKey: (key, { name }) => key || `local:${name}`,
    avatar: (name) => `<span class="av">${esc(name[0])}</span>`,
    favImg: piece('const FAV_RETRY_MS', '// A favicon that failed', 'favImg', { esc, favicon: (d) => `/favicon/${d}` }).favImg,
    canReact: (m) => !readonly && !m.pending && m.author?.kind !== 'system',
    canEdit: (m) => !readonly && Boolean(m.editable),
    emojiChip: emoji,
    emojiBare: (n) => String(n).replace(/^:|:$/g, ''),
    QUICK: ['white_check_mark', 'eyes'],
    SIGNAL_HINT: {},
    pendingFiles: () => '',
    sendState: () => '',
    undoLine: () => '',
    orgOfDomain: (d) => orgs[d] || null,
    withOrg,
  });
}

const msg = (over = {}) => ({
  thread: 'slack:T:C:1', id: '2', at: '2026-11-12T10:43:00.000Z', body: 'On it.', source: 'slack', author: { kind: 'person', name: 'Sam Reyes', org: 'acme.example' }, ...over,
});

describe('message header', () => {
  it('has the name, with its profile card, and the time, with its date, in the header', () => {
    const html = page().message(msg({ authorKey: 'slack:U1' }), null, false);
    const [, who] = html.match(/<div class="who">(.*?)<\/div>/);
    assert.equal(who, '<b data-p="slack:U1" role="button" tabindex="0">Sam Reyes</b> <time datetime="2026-11-12T10:43:00.000Z" title="whole">time</time>');
  });

  it('says the day in the header of the thread\'s latest message only', () => {
    const { message } = page();
    assert.match(message(msg(), null, false, false, true), /<div class="who">.*?title="whole">day and time<\/time><\/div>/);
    assert.match(message(msg(), null, false, true), /<div class="who">.*?title="whole">time<\/time><\/div>/);
    // The thread marks one message so, when its feed is built: the first of the last run of
    // one author's messages, which is the last with a header. No other call asks for the day.
    assert.match(js, /if \(m\.author\?\.kind !== 'system' && !continues\(prev, m\)\) headed = last;/);
    assert.match(js, /if \(headed\) headed\.item\.html = message\(headed\.m, headed\.prev, false, Boolean\(headed\.followed\), true\);/);
    assert.equal(js.match(/timeTag\([^()]*, (dated|true)\)/g).length, 1);
  });

  it('keeps the quick reactions out of the name and the time: beside them, in the header line', () => {
    const html = page().message(msg(), null, false);
    // The header line holds the header, then the reactions' place in it; the bubble follows.
    assert.match(html, /<div class="col"><div class="head"><div class="who">.*?<\/div><div class="quick-at"><div class="quick" role="toolbar" aria-label="React, as you">.*?<\/div><\/div><\/div>\s*<div class="bubble">/);
    assert.equal(html.match(/class="quick"/g).length, 1);
    assert.match(html, /<button data-pick="eyes" aria-pressed="false"[^>]*>:eyes:<\/button>/);
    assert.match(html, /<button class="more" data-picker="1" aria-haspopup="true" aria-expanded="false"/);
    // Nothing of them is in the header's text or in the bubble.
    assert.doesNotMatch(html.match(/<div class="who">(.*?)<\/div>/)[1], /quick|data-pick/);
    assert.doesNotMatch(html.match(/<div class="bubble">(.*?)<\/div>/)[1], /quick|data-pick/);
  });

  it('has the pen with them on your own message, and only the menu where one may not react', () => {
    const own = page().message(msg({ mine: true, editable: 'user', author: { kind: 'person', name: 'Dana Ops', staff: true } }), null, false);
    assert.match(own, /<div class="quick-at"><div class="quick" role="toolbar" aria-label="React, as you"><button class="edit" data-edit="1"/);
    // Viewing as someone: no reactions, no pen, the message's menu (its links) still.
    const looking = page({ readonly: true }).message(msg(), null, false);
    assert.match(looking, /<div class="quick" role="toolbar" aria-label="Message actions"><button class="acts" data-acts="1"[^>]*>.*?<\/button><\/div>/);
    assert.doesNotMatch(looking, /data-pick|data-edit/);
    // A reply on its way has nothing yet: no bar.
    const sending = page().message(msg({ pending: true, id: undefined }), null, false);
    assert.doesNotMatch(sending, /quick/);
    assert.match(sending, /<div class="col"><div class="head"><div class="who">.*?<\/div><\/div>\s*<div class="bubble">/);
  });

  it('keeps the header line of a message that goes on from the one before, for its reactions', () => {
    const { message, continues } = page();
    const first = msg();
    const next = msg({ id: '3', at: '2026-11-12T10:44:00.000Z', body: 'Looking.' });
    assert.ok(continues(first, next));
    const html = message(next, first, false);
    assert.match(html, /^<div class="msg\s[^"]*\bcont\b/);
    assert.match(html, /<div class="head"><div class="who">.*?<\/div><div class="quick-at">/);
  });

  it('shows the customer\'s card on the badge of its people\'s pictures, and the domain where it has none', () => {
    const face = (html) => html.match(/<span class="face">(.*?)<\/span><\/span>|<span class="face">(.*)$/s)[0];
    const known = page({ orgs: { 'acme.example': 'acme' } }).message(msg(), null, false);
    assert.match(face(known), /<img data-org="acme" title="" class="badge-ico" src="\/favicon\/acme\.example" alt="" data-fav>/);
    const unknown = page().message(msg(), null, false);
    assert.match(face(unknown), /<img class="badge-ico" src="\/favicon\/acme\.example" alt="" title="acme\.example" data-fav>/);
    assert.doesNotMatch(unknown, /data-org/);
    // Adobe's people have no badge, so no card on it.
    const staff = page({ orgs: { 'adobe.com': 'adobe' } }).message(msg({
      author: {
        kind: 'person', name: 'Dana Ops', staff: true, org: 'adobe.com',
      },
    }), null, false);
    assert.doesNotMatch(staff, /badge-ico|data-org/);
  });

  it('gives system lines, the line between a group\'s posts and the sidebar the same time', () => {
    const html = page().message(msg({ author: { kind: 'system' }, body: 'Sam joined.' }), null, false);
    assert.match(html, /^<div class="sys " data-id="[^"]+"><p>Sam joined\.<\/p> <time datetime="2026-11-12T10:43:00\.000Z" title="whole">time<\/time><\/div>$/);
    assert.match(js, /<div class="post"><span>new post \$\{timeTag\(m\.at\)\}<\/span><\/div>/);
    // The sidebar's messages too.
    assert.equal(js.match(/<div class="who"><b>[^<]*<\/b> \$\{(?:m\.pending \? 'sending…' : )?timeTag\(m\.at\)\}<\/div>/g).length, 2);
  });
});

const UNESC = {
  quot: '"', lt: '<', gt: '>', '#39': "'", amp: '&',
};
/** The reaction chips of message `html`: each one's attributes, and its tooltip as HTML. */
function chips(html) {
  return [...html.matchAll(/<button ([^>]*data-tip[^>]*)>/g)].map(([, attrs]) => {
    const attr = (n) => {
      const m = attrs.match(new RegExp(`(?:^| )${n}="([^"]*)"`));
      return m ? m[1].replace(/&(quot|lt|gt|#39|amp);/g, (_, e) => UNESC[e]) : null;
    };
    return {
      emoji: attr('data-emoji'), pressed: attr('aria-pressed'), disabled: attr('aria-disabled'), label: attr('aria-label'), tip: attr('data-tip'),
    };
  });
}

describe('message reactions', () => {
  const plusOne = {
    emoji: '+1',
    count: 3,
    mine: false,
    names: ['Priya Nair', 'Sam Reyes'],
    who: [{ name: 'Priya Nair', staff: true }, { name: 'Sam Reyes', staff: false }],
  };
  const eyes = {
    emoji: 'eyes', count: 1, mine: true, names: ['Dana Ops'], who: [{ name: 'Dana Ops', staff: true, me: true }],
  };

  it('names who left each, with their side, for the pointer and the keyboard', () => {
    const [chip] = chips(page().message(msg({ reactions: [plusOne] }), null, false));
    assert.equal(chip.label, ':+1: 3: Priya Nair, Sam Reyes and 1 more. Click to add yours');
    assert.equal(chip.tip, '<div class="em">:+1: <span class="nm">:+1:</span></div><ul>'
      + '<li><span class="who">Priya Nair</span><span class="side adobe">Adobe</span></li>'
      + '<li><span class="who">Sam Reyes</span><span class="side customer">Customer</span></li></ul>'
      + '<p class="more">and 1 more</p><p class="how">Click to add yours</p>');
    // The tooltip is the page's (wireReactionTips), not the browser's slow one.
    assert.doesNotMatch(page().message(msg({ reactions: [plusOne] }), null, false), /<div class="rx">.*title=/s);
  });

  it('says "You" for the viewer, a bot as a bot, and counts those it cannot name', () => {
    const { message } = page();
    const [mine, bot, nobody] = chips(message(msg({
      reactions: [eyes, {
        emoji: '🎉', count: 1, mine: false, names: ['Ops Helper'], who: [{ name: 'Ops Helper', staff: true, bot: true }],
      }, {
        emoji: 'pray', count: 2, mine: false, names: [], who: [],
      }],
    }), null, false));
    assert.equal(mine.label, ':eyes: 1: You. Click to remove yours');
    assert.match(mine.tip, /<span class="who">You<\/span><span class="side adobe">Adobe<\/span>/);
    // A character is its own name.
    assert.match(bot.tip, /^<div class="em">:🎉:<\/div><ul><li><span class="who">Ops Helper<\/span><span class="side bot">Bot<\/span>/);
    assert.equal(nobody.label, ':pray: 2: 2 people. Click to add yours');
    assert.match(nobody.tip, /<\/div><p class="more">2 people<\/p>/);
  });

  it('adds yours with a click on someone else\'s message, or takes it off', () => {
    const [plus, mine] = chips(page().message(msg({ reactions: [plusOne, eyes] }), null, false));
    assert.deepEqual([plus.pressed, plus.disabled], ['false', null]);
    assert.deepEqual([mine.pressed, mine.disabled], ['true', null]);
  });

  it('adds none with a click on your own message: it only takes yours off there', () => {
    const own = msg({
      mine: true, author: { kind: 'person', name: 'Dana Ops', staff: true }, reactions: [plusOne, eyes],
    });
    const html = page().message(own, null, false);
    const [plus, mine] = chips(html);
    // Others' +1 on it names them, and a click does nothing.
    assert.deepEqual([plus.pressed, plus.disabled], [null, 'true']);
    assert.equal(plus.label, ':+1: 3: Priya Nair, Sam Reyes and 1 more. Your own message: add one from its quick reactions');
    // Your own one on it still comes off with a click.
    assert.deepEqual([mine.pressed, mine.disabled], ['true', null]);
    // The quick reactions still add one, on purpose.
    assert.match(html, /<button data-pick="eyes" aria-pressed="true"/);
    // A click goes only to the chips that may take it.
    assert.match(js, /const chip = e\.target\.closest\('\.rx button:not\(\[aria-disabled="true"\]\)'\);/);
  });

  it('names them where one may not react, without a click', () => {
    const looking = page({ readonly: true });
    const [chip] = chips(looking.message(msg({ reactions: [plusOne] }), null, false));
    assert.deepEqual([chip.pressed, chip.disabled], [null, 'true']);
    assert.equal(chip.label, ':+1: 3: Priya Nair, Sam Reyes and 1 more');
    assert.doesNotMatch(chip.tip, /class="how"/);
  });
});

/** The declarations of the rule whose selector is exactly `selector`. */
function rule(selector) {
  const plain = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const found = [...plain.matchAll(/(?:^|[}\n])\s*([^{}@]+)\{([^{}]*)\}/g)]
    .filter(([, sel]) => sel.split(',').map((s) => s.trim()).includes(selector));
  assert.ok(found.length, `no rule for ${selector}`);
  return found.map(([, , body]) => body.trim()).join(' ');
}

describe('message header styles', () => {
  it('shows the quick reactions for the pointer on the bubble, not on the message', () => {
    assert.match(rule('.msg:has(.bubble:hover) .quick'), /visibility: visible;/);
    // Not the message (its header is the name's and the time's), nor its column or header line.
    assert.doesNotMatch(css, /\.msg:hover[^{]*\.quick/);
    assert.doesNotMatch(css, /\.(col|head|who):hover[^{]*\.quick/);
    // Hidden otherwise, which also keeps them from the pointer and the keyboard.
    assert.match(rule('.msg .quick'), /visibility: hidden;/);
  });

  it('keeps them while the pointer is on them, focus is in them, or their picker is open', () => {
    for (const selector of ['.msg .quick:hover', '.msg .quick:focus-within', '.msg .quick:has([aria-expanded="true"])']) {
      // At once: a fade with no delay.
      assert.match(rule(selector), /visibility: visible; opacity: 1; translate: none;\s+transition: var\(--s2-pop-in\); transition-property: opacity, translate, visibility;/, selector);
    }
  });

  it('shows them after a rest on the bubble, and gives the pointer time to reach them', () => {
    // Hiding waits (the transition's delay), longer than showing does.
    // They fade (in as a Popover does, out faster), and the visibility goes with the fade, so
    // with less motion (no durations, the same delays) it is a step at the same moments.
    assert.match(rule('.msg .quick'), /visibility: hidden; opacity: 0; translate: 0 var\(--spectrum-spacing-50\);\s+transition: var\(--s2-out\) var\(--spectrum-animation-duration-1000\); transition-property: opacity, translate, visibility;/);
    assert.match(rule('.msg:has(.bubble:hover) .quick'), /visibility: visible; opacity: 1; translate: none;\s+transition: var\(--s2-pop-in\) var\(--spectrum-animation-duration-600\); transition-property: opacity, translate, visibility;/);
  });

  it('lays them out in the header line, where they wrap above the header for lack of room', () => {
    // As wide as the feed beside the avatar, whatever the bubble's width: the feed is measured.
    assert.match(rule('.feed'), /container: feed \/ inline-size;/);
    assert.match(rule('.msg'), /--msg-line: calc\(100cqw - /);
    const head = rule('.msg .head');
    assert.match(head, /display: flex; flex-wrap: wrap-reverse; align-items: flex-start;/);
    // It takes none of the column's width: the bubble says how wide the message is.
    assert.match(head, /width: var\(--msg-line\); margin-right: calc\(-1 \* var\(--msg-line\)\);/);
    assert.match(rule('.msg.adobe .head'), /flex-direction: row-reverse; margin-right: 0; margin-left: calc\(-1 \* var\(--msg-line\)\);/);
    // Their place has their width and no height: wrapped or not, the message is as tall.
    assert.match(rule('.msg .quick-at'), /flex: none; display: flex; align-items: flex-end; height: 0;/);
    assert.doesNotMatch(head, /(^|[^-])gap:/);
    // In the flow of that place, not laid over the header as they were.
    assert.doesNotMatch(rule('.msg .quick'), /position: absolute/);
  });

  it('says the time can be pointed at, as the name can', () => {
    assert.match(rule('.feed time[title]:hover'), /text-decoration: underline dotted;/);
    assert.match(rule('.sc-body time[title]:hover'), /text-decoration: underline dotted;/);
    assert.match(rule('.msg .who b[data-p]:hover'), /text-decoration: underline dotted;/);
  });

  it('keeps the day on top while its messages scroll by, and lets it scroll away on a phone', () => {
    const day = rule('.day');
    assert.match(day, /position: sticky; top: 0; z-index: 2;/);
    // Opaque, so the day before is not seen behind it.
    assert.match(day, /background: var\(--pane\);/);
    // Under the quick reactions (3) and the picker (4).
    assert.match(rule('.msg .quick'), /z-index: 3;/);
    assert.match(rule('.picker'), /z-index: 4;/);
    // Where the header scrolls away (a phone, a short screen), the day does too: not stuck.
    const short = css.slice(css.indexOf('@media (max-width: 699px), (max-width: 1099px) and (max-height: 640px) {\n  #pane > .ph'));
    assert.match(short, /#pane > \.ph ~ \.scroller \{ padding-top: var\(--ph-h, 0px\); \}\s*(\/\*[\s\S]*?\*\/\s*)?\.day \{ position: relative; top: auto; \}\n {2}\.day::after \{ content: none; \}\n\}/);
  });
});
