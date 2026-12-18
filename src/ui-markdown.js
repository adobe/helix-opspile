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

/**
 * How the inbox shows message bodies (markdown, from src/markdown.js) in the browser:
 * micromark, CommonMark with GitHub's strike-through, tables, task lists and bare links,
 * plus what chat needs on top of it:
 *
 * - a single line break is a break, as in Slack and Teams (`soft`: a space, for a file)
 * - no raw HTML (shown as text), no indented code (chat indents prose), no footnotes
 * - links open in a new tab; Slack and Teams images go through the inbox's media proxy
 * - `@Full Name` mentions and `:emoji:` codes (characters or images), outside code; `emojiLookup`
 *   (src/emojinames.js) finds an emoji by any platform's name for it, `matchEmoji` those
 *   whose name has what was typed (the composer's `:` suggestions)
 * - `suggestMentions` (src/mention-match.js): the composer's `@` suggestions from a thread's
 *   pool, ranked as the Worker ranks them
 * - code blocks highlighted by what the page gives `render` (`highlight`, src/ui-highlight.js)
 * - `pick`: the Markdown of a part of a message as the page shows it (src/mdpick.js), the part
 *   of a draft someone selected
 *
 * The page does not load this file: scripts/ui-markdown.mjs bundles it, with micromark,
 * into src/ui-markdown.bundle.js, which src/page.js puts into the page as `Markdown`. The
 * Worker imports `messageHtml` (src/post.js) for what it posts to Teams.
 */

import { micromark } from 'micromark';
import {
  gfmAutolinkLiteral, gfmAutolinkLiteralHtml,
} from 'micromark-extension-gfm-autolink-literal';
import { gfmStrikethrough, gfmStrikethroughHtml } from 'micromark-extension-gfm-strikethrough';
import { gfmTable, gfmTableHtml } from 'micromark-extension-gfm-table';
import { gfmTaskListItem, gfmTaskListItemHtml } from 'micromark-extension-gfm-task-list-item';

import { CHANNEL_REF, QUOTE_TITLE, unlazy } from './markdown.js';
import { slackMessageKey } from './slackurl.js';
import { channelUrlKey } from './channelurl.js';
import { pickSource } from './mdpick.js';

export { emojiLookup, matchEmoji } from './emojinames.js';
export { CHANNEL_REF, withoutQuotes } from './markdown.js';
export { suggestMentions } from './mention-match.js';
export { slackMessageKey, channelUrlKey };

/** Stands in for a line ending until it is known to be inside a paragraph. */
const BREAK = '\uE000';

/** Line endings as micromark writes them, except that they are marked (outside code). */
const breaks = {
  exit: {
    lineEnding() {
      if (this.getData('slurpAllLineEndings')) {
        return;
      }
      if (this.getData('slurpOneLineEnding')) {
        this.setData('slurpOneLineEnding');
        return;
      }
      if (this.getData('inCodeText')) {
        this.raw(' ');
        return;
      }
      this.raw(this.getData('fencesCount') === undefined ? BREAK : '\n');
    },
  },
};

// Slack puts its link markup (`<https://…|label>`) into code too, where it is not
// translated: code shows what the person typed, the label (or the bare URL).
const SLACK_LINK = /<((?:https?|mailto):[^|>\s]+)(?:\|([^>]*))?>/g;
export const unslackCode = (s) => s.replace(SLACK_LINK, (_, url, label) => label || url);
const slackCode = {
  exit: {
    codeTextData(token) {
      this.raw(this.encode(unslackCode(this.sliceSerialize(token))));
    },
    codeFlowValue(token) {
      this.raw(this.encode(unslackCode(this.sliceSerialize(token))));
      this.setData('flowCodeSeenData', true);
    },
  },
};

const OPTIONS = {
  extensions: [
    gfmAutolinkLiteral(),
    gfmStrikethrough({ singleTilde: false }),
    gfmTable(),
    gfmTaskListItem(),
    { disable: { null: ['codeIndented', 'htmlFlow', 'htmlText'] } },
  ],
  htmlExtensions: [
    gfmAutolinkLiteralHtml(),
    gfmStrikethroughHtml(),
    gfmTableHtml(),
    gfmTaskListItemHtml(),
    breaks,
    slackCode,
  ],
};

/** Escapes text the way micromark does, so names match what it writes. */
const encode = (s) => String(s).replace(/[&<>"]/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;',
}[c]));
const reEscape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * The pattern for `@Full Name` mentions of these people, longest name first, or null. Teams
 * mentions some directories' people as `@Last, First`, so that form counts too.
 *
 * @param {string[]} names
 */
export function mentionPattern(names) {
  const list = [...new Set(names.filter((n) => n && n.length <= 60).flatMap((n) => {
    const parts = n.trim().split(/\s+/);
    return parts.length < 2 ? [n] : [n, `${parts[parts.length - 1]}, ${parts[0]}`];
  }))].sort((a, b) => b.length - a.length);
  return list.length
    ? new RegExp(`(^|\\s)(@(?:${list.map((n) => reEscape(encode(n))).join('|')}))(?![\\p{L}\\p{N}_])`, 'gu')
    : null;
}

/** The classes and hints of mentions, by who the person is. */
const MENTION_KINDS = {
  adobe: { cls: 'adobe', title: 'Adobe' },
  partner: { cls: 'external partner', title: 'Partner, not Adobe' },
  customer: { cls: 'external customer', title: 'Customer, not Adobe' },
  bot: { cls: 'bot', title: 'Bot' },
};
const decode = (s) => s.replace(/&(amp|lt|gt|quot|#x27|#39);/g, (_, e) => ({
  amp: '&', lt: '<', gt: '>', quot: '"', '#x27': "'", '#39': "'",
}[e]));

/** `@Name` of someone the thread does not know: one to three words. */
const MENTION = /(^|\s)(@[\p{L}][\p{L}.' -]{0,40}?[\p{L}])(?=[\s,.:;!?]|$)/gu;
/**
 * `:name:` with an optional `::skin-tone-N`, on its own: not in a word, a time or an address
 * (`urn:aem:sites`, `09:53:22`, where a workspace may have an emoji named `53`), as
 * src/shortcodes.js takes names in a reply. ui/inbox.js and ui/portal.js have the same.
 */
export const EMOJI_CODE = /(?<![\p{L}\p{N}]):([a-z0-9_+-]+(?:::skin-tone-[2-6])?):(?![\p{L}\p{N}])/gu;
/** Where a marked line ending ends a block, rather than breaking a line. */
const BLOCK_END = /(<\/(?:p|li|ul|ol|blockquote|h[1-6]|table|thead|tbody|tr|pre)>|<hr \/>)\uE000/g;

/**
 * Links with a space in their address, as pile 2 stored them before src/markdown.js encoded
 * it: CommonMark does not take them for links.
 */
const repair = (src) => src.replace(
  /\]\((https?:\/\/[^()"\n]*?\s[^()"\n]*?)\)/g,
  (_, url) => `](${url.trim().replace(/\s/g, '%20')})`,
);

/** Markdown to HTML, before anything of the page's: `br` for each line break. */
const toHtml = (src, br) => micromark(unlazy(repair(src)), OPTIONS)
  .replace(BLOCK_END, '$1\n')
  .replaceAll(`<br />${BREAK}`, BREAK)
  .replaceAll(BREAK, br);

/** A message on its own, one paragraph (or none), needs no tag around it. */
const ONE_PARAGRAPH = /^<p>((?:(?!<\/?p>)[\s\S])*)<\/p>$/;

/**
 * Markdown to the HTML of a message on a platform that takes HTML (a person's Teams post): no
 * raw HTML, as in render, and nothing of the page's. Paragraphs are a blank line, and no line
 * ending stays between the tags: htmlToMarkdown, which reads the message when it arrives back,
 * would keep it. Strike-through is `<s>`, as Teams writes it, a bare mail address stays text
 * (`@bot add x@example.com` is a command), and so does a task's box, which is no message's.
 *
 * @param {string} src
 */
export function messageHtml(src) {
  return toHtml(String(src || ''), '<br>')
    .split(/(<pre>[\s\S]*?<\/pre>)/)
    .map((part, i) => (i % 2 ? part : part.replace(/\n/g, '').replace(/<\/p><p>/g, '<br><br>')))
    .join('')
    .trim()
    .replace(/<(\/?)del>/g, '<$1s>')
    .replace(/<input type="checkbox" disabled=""( checked="")? \/>/g, (_, on) => (on ? '[x]' : '[ ]'))
    .replace(/<a href="mailto:([^"]*)">\1<\/a>/g, '$1')
    .replace(ONE_PARAGRAPH, '$1');
}

// Images are shown at most this tall (the bubble limits the width).
export const IMAGE_MAX_HEIGHT = 360;

function image(tag, proxy) {
  const src = (/ src="([^"]*)"/.exec(tag) || [])[1] || '';
  const url = proxy(src.replace(/&amp;/g, '&'));
  // A `WxH` title is the image's size: the space is reserved before it loads, so the
  // thread does not jump when it arrives.
  const size = / title="(\d{1,5})x(\d{1,5})"/.exec(tag);
  let dims = '';
  if (size) {
    const [w, h] = [Number(size[1]), Number(size[2])];
    const scale = Math.min(1, IMAGE_MAX_HEIGHT / h);
    dims = ` width="${Math.max(1, Math.round(w * scale))}" height="${Math.max(1, Math.round(h * scale))}"`;
  }
  return tag
    .replace(/ title="\d{1,5}x\d{1,5}"/, '')
    .replace(/ src="[^"]*"/, ` class="att${size ? ' sized' : ''}" src="${encode(url)}"${dims}`)
    .replace(/ ?\/>$/, ' loading="lazy" tabindex="0">');
}

/**
 * Paragraphs of nothing but images, one after the other (Teams and Slack attach images so):
 * two or more images in such a run are a gallery, a grid the page shows them in.
 */
const IMAGE_RUN = /(?:<p>(?:\s*(?:<img class="att[^>]*>|<br \/>))+\s*<\/p>\s*)+/g;
const galleries = (html) => html.replace(IMAGE_RUN, (run) => {
  const images = run.match(/<img [^>]*>/g);
  return images.length < 2 ? run : `<div class="gallery">${images.join('')}</div>\n`;
});

/**
 * A quoted message (src/markdown.js quoteMarkdown) is a card: the author's name opens their
 * profile, and the time opens the message. A quote typed by hand stays a quote.
 */
const QUOTE_CARD = new RegExp(`<blockquote>\\s*<p><a href="([^"]*)" title="${QUOTE_TITLE}(?:, ([^"]*))?">([\\s\\S]*?)</a>(?:<br />)?\\s*</p>`, 'g');
let quoteTime = null;
function quotedAt(iso) {
  const d = new Date(String(iso).replace(/&amp;/g, '&'));
  if (Number.isNaN(d.getTime())) {
    return '';
  }
  quoteTime = quoteTime || new Intl.DateTimeFormat(undefined, {
    month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
  });
  return `<time datetime="${encode(d.toISOString())}">${encode(quoteTime.format(d))}</time>`;
}
/** The name on a card: a profile (`data-p`, or `data-quote-author` until the page names one). */
const quoteWho = (name, authorKey) => {
  const label = String(name).replace(/<[^>]*>/g, '');
  return authorKey
    ? `<b data-p="${encode(authorKey)}" role="button" tabindex="0">${name}</b>`
    : `<b data-quote-author="${label}" role="button" tabindex="0">${name}</b>`;
};
const quoteTimeLink = (at, href, { title, attrs = '' }) => {
  const inner = at ? quotedAt(at) : '';
  return inner ? ` <a href="${href}"${attrs} title="${title}">${inner}</a>` : '';
};
/** `${channel}:${id}` for a resolved message, else whatever the permalink itself says. */
const hitKey = (hit, href) => (hit && hit.channel && hit.id
  ? `${hit.channel}:${hit.id}` : slackMessageKey(href));
/**
 * A card for a message opspile has, from its preview (plain text, not markdown again). The
 * inbox also shows a draft's source that is a message as one.
 */
export function quoteCardFromHit(hit) {
  const who = quoteWho(encode(hit.author || 'Message'), hit.authorKey);
  const when = quoteTimeLink(hit.at, encode(hit.href || ''), {
    title: 'Open in opspile', attrs: ` data-thread="${encode(hit.thread || '')}"`,
  });
  const preview = hit.preview ? `<p>${encode(hit.preview)}</p>` : '';
  return `<blockquote class="quote"><p class="quote-by">${who}${when}</p>${preview}</blockquote>`;
}
const cards = (html, slack, quoted) => html.replace(QUOTE_CARD, (_, href, at, name) => {
  const raw = decode(href);
  const hit = slack ? slack(raw) : undefined;
  const key = hitKey(hit, raw);
  if (key) {
    quoted.add(key);
  }
  const who = quoteWho(name, hit && hit.authorKey);
  const when = hit && hit.href
    ? quoteTimeLink(hit.at || at, encode(hit.href), {
      title: 'Open in opspile', attrs: ` data-thread="${encode(hit.thread || '')}"`,
    })
    : quoteTimeLink(at, href, { title: 'Open the quoted message' });
  return `<blockquote class="quote"><p class="quote-by">${who}${when}</p>`;
});

/** A link as micromark writes one: its href, a title perhaps, its text. */
const LINK = /<a href="([^"]*)"((?: title="[^"]*")?)>([\s\S]*?)<\/a>/g;
/**
 * Links to a channel (src/channelurl.js) that `channelUrl` knows: to where the inbox has it
 * (`inbox`: in this tab), else to the channel on its platform as linked. A link that shows its
 * address shows `#name` instead; one with words of its own keeps them.
 */
function channelUrls(html, channelUrl) {
  if (!channelUrl) {
    return html;
  }
  return html.replace(LINK, (m, href, title, inner) => {
    const c = channelUrl(decode(href));
    if (!c) {
      return m;
    }
    const text = decode(inner.replace(/<[^>]*>/g, '')).trim();
    const label = c.name && (!text || /^https?:\/\//i.test(text)) ? `#${encode(c.name)}` : inner;
    const to = c.inbox && c.href ? encode(c.href) : href;
    const hint = c.title ? ` title="${encode(c.title)}"` : title;
    return `<a class="channel" href="${to}"${c.inbox && c.href ? ' data-inbox' : ''}${hint}>`
      + `${label}</a>`;
  });
}

/**
 * The opening `<a>` tag when a paragraph is that one link and nothing else. Words beside
 * the link, or a second link, stay in the paragraph. The tag match must not run on to a
 * later `</a>`, or `[report](slack) IMPORTANT [status](page)` becomes only the first card.
 */
const onlyLink = (para) => {
  if ((para.match(/<a\b/g) || []).length !== 1) {
    return null;
  }
  const open = /<a\b[^>]*>/.exec(para);
  const without = para.replace(/<a\b[^>]*>[\s\S]*?<\/a>/, '');
  return open && /^<p\b[^>]*>\s*<\/p>$/.test(without) ? open : null;
};
const chooserOpen = (open, hit) => open.replace('<a ', `<a data-pile="${encode(hit.href)}" data-thread="${encode(hit.thread)}" aria-haspopup="menu" title="Open in Opspile or Slack" `);

/** Where a card for a link outside a paragraph goes: before the item's own sublist or end. */
const ITEM_END = /^<(?:\/li|ul|ol)\b/;
/** A heading's end: its card follows it. */
const HEADING_END = /^<\/h[1-6]>$/;

/**
 * The Slack permalinks the paragraphs left: micromark writes no `<p>` in a tight list's item,
 * a heading or a table's cell. Each link offers Opspile or Slack all the same. Its card goes
 * at the end of the item's own text (before a sublist), after the heading, and in a table
 * nowhere: a cell is too narrow for one.
 */
function outsideParagraphs(html, slack, quoted) {
  let pending = '';
  let table = 0;
  return html.split(/(<[^>]*>)/).map((part, i) => {
    if (!(i % 2)) {
      return part;
    }
    if (/^<table\b/.test(part)) {
      table += 1;
    } else if (part === '</table>') {
      table -= 1;
    }
    if (pending && ITEM_END.test(part)) {
      const card = pending;
      pending = '';
      return card + part;
    }
    if (pending && HEADING_END.test(part)) {
      const card = pending;
      pending = '';
      return part + card;
    }
    if (!part.startsWith('<a ') || /data-(?:pile|thread)=/.test(part)) {
      return part;
    }
    const href = /href="([^"]*)"/.exec(part);
    const raw = href ? decode(href[1]) : '';
    const hit = raw ? slack(raw) : undefined;
    const key = hitKey(hit, raw);
    if (!hit || !key) {
      return part;
    }
    if (!table && !quoted.has(key)) {
      quoted.add(key);
      pending += quoteCardFromHit(hit);
    }
    return chooserOpen(part, hit);
  }).join('') + pending;
}

/**
 * Slack permalinks `slack` resolves. A paragraph that is only the link becomes one card.
 * A link in a sentence keeps the link (a click offers Opspile or Slack) and gains a card
 * after the paragraph, unless that message is already a card in this message. Links outside
 * a paragraph (a tight list's item, a heading, a table's cell) are offered too: see
 * outsideParagraphs.
 */
function embedSlack(html, slack, quoted) {
  if (!slack) {
    return html;
  }
  const retarget = (para) => para.replace(/<a\b[^>]*>/g, (open) => {
    const href = /href="([^"]*)"/.exec(open);
    if (!href || /data-(?:pile|thread)=/.test(open)) {
      return open;
    }
    const raw = decode(href[1]);
    const hit = slack(raw);
    return hit && hitKey(hit, raw) ? chooserOpen(open, hit) : open;
  });
  return outsideParagraphs(html.replace(/<p\b[^>]*>[\s\S]*?<\/p>/g, (para) => {
    const only = onlyLink(para);
    if (only) {
      const href = /href="([^"]*)"/.exec(only[0]);
      const raw = href ? decode(href[1]) : '';
      const hit = raw ? slack(raw) : undefined;
      const key = hitKey(hit, raw);
      if (!hit || !key) {
        return para;
      }
      if (quoted.has(key)) {
        return retarget(para);
      }
      quoted.add(key);
      return quoteCardFromHit(hit);
    }
    let extra = '';
    const next = para.replace(/<a\b[^>]*>/g, (open) => {
      const href = /href="([^"]*)"/.exec(open);
      if (!href || /data-(?:pile|thread)=/.test(open)) {
        return open;
      }
      const raw = decode(href[1]);
      const hit = slack(raw);
      const key = hitKey(hit, raw);
      if (!hit || !key) {
        return open;
      }
      if (!quoted.has(key)) {
        quoted.add(key);
        extra += quoteCardFromHit(hit);
      }
      return chooserOpen(open, hit);
    });
    return next + extra;
  }), slack, quoted);
}

/**
 * The list of files ingestion puts at the end of a message (src/normalize.js): an
 * "Attachments:" line, then only images (`![name](url "WxH")`), links to files
 * (`- [name](url)`) and files of another Slack workspace the app cannot see. Text of the
 * person's own that starts a line with "Attachments:" is not one.
 */
const ATTACHMENTS = /(^|\n)[ \t]*Attachments:[ \t]*(?=\n|$)/g;
const FILE_IMAGE = /^!\[(?:\\.|[^\]\\\n])*\]\(\S*(?: "[^"\n]*")?\)$/;
const FILE_LINK = /^- \[(?:\\.|[^\]\\\n])*\]\(\S*\)$/;
const FILE_UNSEEN = /^- (.+) \(shared from another workspace; opspile cannot see it\)$/;

/**
 * A message split into its text and the files listed at its end, or null when it lists none:
 * `{ text, images, links, unseen }`, the images and links as the markdown lines they are, the
 * files opspile cannot see by what Slack says they are ("CSV file").
 *
 * @param {string} src
 */
export function splitAttachments(src) {
  const text = String(src || '');
  let at = -1;
  for (const m of text.matchAll(ATTACHMENTS)) {
    at = m.index + m[1].length;
  }
  if (at < 0) {
    return null;
  }
  const lines = text.slice(at).replace(/^[ \t]*Attachments:[ \t]*/, '').split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  const ok = (l) => FILE_IMAGE.test(l) || FILE_LINK.test(l) || FILE_UNSEEN.test(l);
  if (!lines.length || !lines.every(ok)) {
    return null;
  }
  return {
    text: text.slice(0, at),
    images: lines.filter((l) => FILE_IMAGE.test(l)),
    links: lines.filter((l) => FILE_LINK.test(l)),
    unseen: lines.map((l) => (FILE_UNSEEN.exec(l) || [])[1]).filter(Boolean),
  };
}

/**
 * What a file is, by its name: `{ kind, label, ext }`. `table` and `text` files can be shown
 * in the page (ui/table.js, through GET /api/file).
 */
const FILE_KINDS = [
  ['table', /^(csv|tsv)$/, 'Table'],
  ['text', /^(txt|log|json|ndjson|jsonl|har|md|markdown|ya?ml|xml|ini|conf|cfg|toml|env|properties|sql|sh|diff|patch)$/, 'Text'],
  ['video', /^(mov|mp4|m4v|webm|avi|mkv|wmv)$/, 'Video'],
  ['audio', /^(mp3|wav|m4a|aac|ogg|oga|flac)$/, 'Audio'],
  ['image', /^(png|jpe?g|gif|webp|heic|heif|svg|bmp|tiff?)$/, 'Image'],
  ['pdf', /^pdf$/, 'PDF'],
  ['doc', /^(docx?|pages|odt|rtf)$/, 'Document'],
  ['sheet', /^(xlsx?|xlsm|numbers|ods)$/, 'Spreadsheet'],
  ['slides', /^(pptx?|key|odp)$/, 'Presentation'],
  ['archive', /^(zip|gz|tgz|tar|7z|rar|bz2|xz)$/, 'Archive'],
];
export function fileKind(name) {
  const m = /\.([a-z0-9]{1,10})$/i.exec(String(name || '').trim());
  const ext = m ? m[1].toLowerCase() : '';
  const [kind, , label] = FILE_KINDS.find(([, re]) => re.test(ext)) || ['file', null, 'File'];
  return { kind, label, ext };
}

/** Where a file lives, by its link: what "Open in …" names. */
function fileHome(href) {
  const host = (/^https:\/\/([^/]+)/i.exec(href) || [])[1] || '';
  if (/(^|\.)slack\.com$/i.test(host)) {
    return 'Slack';
  }
  if (/(^|\.)(sharepoint\.com|microsoft\.com)$/i.test(host)) {
    return 'Teams';
  }
  if (/(^|\.)(discordapp\.com|discordapp\.net|discord\.com)$/i.test(host)) {
    return 'Discord';
  }
  return '';
}

/**
 * A file as a card: its kind (the extension, in the kind's colour), its name, linked to where
 * it lives, and for tables and text a Preview button (ui/inbox.js opens it). Without `href`, a
 * file that is not there to open (one being sent, one opspile cannot see), `note` says why.
 *
 * A video or audio file with `fileUrl` (render's option) plays in the card: a `<video>` (with
 * Slack's still of it as the poster) or an `<audio>`, which load nothing until played.
 *
 * @param {{ name: string, href?: string, note?: string, preview?: boolean, type?: string,
 *   fileUrl?: (href: string, what: string) => string|undefined }} file `name` and `href` as
 *   HTML (escaped, the link sanitized), as micromark writes them; `type`: its extension, where
 *   the name has none
 */
export function fileCard({
  name, href = '', note = '', preview = true, type = '', fileUrl = () => undefined,
}) {
  const { kind, label, ext } = fileKind(type ? `.${type}` : decode(name));
  const home = href ? fileHome(decode(href)) : '';
  const badge = encode((ext || 'file').slice(0, 4).toUpperCase());
  const title = encode(`${home ? `Open in ${home}` : 'Open'}: ${decode(name)}`);
  const nm = href
    ? `<a class="file-name" href="${href}" target="_blank" rel="noopener" title="${title}">${name}</a>`
    : `<span class="file-name">${name}</span>`;
  const sub = note || [label, home].filter(Boolean).join(', ');
  const viewable = preview && href && (kind === 'table' || kind === 'text');
  const act = viewable
    ? `<button type="button" class="file-act" data-preview="${kind}" aria-expanded="false" title="${kind === 'table' ? 'Show the table here' : 'Show the text here'}">Preview</button>`
    : '';
  // The same link as the name's, as a button for the eye (the name is the one to tab to).
  const go = href ? `<a class="file-go" href="${href}" target="_blank" rel="noopener" title="${title}" tabindex="-1" aria-hidden="true">↗</a>` : '';
  const stream = href && (kind === 'video' || kind === 'audio') ? fileUrl(decode(href), 'stream') : '';
  // Slack makes a still of a video; the others do not.
  const poster = stream && kind === 'video' && home === 'Slack' ? fileUrl(decode(href), 'poster') : '';
  let player = '';
  if (stream && kind === 'video') {
    player = `<video class="file-player" controls playsinline preload="none" src="${encode(stream)}"${poster ? ` poster="${encode(poster)}"` : ''} aria-label="${title.replace(/^Open[^:]*: /, 'Play: ')}"></video>`;
  } else if (stream) {
    player = `<audio class="file-player" controls preload="none" src="${encode(stream)}" aria-label="${title.replace(/^Open[^:]*: /, 'Play: ')}"></audio>`;
  }
  return `<div class="file${player ? ' has-player' : ''}" data-kind="${kind}"${home ? ` data-home="${home}"` : ''}>${player}<span class="file-ico" aria-hidden="true">${badge}</span>`
    + `<span class="file-nm">${nm}<span class="file-sub">${encode(sub)}</span></span>${act}${go}</div>`;
}

/** The cards of a message's linked files and the ones opspile cannot see. */
function fileCards({ links, unseen }, fileUrl) {
  const list = links.map((line) => {
    // micromark writes the link, so its address is sanitized as any other link's.
    const html = micromark(repair(line.slice(2)), OPTIONS);
    const a = /<a href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/.exec(html);
    return a ? fileCard({ name: a[2], href: a[1], fileUrl }) : '';
  });
  for (const what of unseen) {
    // Slack says what kind of file it is ("CSV file").
    const type = (/^([a-z0-9]{1,8}) file$/i.exec(what) || [])[1] || '';
    list.push(fileCard({ name: encode(what), note: 'Shared from another workspace; the inbox cannot see it', type }));
  }
  const shown = list.filter(Boolean);
  return shown.length ? `<div class="files">${shown.join('')}</div>` : '';
}

/** A fenced code block as micromark writes it: the fence's language, and the text. */
const FENCED = /<pre><code(?: class="language-([^"]*)")?>([\s\S]*?)<\/code><\/pre>/g;

/** The code blocks of `html`, highlighted where `highlight` gives them HTML (see render). */
const highlighted = (html, highlight) => (typeof highlight !== 'function' ? html
  : html.replace(FENCED, (block, lang, code) => {
    const lit = highlight(decode(code), lang ? decode(lang) : '');
    return typeof lit === 'string' ? `<pre class="hl"><code>${lit}</code></pre>` : block;
  }));

/**
 * Markdown to HTML, safe to put in the page.
 *
 * @param {string} src
 * @param {object} [options]
 * @param {RegExp|null} [options.mentions] from mentionPattern()
 * @param {(name: string) => string|undefined} [options.emoji] the HTML for an emoji name (its
 *   character, or an image), of a `:name:` on its own (`EMOJI_CODE`)
 * @param {(url: string) => string} [options.proxy] the address to load an image from
 * @param {(name: string) => string|undefined} [options.kindOf] who a mentioned name is
 *   (`adobe`, `partner`, `customer`, `bot`): a class on the mention, and a hint
 * @param {(token: string) => ({ name: string, href: string, title?: string,
 *   inbox?: boolean })|undefined} [options.channel] the channel a `#name` or `#C…` names: a
 *   link to it, as `#name` (`inbox`: the link is to the inbox, and opens in this tab)
 * @param {(url: string) => ({ name?: string, href?: string, title?: string,
 *   inbox?: boolean })|undefined} [options.channelUrl] the channel a link is to, on any
 *   platform (src/channelurl.js): as `channel`, and without `inbox` the link keeps its address
 * @param {(href: string, what: 'stream'|'poster') => string|undefined} [options.fileUrl]
 *   where the page loads an attached video or audio file (`stream`) and a video's still
 *   (`poster`) from: with it, they play in their cards
 * @param {(url: string) => ({ channel: string, id: string, thread: string, href: string,
 *   author?: string, authorKey?: string, at?: string, preview?: string }|undefined)}
 *   [options.slack] a Slack message permalink opspile has, for the viewer: `href` opens it
 *   here. Without a hit the link stays a link to Slack
 * @param {(code: string, lang: string) => string|null} [options.highlight] a code block's text
 *   as HTML, highlighted (src/ui-highlight.js), for its text and the fence's language ('' when
 *   it names none); null leaves it plain text
 * @param {(name: string) => string|undefined} [options.person] the profile card a mentioned
 *   name shows (its key, as `data-p`); without one the mention is text
 * @param {boolean} [options.soft] a single line break is a space, as CommonMark has it, not a
 *   break: a knowledge base's files are wrapped at a line length (the Topics page shows them)
 */
export function render(src, {
  mentions = null, emoji = () => undefined, proxy = (u) => u, kindOf = () => undefined,
  channel = () => undefined, fileUrl = () => undefined, slack = null, highlight = null,
  channelUrl = null, person = () => undefined, soft = false,
} = {}) {
  const mark = (_, before, at) => {
    const name = decode(at.slice(1));
    const kind = MENTION_KINDS[kindOf(name)];
    const key = person(name);
    // With a card, the card says who they are: no title.
    const card = key ? ` data-p="${encode(key)}" role="button" tabindex="0"` : '';
    const hint = kind && !key ? ` title="${kind.title}"` : '';
    return `${before}<span class="mention${kind ? ` ${kind.cls}` : ''}"${hint}${card}>${at}</span>`;
  };
  // The files listed at the end: images as images (one paragraph each, so two or more are a
  // gallery), the others as cards, without the "Attachments:" line.
  const files = splitAttachments(String(src || '').replaceAll(BREAK, ''));
  const body = files ? [files.text.trimEnd(), ...files.images].join('\n\n')
    : String(src || '').replaceAll(BREAK, '');
  const quoted = new Set();
  const lookup = typeof slack === 'function' ? slack : null;
  const marked = highlighted(cards(toHtml(body, soft ? '\n' : '<br />\n'), lookup, quoted), highlight);
  const html = channelUrls(marked, channelUrl);
  const channelLink = (m, before, token) => {
    const c = channel(token);
    if (!c || !c.href) {
      return m;
    }
    const attrs = c.inbox ? ' data-inbox' : ' target="_blank" rel="noopener"';
    const title = c.title ? ` title="${encode(c.title)}"` : '';
    return `${before}<a class="channel" href="${encode(c.href)}"${attrs}${title}>`
      + `#${encode(c.name || token)}</a>`;
  };
  let code = 0;
  let link = 0;
  const built = galleries(html.split(/(<[^>]*>)/).map((part, i) => {
    if (i % 2) {
      if (/^<(code|pre)[\s>]/.test(part)) {
        code += 1;
      } else if (/^<\/(code|pre)>/.test(part)) {
        code -= 1;
      } else if (part === '</a>') {
        link -= 1;
      } else if (part.startsWith('<a ')) {
        link += 1;
        // A thread or channel in this inbox opens here. A Slack permalink's chooser comes later.
        if (/\sdata-(?:inbox\b|thread=)/.test(part)) {
          return part;
        }
        return part.replace('<a ', '<a target="_blank" rel="noopener" ');
      } else if (part.startsWith('<img ')) {
        return image(part, proxy);
      }
      return part;
    }
    if (code || !part) {
      return part;
    }
    let text = part;
    if (!link) {
      text = text.replace(CHANNEL_REF, channelLink);
    }
    // A mention's HTML is set aside while the passes after it run, so that none of them reads
    // its tag: its profile key (`local:person:0::…`) holds an emoji code to them. NUL cannot
    // be in micromark's output (it writes U+FFFD for it), so the marks are no text of the page.
    const set = [];
    const aside = (...args) => {
      set.push(mark(...args).slice(args[1].length));
      return `${args[1]}\u0000${set.length - 1}\u0000`;
    };
    if (mentions) {
      text = text.replace(mentions, aside);
    }
    return text
      .replace(MENTION, aside)
      .replace(EMOJI_CODE, (m, name) => emoji(name) || m)
      .split('\u0000')
      .map((piece, n) => (n % 2 ? set[piece] : piece))
      .join('');
  }).join('')).trim();
  return embedSlack(built, lookup, quoted) + (files ? fileCards(files, fileUrl) : '');
}

/**
 * The Markdown of `text.slice(start, end)`, a part of message `src` as the page shows it (its
 * text, without tags): see src/mdpick.js. Null when nothing is selected.
 *
 * @param {string} src
 * @param {string} text
 * @param {number} start
 * @param {number} end
 */
export const pick = (src, text, start, end) => pickSource(
  src,
  text,
  start,
  end,
  (md) => decode(render(md).replace(/<[^>]*>/g, '')),
);
