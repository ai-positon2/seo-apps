// ── AI Visibility's own API keys ────────────────────────────────────────────
//
// AI Visibility runs on its own keys, kept apart from the ones every other
// module uses, so its spend and rate limits are its own and a key rotated for
// another module never takes it down (Claude's and Gemini's shared keys failing
// for weeks is what cost runs since 23 Oct). The AIVL_ variables are read here
// and nowhere else in the app.
//
// Each provider falls back to the shared key while its own is unset, so a
// deployment that has not added the new variables keeps measuring. Grok has no
// shared key: it runs only when AIVL_XAI_API_KEY is set.

const { createLlmClient, providerForModel, resolveModelId } = require('../../services/llmProviders');

const ENV_NAMES = {
  openai: ['AIVL_OPENAI_API_KEY', 'OPENAI_API_KEY'],
  google: ['AIVL_GEMINI_API_KEY', 'GEMINI_API_KEY'],
  anthropic: ['AIVL_ANTHROPIC_API_KEY', 'ANTHROPIC_API_KEY'],
  xai: ['AIVL_XAI_API_KEY'],
};

// The placeholders .env.example ships with are not keys.
const usable = (value) => Boolean(value) && !/^your_.*_here$/i.test(String(value));

/** The key AI Visibility uses for a provider, or null when none is set. */
function keyFor(provider) {
  for (const name of ENV_NAMES[provider] || []) {
    const value = process.env[name];
    if (usable(value)) return value;
  }
  return null;
}

/** Whether the provider's key is AI Visibility's own (true) or the shared one. */
function ownKey(provider) {
  const [own] = ENV_NAMES[provider] || [];
  return Boolean(own && own.startsWith('AIVL_') && usable(process.env[own]));
}

/**
 * A chat client (services/llmProviders) for one of this module's own model
 * calls — the business profile, the questions, the name check, the reading of
 * answers — on AI Visibility's key for that model's provider.
 */
function llmClient(modelId) {
  const provider = providerForModel(resolveModelId(modelId));
  return createLlmClient(modelId, { apiKey: keyFor(provider) || undefined });
}

module.exports = { keyFor, ownKey, llmClient, ENV_NAMES };
