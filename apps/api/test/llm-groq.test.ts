import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { answerQuestion, briefDocument, repairAnswer } = await import('../src/llm.js');

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const ok = (content: unknown) => json(200, { choices: [{ message: { content: JSON.stringify(content) } }] });
const answer = { status: 'answered', answer: 'Fast [S1].', citations: [{ source: 'S1', quote: 'fast' }] };
const urlOf = (call: unknown) => (call as [string])[0];
const bodyOf = (call: unknown) => JSON.parse(String((call as [string, RequestInit])[1].body));

beforeEach(() => {
  delete process.env.OPENAI_API_KEY;
  delete process.env.LLM_PROVIDER;
  process.env.GEMINI_API_KEY = 'gem-test';
  process.env.GROQ_API_KEY = 'gsk-test';
});
afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.GROQ_API_KEY;
  delete process.env.GEMINI_API_KEY;
});

describe('Groq answers first, Gemini as fallback', () => {
  it('sends the answer request to Groq with strict JSON schema and low reasoning', async () => {
    const fetchMock = vi.fn(async () => ok(answer));
    vi.stubGlobal('fetch', fetchMock);
    expect(await answerQuestion('q?', [], [])).toEqual(answer);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(urlOf(fetchMock.mock.calls[0])).toBe('https://api.groq.com/openai/v1/chat/completions');
    const body = bodyOf(fetchMock.mock.calls[0]);
    expect(body.model).toBe('openai/gpt-oss-120b');
    expect(body.response_format.json_schema.strict).toBe(true);
    expect(body.max_completion_tokens).toBeGreaterThan(0);
    expect(body.reasoning_effort).toBe('low');
    const auth = ((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].headers as Record<string, string>)
      .Authorization;
    expect(auth).toBe('Bearer gsk-test');
  });

  it("tries Groq's second model (its own quota) when the first is rate limited", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(json(429, { error: { message: 'limit' } })).mockResolvedValueOnce(ok(answer));
    vi.stubGlobal('fetch', fetchMock);
    expect(await answerQuestion('q?', [], [])).toEqual(answer);
    expect(urlOf(fetchMock.mock.calls[1])).toBe('https://api.groq.com/openai/v1/chat/completions');
    expect(bodyOf(fetchMock.mock.calls[1]).model).toBe('openai/gpt-oss-20b');
  });

  it('falls back to Gemini when both Groq models are rate limited', async () => {
    const limit = () => json(429, { error: { message: 'limit' } });
    const fetchMock = vi.fn().mockResolvedValueOnce(limit()).mockResolvedValueOnce(limit()).mockResolvedValueOnce(ok(answer));
    vi.stubGlobal('fetch', fetchMock);
    expect(await answerQuestion('q?', [], [])).toEqual(answer);
    expect(urlOf(fetchMock.mock.calls[2])).toBe('https://generativelanguage.googleapis.com/v1beta/openai/chat/completions');
    expect(bodyOf(fetchMock.mock.calls[2]).model).toBe('gemini-3.5-flash-lite');
  });

  it('document summaries go to Gemini first, keeping Groq for answers', async () => {
    const brief = { summary: 's', suggested_questions: [], contains_instructions_to_ai: false };
    const fetchMock = vi.fn(async () => ok(brief));
    vi.stubGlobal('fetch', fetchMock);
    expect(await briefDocument('t', 'text')).toEqual(brief);
    expect(urlOf(fetchMock.mock.calls[0])).toBe('https://generativelanguage.googleapis.com/v1beta/openai/chat/completions');
  });

  it('a summary still gets written by Groq if Gemini refuses it', async () => {
    const brief = { summary: 's', suggested_questions: [], contains_instructions_to_ai: false };
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json(400, { error: { message: 'gemini bad' } }))
      .mockResolvedValueOnce(json(400, { error: { message: 'gemini flash bad' } }))
      .mockResolvedValueOnce(ok(brief));
    vi.stubGlobal('fetch', fetchMock);
    expect(await briefDocument('t', 'text')).toEqual(brief);
    expect(urlOf(fetchMock.mock.calls[2])).toBe('https://api.groq.com/openai/v1/chat/completions');
  });

  it('falls back to Gemini even on a non-retryable Groq error (e.g. unsupported schema)', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json(400, { error: { message: 'json_schema not supported' } }))
      .mockResolvedValueOnce(ok(answer));
    vi.stubGlobal('fetch', fetchMock);
    expect(await answerQuestion('q?', [], [])).toEqual(answer);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('a bad Gemini request after Groq fails is reported, not retried forever', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json(400, { error: { message: 'groq bad' } }))
      .mockResolvedValueOnce(json(400, { error: { message: 'groq 20b bad' } }))
      .mockResolvedValueOnce(json(400, { error: { message: 'gemini bad' } }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(answerQuestion('q?', [], [])).rejects.toThrow(/gemini bad/);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('repair round tells the model exactly which quotes were rejected', async () => {
    const fetchMock = vi.fn(async () => ok(answer));
    vi.stubGlobal('fetch', fetchMock);
    const previous = { status: 'answered' as const, answer: 'x [S1]', citations: [{ source: 'S1', quote: 'paraphrased words' }] };
    await repairAnswer('What does he do?', [], [], previous);
    const msgs = bodyOf(fetchMock.mock.calls[0]).messages as { role: string; content: string }[];
    expect(msgs.at(-2)).toEqual({ role: 'assistant', content: JSON.stringify(previous) });
    expect(msgs.at(-1)?.content).toContain('[S1] "paraphrased words"');
    expect(msgs.at(-1)?.content).toContain('not_found');
  });
});
