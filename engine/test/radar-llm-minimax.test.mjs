// MiniMax provider — unit tests
import { describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import { MiniMaxProvider } from '../lib/llm/minimax.mjs';
import { createLLMProvider } from '../lib/llm/index.mjs';

describe('MiniMaxProvider', () => {
  it('should set defaults correctly', () => {
    const provider = new MiniMaxProvider({ apiKey: 'sk-test' });
    assert.equal(provider.name, 'minimax');
    assert.equal(provider.model, 'MiniMax-M3.1-Flash');
    assert.equal(provider.isConfigured, true);
  });

  it('should accept custom model', () => {
    const provider = new MiniMaxProvider({ apiKey: 'sk-test', model: 'custom-m3' });
    assert.equal(provider.model, 'custom-m3');
  });

  it('should report not configured without API key', () => {
    const savedKey = process.env.MINIMAX_API_KEY;
    const savedLlmKey = process.env.LLM_API_KEY;
    delete process.env.MINIMAX_API_KEY;
    delete process.env.LLM_API_KEY;
    try {
      const provider = new MiniMaxProvider({});
      assert.equal(provider.isConfigured, false);
    } finally {
      if (savedKey !== undefined) process.env.MINIMAX_API_KEY = savedKey;
      if (savedLlmKey !== undefined) process.env.LLM_API_KEY = savedLlmKey;
    }
  });

  it('should construct via createLLMProvider', () => {
    const provider = createLLMProvider({ provider: 'minimax', apiKey: 'sk-test' });
    assert.ok(provider);
    assert.equal(provider.name, 'minimax');
  });

  it('should parse completions correctly and strip think tags', async () => {
    const provider = new MiniMaxProvider({ apiKey: 'sk-test' });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = mock.fn(() =>
      Promise.resolve({
        ok: true,
        json: () => Promise.resolve({
          choices: [{ message: { content: '<think>some reasoning</think>{"ok":true}' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 20 },
          model: 'MiniMax-M3.1-Flash'
        })
      })
    );
    try {
      const res = await provider.complete('sys', 'user');
      assert.equal(res.text, '{"ok":true}');
      assert.equal(res.usage.inputTokens, 10);
      assert.equal(res.usage.outputTokens, 20);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('should throw on API error', async () => {
    const provider = new MiniMaxProvider({ apiKey: 'sk-test' });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = mock.fn(() =>
      Promise.resolve({ ok: false, status: 500, text: () => Promise.resolve('Server error') })
    );
    try {
      await assert.rejects(
        () => provider.complete('sys', 'user'),
        /MiniMax API 500/
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
