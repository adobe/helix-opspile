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
import { holdAt, markdownToMrkdwn } from '../src/mrkdwn.js';

describe('markdownToMrkdwn', () => {
  it('writes emphasis, links, headings and lists as Slack shows them', () => {
    assert.equal(
      markdownToMrkdwn('**bold**, *it*, __also bold__, ***both*** and ~~gone~~ but 2*3*4 and snake_case'),
      '*bold*, _it_, *also bold*, *_both_* and ~gone~ but 2*3*4 and snake_case',
    );
    assert.equal(
      markdownToMrkdwn('[docs](https://example.com/a?b=1&c=2), [](https://example.org) and <https://example.net>'),
      '<https://example.com/a?b=1&amp;c=2|docs>, <https://example.org> and <https://example.net>',
    );
    assert.equal(markdownToMrkdwn('## Next **steps** ##'), '*Next steps*');
    assert.equal(
      markdownToMrkdwn('- **one**: first\n  * two\n+ [ ] open\n- [x] done\n1. numbered'),
      '• *one*: first\n  • two\n• ☐ open\n• ☑ done\n1. numbered',
    );
    assert.equal(markdownToMrkdwn('> quoted **text**\n\n---'), '> quoted *text*\n\n──────────');
  });

  it('keeps code as code and escapes what Slack would read as markup', () => {
    assert.equal(markdownToMrkdwn('a<b & c>d, `x **y** <z>`'), 'a&lt;b &amp; c&gt;d, `x **y** &lt;z&gt;`');
    assert.equal(
      markdownToMrkdwn('```js\nif (a < b) { **x** }\n```\nafter **that**'),
      '```\nif (a &lt; b) { **x** }\n```\nafter *that*',
    );
    // An unclosed fence still ends the code block.
    assert.equal(markdownToMrkdwn('```\nopen'), '```\nopen\n```');
    assert.equal(markdownToMrkdwn('text\n```js'), 'text\n```\n```');
    // A code span on a line of its own is no fence, and a fence with text after it no end.
    assert.equal(markdownToMrkdwn('```x``` and **b**\n**c**'), '`x` and *b*\n*c*');
    assert.equal(markdownToMrkdwn('```\na\n```x\n```\n**c**'), '```\na\n```x\n```\n*c*');
  });
});

/** Whether `s` has a private-use character in it (a placeholder left, as U+E002 was). */
const PRIVATE_USE = /[\uE000-\uF8FF]/;

describe('markdownToMrkdwn link labels', () => {
  const url = 'https://acme.example/x';

  it('writes the code in a label as its text: Slack styles a link as a whole', () => {
    assert.equal(markdownToMrkdwn(`[see \`foo\`](${url})`), `<${url}|see foo>`);
    assert.equal(
      markdownToMrkdwn(`[see \`foo\` and \`bar\`](${url}) and \`baz\``),
      `<${url}|see foo and bar> and \`baz\``,
    );
    assert.equal(markdownToMrkdwn(`[\`a<b\`](${url})`), `<${url}|a&lt;b>`);
  });

  it('writes bold, italics and code in a label as their text', () => {
    assert.equal(markdownToMrkdwn(`[**bold** and \`foo\`](${url})`), `<${url}|bold and foo>`);
    assert.equal(markdownToMrkdwn(`**[docs \`x\`](${url})** and _[*it*](${url})_`), `*<${url}|docs x>* and _<${url}|it>_`);
    assert.equal(markdownToMrkdwn(`- [\`one\`](${url}) \`two\``), `• <${url}|one> \`two\``);
    assert.equal(markdownToMrkdwn(`# [\`one\`](${url})`), `*<${url}|one>*`);
  });

  it('writes what it holds (a mention) in a label as its text, elsewhere as its mrkdwn', () => {
    const held = [{ mrkdwn: '<@U1>', label: '@Ada' }];
    assert.equal(
      markdownToMrkdwn(`${holdAt(0)} see [\`foo\`](${url})`, held),
      `<@U1> see <${url}|foo>`,
    );
    assert.equal(markdownToMrkdwn(`[\`foo\`](${url})${holdAt(0)}`, held), `<${url}|foo><@U1>`);
    assert.equal(markdownToMrkdwn(`[${holdAt(0)} \`notes\`](${url})`, held), `<${url}|@Ada notes>`);
  });

  it('leaves no placeholder in what it writes', () => {
    for (const md of [
      `[see \`foo\` and \`bar\`](${url})`, `[**b** \`c\`](${url})`, `![\`alt\`](${url}/i.png)`,
      `[a](${url}) [\`b\`](${url}) \`c\` [d \`e\` f \`g\`](${url})`,
    ]) {
      assert.doesNotMatch(markdownToMrkdwn(md), PRIVATE_USE, md);
    }
  });

  it('strips a placeholder something left, and says so without the text', (t) => {
    const warn = t.mock.method(console, 'warn', () => {});
    assert.equal(markdownToMrkdwn('a\uE010b \uE002 c'), 'ab  c');
    assert.deepEqual(JSON.parse(warn.mock.calls[0].arguments[0]), { placeholders: 'mrkdwn', count: 2 });
    // A private-use character someone typed (Apple's logo) is theirs.
    assert.equal(markdownToMrkdwn('\uF8FF'), '\uF8FF');
  });
});

describe('markdownToMrkdwn reads a line as markdown does', () => {
  it('leaves markers inside a word as they were typed, where Slack shows them', () => {
    assert.equal(markdownToMrkdwn('mcp__docs__search and a*b*c'), 'mcp__docs__search and a*b*c');
  });

  it('reads escapes, references and links markdown has', () => {
    assert.equal(
      markdownToMrkdwn('[a \\[b\\] c](https://acme.example/(x)) and &amp; and \\<b>'),
      '<https://acme.example/(x)|a [b] c> and &amp; and &lt;b&gt;',
    );
    // Code keeps the spaces at its ends; a link to no address with a scheme is its label.
    assert.equal(markdownToMrkdwn('` - ` and [here](/inbox/x)'), '` - ` and here');
  });
});
