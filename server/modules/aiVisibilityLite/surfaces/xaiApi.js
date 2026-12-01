// ── Grok, through the xAI API, with web search ───────────────────────────────
//
// xAI serves the same Responses API shape as OpenAI (web_search_call items,
// url_citation annotations on the message), so the answer and its citations
// are read with openaiApi.js's own readers and the client is the openai SDK
// pointed at api.x.ai. Verified 2026-12-01: one buyer question ran 7 searches
// and came back with 7 cited URLs.
//
// Runs only on AI Visibility's own key (AIVL_XAI_API_KEY, keys.js): no other
// module uses xAI, so there is no shared key to fall back to.

const OpenAI = require('openai');
const { keyFor } = require('../keys');
const {
  XAI_MODEL, MAX_SEARCHES_PER_ANSWER, XAI_MAX_OUTPUT_TOKENS, REQUEST_TIMEOUT_MS, costOf,
} = require('../models');
const { answerFrom, citationsFrom } = require('./openaiApi');

const ENGINE = 'xai';
const PROVIDER = 'api';
const LABEL = 'Grok (API · web search)';
const ACCESS = 'api';

const ALWAYS_ANSWERS = true;

function hasKey() {
  return Boolean(keyFor('xai'));
}

let _client = null;
function client() {
  if (!_client) {
    _client = new OpenAI({
      apiKey: keyFor('xai'),
      baseURL: 'https://api.x.ai/v1',
      timeout: REQUEST_TIMEOUT_MS,
      // measure.js owns retries. See openaiApi.js.
      maxRetries: 0,
    });
  }
  return _client;
}

function queriesFrom(res) {
  const out = [];
  for (const item of res?.output || []) {
    if (item?.type !== 'web_search_call') continue;
    const q = item?.action?.query;
    if (typeof q === 'string' && q.trim()) out.push(q.trim());
  }
  return out;
}

async function capture(prompt) {
  const text = String(prompt || '').trim();
  if (!text) throw new Error('An empty prompt cannot be measured.');
  if (!hasKey()) throw Object.assign(new Error('AIVL_XAI_API_KEY is not configured.'), { code: 'not_configured' });

  const res = await client().responses.create({
    model: XAI_MODEL,
    input: text,
    tools: [{ type: 'web_search' }],
    max_tool_calls: MAX_SEARCHES_PER_ANSWER,
    max_output_tokens: XAI_MAX_OUTPUT_TOKENS,
  });

  const searchCalls = (res?.output || []).filter((i) => i?.type === 'web_search_call').length;

  return {
    engine: ENGINE,
    provider: PROVIDER,
    surfaceLabel: LABEL,
    access: ACCESS,
    answerText: answerFrom(res) || null,
    citations: citationsFrom(res),
    webQueries: queriesFrom(res),
    providerBrands: [],
    features: [searchCalls > 0 ? 'web_search' : null, 'prose'].filter(Boolean),
    grounded: searchCalls > 0,
    modelVersion: res?.model || XAI_MODEL,
    taskCost: costOf(XAI_MODEL, {
      inputTokens: res?.usage?.input_tokens || 0,
      outputTokens: res?.usage?.output_tokens || 0,
      searches: searchCalls,
    }),
    capturedAt: new Date().toISOString(),
    raw: {
      id: res?.id || null,
      status: res?.status || null,
      usage: res?.usage || null,
      searchCalls,
      incompleteReason: res?.incomplete_details?.reason || null,
    },
  };
}

module.exports = {
  capture, ENGINE, PROVIDER, LABEL, ACCESS, ALWAYS_ANSWERS, hasKey,
};
