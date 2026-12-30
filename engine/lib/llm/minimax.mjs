// MiniMax Provider — raw fetch, no SDK
// Uses MiniMax's OpenAI-compatible Chat Completions API with MiniMax-M4

import { LLMProvider } from './provider.mjs';

// Extra output budget reserved for the model's chain of thought reasoning.
// Live measurements (2026-12-04, 40-item scoring pool): M4 used 6,303-8,377
// reasoning tokens, M3.1 Flash 4,196. Thinking shares max_tokens with the answer,
// so an empty content string means the budget was eaten by reasoning.
const REASONING_HEADROOM = parseInt(process.env.MINIMAX_REASONING_HEADROOM) || 16000;

export class MiniMaxProvider extends LLMProvider {
  constructor(config = {}) {
    super(config);
    this.name = 'minimax';
    this.apiKey = process.env.MINIMAX_API_KEY || process.env.LLM_API_KEY || config.apiKey;
    this.model = config.model || 'MiniMax-M4';
  }

  get isConfigured() { return !!this.apiKey; }

  async complete(systemPrompt, userMessage, opts = {}) {
    const res = await fetch('https://api.minimax.io/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify({
        model: this.model,
        max_tokens: (opts.maxTokens || 4096) + REASONING_HEADROOM,
        temperature: 0.2,
        reasoning_split: true,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userMessage },
        ],
      }),
      signal: AbortSignal.timeout(opts.timeout || 120000),
    });

    if (!res.ok) {
      const err = await res.text().catch(() => '');
      throw new Error(`MiniMax API ${res.status}: ${err.substring(0, 200)}`);
    }

    const data = await res.json();
    const choice = data.choices?.[0] || {};
    const msg = choice.message || {};
    const raw = msg.content || '';
    const text = raw.replace(/<think>[\s\S]*?<\/think>/gi, '')
                    .replace(/^[\s\S]*?<\/think>/i, '')
                    .trim();

    if (!text) {
      const u = data.usage || {};
      throw new Error(
        `MiniMax returned no content (finish_reason=${choice.finish_reason || 'none'}, ` +
        `reasoning_tokens=${u.completion_tokens_details?.reasoning_tokens ?? '?'}, ` +
        `completion_tokens=${u.completion_tokens ?? '?'}, ` +
        `reasoning_chars=${(msg.reasoning_content || '').length})`
      );
    }

    return {
      text,
      usage: {
        inputTokens: data.usage?.prompt_tokens || 0,
        outputTokens: data.usage?.completion_tokens || 0,
      },
      model: data.model || this.model,
      finishReason: choice.finish_reason || null,
    };
  }
}
