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
  askClef, clairicFacts, FIELDS, MAX_QUESTIONS, TOPIC_MIN, TOPICS,
  garbled, isTitle, mangled, namedIn, QUESTIONS, questionsFor, stateOf, titleThread, topicList,
  topicsOf, VENDOR_QUESTIONS, writeTitle,
} from '../src/label.js';
import { quiet } from './fakes.js';

// Made-up thread and people only.
describe('what the models read', () => {
  it('shows the reactions a message got, and whether a customer or Adobe left them', () => {
    const thread = {
      source: 'slack', channel_name: 'acme-support', org: 'acme', root_at: '2026-10-21T10:00:00Z',
    };
    const messages = [
      {
        id: '1.1', at: '2026-10-21T10:00:00Z', body: 'The page is broken', author: { kind: 'person', name: 'Cy' },
      },
      {
        id: '1.2', at: '2026-10-21T10:05:00Z', body: 'Fixed it', author: { kind: 'person', name: 'Ada', staff: true },
      },
    ];
    const reactions = new Map([['1.2', [
      { emoji: 'white_check_mark', name: 'Cy', staff: false },
      { emoji: 'eyes', name: 'Bo', staff: true },
    ]]]);
    const state = stateOf(thread, messages, reactions);
    assert.match(state, /Fixed it\nReactions: ✅ by Cy \(customer\), 👀 by Bo \(Adobe staff\)/);
    assert.doesNotMatch(state, /broken\nReactions/);
  });

  it('says a vendor\'s thread is a vendor\'s, whose people are the vendor\'s', () => {
    const thread = {
      source: 'slack', channel_name: 'cdnco-support', org: 'cdnco', org_type: 'vendor', root_at: '2026-10-21T10:00:00Z',
    };
    const messages = [{
      id: '1.1', at: '2026-10-21T10:00:00Z', body: 'Looking into it', author: { kind: 'person', name: 'Vic', org: 'cdnco' },
    }];
    const reactions = new Map([['1.1', [{ emoji: 'eyes', name: 'Vic', staff: false }]]]);
    const state = stateOf(thread, messages, reactions);
    assert.match(state, /^Channel: cdnco-support on Slack\nVendor: cdnco \(Adobe is its customer here\)/);
    assert.match(state, /Vic \(vendor, cdnco\):\nLooking into it\nReactions: 👀 by Vic \(vendor\)/);
    assert.doesNotMatch(state, /customer\b(?! here)/);
  });
});

describe('a public thread', () => {
  it('says its people are of many orgs, and whoever asks is answered as a customer', () => {
    const thread = {
      source: 'discord', channel_name: 'aem-chat', org: 'public', org_type: 'public', root_at: '2026-10-21T10:00:00Z',
    };
    const messages = [{
      id: '1', at: '2026-10-21T10:00:00Z', body: 'How do I preview?', author: { kind: 'person', name: 'Max' },
    }];
    const state = stateOf(thread, messages);
    assert.match(state, /^Channel: aem-chat on Discord\nPublic channel: anyone may join and post\./);
    assert.match(state, /Max \(community member\):\nHow do I preview\?/);
    assert.doesNotMatch(state, /Customer: public/);
    assert.equal(questionsFor('public'), QUESTIONS);
  });
});

describe('a vendor\'s questions', () => {
  it('asks who acts next the other way round, in the same order as a customer\'s', () => {
    assert.equal(questionsFor('vendor'), VENDOR_QUESTIONS);
    assert.equal(questionsFor('customer'), QUESTIONS);
    assert.equal(questionsFor(undefined), QUESTIONS);
    assert.deepEqual(Object.keys(VENDOR_QUESTIONS), Object.keys(QUESTIONS));
    assert.deepEqual(Object.keys(VENDOR_QUESTIONS.next_actor.criteria), ['us', 'vendor', 'nobody']);
    assert.match(VENDOR_QUESTIONS.next_actor.instructions, /Adobe is the customer/);
    assert.equal(VENDOR_QUESTIONS.urgency.criteria.length, QUESTIONS.urgency.criteria.length);
    assert.equal(VENDOR_QUESTIONS.kind, QUESTIONS.kind);
  });
});

describe('thread titles', () => {
  it('tells the model to leave out the customer and the product, which the inbox shows', async () => {
    let system;
    const env = {
      AI: {
        run: async (model, { messages }) => {
          system = messages[0].content;
          return { response: '"Sidekick login fails after SSO change."' };
        },
      },
    };
    const title = await writeTitle(env, 'state', false, { org: 'acme-corp' });
    assert.equal(title, 'Sidekick login fails after SSO change');
    assert.match(system, /do not name the customer \(acme-corp\)/);
    assert.match(system, /Edge Delivery Services/);
  });

  it('tells the model to name only what the messages say, and gives it no topic to copy', async () => {
    let system;
    const env = {
      AI: {
        run: async (model, { messages }) => {
          system = messages[0].content;
          return { response: 'None' };
        },
      },
    };
    assert.equal(await writeTitle(env, 'state', false, { org: 'acme' }), null);
    assert.match(system, /name no topic, product or failure that no message names/);
    assert.match(system, /guess none from the channel's or the customer's name/);
    assert.match(system, /reply None/);
    // The example it had was copied into the titles of threads that said nothing of the kind.
    assert.doesNotMatch(system, /Sidekick|SSO|Universal Editor|Akamai|login/i);
  });

  it('asks again, once, when the model still names the customer or the product', async () => {
    const acme = { org: 'acme-corp' };
    assert.deepEqual(namedIn('Acme Corp EDS Caching and Publishing', acme), ['Acme Corp', 'EDS']);
    assert.deepEqual(namedIn("acme-corp's EDS: cache purge", acme), ["acme-corp's", 'EDS']);
    assert.deepEqual(namedIn('Configuring Git with Adobe Edge Delivery Services', acme), ['Adobe Edge Delivery Services']);
    assert.deepEqual(namedIn('Cache purge for www.acme-corp.com', acme), []);
    assert.deepEqual(namedIn('Using Edge Functions with Akamai', acme), []);
    assert.deepEqual(namedIn('Adding users to a team', { org: '_unassigned' }), []);

    const asked = [];
    const answers = ['Headless options in EDS without App Builder', 'Headless JSON options without App Builder'];
    const env = {
      AI: {
        run: async (model, { messages }) => {
          asked.push(messages);
          return { response: answers.shift() };
        },
      },
    };
    assert.equal(await writeTitle(env, 'state', false, acme), 'Headless JSON options without App Builder');
    assert.equal(asked.length, 2);
    assert.equal(asked[1][2].content, 'Headless options in EDS without App Builder');
    assert.match(asked[1][3].content, /"EDS"/);
  });

  it('keeps the title whole when the model names the product again', async () => {
    const answers = ['Migrating AEM pages to EDS', 'Migrating AEM pages to Edge Delivery'];
    const env = { AI: { run: async () => ({ response: answers.shift() }) } };
    assert.equal(await writeTitle(env, 'state', false, {}), 'Migrating AEM pages to Edge Delivery');
  });

  it('keeps the first title when asking again fails or finds nothing', async () => {
    let n = 0;
    const env = {
      AI: {
        run: async () => {
          n += 1;
          if (n > 1) {
            throw new Error('rate limited');
          }
          return { response: 'Sidekick login on EDS fails' };
        },
      },
    };
    assert.equal(await writeTitle(env, 'state', false, {}), 'Sidekick login on EDS fails');
    const none = ['Sidekick login on EDS fails', 'None'];
    const env2 = { AI: { run: async () => ({ response: none.shift() }) } };
    assert.equal(await writeTitle(env2, 'state', false, {}), 'Sidekick login on EDS fails');
  });
});

describe('a thread\'s title, from what its messages say', () => {
  const thread = {
    source: 'slack', channel_name: 'acme-web', org: 'acme', root_at: '2026-10-21T10:00:00Z',
  };
  const by = (name, staff = false) => ({ kind: 'person', name, staff });
  const message = (id, body, author) => ({
    id, at: `2026-10-21T10:0${id}:00Z`, body, author,
  });
  const asking = (answers) => {
    const read = [];
    return {
      read,
      AI: {
        run: async (model, { messages }) => {
          read.push(messages[1].content);
          return { response: answers.shift() };
        },
      },
    };
  };

  it('asks nothing of a thread whose messages say nothing, and has no title', async () => {
    const env = asking(['Webhook retries hit rate limit']);
    const messages = [
      message('1', '@Bo Berg ^', by('Ada Lind', true)),
      message('2', ':eyes:', by('Bo Berg')),
      { ...message('3', 'the purge fails', by('Bo Berg')), deletedAt: '2026-10-21T10:03:00Z' },
    ];
    assert.equal(await titleThread(env, thread, messages, { was: 'Webhook retries hit rate limit' }), null);
    assert.deepEqual(env.read, []);
  });

  it('titles from the messages after a first one that says nothing', async () => {
    const messages = [
      message('1', '@Bo Berg ^', by('Ada Lind', true)),
      message('2', 'The 404 on /fr/ pages is back since the deploy.', by('Bo Berg')),
    ];
    let env = asking(['404 on /fr/ pages after deploy']);
    assert.equal(await titleThread(env, thread, messages), '404 on /fr/ pages after deploy');
    assert.doesNotMatch(env.read[0], /\^/);
    // A topic they do not name is no title, and neither is the title from before that does not.
    env = asking(['Webhook retries hit rate limit']);
    assert.equal(await quiet(() => titleThread(env, thread, messages, { was: 'Sidekick login fails' })), null);
    env = asking(['Webhook retries hit rate limit']);
    assert.equal(await quiet(() => titleThread(env, thread, messages, { was: 'French pages return 404' })), 'French pages return 404');
  });

  it('titles an alert from the alert, and never with a failure it does not name', async () => {
    const alert = [{
      id: '1',
      at: '2026-10-21T10:00:00Z',
      body: ':rotating_light: [PROD] Checkout failed\nPath: /orders/preview\nStatus: 422',
      author: { kind: 'bot', name: 'Monitor' },
    }];
    let env = asking(['Order preview returns 422']);
    assert.equal(await titleThread(env, thread, alert, { alert: true }), 'Order preview returns 422');
    env = asking(['Webhook retries hit rate limit']);
    assert.equal(await quiet(() => titleThread(env, thread, alert, { alert: true })), null);
    // The model failing is the job's to retry.
    env = {
      AI: {
        run: async () => {
          throw new Error('3040: capacity');
        },
      },
    };
    await assert.rejects(titleThread(env, thread, alert, { alert: true }), /capacity/);
  });
});

describe('Clairic facts', () => {
  it('keeps the fields above their confidence, one value each, and asks for no products', () => {
    assert.deepEqual(clairicFacts({
      products: { type: 'list', confidence: 0.99, value: ['Akamai'] },
      problem: { value: 'Purge fails', confidence: 0.7 },
      error: { value: null, confidence: 1 },
      deadline: { value: '2026-11-01', confidence: 0.5 },
    }), [{ field: 'problem', value: 'Purge fails', confidence: 0.7 }]);
    assert.equal(FIELDS.products, undefined);
  });
});

describe('asking Clef', () => {
  it('asks each group in calls of its own, at most MAX_QUESTIONS each', async () => {
    const calls = [];
    const env = {
      AI: {
        async run(model, { questions }) {
          calls.push(Object.keys(questions));
          return { model: 'clef', answers: Object.fromEntries(Object.keys(questions).map((q) => [q, { noul: 1 }])) };
        },
      },
    };
    const q = (prefix, n) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`${prefix}${i}`, {}]));
    const { answers } = await askClef(env, 'state', q('t', 19), q('tech', 30));
    assert.deepEqual(calls.map((c) => c.length), [19, 24, 6]);
    assert.ok(calls[0].every((k) => k.startsWith('t') && !k.startsWith('tech')));
    assert.equal(Object.keys(answers).length, 49);
  });
});

describe('kinds and topics', () => {
  it('tells access problems apart from people joining or leaving, and meetings', () => {
    const kinds = Object.keys(QUESTIONS.kind.criteria);
    assert.deepEqual(kinds, ['incident', 'security', 'question', 'request', 'access', 'people', 'meeting', 'other']);
    assert.doesNotMatch(QUESTIONS.kind.criteria.access, /welcome/);
    assert.match(QUESTIONS.kind.criteria.people, /welcome/);
  });

  it('keeps the topics Clef is sure of, likeliest first', () => {
    const topics = topicsOf({
      'topic.cdn': { noul: 0.81 }, 'topic.seo': { noul: 0.95 }, 'topic.auth': { noul: 0.3 }, next_actor: {},
    });
    assert.deepEqual(topics, { cdn: 0.81, seo: 0.95 });
    assert.deepEqual(topicList(JSON.stringify(topics)), ['seo', 'cdn']);
    assert.equal(topicsOf({ 'topic.cdn': { noul: 0.2 } }), null);
    assert.deepEqual(topicList(null), []);
    assert.deepEqual(topicList('not json'), []);
  });

  it('reads the topics of a label from before as they are now', () => {
    // go-live is part of the project; commerce and integrations are areas again (authored).
    assert.deepEqual(topicList('{"golive":0.9,"cdn":0.85,"commerce":0.95}'), ['commerce', 'project', 'cdn']);
    assert.deepEqual(topicList('{"project":0.95,"golive":0.9,"integrations":0.8}'), ['project', 'integrations']);
  });

  it('asks only about concerns, in the order they were measured in, at one cut', () => {
    assert.deepEqual(Object.keys(TOPICS), ['authoring', 'auth', 'project', 'cdn', 'domains',
      'performance', 'publishing', 'seo', 'urls', 'code', 'frontend', 'errors', 'limits',
      'security', 'roadmap']);
    assert.equal(TOPIC_MIN, 0.55);
    // QUESTIONS and the topics fit one call of their own, as they were measured.
    assert.ok(Object.keys(QUESTIONS).length + Object.keys(TOPICS).length <= MAX_QUESTIONS);
  });
});

describe('titles that are not titles', () => {
  it('drops what the model writes when it found nothing to name', async () => {
    for (const t of ['None', 'No title available', 'No specific topic mentioned', 'Invalid title, please provide a description of the issue', 'General Inquiry',
      'None needed', 'No conversation to title', 'Nothing to discuss', 'No failure reported']) {
      assert.equal(isTitle(t), false, t);
    }
    assert.equal(isTitle('Sidekick login fails after SSO change'), true);
    assert.equal(isTitle('No-cache header missing on PDF assets'), true);
    assert.equal(isTitle('None of the product images load'), true);
    assert.equal(isTitle('Nothing loads after the deploy'), true);
    const env = { AI: { run: async () => ({ response: 'None' }) } };
    assert.equal(await writeTitle(env, 'state', false, { org: 'acme' }), null);
  });

  // What production's title model wrote once, for a thread it titles well every other time.
  const GARBLED = 'partic\u00E1\u010D Kaufpeater\uFFFDadierstash partic404 Kauf Rear Kauf Kauf\uFF5C'
    + ' particATOalenaad Babeems(em';

  it('knows an answer that is no language', () => {
    assert.equal(isTitle(GARBLED), false);
    for (const t of [GARBLED, 'Sidekick login\uFFFD fails', 'Cache purge\uFF5Cbegin', 'Kauf Rear Kauf stash Kauf',
      '<|eot_id|> Sidekick login', 'Purge \u2581of \u2581cache', 'Sidekick \uE000 login', 'Sidekick \u0007 login']) {
      assert.equal(garbled(t), true, t);
    }
    // Titles as they are: names, numbers, punctuation, other languages, a word twice.
    for (const t of ['Sidekick login fails after SSO change', 'Non-www and HTTP requests return Fastly error',
      'DA site mapping to site with different org', 'Missing resource-published and resource-unpublished events',
      'LLMO-8784 and LLMO-8785 tickets', '404 on /fr/ pages after go-live (CDN)', 'Zugriff auf Pr\u00FCfumgebung f\u00FCr Autoren',
      '\u30B5\u30A4\u30C9\u30AD\u30C3\u30AF\u306E\u30ED\u30B0\u30A4\u30F3\u5931\u6557\uFF08SSO\uFF09', 'Caf\u00E9 menu block \u2013 layout']) {
      assert.equal(garbled(t), false, t);
      assert.equal(isTitle(t), true, t);
    }
    // A sentence may say a word three times; a mangled one is still told.
    const theme = 'Customers need their pages, their blocks and their forms to publish.';
    assert.equal(mangled(theme), false);
    assert.equal(mangled(`${theme}\uFFFD`), true);
  });

  it('asks once more for a garbled or cut-off answer, and has no title when that is no better', async () => {
    const run = (answers) => {
      const env = { asked: 0 };
      env.AI = {
        run: async () => {
          env.asked += 1;
          return answers.shift();
        },
      };
      return env;
    };
    const good = { response: 'Missing order after payment approval' };
    // The inference went wrong once: the second answer is the title.
    let env = run([{ response: GARBLED }, good]);
    assert.equal(await writeTitle(env, 'state', false, { org: 'acme' }), 'Missing order after payment approval');
    assert.equal(env.asked, 2);
    // Twice: no title (the label keeps the one it had), and no third call.
    env = run([{ response: GARBLED }, { response: GARBLED }, good]);
    assert.equal(await writeTitle(env, 'state', false, { org: 'acme' }), null);
    assert.equal(env.asked, 2);
    // An answer that did not end within a title's tokens is not one, whatever it says.
    env = run([{ response: 'Babeems stash Rear', usage: { completion_tokens: 40 } }, good]);
    assert.equal(await writeTitle(env, 'state', false, { org: 'acme' }), 'Missing order after payment approval');
    env = run([{ choices: [{ message: { content: 'Babeems stash Rear' }, finish_reason: 'length' }] },
      { choices: [{ message: { content: 'Missing order after payment approval' }, finish_reason: 'stop' }], usage: { completion_tokens: 10 } }]);
    assert.equal(await writeTitle(env, 'state', false, { org: 'acme' }), 'Missing order after payment approval');
    // A good first answer is asked for once.
    env = run([good, good]);
    assert.equal(await writeTitle(env, 'state', false, { org: 'acme' }), 'Missing order after payment approval');
    assert.equal(env.asked, 1);
  });
});
