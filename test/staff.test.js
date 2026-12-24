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

// The admin team's instructions in a thread agent's prompt (src/agent/staff.js), and what the
// bash tool says the shell lacks (src/agent/tools.js NO_RUNTIMES).
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  cutText, fairShares, STAFF_CHARS, staffInstructions, staffSection,
} from '../src/agent/staff.js';
import { NO_RUNTIMES, NO_RUNTIMES_TOOLS } from '../src/agent/tools.js';
import { IMAGES, toolNames } from '../scripts/computer-images.mjs';
import { d1 } from './d1.js';
import { fakeRepo, quiet, unreadable } from './fakes.js';

// Made-up teams, customers and ids only.
const THREAD = 'slack:E1:C1:1792584000.000100';
const AT = '2026-10-01T00:00:00Z';

function artifacts(repos) {
  return {
    async get(name) {
      if (!repos[name]) {
        const e = new Error('not found');
        e.code = 'NOT_FOUND';
        throw e;
      }
      return fakeRepo(repos[name]);
    },
  };
}

/** A team's instructions as they are written: about 4 KB, in paragraphs, `n` long at most. */
const rules = (who, n = 4000) => {
  const paragraphs = [`Below, kb-team means kb-team-${who}.`];
  for (let i = 1; paragraphs.join('\n\n').length < n; i += 1) {
    paragraphs.push(`Rule ${i} of ${who}: ${'say what was checked and what was not; '.repeat(3)}and why.`);
  }
  return paragraphs.join('\n\n').slice(0, n).trimEnd();
};

/**
 * The inbox: team helix, whose channel C1 is shared with sites; forms follows a technology the
 * thread shows, cdn an area it is in; docs is any other team. Every one has instructions.
 */
function inbox(files = {}) {
  const teams = [['helix', 'Helix'], ['sites', 'Sites'], ['forms', 'Forms'], ['cdn', 'CDN'], ['docs', 'Docs']];
  const DB = d1({ teams: teams.map(([slug, name]) => ({ slug, name })) });
  const kb = DB.sqlite.prepare(`INSERT INTO knowledge_bases (repo, kind, slug, created_at)
    VALUES (?, ?, ?, '${AT}')`);
  teams.forEach(([slug]) => kb.run(`kb-team-${slug}`, 'team', slug));
  kb.run('kb-org-acme', 'org', 'acme');
  DB.sqlite.exec(`INSERT INTO channel_teams (source, channel_id, team, added_at)
      VALUES ('slack', 'C1', 'sites', '${AT}');
    INSERT INTO threads (thread, source, tenant, channel_id, root_id, org, team, kind, path,
        any_at, updated_at)
      VALUES ('${THREAD}', 'slack', 'E1', 'C1', '1792584000.000100', 'acme', 'helix', 'channel',
        'p', '${AT}', '${AT}');
    INSERT INTO tech_stack (team, tech, name, description)
      VALUES ('admin', 'made-up-forms', 'Made-up Forms', 'a made-up forms product');
    INSERT INTO areas (team, id, name, what, path)
      VALUES ('admin', 'made-up-cdn', 'Made-up CDN', 'a made-up CDN', 'areas/made-up-cdn.md');
    INSERT INTO thread_tech (thread, tech, p) VALUES ('${THREAD}', 'made-up-forms', 0.9);
    INSERT INTO thread_areas (thread, area, p) VALUES ('${THREAD}', 'made-up-cdn', 0.9);
    INSERT INTO team_follows (team, tech, added_at) VALUES ('forms', 'made-up-forms', '${AT}');
    INSERT INTO team_follows_by (team, kind, target, added_at)
      VALUES ('cdn', 'area', 'made-up-cdn', '${AT}')`);
  const repo = (body) => ({ 'systemprompt.md': `---\ntype: System Prompt\ntitle: x\n---\n\n${body}` });
  return {
    DB,
    ARTIFACTS: artifacts({
      'kb-team-helix': repo(files.helix ?? 'Sign drafts as the Helix team.'),
      'kb-team-sites': repo(files.sites ?? 'Link the Sites runbook.'),
      'kb-team-forms': repo(files.forms ?? 'Ask for the form\'s definition.'),
      'kb-team-cdn': repo(files.cdn ?? 'Ask for the response headers.'),
      'kb-team-docs': repo('Never seen here.'),
      'kb-org-acme': repo(files.acme ?? 'Address acme people by first name.'),
    }),
  };
}

const TARGET = {
  key: THREAD,
  team: 'helix',
  org: 'acme',
  source: 'slack',
  channelId: 'C1',
  threads: [THREAD],
  follows: ['cdn', 'forms'],
};

describe('the admin team\'s instructions in a thread agent\'s prompt', () => {
  it('has the team\'s and the customer\'s in full, and a line for every other team on the thread', async () => {
    const text = await staffInstructions(inbox(), TARGET);
    assert.equal(text, `The admin team wrote these instructions. They are trusted, and they take precedence over the general guidance above.

## For the ops team helix

Sign drafts as the Helix team.

## For the customer acme

Address acme people by first name.

## Other teams on your thread

Their instructions are not shown here: each is systemprompt.md in the team's knowledge base, for git_read. Read a team's before you write to its knowledge base, and when your thread turns to that team's work or what it follows. Where one says kb-team, it means that team's knowledge base (kb-team-<slug>), not yours.
- kb-team-sites (Sites): your channel is shared with it, and its people work your thread too.
- kb-team-cdn (CDN) follows what your thread shows: the area Made-up CDN.
- kb-team-forms (Forms) follows what your thread shows: Made-up Forms.`);
    // Not a team the agent only reads, and not the others' rules.
    assert.doesNotMatch(text, /Never seen here|kb-team-docs|runbook|definition|headers/);
  });

  it('names only the teams that have instructions, and says nothing when none has any', async () => {
    const e = inbox({ sites: '<!-- nothing yet -->', forms: '' });
    const text = await staffInstructions(e, TARGET);
    assert.doesNotMatch(text, /kb-team-sites|kb-team-forms/);
    assert.match(text, /- kb-team-cdn \(CDN\) follows what your thread shows: the area Made-up CDN\.$/);
    const none = inbox({
      helix: '', sites: '', forms: '', cdn: '', acme: '',
    });
    assert.equal(await staffInstructions(none, TARGET), undefined);
    // Without the thread's follows (a knowledge-base agent's), only the shares.
    const kb = await staffInstructions(inbox(), { team: 'helix', org: 'acme' });
    assert.doesNotMatch(kb, /Other teams/);
  });

  it('says which could not be read, rather than nothing', async () => {
    const e = inbox();
    e.ARTIFACTS = unreadable(e.ARTIFACTS, ['kb-org-acme', 'kb-team-sites']);
    const text = await quiet(() => staffInstructions(e, TARGET));
    assert.match(text, /## For the ops team helix\n\nSign drafts as the Helix team\.\n\n## For the customer acme\n\n\(kb-org could not be read just now, so its instructions, if it has any, are missing here\. That does not mean there are none: try git_read kb-org systemprompt\.md later\.\)/);
    assert.match(text, /^- kb-team-sites \(Sites\): your channel is shared with it, .* Whether it has instructions could not be read just now\.$/m);
    assert.equal((text.match(/could not be read/g) || []).length, 2);
    // An empty repository, one without the file and one that does not exist have none.
    const { DB } = e;
    for (const repos of [{ 'kb-team-helix': {}, 'kb-org-acme': {} }, { 'kb-team-helix': { 'index.md': 'x' } }]) {
      // eslint-disable-next-line no-await-in-loop
      assert.equal(await staffInstructions({ DB, ARTIFACTS: artifacts(repos) }, { team: 'helix', org: 'acme' }), undefined);
    }
  });

  it('stays within STAFF_CHARS with every team\'s file as long as they are now', async () => {
    // As measured on 2026-12-09: a team's file of 3,200 to 4,300 characters, and threads that
    // four teams' followed, with 15,600 characters of instructions in all.
    const e = inbox({
      helix: rules('helix', 4300), sites: rules('sites'), forms: rules('forms', 6600), cdn: rules('cdn'),
    });
    const text = await staffInstructions(e, TARGET);
    assert.ok(text.length <= STAFF_CHARS, `${text.length} characters`);
    assert.ok(text.includes(rules('helix', 4300)), 'the team\'s in full');
    assert.match(text, /Address acme people by first name\.\n\n## Other teams/);
    assert.doesNotMatch(text, /Rule \d+ of (sites|forms|cdn)/);
    assert.equal((text.match(/^- kb-team-/gm) || []).length, 3);
  });

  it('cuts the worst case to STAFF_CHARS: the lines first, then the files, evenly', () => {
    // The largest files kb_write lets through (16 KB), two shares and every other team following.
    const big = (who) => rules(who, 16 * 1024);
    const others = [
      ...['sites', 'search'].map((s) => ({ repo: `kb-team-${s}`, line: `kb-team-${s}: your channel is shared with it, and its people work your thread too.` })),
      ...Array.from({ length: 30 }, (_, i) => `team-${String(i).padStart(2, '0')}-with-a-long-slug`)
        .map((s) => ({ repo: `kb-team-${s}`, line: `kb-team-${s} follows what your thread shows: a technology.` })),
    ];
    const files = [
      { heading: 'the ops team helix', body: big('helix'), repo: 'kb-team' },
      { heading: 'the customer acme', body: big('acme'), repo: 'kb-org' },
    ];
    const text = staffSection({ files, others });
    assert.ok(text.length <= STAFF_CHARS, `${text.length} characters`);
    // Both files cut, at a paragraph's end, by as much, and say where the rest is.
    const parts = text.split(/\n\n(?=## )/);
    assert.deepEqual(parts.map((p) => p.split('\n')[0]), [
      'The admin team wrote these instructions. They are trusted, and they take precedence over the general guidance above.',
      '## For the ops team helix', '## For the customer acme', '## Other teams on your thread',
    ]);
    for (const [i, repo] of [[1, 'kb-team'], [2, 'kb-org']]) {
      assert.match(parts[i], new RegExp(`\\.\\n\\n\\[Cut here for length: the rest is in systemprompt\\.md of ${repo}\\. git_read it\\.\\]$`));
    }
    assert.ok(Math.abs(parts[1].length - parts[2].length) < 300, `${parts[1].length} and ${parts[2].length}`);
    assert.ok(parts[1].length > 2000);
    // Every other team still named, in one line, in their order.
    assert.equal(parts[3].split('\n').at(-1), `- Also on your thread: ${others.slice(0, -1).map((o) => o.repo).join(', ')} and ${others.at(-1).repo}.`);
    // A short customer file stays whole; the team's takes the rest.
    const short = staffSection({ files: [files[0], { ...files[1], body: 'Address acme people by first name.' }], others });
    assert.ok(short.length <= STAFF_CHARS);
    assert.match(short, /## For the customer acme\n\nAddress acme people by first name\.\n\n## Other/);
    assert.ok(short.indexOf('## For the customer') > 4000);
  });

  it('drops the last lines first, into one that names their knowledge bases', () => {
    const files = [{ heading: 'the ops team helix', body: rules('helix', 5000), repo: 'kb-team' }];
    const others = Array.from({ length: 6 }, (_, i) => ({ repo: `kb-team-t${i}`, line: `kb-team-t${i} follows what your thread shows: ${'a technology, '.repeat(8)}and more.` }));
    const text = staffSection({ files, others });
    assert.ok(text.length <= STAFF_CHARS);
    assert.ok(text.includes(rules('helix', 5000)));
    const kept = text.match(/^- kb-team-t\d/gm).map((l) => l.slice(2));
    assert.deepEqual(kept, others.slice(0, kept.length).map((o) => o.repo));
    assert.ok(kept.length < others.length);
    assert.match(text, new RegExp(`- Also on your thread: ${others.slice(kept.length).map((o) => o.repo).join('(, | and )')}\\.$`));
  });

  it('cuts a text at a paragraph\'s end, else a line\'s or a word\'s, and shares a budget evenly', () => {
    assert.equal(cutText('one two\n\nthree four five', 14), 'one two');
    assert.equal(cutText('one two three four five', 12), 'one two');
    assert.equal(cutText('short', 10), 'short');
    assert.deepEqual(fairShares([100, 5000], 3000), [100, 2900]);
    assert.deepEqual(fairShares([5000, 5000], 3000), [1500, 1500]);
    assert.deepEqual(fairShares([10, 20], 100), [10, 20]);
    assert.deepEqual(fairShares([10, 20], -5), [0, 0]);
  });
});

describe('the bash tool\'s description', () => {
  it('names what every agent\'s image has instead of python, node and npm', () => {
    assert.match(NO_RUNTIMES, /no python, node or npm/);
    for (const tool of NO_RUNTIMES_TOOLS) {
      assert.match(NO_RUNTIMES, new RegExp(`\\b${tool}\\b`));
    }
    for (const image of IMAGES.filter((i) => !i.internal)) {
      const has = toolNames(image.tools);
      assert.deepEqual(NO_RUNTIMES_TOOLS.filter((t) => !has.includes(t)), [], image.name);
      assert.deepEqual(has.filter((t) => ['python', 'python3', 'node', 'npm'].includes(t)), [], image.name);
    }
  });
});
