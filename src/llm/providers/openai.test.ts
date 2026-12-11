import { afterEach, describe, expect, it, vi } from 'vitest'
import { OpenAIProvider, estimateInputTokens, supportsReasoningEffort, toOpenAIMessages } from './openai.js'
import type { ProviderRequest } from '../middleware.js'

function request(over: Partial<ProviderRequest> = {}): ProviderRequest {
  return {
    messages: [{ role: 'user', content: 'hi' }],
    model: 'gpt-5.4-mini',
    temperature: 0.7,
    max_tokens: 1000,
    top_p: 1,
    ...over,
  }
}

function mockFetch(reply: Record<string, unknown>) {
  const calls: Array<Record<string, unknown>> = []
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init: { body: string }) => {
    calls.push(JSON.parse(init.body))
    return { ok: true, json: async () => reply, text: async () => JSON.stringify(reply) }
  }))
  return calls
}

afterEach(() => vi.unstubAllGlobals())

describe('supportsReasoningEffort', () => {
  it('knows reasoning models', () => {
    for (const m of ['gpt-5.4-mini', 'gpt-5', 'gpt-6.1-sol', 'o3', 'o4-mini']) expect(supportsReasoningEffort(m)).toBe(true)
    for (const m of ['gpt-4.1-mini', 'gpt-4o', 'claude-haiku-5-5', 'llama-3']) expect(supportsReasoningEffort(m)).toBe(false)
  })
})

describe('toOpenAIMessages', () => {
  it('turns a tool exchange into tool_calls and tool messages', () => {
    const out = toOpenAIMessages(
      [
        { role: 'system', content: 'sys' },
        { role: 'user', content: 'save this' },
        {
          role: 'assistant',
          content: [
            { type: 'text', text: 'On it.' },
            { type: 'tool_use', id: 'call_1', name: 'save_note', input: { text: 'x' } },
            { type: 'tool_use', id: 'call_2', name: 'list_notes', input: {} },
          ],
        },
        {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'call_1', content: 'saved' },
            { type: 'tool_result', tool_use_id: 'call_2', content: 'boom', is_error: true },
          ],
        },
      ],
      (c) => c as unknown as Record<string, unknown>[]
    )
    expect(out).toEqual([
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'save this' },
      {
        role: 'assistant',
        content: 'On it.',
        tool_calls: [
          { id: 'call_1', type: 'function', function: { name: 'save_note', arguments: '{"text":"x"}' } },
          { id: 'call_2', type: 'function', function: { name: 'list_notes', arguments: '{}' } },
        ],
      },
      { role: 'tool', tool_call_id: 'call_1', content: 'saved' },
      { role: 'tool', tool_call_id: 'call_2', content: 'Error: boom' },
    ])
  })

  it('keeps other blocks next to tool results as a user message after them', () => {
    const out = toOpenAIMessages(
      [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c', content: 'r' }, { type: 'text', text: 'also' }] }],
      (c) => c as unknown as Record<string, unknown>[]
    )
    expect(out.map((m) => m.role)).toEqual(['tool', 'user'])
  })
})

describe('OpenAIProvider.complete', () => {
  it('sends effort, no temperature, schema; maps tool calls and cached usage', async () => {
    const calls = mockFetch({
      model: 'gpt-5.4-mini-2026-03-17',
      choices: [{
        finish_reason: 'tool_calls',
        message: { content: null, tool_calls: [{ type: 'function', id: 'c1', function: { name: 'save_note', arguments: '{"a":1}' } }] },
      }],
      usage: { prompt_tokens: 1000, completion_tokens: 50, prompt_tokens_details: { cached_tokens: 400 } },
    })
    const provider = new OpenAIProvider({ apiKey: 'k', baseUrl: 'https://example.invalid/v1' })
    const schema = { type: 'object', properties: { ok: { type: 'boolean' } } }
    const completion = await provider.complete(request({ effort: 'max', outputSchema: schema, stop_sequences: ['\nUser:'] }))
    const body = calls[0]!
    expect(body.reasoning_effort).toBe('high')
    expect(body.temperature).toBeUndefined()
    expect(body.stop).toBeUndefined()
    expect(body.max_completion_tokens).toBe(1000)
    expect(body.response_format).toEqual({ type: 'json_schema', json_schema: { name: 'reply', schema, strict: false } })
    expect(completion.stopReason).toBe('tool_use')
    expect(completion.content).toEqual([{ type: 'tool_use', id: 'c1', name: 'save_note', input: { a: 1 } }])
    expect(completion.usage).toMatchObject({ inputTokens: 600, outputTokens: 50, cacheReadTokens: 400 })
  })

  it('sends reasoning_effort none when the request carries tools', async () => {
    const calls = mockFetch({ model: 'gpt-5.4-mini', choices: [{ finish_reason: 'stop', message: { content: 'ok' } }] })
    const provider = new OpenAIProvider({ apiKey: 'k', baseUrl: 'https://example.invalid/v1' })
    await provider.complete(request({ effort: 'medium', tools: [{ name: 't', description: 'd', input_schema: { type: 'object' } }] }))
    expect(calls[0]!.reasoning_effort).toBe('none')
  })

  it('keeps temperature and stop for older chat models', async () => {
    const calls = mockFetch({ model: 'gpt-4.1-mini', choices: [{ finish_reason: 'stop', message: { content: 'ok' } }] })
    const provider = new OpenAIProvider({ apiKey: 'k', baseUrl: 'https://example.invalid/v1' })
    await provider.complete(request({ model: 'gpt-4.1-mini', effort: 'medium', stop_sequences: ['X'] }))
    expect(calls[0]!.temperature).toBe(0.7)
    expect(calls[0]!.stop).toEqual(['X'])
    expect(calls[0]!.reasoning_effort).toBeUndefined()
  })
})

describe('estimateInputTokens', () => {
  it('overestimates text and charges a fixed allowance per image', () => {
    const text = 'word '.repeat(400) // about 400 real tokens
    const est = estimateInputTokens(request({
      messages: [{ role: 'user', content: [{ type: 'text', text }, { type: 'image', source: { type: 'base64', data: 'A'.repeat(100000), media_type: 'image/png' } }] }],
    }))
    expect(est).toBeGreaterThan(400 + 2000)
    expect(est).toBeLessThan(5000) // the base64 data itself is not counted as text
  })
})
