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

// A long concept read with git_read and written back with kb_write: in pages for the model, whole
// for a codemode script, and a change that would drop much of it refused unless it says so
// (src/agent/pages.js, src/agent/shrink.js, src/agent/kbwrite.js). Made-up customers, people and
// texts only.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { CodemodeSandbox } from '@earendil-works/pi-codemode';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { createRegistry, Harness, MemoryStorage } from '@earendil-works/pi-durable';
import { codemodeExtension } from '../src/agent/mcp.js';
import { opspileExtension } from '../src/agent/tools.js';
import {
  linesOf, MODEL_PAGE, pageOf, pageText, SCRIPT_PAGE,
} from '../src/agent/pages.js';
import { droppedEnd, MIN_LOSS, shrinkProblem } from '../src/agent/shrink.js';
import { d1 } from './d1.js';
import { gitServer, hasGit } from './git-server.js';

const THREAD = 'slack:E1:C1:1792584000.000100';
const PATH = 'sites/storefront.md';
const bytes = (s) => new TextEncoder().encode(s).length;

/**
 * A long concept, as one that many threads added to looks: most of it frontmatter sources and
 * footnotes, `n` of each, the footnotes last.
 */
function longConcept(n = 215) {
  const sources = [];
  const notes = [];
  for (let i = 1; i <= n; i += 1) {
    sources.push(
      `  - id: t${i}`,
      `    resource: https://chat.example/archives/C1/p${1792584000 + i}`,
      `    title: Made-up exchange ${i} about the storefront cache`,
      '    author: human:Ada Example',
    );
    notes.push(`[^t${i}]: Ada told Bo in made-up exchange ${i} that the storefront of acme.example keeps fragment ${i} for ${i} minutes.`);
  }
  return `---\ntype: Site\ntitle: Storefront\ndescription: The made-up storefront of acme.example.\nsources:\n${sources.join('\n')}\nstatus: stable\n---\n\n# Storefront\n\nThe storefront caches fragments.[^t1]\n\n## Notes\n\n${notes.join('\n')}\n`;
}

const LONG = longConcept();
const LAST = '[^t215]: Ada told Bo in made-up exchange 215 that the storefront of acme.example keeps fragment 215 for 215 minutes.';

describe('git_read pages', () => {
  it('give a short file whole, in one page', () => {
    const text = '---\ntype: Site\ntitle: www\n---\n\nShort.\n';
    const p = pageOf(text, MODEL_PAGE);
    assert.deepEqual(p, {
      text, from: 1, to: 6, lines: 6, whole: true, next: null,
    });
    assert.deepEqual(linesOf('a\nb'), ['a\n', 'b']);
    assert.deepEqual(pageOf('', MODEL_PAGE), {
      text: '', from: 1, to: 0, lines: 0, whole: true, next: null,
    });
    assert.deepEqual(pageOf(text, { ...MODEL_PAGE, offset: 7 }), { error: 'has 6 lines: offset 7 is past its end' });
  });

  it('cut a long concept into pages of whole lines, about the same size, that join to it', () => {
    // Longer than pi lets a tool give the model (50 KB), not longer than a concept may be.
    assert.ok(bytes(LONG) > 50 * 1024 && LONG.length < 64 * 1024, `${bytes(LONG)} bytes`);
    const pages = [];
    for (let offset = 1; offset;) {
      const p = pageOf(LONG, { ...MODEL_PAGE, offset });
      pages.push(p);
      offset = p.next;
    }
    assert.equal(pages.length, 2);
    assert.equal(pages.map((p) => p.text).join(''), LONG);
    for (const p of pages) {
      assert.ok(bytes(p.text) <= MODEL_PAGE.maxBytes && p.text.endsWith('\n'));
      // Neither page is small: one left unread is far more than kb_write lets go unsaid.
      assert.ok(bytes(p.text) > bytes(LONG) / 2 - 200, `${bytes(p.text)} bytes`);
      assert.equal(p.whole, false);
    }
    const lines = linesOf(LONG).length;
    assert.deepEqual(pages.map((p) => [p.from, p.to, p.lines]), [
      [1, pages[0].to, lines], [pages[0].to + 1, lines, lines],
    ]);
    // A script's page is all of it.
    assert.deepEqual(pageOf(LONG, SCRIPT_PAGE), {
      text: LONG, from: 1, to: lines, lines, whole: true, next: null,
    });
    // As many lines as asked for, and where to go on.
    assert.deepEqual(pageOf('a\nb\nc\n', { ...MODEL_PAGE, offset: 2, limit: 1 }), {
      text: 'b\n', from: 2, to: 2, lines: 3, whole: false, next: 3,
    });
  });

  it('cut one line longer than a page, and say so', () => {
    const p = pageOf(`${'é'.repeat(30000)}\nnext\n`, { maxBytes: 1000, maxLines: 10 });
    assert.equal(p.text, 'é'.repeat(500));
    assert.deepEqual([p.to, p.next, p.whole, p.cut, p.long], [1, 2, false, true, 60001]);
    // The model is told where the rest of it is.
    assert.ok(pageText({ path: 'a.min.js', hash: 'h', model: p }).endsWith('\n[Line 1 is 58.6 KB, longer than a page: only its first 1.0 KB is shown. Pages go on at the next line; a codemode script gets the whole line (git_read\'s `text`). Read the rest with git_read, offset 2 and hash h, before you change the file: written back from a part, it loses the rest.]'));
  });
});

describe('what kb_write lets a change drop unsaid', () => {
  // What pi gave a script of it: its first 50 KB, whole lines.
  const cut = LONG.slice(0, LONG.lastIndexOf('\n', 50 * 1024) + 1);

  it('is not the end of the file', () => {
    const edited = cut.replace('caches fragments.', 'caches fragments for an hour.');
    const end = droppedEnd(LONG, edited);
    // Every line after the cut: the footnotes from there on.
    assert.equal(end.bytes, bytes(LONG) - bytes(cut));
    assert.equal(end.first, linesOf(LONG)[linesOf(cut).length].replace('\n', ''));
    assert.match(shrinkProblem(PATH, LONG, edited), /^sites\/storefront\.md: this would drop the end of the file, \d+ lines \(\d+\.\d KB\) from "[^"]+" on \(after "[^"]+"\)\. Read all of it \(git_read gives a long file in pages: read on with offset and hash to its end\)[^\n]*`shorten: true`[^\n]*Nothing was written\.$/);
    // Even with a new footnote after it.
    assert.ok(shrinkProblem(PATH, LONG, `${edited}[^t161]: Bo added one.\n`));
  });

  it('is not most of the file, its end kept or not', () => {
    const lines = linesOf(LONG);
    const head = lines.slice(0, 10).join('');
    const kept = `${head}${lines.slice(-3).join('')}`;
    assert.match(shrinkProblem(PATH, LONG, kept), /would leave \d+\.\d KB of its \d+\.\d KB, 9\d% of it gone/);
    // A whole new text, much shorter.
    assert.match(shrinkProblem(PATH, LONG, '---\ntype: Site\ntitle: Storefront\n---\n\nCaches.\n'), /drop the end of the file/);
  });

  it('is anything else: an edit, a footnote added, its end rewritten, a section moved', () => {
    const footnote = `${LONG}[^t161]: Bo added one.\n`;
    assert.equal(shrinkProblem(PATH, LONG, footnote), null);
    assert.equal(shrinkProblem(PATH, LONG, LONG.replace('caches fragments.', 'caches fragments for an hour.')), null);
    // The last footnotes said again in other words.
    const lines = linesOf(LONG);
    const reworded = lines.slice(0, -20).join('')
      + lines.slice(-20).map((l) => l.replace('Ada told Bo', 'Bo heard from Ada')).join('');
    assert.equal(shrinkProblem(PATH, LONG, reworded), null);
    const moved = lines.slice(0, 5).join('') + lines.slice(-30).join('') + lines.slice(5, -30).join('');
    assert.equal(shrinkProblem(PATH, LONG, moved), null);
    // A small concept is changed as its writer likes.
    const small = '---\ntype: Site\ntitle: www\n---\n\nGoes live in March.\n\n## Status\n\nWaiting on Bo.\n';
    assert.equal(shrinkProblem(PATH, small, '---\ntype: Site\ntitle: www\n---\n\nLive.\n'), null);
    assert.ok(bytes(small) < MIN_LOSS);
  });
});

/**
 * A thread agent of the team helix and the customer acme, with its tools and code mode, over a
 * git server: `run(...responses)` plays the model's turns out and returns what each tool told it.
 */
async function agentOn(srv) {
  const DB = d1({ teams: [{ slug: 'helix', name: 'Helix' }] });
  const env = { DB, ARTIFACTS: srv.artifacts, AGENT_MODEL: 'faux-model' };
  const target = {
    key: THREAD, team: 'helix', org: 'acme', source: 'slack', channelId: 'C1', threads: [THREAD],
  };
  const faux = fauxProvider({ provider: 'faux', models: [{ id: 'faux-model' }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const registry = createRegistry();
  const sandbox = new CodemodeSandbox();
  registry.install(opspileExtension({
    env, hasThread: true, target: async () => target, verdicts: async () => new Map(),
  }));
  registry.install(codemodeExtension(sandbox));
  const ctx = BACKGROUND_CONTEXT;
  const harness = await Harness.open(new MemoryStorage(), { models, registry }, ctx);
  const root = await harness.root(ctx, { agent: { model: { provider: 'faux', modelId: 'faux-model' } } });
  return {
    async run(...responses) {
      const told = [];
      const seen = (next) => (context) => {
        // A write changes the knowledge section: a system message may follow the result.
        const last = context.messages.findLast((m) => m.role === 'toolResult' || m.role === 'user');
        if (last.role === 'toolResult') {
          told.push(last.content.map((c) => c.text).join(''));
        }
        return typeof next === 'function' ? next(told) : next;
      };
      faux.setResponses([...responses, fauxAssistantMessage('done')].map(seen));
      const sub = await root.submit({ type: 'input', content: 'New message in the thread' }, ctx);
      assert.equal((await sub.wait(ctx)).status, 'done');
      return told;
    },
    async close() {
      await harness.close(ctx);
      await sandbox.close();
    },
  };
}

const call = (name, args) => fauxAssistantMessage(fauxToolCall(name, args), { stopReason: 'toolUse' });

describe('a long concept read and written back', { skip: !hasGit() && 'git is not installed' }, () => {
  it('is whole for a codemode script, which changes it and writes it back', async () => {
    const srv = await gitServer();
    srv.create('kb-org-acme');
    srv.commitElsewhere('kb-org-acme', PATH, LONG);
    const agent = await agentOn(srv);
    try {
      // git_read, a string edit, kb_write with its base: as agents write a concept from a script.
      const code = `const r = await tools.git_read({ repo: 'kb-org', path: '${PATH}' });
        // Without an output schema, what the script got was the model's text: path, hash, text.
        const read = typeof r === 'string'
          ? { hash: /^hash: (\\w+)/m.exec(r)[1], text: r.slice(r.indexOf('\\n\\n') + 2) } : r;
        const content = read.text.replace('caches fragments.', 'caches fragments for an hour.');
        let wrote;
        try {
          wrote = await tools.kb_write({ kb: 'org', message: 'Cache time', changes: [{ path: '${PATH}', content, base: read.hash }] });
        } catch (e) {
          wrote = 'refused: ' + e.message;
        }
        text(JSON.stringify({ whole: read.whole, lines: read.lines, length: read.text.length, wrote }));`;
      const [told] = await agent.run(call('codemode', { code }));
      const got = JSON.parse(told.slice(told.indexOf('{'), told.lastIndexOf('}') + 1));
      assert.deepEqual([got.whole, got.length], [true, LONG.length]);
      assert.equal(got.lines, linesOf(LONG).length);
      assert.match(got.wrote, /^committed [0-9a-f]{12} to kb-org: sites\/storefront\.md/);
      assert.doesNotMatch(told, /truncated/i);
      const stored = srv.show('kb-org-acme', PATH);
      assert.ok(stored.includes('caches fragments for an hour.'));
      assert.ok(stored.endsWith(`${LAST}\n`), 'every footnote is still there');
      assert.equal((stored.match(/^\[\^t\d+\]: /gm) || []).length, 215);
    } finally {
      await agent.close();
      await srv.close();
    }
  });

  it('is refused when a script writes back only a part of it, unless the change says so', async () => {
    const srv = await gitServer();
    srv.create('kb-org-acme');
    srv.commitElsewhere('kb-org-acme', PATH, LONG);
    const agent = await agentOn(srv);
    try {
      // What a script that got a cut text wrote back: up to a footnote, with the edit.
      const write = (shorten) => `const r = await tools.git_read({ repo: 'kb-org', path: '${PATH}' });
        const read = typeof r === 'string'
          ? { hash: /^hash: (\\w+)/m.exec(r)[1], text: r.slice(r.indexOf('\\n\\n') + 2) } : r;
        const part = read.text.slice(0, read.text.indexOf('[^t100]: '));
        const change = { path: '${PATH}', content: part.replace('caches fragments.', 'caches less.'), base: read.hash };
        try {
          text(await tools.kb_write({ kb: 'org', message: 'Cut', changes: [${shorten ? '{ ...change, shorten: true }' : 'change'}] }));
        } catch (e) {
          text('refused: ' + e.message);
        }`;
      const [refused] = await agent.run(call('codemode', { code: write(false) }));
      assert.match(refused, /refused: sites\/storefront\.md: this would drop the end of the file, \d+ lines \(\d+\.\d KB\) from "\[\^t\d+\]: [^"]*" on/);
      assert.match(refused, /give `shorten: true` with this change\. Nothing was written\./);
      assert.equal(srv.show('kb-org-acme', PATH), LONG);
      // Meant: written.
      const [written] = await agent.run(call('codemode', { code: write(true) }));
      assert.match(written, /committed [0-9a-f]{12} to kb-org: sites\/storefront\.md/);
      assert.ok(srv.show('kb-org-acme', PATH).includes('caches less.'));
      assert.ok(!srv.show('kb-org-acme', PATH).includes(LAST));
      // A delete says what it means already (a dream's merge deletes what it merged).
      const del = `const r = await tools.git_read({ repo: 'kb-org', path: '${PATH}' });
        text(await tools.kb_write({ kb: 'org', message: 'Merged', changes: [{ path: '${PATH}', delete: true, base: r.hash }] }));`;
      const [deleted] = await agent.run(call('codemode', { code: del }));
      assert.match(deleted, /committed [0-9a-f]{12} to kb-org: sites\/storefront\.md/);
      assert.ok(!srv.files('kb-org-acme').includes(PATH));
    } finally {
      await agent.close();
      await srv.close();
    }
  });

  it('comes to the model in pages that say how to read on, of one version', async () => {
    const srv = await gitServer();
    srv.create('kb-org-acme');
    srv.commitElsewhere('kb-org-acme', PATH, LONG);
    const agent = await agentOn(srv);
    try {
      const rest = /offset (\d+) and hash ([0-9a-f]{40})/;
      const next = (told) => {
        if (!rest.exec(told.at(-1))) {
          return fauxAssistantMessage('It says nothing of the rest.');
        }
        const [, offset, hash] = rest.exec(told.at(-1));
        return call('git_read', {
          repo: 'kb-org', path: PATH, offset: Number(offset), hash,
        });
      };
      const told = await agent.run(call('git_read', { repo: 'kb-org', path: PATH }), next);
      assert.equal(told.length, 2);
      const [first, second] = told;
      const hash = rest.exec(first)[2];
      const lines = linesOf(LONG).length;
      assert.match(first, new RegExp(`^path: sites/storefront\\.md\\nhash: ${hash}\\nlines: 1-(\\d+) of ${lines}\\n\\n---\\ntype: Site\\n`));
      assert.match(first, /\n\[Lines 1-\d+ of \d+\. Read the rest with git_read, offset \d+ and hash [0-9a-f]{40}, before you change the file: written back from a part, it loses the rest\.\]$/);
      assert.ok(second.endsWith(`${LAST}\n[Lines ${rest.exec(first)[1]}-${lines} of ${lines}, the end of the file.]`));
      // Nothing cut by pi, and the pages join to the file.
      assert.doesNotMatch(told.join(''), /truncated/i);
      const body = (t) => t.slice(t.indexOf('\n\n') + 2, t.lastIndexOf('\n[') + 1);
      assert.equal(body(first) + body(second), LONG);
    } finally {
      await agent.close();
      await srv.close();
    }
  });

  it('reads on in the version it began with, and writes over a newer one only by reading again', async () => {
    const srv = await gitServer();
    srv.create('kb-org-acme');
    srv.commitElsewhere('kb-org-acme', PATH, LONG);
    const agent = await agentOn(srv);
    const NEWER = LONG.replace('status: stable', 'status: stable\nstale_after: 2027-01-01T00:00:00Z');
    try {
      const pages = [];
      const body = (t) => t.slice(t.indexOf('\n\n') + 2, t.lastIndexOf('\n[') + 1);
      const told = await agent.run(
        call('git_read', { repo: 'kb-org', path: PATH }),
        (seen) => {
          pages.push(seen.at(-1));
          // A colleague changes the first page's part after it was read.
          srv.commitElsewhere('kb-org-acme', PATH, NEWER);
          const [, offset, hash] = /offset (\d+) and hash ([0-9a-f]{40})/.exec(seen.at(-1)) || [];
          if (!offset) {
            return fauxAssistantMessage('It says nothing of the rest.');
          }
          return call('git_read', {
            repo: 'kb-org', path: PATH, offset: Number(offset), hash,
          });
        },
        (seen) => {
          pages.push(seen.at(-1));
          const [, hash] = /^hash: (\w+)/m.exec(pages[0]);
          const content = (body(pages[0]) + body(pages[1])).replace('caches fragments.', 'caches fragments for an hour.');
          return call('kb_write', {
            kb: 'org', message: 'Cache time', changes: [{ path: PATH, content, base: hash }],
          });
        },
      );
      // Both pages are of the version read first: together, the file as it was.
      assert.equal(body(pages[0]) + body(pages[1]), LONG);
      assert.match(told.at(-1), /^sites\/storefront\.md changed since you read it \(now [0-9a-f]{12}\); read it again and redo your change$/);
      assert.equal(srv.show('kb-org-acme', PATH), NEWER);
    } finally {
      await agent.close();
      await srv.close();
    }
  });
});
