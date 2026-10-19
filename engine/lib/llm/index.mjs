// LLM Factory — creates the configured provider or returns null

import { AnthropicProvider } from "./anthropic.mjs";
import { OpenAIProvider } from "./openai.mjs";
import { OpenRouterProvider } from "./openrouter.mjs";
import { GeminiProvider } from "./gemini.mjs";
import { CodexProvider } from "./codex.mjs";
import { MistralProvider } from "./mistral.mjs";
import { OllamaProvider } from "./ollama.mjs";
import { GrokProvider } from "./grok.mjs";
import { OpenCodeProvider } from "./opencode.mjs";
import { WorkersAIProvider } from './workers-ai.mjs';
import { MiniMaxProvider } from './minimax.mjs';

export { LLMProvider } from "./provider.mjs";
export { AnthropicProvider } from "./anthropic.mjs";
export { OpenAIProvider } from "./openai.mjs";
export { OpenRouterProvider } from "./openrouter.mjs";
export { GeminiProvider } from "./gemini.mjs";
export { CodexProvider } from "./codex.mjs";
export { MistralProvider } from "./mistral.mjs";
export { OllamaProvider } from "./ollama.mjs";
export { GrokProvider } from "./grok.mjs";
export { OpenCodeProvider } from "./opencode.mjs";
export { MiniMaxProvider } from './minimax.mjs';

/**
 * Create an LLM provider based on config.
 * @param {{ provider: string|null, apiKey: string|null, model: string|null }} llmConfig
 * @returns {LLMProvider|null}
 */
export function createLLMProvider(llmConfig) {
  if (!llmConfig?.provider) return null;

  const { provider, apiKey, model } = llmConfig;

  switch (provider.toLowerCase()) {
    case 'workers-ai':
      return new WorkersAIProvider({model});
    case "anthropic":
      return new AnthropicProvider({ apiKey, model });
    case "openai":
      return new OpenAIProvider({ apiKey, model });
    case "openrouter":
      return new OpenRouterProvider({ apiKey, model });
    case "gemini":
      return new GeminiProvider({ apiKey, model });
    case "codex":
      return new CodexProvider({ model });
    case "mistral":
      return new MistralProvider({ apiKey, model });
    case "ollama":
      return new OllamaProvider({ model, baseUrl: llmConfig.baseUrl });
    case 'grok':
      return new GrokProvider({ apiKey, model });
    case 'opencode':
      return new OpenCodeProvider({ apiKey, model });
    case 'minimax':
      return new MiniMaxProvider({ apiKey: apiKey || process.env.MINIMAX_API_KEY || process.env.LLM_API_KEY, model });
    default:
      console.warn(
        `[LLM] Unknown provider "${provider}". LLM features disabled.`,
      );
      return null;
  }
}
