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

import { anthropicMessagesApi } from '@earendil-works/pi-ai/api/anthropic-messages.lazy';
import { openAIResponsesApi } from '@earendil-works/pi-ai/api/openai-responses.lazy';
import { AMAZON_BEDROCK_MODELS } from '@earendil-works/pi-ai/providers/amazon-bedrock.models';
import { createModels, createProvider } from '@earendil-works/pi-ai/models';
import { AssistantMessageEventStream } from '@earendil-works/pi-ai/utils/event-stream';
import { ANTHROPIC_MODELS } from '@earendil-works/pi-ai/providers/anthropic.models';
import {
  CLAUDE_IMAGES, fitImages, GPT_IMAGES, hasImages, withoutImages,
} from './images.js';

/**
 * The agents' models on Amazon Bedrock through Cloudflare AI Gateway: Claude by default,
 * GPT candidates via /openai/v1/responses, on the same endpoint and credentials. Bedrock's
 * `bedrock-runtime` endpoint speaks the Anthropic Messages API at `/anthropic` and accepts a
 * Bedrock API key as `Authorization: Bearer`; AI Gateway passes it through, with a Cloudflare
 * token in `cf-aig-authorization` when the gateway is authenticated. (`bedrock-mantle` speaks
 * the same API, but does not serve the newest Claude models in every region.) Newer Claude
 * models run only through an inference profile, so AGENT_MODEL is a profile id such as
 * `us.anthropic.claude-opus-5-5`.
 *
 * https://docs.aws.amazon.com/bedrock/latest/userguide/inference-messages-api.html
 * https://developers.cloudflare.com/ai-gateway/usage/providers/bedrock/
 */

export const PROVIDER = 'opspile-bedrock';
const DEFAULT_REGION = 'us-east-2';

// Not in the pinned pi-ai catalog yet. Per million tokens, including the long-context tier:
// https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-openai-gpt-6-3-astra.html
function astra(id, input, output, cacheRead, cacheWrite) {
  return {
    id,
    name: 'GPT-6.3 Astra',
    reasoning: true,
    // Also in a tool's result, over the Responses API (Converse refuses them there).
    input: ['text', 'image'],
    contextWindow: 1050000,
    maxTokens: 130000,
    cost: {
      input,
      output,
      cacheRead,
      cacheWrite,
      tiers: [{
        inputTokensAbove: 272000,
        input: input * 2,
        output: output * 1.5,
        cacheRead: cacheRead * 2,
        cacheWrite: cacheWrite * 2,
      }],
    },
  };
}

// Claude 5.6, not in the pinned pi-ai catalog either. pi-ai 1.11 describes each as its 5.5 but for
// the id and name (limits, thinking levels, prices), and `agents` does not take that pi-ai yet:
// https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-anthropic-claude-opus-5-6.html
const NEWER = [
  ['claude-opus-5-6', 'claude-opus-5-5', 'Claude Opus 5.6'],
  ['claude-sonnet-5-6', 'claude-sonnet-5-5', 'Claude Sonnet 5.6'],
];
const CLAUDE = {
  ...Object.fromEntries(NEWER.map(([id, like, name]) => [
    id, { ...ANTHROPIC_MODELS[like], id, name },
  ])),
  ...ANTHROPIC_MODELS,
};

const bedrock = {
  ...Object.fromEntries(['us', 'global'].flatMap((geo) => NEWER.map(([id, like, name]) => {
    const profile = `${geo}.anthropic.${id}`;
    return [profile, { ...AMAZON_BEDROCK_MODELS[`${geo}.anthropic.${like}`], id: profile, name }];
  }))),
  ...AMAZON_BEDROCK_MODELS,
  'global.openai.gpt-6.3-astra': astra('global.openai.gpt-6.3-astra', 8, 40, 0.4, 10),
  'us.openai.gpt-6.3-astra': astra('us.openai.gpt-6.3-astra', 8.8, 44, 0.44, 11),
};

const responses = (id) => /^(us|global)\.openai\.gpt-/.test(id);

/** Candidates use the deployed geography and one of the two protocols, never a supplied URL. */
export function compatibleModel(control, id) {
  const geo = /^(us|global|eu|apac)\.anthropic\.claude-/.exec(control)?.[1];
  return Boolean(geo && typeof id === 'string' && id !== control && id.startsWith(`${geo}.`)
    && id.length <= 100 && (responses(id) || id.includes('.anthropic.claude-'))
    && /^[a-z]+\.(anthropic\.claude|openai\.gpt)-[a-z0-9]+(?:[.-][a-z0-9]+)*(?::[0-9]+)?$/.test(id));
}

export const candidateModels = (control) => Object.keys(bedrock)
  .filter((id) => compatibleModel(control, id) && bedrock[id].cost.input > 0).sort().reverse();

/** A profile's model whatever its geography and version: `claude-opus-5-5`, `gpt-6.3-astra`. */
export const modelKey = (id) => String(id || '')
  .replace(/^(?:[a-z]{2,6}\.)?(?:anthropic|openai)\./, '')
  .replace(/-v\d+(?::\d+)?$/, '');

/** A profile's model as people call it, `Claude Opus 5.5`, or its id where no catalog knows it. */
export const modelName = (id) => (CLAUDE[modelKey(id)] || bedrock[id])?.name
  .replace(/ \([^)]*\)$/, '') || String(id || '');

/** Why agents cannot run with this environment, or null. */
export function modelProblem(env) {
  const needed = env.AGENT_BASE_URL ? ['AGENT_MODEL', 'BEDROCK_API_KEY']
    : ['AI_GATEWAY_ACCOUNT', 'AGENT_GATEWAY', 'AGENT_MODEL', 'BEDROCK_API_KEY'];
  const missing = needed.filter((name) => !env[name]);
  return missing.length ? `missing ${missing.join(', ')}` : null;
}

/**
 * AI Gateway's base URL for Anthropic-native requests to Bedrock. AGENT_BASE_URL replaces it,
 * for a local stand-in during development.
 */
export function gatewayBaseUrl(env) {
  if (env.AGENT_BASE_URL) {
    return env.AGENT_BASE_URL;
  }
  const region = env.AGENT_REGION || DEFAULT_REGION;
  return `https://gateway.ai.cloudflare.com/v1/${env.AI_GATEWAY_ACCOUNT}/${env.AGENT_GATEWAY}`
    + `/aws-bedrock/bedrock-runtime/${region}/anthropic`;
}

/** pi-ai's catalog entry for the Claude model behind a Bedrock id, if it knows it. */
export function catalogEntry(bedrockId) {
  const id = String(bedrockId || '')
    .replace(/^(?:[a-z]{2,6}\.)?anthropic\./, '')
    .replace(/-v\d+(?::\d+)?$/, '');
  return CLAUDE[id] || null;
}

/**
 * The model as pi-ai describes it: what pi-ai knows about the Claude model (adaptive
 * thinking, limits, prices, prompt caching), at Bedrock's address.
 */
export function agentModel(env, id = env.AGENT_MODEL, cost = null) {
  const gpt = responses(id);
  const known = gpt ? bedrock[id] : catalogEntry(id) || bedrock[id];
  return {
    reasoning: true,
    input: ['text'],
    contextWindow: 200000,
    maxTokens: 32000,
    cost: {
      input: 0, output: 0, cacheRead: 0, cacheWrite: 0,
    },
    ...(known || {}),
    ...(cost ? { cost } : {}),
    id,
    name: known ? `${known.name} (Bedrock)` : id,
    api: gpt ? 'openai-responses' : 'anthropic-messages',
    provider: PROVIDER,
    baseUrl: gpt ? gatewayBaseUrl(env).replace(/\/anthropic$/, '/openai/v1') : gatewayBaseUrl(env),
    // Bedrock's implicit cache, not OpenAI's 24h retention or a session id in the payload.
    ...(gpt ? { compat: { supportsLongCacheRetention: false, promptCacheKeyMode: 'disabled' } } : {}),
    ...(Number(env.AGENT_CONTEXT_WINDOW)
      ? { contextWindow: Number(env.AGENT_CONTEXT_WINDOW) } : {}),
    ...(Number(env.AGENT_MAX_TOKENS) ? { maxTokens: Number(env.AGENT_MAX_TOKENS) } : {}),
    // AGENT_ANTHROPIC_BETA overrides the beta features pi asks for (`none`: none at all), in
    // case an endpoint refuses one.
    ...(!gpt && env.AGENT_ANTHROPIC_BETA ? {
      headers: { 'anthropic-beta': env.AGENT_ANTHROPIC_BETA === 'none' ? null : env.AGENT_ANTHROPIC_BETA },
    } : {}),
  };
}

/** Request headers: the Bedrock key, and the gateway token when there is one. */
export function authHeaders(env) {
  return {
    authorization: `Bearer ${env.BEDROCK_API_KEY}`,
    ...(env.AI_GATEWAY_TOKEN ? { 'cf-aig-authorization': `Bearer ${env.AI_GATEWAY_TOKEN}` } : {}),
  };
}

/**
 * Whether a failed request says the model cannot be used at all (not enabled for the account,
 * no such inference profile), rather than that this request failed: a 403, a 404, or a 400 about
 * the model identifier, before any of the answer came.
 */
export const unusableModel = (message) => /\b(?:403|404)\b|access ?denied|not (?:authorized|entitled|subscribed)|don'?t have access|(?:invalid|unknown|unsupported) model|model identifier|model (?:id )?(?:is )?not (?:found|supported|available)|marketplace|data retention/i
  .test(String(message?.errorMessage || ''));

/** How long a model that could not be used is not asked again, in this isolate. */
const UNUSABLE_MS = 10 * 60 * 1000;
const unusable = new Map();

/** Whether the model `id` may be asked now: it was not found unusable in the last UNUSABLE_MS. */
export const usable = (id, now = Date.now()) => !((unusable.get(id) || 0) > now);

/**
 * `first()`'s stream, or `fallback()`'s when the first fails with `when` (`unusableModel`) before
 * any of its answer: `onFallback(error)` is told. The other events pass as they come.
 */
export function fallbackStream(first, fallback, onFallback = () => {}, when = unusableModel) {
  const out = new AssistantMessageEventStream();
  const pipe = async (stream, { switchable }) => {
    for await (const event of stream) {
      if (switchable && event.type === 'error' && when(event.error)) {
        onFallback(event.error);
        return pipe(fallback(), { switchable: false });
      }
      // eslint-disable-next-line no-param-reassign
      switchable = false;
      out.push(event);
    }
    return out.end();
  };
  pipe(first(), { switchable: true }).catch((e) => {
    out.push({
      type: 'error',
      reason: 'error',
      error: {
        role: 'assistant',
        content: [],
        stopReason: 'error',
        errorMessage: e.message,
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: {
            input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0,
          },
        },
        timestamp: Date.now(),
      },
    });
    out.end();
  });
  return out;
}

/** Whether a request was refused for its images, or for its size. */
const refusedImages = (message) => /\b(?:400|413)\b/.test(String(message?.errorMessage || ''))
  && /\bimages?\b|too[ _]large/i.test(message.errorMessage);

/**
 * An API without the images it would refuse (`limits`, src/agent/images.js): one in the history
 * would fail every turn after it. A request it refuses for its images all the same (one damaged
 * inside, which only decoding shows) is asked once more without any. The session is not changed:
 * a later request, of another model, starts from the original transcript.
 */
export function fittingApi(api, limits = CLAUDE_IMAGES) {
  const fit = (method) => (model, context, options) => {
    let { messages } = context;
    try {
      messages = fitImages(messages, limits);
    } catch (e) {
      console.log(JSON.stringify({ route: 'agent', images: 'not checked', error: e.message }));
    }
    const fitted = messages === context.messages ? context : { ...context, messages };
    const ask = () => api[method](model, fitted, options);
    if (!hasImages(messages)) {
      return ask();
    }
    return fallbackStream(
      ask,
      () => api[method](model, { ...context, messages: withoutImages(messages) }, options),
      (error) => console.log(JSON.stringify({
        route: 'agent', images: 'refused', model: model.id, error: error.errorMessage,
      })),
      refusedImages,
    );
  };
  return { ...api, stream: fit('stream'), streamSimple: fit('streamSimple') };
}

/**
 * The API as the agent's experiment arms (src/experiments.js) and the lineup have it at each
 * request, since they change while the agent runs: `retention()`, the prompt cache retention
 * instead of the one the request asks for (one that asks for none, a compaction's, keeps asking
 * for none); `model()`, a Bedrock model id to ask instead of the session's, or null
 * (src/agent/arms.js `requestModel`). That model is asked as itself (its prices and limits, and
 * pi-ai drops the other model's thinking from the history), and a model that cannot be used falls
 * back to the session's (`fallbackStream`), for UNUSABLE_MS, logged; without `fallback`, its
 * failure is the answer (`testModel`).
 */
export function armApi(api, {
  env = {}, retention, model, fallback = true,
} = {}) {
  if (!retention && !model) {
    return api;
  }
  const keep = (options) => (!retention || (options && options.cacheRetention === 'none') ? options
    : { ...options, cacheRetention: retention() });
  const openai = fittingApi(openAIResponsesApi(), GPT_IMAGES);
  const swap = (method) => (base, context, options) => {
    const opts = keep(options);
    const choice = model?.();
    const id = choice?.id || choice;
    if (!id || id === base.id || (fallback && !usable(id))) {
      return api[method](base, context, opts);
    }
    const target = agentModel(env, id, choice.cost);
    const ask = () => (responses(id)
      ? openai[method](target, context, {
        ...opts, sessionId: undefined, apiKey: env.BEDROCK_API_KEY, headers: authHeaders(env),
      })
      : api[method]({ ...target, baseUrl: base.baseUrl }, context, opts));
    if (!fallback) {
      return ask();
    }
    return fallbackStream(
      ask,
      () => api[method](base, context, opts),
      (error) => {
        unusable.set(id, Date.now() + UNUSABLE_MS);
        console.log(JSON.stringify({
          route: 'agent', experiment: 'model unusable', model: id, fallback: base.id, error: error.errorMessage,
        }));
      },
    );
  };
  return { ...api, stream: swap('stream'), streamSimple: swap('streamSimple') };
}

/** Forgets the arms' models that could not be used (`armApi`), for tests. */
export const resetUnusable = () => unusable.clear();

/**
 * The models the provider offers: AGENT_MODEL, and every Claude model pi-ai knows at the same
 * inference profile (`us.anthropic.claude-opus-5-5` beside `us.anthropic.claude-sonnet-5-5`). A
 * session names the model it was started with, the AGENT_MODEL of the time: pi resolves it before
 * every request, which `armApi` then sends to the model the lineup says (src/lineups.js), and it is
 * what they fall back to when that one cannot be used. A model the provider did not offer would
 * fail every request of theirs (no model).
 */
export function offeredModels(env) {
  if (!env.AGENT_MODEL) {
    return [];
  }
  const profile = /^((?:[a-z]{2,6}\.)?anthropic\.)/.exec(String(env.AGENT_MODEL));
  const ids = new Set([env.AGENT_MODEL]);
  if (profile) {
    for (const id of Object.keys(CLAUDE).filter((k) => k.startsWith('claude-'))) {
      ids.add(`${profile[1]}${id}`);
    }
  }
  return [...ids].map((id) => agentModel(env, id));
}

/**
 * A pi-ai provider of the agents' models (`offeredModels`), authenticated from the Worker's
 * secrets. `cacheRetention` and `model`, functions, pick each request's prompt cache retention
 * and model (`armApi`).
 */
export function agentProvider(env, { cacheRetention, model, fallback } = {}) {
  return createProvider({
    id: PROVIDER,
    name: 'Amazon Bedrock via AI Gateway',
    auth: {
      apiKey: {
        name: 'Bedrock API key',
        resolve: async () => (env.BEDROCK_API_KEY
          ? { auth: { headers: authHeaders(env) }, source: 'BEDROCK_API_KEY' }
          : undefined),
      },
    },
    models: offeredModels(env),
    api: armApi(fittingApi(anthropicMessagesApi()), {
      env, retention: cacheRetention, model, fallback,
    }),
  });
}

/** The model reference new sessions start with. */
export const modelRef = (env) => ({ provider: PROVIDER, id: env.AGENT_MODEL });

const TEST_TIMEOUT_MS = 60 * 1000;

/**
 * Asks the model `id` once, as an agent's request asks it (its API, thinking, a tool, the one-hour
 * cache) with nothing of a customer's in it, to learn whether this account may use it before any
 * thread does: `{ model, ok, tool, ms, usage }`, `tool` whether it called the tool it was told to,
 * or the provider's `error`. Its own failure, never another model's answer.
 */
export async function testModel(env, id, { cost = null, now = Date.now } = {}) {
  const models = createModels();
  models.setProvider(agentProvider(env, {
    cacheRetention: () => 'long', model: () => ({ id, cost }), fallback: false,
  }));
  const started = now();
  const answer = await models.completeSimple(models.getModel(PROVIDER, env.AGENT_MODEL), {
    systemPrompt: 'You check that a service answers. Use the tool you are given.',
    messages: [{ role: 'user', content: 'Call the status tool once, for the service "example".', timestamp: started }],
    tools: [{
      name: 'status',
      description: 'Reads the status of a service.',
      parameters: {
        type: 'object',
        properties: { service: { type: 'string', description: 'The service\'s name' } },
        required: ['service'],
      },
    }],
  }, { reasoning: 'medium', maxTokens: 4000, signal: AbortSignal.timeout(TEST_TIMEOUT_MS) });
  const ok = !['error', 'aborted'].includes(answer.stopReason);
  return {
    model: id,
    ok,
    tool: answer.content.some((c) => c.type === 'toolCall' && c.name === 'status'),
    ms: now() - started,
    usage: answer.usage,
    ...(ok ? {} : { error: String(answer.errorMessage || answer.stopReason).slice(0, 1000) }),
  };
}
