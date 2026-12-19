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

// No tool result cut at pi's 50 KB (src/agent/fit.js): through pi itself (a faux model and code
// mode), each tool whose answer can be longer, with a made-up long one, gives a codemode script
// all of it, to its end, and the model a text that fits, with a note on the rest. Made-up
// customers, people, repositories and texts only.

import assert from 'node:assert/strict';
import {
  afterEach, beforeEach, describe, it,
} from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { CodemodeSandbox } from '@earendil-works/pi-codemode';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import {
  createRegistry, defineExtension, defineTool, Harness, MemoryStorage,
} from '@earendil-works/pi-durable';
import { Type } from 'typebox';
import {
  fitLines, fitResult, fitTools, MODEL_TEXT, partOf, PI_BOUND, SCRIPT_TEXT, TEXT_RESULT,
} from '../src/agent/fit.js';
import { codemodeExtension, mcpExtensions } from '../src/agent/mcp.js';
import {
  agentToolsExtension, kbChatExtension, opspileExtension,
} from '../src/agent/tools.js';
import { AGENT_TOOLS } from '../src/agent/agenttools.js';
import { topicReviewExtension } from '../src/agent/topicreview.js';
import { shortPromptExtension } from '../src/agent/shortprompt.js';
import { computerEnv, KERNEL_OUTPUT_DIR } from '../src/agent/computer.js';
import { MAX_QUERY_BYTES } from '../src/agent/memorydb.js';
import { saveDraft } from '../src/drafts.js';
import { hasMemory, MEMORY } from '../src/experiments.js';
import { processKey } from '../src/normalizer.js';
import { d1 } from './d1.js';
import { fakeBucket, fakeRepo, quiet } from './fakes.js';

const THREAD = 'slack:E1:C1:1792584000.000100';
const LIMIT = 50 * 1024;
const bytes = (s) => Buffer.byteLength(s);
const call = (name, args) => fauxAssistantMessage(fauxToolCall(name, args), { stopReason: 'toolUse' });
// pi's own word for a result it cut, and its note on a script's call that it cut.
const PI_CUT = /Output truncated/;

/**
 * pi with `extensions`, code mode and `env` (its environment, for bash), for `fn(run)`:
 * `run(...responses)` plays the model's turns out and resolves to what each tool result told it.
 */
async function withPi(extensions, fn, { env } = {}) {
  const faux = fauxProvider({ provider: 'faux', models: [{ id: 'faux-model' }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const registry = createRegistry();
  const sandbox = new CodemodeSandbox();
  extensions.forEach((x) => registry.install(x));
  registry.install(codemodeExtension(sandbox));
  const ctx = BACKGROUND_CONTEXT;
  const options = { models, registry, ...(env ? { env } : {}) };
  const harness = await Harness.open(new MemoryStorage(), options, ctx);
  const root = await harness.root(ctx, { agent: { model: { provider: 'faux', modelId: 'faux-model' } } });
  const run = async (...responses) => {
    const told = [];
    const seen = (next) => (context) => {
      const last = context.messages.findLast((m) => m.role === 'toolResult' || m.role === 'user');
      if (last.role === 'toolResult') {
        told.push(last.content.map((c) => c.text || '').join(''));
      }
      return typeof next === 'function' ? next(told) : next;
    };
    faux.setResponses([...responses, fauxAssistantMessage('done')].map(seen));
    const sub = await root.submit({ type: 'input', content: 'New message in the thread' }, ctx);
    assert.equal((await sub.wait(ctx)).status, 'done');
    return told;
  };
  try {
    return await fn(run);
  } finally {
    await harness.close(ctx);
    await sandbox.close();
  }
}

/** What the model reads of `name(args)`. */
const asModel = async (run, name, args) => (await run(call(name, args)))[0];

/**
 * What a codemode script gets of `name(args)`, as `report` (an expression of its value `v`) says
 * it: `{ got, told }`, `told` all the script's result said.
 */
async function asScript(run, name, args, report) {
  const code = `const v = await tools.${name}(${JSON.stringify(args)});\ntext('<<' + JSON.stringify(${report}) + '>>');`;
  const [told] = await run(call('codemode', { code }));
  const json = told.slice(told.indexOf('<<') + 2, told.lastIndexOf('>>'));
  return { got: JSON.parse(json), told };
}

/** What a script reports of a text value: its length, its end, and whether it holds `last`. */
const textReport = (last) => `{ type: typeof v, length: v.length, end: v.slice(-160), has: v.includes(${JSON.stringify(last)}) }`;

/** The model's text fits pi's bound, pi cut nothing, and it ends with `note`. */
function fitsWithNote(told, note) {
  assert.ok(bytes(told) <= LIMIT, `${bytes(told)} bytes`);
  assert.doesNotMatch(told, PI_CUT);
  assert.match(told.slice(told.lastIndexOf('\n[')), note);
}

describe('fitting a tool\'s text', () => {
  it('keeps its first whole lines, and cuts one too long for all of it on a character', () => {
    const text = 'a\nbb\nccc\n';
    assert.deepEqual(fitLines(text, { maxBytes: 5 }), {
      text: 'a\nbb\n', shown: 2, lines: 3, bytes: 5, total: 9,
    });
    assert.equal(fitLines(text, { maxBytes: 100, maxLines: 1 }).text, 'a\n');
    const long = fitLines(`${'é'.repeat(10)}\nx\n`, { maxBytes: 5 });
    assert.deepEqual([long.text, long.shown, long.long], ['éé', 0, 21]);
  });

  it('leaves a short result, an error and a result with its own value as they are, but for the script\'s value', () => {
    assert.deepEqual(fitResult({ output: [{ type: 'text', text: 'short' }] }), {
      output: [{ type: 'text', text: 'short' }], structuredOutput: 'short',
    });
    const error = { output: [{ type: 'text', text: 'x'.repeat(LIMIT * 2) }], isError: true };
    assert.equal(fitResult(error), error);
    const own = { output: [{ type: 'text', text: 'x' }], structuredOutput: { a: 1 } };
    assert.equal(fitResult(own), own);
    // A picture stays, after its text as before.
    const image = { type: 'image', data: 'AQID', mimeType: 'image/png' };
    const long = fitResult({ output: [{ type: 'text', text: 'y\n'.repeat(30000) }, image] });
    assert.equal(long.output.length, 2);
    assert.equal(long.output[1], image);
    assert.ok(bytes(long.output[0].text) <= LIMIT);
    assert.equal(long.structuredOutput, 'y\n'.repeat(30000));
  });

  it('gives a script no more than SCRIPT_TEXT, and says so', () => {
    const line = `${'z'.repeat(99)}\n`;
    const huge = line.repeat(Math.ceil((SCRIPT_TEXT.maxBytes * 2) / line.length));
    const res = fitResult({ output: [{ type: 'text', text: huge }] }, { more: 'Ask for less.' });
    assert.ok(bytes(res.structuredOutput) <= SCRIPT_TEXT.maxBytes + 400);
    assert.match(res.structuredOutput, /\n\[Cut here: \d+ lines more \([\d.]+ KB of [\d.]+ KB\) are not shown\. Ask for less\. A script gets 512\.0 KB of a tool's text at most\.\]$/);
    assert.match(res.output[0].text, /A codemode script gets its first 512\.0 KB, as this tool's value\.\]$/);
  });

  it('pages a long text by characters and bytes, at a line where it can', () => {
    const text = `${'é'.repeat(30)}\n${'é'.repeat(30)}\n`;
    // 62 characters, 122 bytes: a part of at most 100 ends at the first line.
    assert.deepEqual(partOf(text, 0, { maxChars: 1000, maxBytes: 100 }), { text: `${'é'.repeat(30)}\n`, from: 0, next: 31 });
    assert.deepEqual(partOf(text, 31, { maxChars: 1000, maxBytes: 100 }), { text: `${'é'.repeat(30)}\n`, from: 31, next: null });
    // No line to end at: as many characters as fit.
    assert.deepEqual(partOf('é'.repeat(80), 0, { maxChars: 1000, maxBytes: 100 }), { text: 'é'.repeat(50), from: 0, next: 50 });
    assert.deepEqual(partOf('abc', 5, { maxChars: 2 }), { text: '', from: 3, next: null });
    assert.deepEqual(partOf('abcdef', 0, { maxChars: 4 }), { text: 'abcd', from: 0, next: 4 });
  });
});

describe('a tool\'s text longer than pi\'s bound', () => {
  const LINES = Array.from({ length: 1500 }, (_, i) => `line ${i + 1}: ${'made-up text '.repeat(5)}`);
  const WHOLE = LINES.join('\n');
  const listing = (name) => defineTool({
    name,
    description: 'A long made-up listing',
    parameters: Type.Object({ fail: Type.Optional(Type.Boolean()) }),
    async execute(args) {
      return args && args.fail ? { output: [{ type: 'text', text: 'it failed' }], isError: true }
        : { output: [{ type: 'text', text: WHOLE }] };
    },
  });
  const ext = () => defineExtension({
    name: 'fit-test',
    tools: fitTools([listing('long_list'), listing('other_list')], { long_list: { more: 'Ask for fewer.' } }),
  });

  it('comes to the model below it, at a line, with a note on the rest', async () => {
    assert.ok(bytes(WHOLE) > LIMIT, `${bytes(WHOLE)} bytes`);
    await withPi([ext()], async (run) => {
      const told = await asModel(run, 'long_list', {});
      fitsWithNote(told, /^\n\[Cut here: \d+ lines more \([\d.]+ KB of [\d.]+ KB\) are not shown\. Ask for fewer\. A codemode script gets all of it, as this tool's value\.\]$/);
      assert.ok(told.startsWith(`${LINES[0]}\n${LINES[1]}\n`));
      const shown = told.split('\n').length - 1;
      assert.match(told, new RegExp(`\\[Cut here: ${1500 - shown} lines more`));
      assert.ok(bytes(told) <= MODEL_TEXT.maxBytes + 300);
      // A tool with no way of its own to get the rest: a script.
      const other = await asModel(run, 'other_list', {});
      fitsWithNote(other, /^\n\[Cut here: \d+ lines more \([\d.]+ KB of [\d.]+ KB\) are not shown\. A codemode script gets all of it, as this tool's value\.\]$/);
    });
  });

  it('is all of it for a codemode script, and an error is still an error', async () => {
    await withPi([ext()], async (run) => {
      const { got, told } = await asScript(run, 'long_list', {}, textReport(LINES.at(-1)));
      assert.deepEqual([got.type, got.length, got.has], ['string', WHOLE.length, true]);
      assert.doesNotMatch(told, PI_CUT);
      const code = 'try { await tools.long_list({ fail: true }); text("no error"); } catch (e) { text("error: " + e.message); }';
      const [failed] = await run(call('codemode', { code }));
      assert.match(failed, /error: it failed/);
    });
  });

  it('is never given by a tool an agent can have that declares no value: every one has a schema', async () => {
    const env = {
      DB: d1({ teams: [{ slug: 'helix', name: 'Helix' }] }),
      FEEDBACK_REPO: 'made-up/feedback',
      FEEDBACK_GITHUB_TOKEN: 'ghp_made-up',
      MEMORY_CLICKHOUSE_URL: 'https://memory.example',
      MEMORY_CLICKHOUSE_PASSWORD: 'made-up',
      MEMORY_CLICKHOUSE_TEAM_KEY: 'made-up',
    };
    const target = async () => ({
      key: THREAD, team: 'helix', org: 'acme', threads: [THREAD], source: 'slack', channelId: 'C1',
    });
    const thread = {
      env,
      name: THREAD,
      hasThread: true,
      target,
      verdicts: async () => new Map(),
      schedule: async () => ({}),
    };
    const kb = (name) => ({
      env, name, hasThread: false, target: async () => ({ key: null, team: 'helix', org: 'acme' }), chatOf: async () => ({ kb: 'org', write: true }),
    });
    const every = [...AGENT_TOOLS.map((t) => t.tool), 'memory'];
    const catalog = {
      servers: [{
        id: 1, scope: 'team', slug: 'helix', name: 'Docs', ns: 'docs', tools: [{ name: 'search', description: 'x', inputSchema: { type: 'object' } }],
      }],
    };
    const extensions = [
      opspileExtension(thread), agentToolsExtension(thread, every),
      opspileExtension(kb('kb::acme')), kbChatExtension(kb('kb::acme')), kbChatExtension(kb('kb:helix:')),
      agentToolsExtension(kb('kb:helix:'), every), topicReviewExtension(kb('kb:helix:')),
      shortPromptExtension({ short: true }), ...mcpExtensions(catalog, () => null),
    ];
    const tools = extensions.flatMap((x) => x.tools || []);
    const names = new Set(tools.map((t) => t.name));
    // The ones that can be longer than pi's bound, among them.
    for (const name of ['git_ls', 'git_grep', 'read_thread', 'read_file', 'raw_message', 'get_draft',
      'query_signals', 'query_memory', 'list_extraction_rules', 'web_search', 'bash', 'guide',
      'topic_threads', 'search_threads', 'customer_icon', 'product_icon', 'mcp__docs__search']) {
      assert.ok(names.has(name), name);
    }
    assert.ok(names.size > 60, `${names.size} tools`);
    assert.deepEqual(tools.filter((t) => !t.structuredOutputSchema).map((t) => t.name), []);
    // A text tool's value is a string, as the declaration always said.
    assert.equal(tools.find((t) => t.name === 'git_grep').structuredOutputSchema, TEXT_RESULT);
    assert.deepEqual(TEXT_RESULT, { type: 'string' });
    assert.deepEqual(PI_BOUND, { maxBytes: 50 * 1024, maxLines: 2000 });
  });
});

// ---- the tools whose answer can be longer -------------------------------------------------

/** A Java project with deep paths, as a customer's AEM repository is laid out. */
const DEEP = Object.fromEntries(Array.from({ length: 420 }, (_, i) => [
  `core/src/main/java/com/example/acme/storefront/components/content/teaser/impl/v${Math.floor(i / 20)}/MadeUpTeaserComponentModelImplementation${i}.java`,
  `class T${i} {}\n`,
]));
/** A knowledge base's notes in Japanese: three bytes a character. */
const NOTES = Object.fromEntries(Array.from({ length: 4 }, (_, f) => [
  `notes/cache-${f}.md`,
  Array.from({ length: 30 }, (_, i) => `キャッシュ ${f}-${i}: ${'削除はまだ終わっていません。'.repeat(20)}`).join('\n'),
]));
const REPOS = { 'kb-org-acme': { ...DEEP, ...NOTES } };

describe('git_ls and git_grep, of a repository with deep paths and lines in Japanese', () => {
  const agent = () => {
    const env = {
      DB: d1({ teams: [{ slug: 'helix', name: 'Helix' }] }),
      ARTIFACTS: { get: async (name) => fakeRepo(REPOS[name]) },
    };
    return opspileExtension({
      env,
      hasThread: true,
      target: async () => ({
        key: THREAD, team: 'helix', org: 'acme', threads: [THREAD], source: 'slack', channelId: 'C1',
      }),
      verdicts: async () => new Map(),
    });
  };

  it('list for the model what fits, and say how to list the rest', async () => {
    await withPi([agent()], async (run) => {
      const ls = await asModel(run, 'git_ls', { repo: 'kb-org', recursive: true });
      fitsWithNote(ls, /\[Cut here: \d+ lines more [^\]]*List a subdirectory, or without `recursive`\. A codemode script gets all of it, as this tool's value\.\]$/);
      assert.match(ls, /^dir {2}core\/\n/);
      const grep = await asModel(run, 'git_grep', { repo: 'kb-org', pattern: 'キャッシュ' });
      fitsWithNote(grep, /\[Cut here: \d+ lines more [^\]]*Narrow the `path` or the `pattern`\. A codemode script gets all of it, as this tool's value\.\]$/);
      assert.match(grep, /^notes\/cache-0\.md:1: キャッシュ 0-0: /);
    });
  });

  it('give a codemode script all of it, to its last entry and match', async () => {
    await withPi([agent()], async (run) => {
      const ls = await asScript(run, 'git_ls', { repo: 'kb-org', recursive: true }, '{ lines: v.split("\\n").length, end: v.slice(-120) }');
      // 400 entries and the note that there are more.
      assert.equal(ls.got.lines, 401);
      assert.match(ls.got.end, /\n\[… more entries not shown; list a subdirectory\]$/);
      const grep = await asScript(run, 'git_grep', { repo: 'kb-org', pattern: 'キャッシュ' }, textReport('notes/cache-2.md:20: キャッシュ 2-19'));
      assert.equal(grep.got.has, true);
      assert.match(grep.got.end, /\[… stopped early; narrow the path or pattern\]$/);
      assert.doesNotMatch(grep.told, PI_CUT);
    });
  });
});

// A Slack thread through the normalizer, as production has it (test/agent.test.js).
const USERS = {
  U1: {
    id: 'U1', real_name: 'Ada', profile: { email: 'ada@staff.example' }, team_id: 'T1',
  },
  U2: {
    id: 'U2', real_name: 'Cy', profile: { email: 'cy@customer.example' }, team_id: 'T9',
  },
};
const RULES = [
  {
    id: 1, target: 'org', priority: 100, source: null, field: 'name', pattern: '^aem-(.+)$', value: '$1',
  },
  {
    id: 2, target: 'team', priority: 100, source: null, field: 'name', pattern: '^aem-', value: 'helix',
  },
];
/** A long log in Japanese: 28,000 characters, 80 KB, in lines. */
const JA = Array.from({ length: 400 }, (_, i) => `${i + 1}行目：キャッシュの削除は${'まだ終わっていません。'.repeat(5)}`).join('\n');
const LOG = 'https://acme.slack.com/files/U2/F0LOG/purge-log.txt';
const clean = { run: async () => ({ answers: { injection: { noul: 0.02 } } }) };

function slackEnv(extra = {}) {
  return {
    NORMALIZE: { send: async () => {} },
    RAW: fakeBucket(),
    CHANNELS: fakeBucket(),
    DB: d1({ rules: RULES, teams: [{ slug: 'helix', name: 'Helix' }] }),
    SLACK_BOT_TOKEN: 'xoxb-made-up',
    STAFF_DOMAINS: 'staff.example',
    AGENTS: {},
    AGENT_CHANNELS: 'C1',
    AI: clean,
    ...extra,
  };
}

async function ingest(e, messages) {
  for (const [i, m] of messages.entries()) {
    const key = `slack/E1/C1/2026/10/21/${m.ts}-Ev${i}.json`;
    // eslint-disable-next-line no-await-in-loop
    await e.RAW.put(key, JSON.stringify({
      type: 'event_callback', enterprise_id: 'E1', team_id: 'T1', event_id: `Ev${i}`, event: { type: 'message', channel: 'C1', ...m },
    }));
    // eslint-disable-next-line no-await-in-loop
    await processKey(e, key);
  }
}

const MESSAGES = [
  { user: 'U2', ts: '1792584000.000100', text: `The purge log: <${LOG}|purge-log.txt>` },
  {
    user: 'U2', ts: '1792584060.000200', thread_ts: '1792584000.000100', text: JA,
  },
];

describe('a thread\'s long texts in Japanese', () => {
  const realFetch = globalThis.fetch;
  beforeEach(() => {
    globalThis.fetch = async (url, init = {}) => {
      const u = new URL(url);
      if (u.pathname === '/api/conversations.info') {
        return Response.json({ ok: true, channel: { id: 'C1', name: 'aem-acme', context_team_id: 'T1' } });
      }
      if (u.pathname === '/api/users.info') {
        const user = USERS[u.searchParams.get('user')];
        return Response.json(user ? { ok: true, user } : { ok: false, error: 'user_not_found' });
      }
      if (u.pathname === '/api/files.info') {
        return Response.json({
          ok: true,
          file: {
            id: 'F0LOG', name: 'purge-log.txt', mimetype: 'text/plain', size: bytes(JA), url_private_download: 'https://files.slack.com/files-pri/T1-F0LOG/download/purge-log.txt',
          },
        });
      }
      if (u.hostname === 'files.slack.com' && init.headers.authorization === 'Bearer xoxb-made-up') {
        return new Response(JA, { headers: { 'content-type': 'text/plain' } });
      }
      throw new Error(`unexpected ${url}`);
    };
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  const agent = async (extra) => {
    const env = slackEnv(extra);
    await quiet(() => ingest(env, MESSAGES));
    const target = {
      key: THREAD, team: 'helix', org: 'acme', threads: [THREAD], channelName: 'aem-acme', source: 'slack', tenant: 'E1', channelId: 'C1',
    };
    return {
      env,
      ext: opspileExtension({
        env, hasThread: true, target: async () => target, verdicts: async () => new Map(),
      }),
    };
  };

  /**
   * A script that reads `name` part by part, as each says to read on, and reports whether what it
   * read, between `open` and `close` in each, is `whole`.
   */
  const readAll = (name, args, open, close, whole = JA) => `let offset = 0; let all = ''; let parts = 0;
    for (;;) {
      const r = await tools.${name}({ ...${JSON.stringify(args)}, offset });
      parts += 1;
      all += r.slice(r.indexOf(${JSON.stringify(open)}) + ${open.length}, r.lastIndexOf(${JSON.stringify(close)}));
      const next = /offset=(\\d+)\\]$/.exec(r);
      if (!next || parts > 10) break;
      offset = Number(next[1]);
    }
    text('<<' + JSON.stringify({ parts, same: all === ${JSON.stringify(whole)}, length: all.length }) + '>>');`;
  const report = (told) => JSON.parse(told.slice(told.indexOf('<<') + 2, told.lastIndexOf('>>')));

  it('read_file gives the model parts that fit, each saying where the next starts', async () => {
    assert.ok(JA.length < 30000 && bytes(JA) > LIMIT, `${JA.length} characters, ${bytes(JA)} bytes`);
    const { ext } = await quiet(() => agent());
    await withPi([ext], async (run) => {
      const first = await asModel(run, 'read_file', { file: LOG });
      fitsWithNote(first, /^\n\[… \d+ more characters: offset=\d+\]$/);
      assert.match(first, /^File purge-log\.txt \(text\/plain, \d+ KB\), attached to message 1792584000\.000100:\n<file>\n1行目：/);
      // Whole lines: the part ends with one, its newline too.
      assert.match(first, /終わっていません。\n\n<\/file>\n\[… \d+ more/);
      // Read on as each says, to the file's end.
      let part = first;
      for (let n = 0; /offset=\d+\]$/.test(part) && n < 5; n += 1) {
        const [, offset] = /offset=(\d+)\]$/.exec(part);
        // eslint-disable-next-line no-await-in-loop
        part = await asModel(run, 'read_file', { file: LOG, offset: Number(offset) });
        assert.ok(bytes(part) <= LIMIT);
      }
      assert.ok(part.endsWith(`${JA.split('\n').at(-1)}\n</file>`));
    });
  });

  it('read_file and raw_message give a codemode script every part, to the end', async () => {
    const { ext } = await quiet(() => agent());
    await withPi([ext], async (run) => {
      const [file] = await run(call('codemode', { code: readAll('read_file', { file: LOG }, '<file>\n', '\n</file>') }));
      assert.deepEqual(report(file), { parts: 3, same: true, length: JA.length });
      assert.doesNotMatch(file, PI_CUT);
      const [raw] = await run(call('codemode', { code: readAll('raw_message', { message: '1792584060.000200' }, '<raw>\n', '\n</raw>', `text:\n${JA}`) }));
      assert.equal(report(raw).same, true);
      assert.doesNotMatch(raw, PI_CUT);
    });
  });

  it('raw_message gives the model parts that fit', async () => {
    const { ext } = await quiet(() => agent());
    await withPi([ext], async (run) => {
      const first = await asModel(run, 'raw_message', { message: '1792584060.000200' });
      fitsWithNote(first, /^\n\[… \d+ more characters: offset=\d+\]$/);
      assert.match(first, /^Message 1792584060\.000200 as Slack sent it:\n<raw>\ntext:\n1行目：/);
    });
  });

  it('get_draft keeps a long draft\'s text whole for the model, its quotes cut, and all of it for a script', async () => {
    const { env, ext } = await quiet(() => agent());
    const body = `${'お待たせしております。'.repeat(700)}以上`;
    const quote = (i) => `${i}: ${'このページによれば、削除には最大五分かかります。'.repeat(41)}`;
    const sources = Array.from({ length: 10 }, (_, i) => ({ url: `https://docs.example.org/purge-${i}`, title: `Purging ${i}`, quote: quote(i) }));
    const me = { id: Number(env.DB.sqlite.prepare("INSERT INTO people (email, name, staff) VALUES ('bo@staff.example', 'Bo', 1) RETURNING id").get().id) };
    const saved = await saveDraft(env, me, {
      thread: THREAD, text: body, mentions: [], sources,
    }, () => true);
    assert.equal(saved.status, 200, await saved.clone().text());
    await withPi([ext], async (run) => {
      const told = await asModel(run, 'get_draft', {});
      fitsWithNote(told, /^\n\[Cut to fit: each source's quote shows its first 300 characters here; the draft's text is whole\. A codemode script gets all of them whole \(get_draft's value\)\. The sources you give update_draft replace these, quotes and all\.\]$/);
      assert.ok(told.includes(`\n\n${body}\n[Cut to fit`), 'the draft\'s text, whole');
      const { got } = await asScript(run, 'get_draft', {}, `{ quotes: ${JSON.stringify(sources.map((s) => s.quote))}.every((q) => v.includes(q)), ends: v.endsWith(${JSON.stringify(body)}) }`);
      assert.deepEqual(got, { quotes: true, ends: true });
    });
    // Addresses and titles as long as a source may have too, in Japanese: the last sources go.
    const [{ updated_at: base }] = env.DB.rows('SELECT updated_at FROM drafts');
    const long = sources.map((x, i) => ({
      ...x, url: `https://docs.example.org/${i}/${'削除'.repeat(105)}`, title: `${i}: ${'キャッシュの削除'.repeat(24)}`,
    }));
    const again = await saveDraft(env, me, {
      thread: THREAD, text: body, mentions: [], sources: long, base,
    }, () => true);
    assert.equal(again.status, 200, await again.clone().text());
    await withPi([ext], async (run) => {
      const told = await asModel(run, 'get_draft', {});
      fitsWithNote(told, /^\n\[Cut to fit: only the first \d of the 10 sources are shown here, without their quotes; the draft's text is whole\. A codemode script gets all of them whole/);
      assert.ok(told.includes(`\n\n${body}\n[Cut to fit`), 'the draft\'s text, whole');
    });
  });
});

describe('list_extraction_rules, of a team with a catalog of its own', () => {
  const agent = () => {
    const env = { DB: d1({ teams: [{ slug: 'helix', name: 'Helix' }] }) };
    const add = env.DB.sqlite.prepare(`INSERT INTO tech_stack (team, tech, name, description, aliases, layer, path, kind, vendor, changed_by, changed_at)
      VALUES ('helix', ?, ?, ?, ?, 'delivery', ?, 'Feature', 'Made-up Vendor', 'catalog', '2026-10-21T10:00:00Z')`);
    for (let i = 0; i < 120; i += 1) {
      add.run(`made-up/product-${i}`, `Made-up product ${i}`, `the made-up product ${i} of the made-up vendor, as a CDN in front of the site`, `Product ${i}, MP${i}, made-up-${i}`, `products/made-up/product-${i}.md`);
    }
    return agentToolsExtension({
      env, hasThread: true, target: async () => ({ key: THREAD, team: 'helix', org: 'acme' }),
    }, ['extraction_rules']);
  };

  it('come to the model a rule or technology a line, the team\'s first, and to a script as JSON, whole', async () => {
    await withPi([agent()], async (run) => {
      const told = await asModel(run, 'list_extraction_rules', {});
      fitsWithNote(told, /^\n\[Cut here: \d+ lines more \([\d.]+ KB of [\d.]+ KB\) are not shown\. A codemode script gets all of it as JSON \(list_extraction_rules' value\)\.\]$/);
      assert.match(told, /^\{"team":"helix","global":false,"scripts":false\}\nrules of helix \(0\):\ntechnologies of helix \(120\):\n\{"id":\d+,"team":"helix","tech":"made-up\/product-0"/);
      const { got } = await asScript(run, 'list_extraction_rules', {}, '(() => { const c = JSON.parse(v); return { tech: c.tech.length, rules: c.inherited.rules.length, inherited: c.inherited.tech.length }; })()');
      assert.equal(got.tech, 120);
      assert.ok(got.rules > 20 && got.inherited > 50, JSON.stringify(got));
    });
  });
});

describe('query_signals, of a long SELECT', () => {
  const SIGNALS = new URL('../signals/migrations/', import.meta.url);
  const agent = () => {
    const S = d1({ migrations: SIGNALS });
    const at = '2026-12-01T00:00:00.000Z';
    S.sqlite.prepare(`INSERT INTO sources (id, scope, kind, name, url, created_at, updated_at)
      VALUES ('s_status', 'team:helix', 'statuspage', 'Made-up status', 'https://status.example', ?, ?)`).run(at, at);
    const item = S.sqlite.prepare(`INSERT INTO items (source, ref, grp, at, kind, title, body, url, seen_at)
      VALUES ('s_status', ?, ?, ?, 'incident', ?, ?, ?, ?)`);
    for (let i = 0; i < 200; i += 1) {
      const when = new Date(Date.parse(at) + i * 60000).toISOString();
      item.run(`inc${i}`, `inc${i}`, when, `Made-up incident ${i}`, `Elevated errors on the made-up edge, update ${i}: ${'we are looking into it. '.repeat(11)}`, `https://status.example/incidents/${i}`, when);
    }
    const env = { DB: d1({ teams: [{ slug: 'helix', name: 'Helix' }] }), SIGNALS: S };
    return agentToolsExtension({
      env,
      name: THREAD,
      hasThread: true,
      target: async () => ({
        key: THREAD, team: 'helix', org: 'acme', threads: [THREAD],
      }),
    }, ['hunches']);
  };
  const SQL = 'SELECT at, source_name, title, body, url FROM signals ORDER BY at';

  it('comes to the model as the rows that fit, saying how to narrow it, and to a script whole', async () => {
    await withPi([agent()], async (run) => {
      const told = await asModel(run, 'query_signals', { sql: SQL });
      fitsWithNote(told, /^\n\[Cut here: \d+ lines more [^\]]*Narrow it: fewer columns, a WHERE, a GROUP BY or a smaller LIMIT\. A codemode script gets all of it, as this tool's value\.\]$/);
      assert.match(told, /^Signals of [^\n]+:\nat \| source_name \| title \| body \| url\n2026-12-01T00:00:00\.000Z \| Made-up status \| Made-up incident 0 \|/);
      const { got } = await asScript(run, 'query_signals', { sql: SQL }, textReport('Made-up incident 199'));
      assert.equal(got.has, true);
      assert.match(got.end, /https:\/\/status\.example\/incidents\/199$/);
    });
  });
});

describe('query_memory, of a long answer', () => {
  const realFetch = globalThis.fetch;
  const realNow = Date.now;
  afterEach(() => {
    globalThis.fetch = realFetch;
    Date.now = realNow;
  });

  it('comes to the model as the rows that fit, and to a script as all the memory answered', async () => {
    // The memory experiment's time, running on from its first day.
    const start = realNow();
    const from = Date.parse(MEMORY.from) + 1000;
    Date.now = () => from + (realNow() - start);
    const env = {
      DB: d1({ teams: [{ slug: 'edge', name: 'Edge' }] }),
      MEMORY_CLICKHOUSE_URL: 'https://memory.example:8443',
      MEMORY_CLICKHOUSE_PASSWORD: 'made-up',
      MEMORY_CLICKHOUSE_TEAM_KEY: 'made-up',
    };
    const name = Array.from({ length: 50 }, (_, i) => `slack:E1:C${i}:1.0`).find((n) => hasMemory(n, env, from));
    const rows = Array.from({ length: 500 }, (_, i) => `2026-12-0${1 + (i % 9)}T10:00:00Z\t${name}\tMade-up step ${i}: ${'the purge was asked again. '.repeat(5)}`);
    globalThis.fetch = async () => new Response(`at\tthread\ttext\n${rows.join('\n')}\n`);
    const ext = agentToolsExtension({
      env,
      name,
      hasThread: true,
      target: async () => ({
        key: name, team: 'edge', org: 'acme', channelId: 'C1',
      }),
    }, ['memory']);
    await quiet(() => withPi([ext], async (run) => {
      const sql = 'SELECT at, thread, text FROM entries ORDER BY at';
      const told = await asModel(run, 'query_memory', { sql });
      fitsWithNote(told, /^\n\[Cut here: \d+ lines more [^\]]*Select fewer columns or rows: substring\(text, 1, 500\), a smaller LIMIT\. A codemode script gets all of it, as this tool's value\.\]$/);
      const { got } = await asScript(run, 'query_memory', { sql }, '{ length: v.length, end: v.slice(-60), rows: v.split("\\n").length }');
      // All the memory answered: its first 64 KB, whole rows, and the note on the rest.
      assert.ok(got.length > LIMIT && got.length <= MAX_QUERY_BYTES + 100, `${got.length}`);
      assert.match(got.end, /\n\[… cut at 64 KB: select fewer columns or rows\]$/);
    }));
  });
});

describe('bash, of output pi cuts that the Workspace kept whole', () => {
  it('saves all of it in a file pi names, which a script gets the path of', async () => {
    const files = new Map();
    // 55 KB of stdout: more than pi keeps (50 KB), less than the Workspace's window (64 KB).
    const out = Array.from({ length: 1100 }, (_, i) => `row ${i + 1} ${'made-up output '.repeat(3)}`).join('\n');
    const ws = {
      fs: {
        mkdir: async () => {},
        writeFile: async (path, content) => files.set(path, content),
      },
      runtime: {
        exec: async () => ({ result: async () => ({ exitCode: 0, stdout: out, stderr: '' }) }),
      },
    };
    const ext = agentToolsExtension({
      env: { DB: d1() }, hasThread: true, target: async () => ({ key: THREAD, team: 'helix', org: 'acme' }),
    }, ['computer']);
    await withPi([ext], async (run) => {
      const told = await asModel(run, 'bash', { command: 'make-up-output' });
      // Its first lines and its last, with what is between and how to print it from the file of
      // all of it (src/agent/toolresults.js).
      assert.ok(told.startsWith('row 1 made-up output'));
      assert.match(told, /row 1100 made-up output/);
      assert.match(told, /\[… lines \d+–\d+ of 1100 omitted \([\d.]+KB\); sed -n '\d+,\d+p' \/workspace\/\.computer\/output\/bash\.[0-9a-f-]+\.log prints them …\]/);
      assert.match(told, /Full output: \/workspace\/\.computer\/output\/bash\.[0-9a-f-]+\.log/);
      const { got } = await asScript(run, 'bash', { command: 'make-up-output' }, '{ path: v.fullOutputPath, truncated: v.truncated, end: v.output.slice(-20) }');
      assert.ok(got.path.startsWith(`${KERNEL_OUTPUT_DIR}/bash.`), got.path);
      assert.equal(got.truncated, true);
      assert.equal(files.get(got.path), out);
    }, { env: () => computerEnv(async () => ws) });
    // Output pi keeps whole, or that the Workspace saved itself, makes no file of its own.
    const small = computerEnv(async () => ({ ...ws, runtime: { exec: async () => ({ result: async () => ({ exitCode: 0, stdout: 'ok\n', stderr: '' }) }) } }));
    const spill = { afterBytes: 50 * 1024, afterLines: 2000 };
    assert.deepEqual((await small.exec('true', { spill })).value, { exitCode: 0 });
    const saved = computerEnv(async () => ({
      ...ws,
      runtime: {
        exec: async () => ({
          result: async () => ({
            exitCode: 0, stdout: out.slice(-1000), stderr: '', truncated: { stdout: { status: 'saved', path: '/workspace/.computer/output/x.stdout.log' } },
          }),
        }),
      },
    }));
    assert.deepEqual((await saved.exec('true', { spill })).value, { exitCode: 0, spillPath: '/workspace/.computer/output/x.stdout.log' });
    assert.equal(files.size, 2);
  });
});
