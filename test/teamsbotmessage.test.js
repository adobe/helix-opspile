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
import { hardBreaks } from '../src/mdast.js';
import { teamsBotMessage } from '../src/post.js';
import { TEXT_FORMAT } from '../src/teamsbot.js';

describe('the Teams bot\'s extended markdown', () => {
  it('posts as extended markdown, which has tables', () => {
    assert.equal(TEXT_FORMAT, 'extendedmarkdown');
  });

  it('keeps a new line in a paragraph a line break, as the inbox shows it', () => {
    assert.equal(hardBreaks('Thanks.\nWe are on it.'), 'Thanks.\\\nWe are on it.');
    assert.equal(hardBreaks('a\r\nb'), 'a\\\r\nb');
    assert.equal(hardBreaks('- one\n  two\n- three'), '- one\\\n  two\n- three');
    assert.equal(hardBreaks('> q1\n> q2'), '> q1\\\n> q2');
    assert.equal(
      hardBreaks('**bold\nmore** then\n[a link](https://example.com)\nend'),
      '**bold\\\nmore** then\\\n[a link](https://example.com)\\\nend',
    );
  });

  it('leaves paragraphs, hard breaks, headings, code and tables as they are', () => {
    const same = [
      'a\n\nb', 'a  \nb', 'a\\\nb', '# Title\n\ntext', '```\nx\ny\n```', 'x `co\nde` y',
      '| a | b |\n|---|---|\n| 1 | 2 |', '- [ ] open\n- [x] done', '', 'one line',
    ];
    for (const s of same) {
      assert.equal(hardBreaks(s), s);
    }
    assert.equal(hardBreaks('# Title\ntext\nmore'), '# Title\ntext\\\nmore');
  });

  it('marks mentions after the breaks, each with its entity', () => {
    const ada = { id: 'aad-1', name: 'Ada Lovelace' };
    assert.deepEqual(teamsBotMessage('Hi @Ada Lovelace,\nsee below.', [ada]), {
      text: 'Hi <at>Ada Lovelace</at>,\\\nsee below.',
      entities: [{ type: 'mention', text: '<at>Ada Lovelace</at>', mentioned: { id: 'aad-1', name: 'Ada Lovelace' } }],
    });
  });
});
