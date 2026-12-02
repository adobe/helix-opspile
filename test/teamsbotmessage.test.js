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
import { commonMarkText } from '../src/mdast.js';
import { teamsBotMessage } from '../src/post.js';
import { TEXT_FORMAT } from '../src/teamsbot.js';

describe('the Teams bot\'s extended markdown', () => {
  it('posts as extended markdown, which has tables', () => {
    assert.equal(TEXT_FORMAT, 'extendedmarkdown');
  });

  it('keeps a new line in a paragraph a line break, as the inbox shows it', () => {
    assert.equal(commonMarkText('Thanks.\nWe are on it.'), 'Thanks.\\\nWe are on it.');
    assert.equal(commonMarkText('a\r\nb'), 'a\\\r\nb');
    assert.equal(commonMarkText('- one\n  two\n- three'), '- one\\\n  two\n- three');
    assert.equal(commonMarkText('> q1\n> q2'), '> q1\\\n> q2');
    assert.equal(
      commonMarkText('**bold\nmore** then\n[a link](https://example.com)\nend'),
      '**bold\\\nmore** then\\\n[a link](https://example.com)\\\nend',
    );
  });

  it('escapes the dollar signs of the text, which extended markdown reads as math', () => {
    assert.equal(commonMarkText('It costs $5 and $10.'), 'It costs \\$5 and \\$10.');
    assert.equal(commonMarkText('Already \\$5'), 'Already \\$5');
    assert.equal(
      commonMarkText('Run `echo $HOME` or\n```sh\necho $PATH\n```'),
      'Run `echo $HOME` or\n```sh\necho $PATH\n```',
    );
    assert.equal(commonMarkText('[$5 plan](https://example.com/?p=$5)'), '[\\$5 plan](https://example.com/?p=$5)');
    // A web address written as it is keeps its dollar signs: a backslash would be part of it.
    assert.equal(commonMarkText('see https://example.com/a$b for $5'), 'see https://example.com/a$b for \\$5');
    assert.equal(commonMarkText('<https://example.com/$z> and $1'), '<https://example.com/$z> and \\$1');
    // An escaped backslash before a dollar leaves the dollar to be escaped.
    assert.equal(commonMarkText('a \\\\$5'), 'a \\\\\\$5');
  });

  it('leaves paragraphs, hard breaks, headings, code and tables as they are', () => {
    const same = [
      'a\n\nb', 'a  \nb', 'a\\\nb', '# Title\n\ntext', '```\nx\ny\n```', 'x `co\nde` y',
      '| a | b |\n|---|---|\n| 1 | 2 |', '- [ ] open\n- [x] done', '', 'one line',
    ];
    for (const s of same) {
      assert.equal(commonMarkText(s), s);
    }
    assert.equal(commonMarkText('# Title\ntext\nmore'), '# Title\ntext\\\nmore');
  });

  it('marks mentions after the breaks, each with its entity', () => {
    const ada = { id: 'aad-1', name: 'Ada Lovelace' };
    assert.deepEqual(teamsBotMessage('Hi @Ada Lovelace,\nsee below.', [ada]), {
      text: 'Hi <at>Ada Lovelace</at>,\\\nsee below.',
      entities: [{ type: 'mention', text: '<at>Ada Lovelace</at>', mentioned: { id: 'aad-1', name: 'Ada Lovelace' } }],
    });
  });
});
