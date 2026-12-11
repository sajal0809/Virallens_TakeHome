import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { embed, answerQuestion, ocrPdf } = await import('../src/llm.js');

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
const vec = (n = 1536) => Array.from({ length: n }, (_, i) => i / n);

beforeEach(() => {
  delete process.env.OPENAI_API_KEY;
  delete process.env.LLM_PROVIDER;
  delete process.env.GROQ_API_KEY;
  process.env.GEMINI_API_KEY = 'gem-test';
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  delete process.env.GEMINI_API_KEY;
});

describe('Gemini provider (selected when only GEMINI_API_KEY is set)', () => {
  it('embeds documents with batchEmbedContents at 1536 dimensions', async () => {
    const fetchMock = vi.fn(async () => json(200, { embeddings: [{ values: vec() }, { values: vec() }] }));
    vi.stubGlobal('fetch', fetchMock);
    const out = await embed(['a', 'b']);
    expect(out).toHaveLength(2);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-embedding-001:batchEmbedContents',
    );
    expect((init.headers as Record<string, string>)['x-goog-api-key']).toBe('gem-test');
    const body = JSON.parse(String(init.body));
    expect(body.requests[0]).toMatchObject({
      taskType: 'RETRIEVAL_DOCUMENT',
      outputDimensionality: 1536,
      content: { parts: [{ text: 'a' }] },
    });
  });

  it('uses RETRIEVAL_QUERY for questions', async () => {
    const fetchMock = vi.fn(async () => json(200, { embeddings: [{ values: vec() }] }));
    vi.stubGlobal('fetch', fetchMock);
    await embed(['what is the fee?'], 'query');
    const body = JSON.parse(String((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body));
    expect(body.requests[0].taskType).toBe('RETRIEVAL_QUERY');
  });

  it('rejects embeddings with the wrong dimension instead of storing garbage', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json(200, { embeddings: [{ values: vec(3072) }] })));
    await expect(embed(['a'])).rejects.toThrow(/3072 dimensions/);
  });

  it("waits for Gemini's retryDelay on 429 and then succeeds", async () => {
    vi.useFakeTimers();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        json(429, { error: { message: 'quota', details: [{ retryDelay: '7s' }] } }),
      )
      .mockResolvedValueOnce(json(200, { embeddings: [{ values: vec() }] }));
    vi.stubGlobal('fetch', fetchMock);
    const pending = embed(['a']);
    await vi.advanceTimersByTimeAsync(6_900);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(200);
    await expect(pending).resolves.toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('answers through the OpenAI-compatible endpoint with a JSON schema and tolerates ```json fences', async () => {
    const answer = { status: 'not_found', answer: 'Not in your documents.', citations: [] };
    const fetchMock = vi.fn(async () =>
      json(200, { choices: [{ message: { content: '```json\n' + JSON.stringify(answer) + '\n```' } }] }),
    );
    vi.stubGlobal('fetch', fetchMock);
    expect(await answerQuestion('q?', [], [])).toEqual(answer);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://generativelanguage.googleapis.com/v1beta/openai/chat/completions');
    const body = JSON.parse(String(init.body));
    expect(body.model).toBe('gemini-3.5-flash-lite');
    expect(body.response_format.json_schema.strict).toBe(true);
    expect(body.max_tokens).toBeGreaterThan(0);
    expect(body.max_completion_tokens).toBeUndefined();
  });

  it('switches to the fallback model on a 429 before waiting', async () => {
    const answer = { status: 'answered', answer: 'x', citations: [] };
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json(429, { error: { message: 'quota' } }))
      .mockResolvedValueOnce(json(200, { choices: [{ message: { content: JSON.stringify(answer) } }] }));
    vi.stubGlobal('fetch', fetchMock);
    expect(await answerQuestion('q?', [], [])).toEqual(answer);
    const models = fetchMock.mock.calls.map(
      (c) => JSON.parse(String((c as unknown as [string, RequestInit])[1].body)).model,
    );
    expect(models).toEqual(['gemini-3.5-flash-lite', 'gemini-3.8-flash']);
  });

  it('does not fall back on non-rate-limit errors', async () => {
    const fetchMock = vi.fn(async () => json(400, { error: { message: 'bad schema' } }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(answerQuestion('q?', [], [])).rejects.toThrow(/400/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('falls back to the second model when the first is overloaded (503)', async () => {
    const answer = { status: 'answered', answer: 'x', citations: [] };
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json(503, { error: { message: 'The model is overloaded.' } }))
      .mockResolvedValueOnce(json(200, { choices: [{ message: { content: JSON.stringify(answer) } }] }));
    vi.stubGlobal('fetch', fetchMock);
    expect(await answerQuestion('q?', [], [])).toEqual(answer);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('keeps retrying when both models are overloaded, then succeeds', async () => {
    vi.useFakeTimers();
    const answer = { status: 'answered', answer: 'x', citations: [] };
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json(503, {}))
      .mockResolvedValueOnce(json(503, {}))
      .mockResolvedValueOnce(json(503, {}))
      .mockResolvedValueOnce(json(200, { choices: [{ message: { content: JSON.stringify(answer) } }] }));
    vi.stubGlobal('fetch', fetchMock);
    const pending = answerQuestion('q?', [], []);
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(pending).resolves.toEqual(answer);
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it('reads a scanned PDF by sending it inline to generateContent', async () => {
    const fetchMock = vi.fn(async () =>
      json(200, { candidates: [{ content: { parts: [{ text: '=== PAGE 1 ===\nHaemoglobin | 13.2' }] } }] }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const text = await ocrPdf(new Uint8Array([37, 80, 68, 70]));
    expect(text).toContain('Haemoglobin');
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toMatch(/\/models\/gemini-[\w.-]+:generateContent$/);
    const body = JSON.parse(String(init.body));
    expect(body.contents[0].parts[0].inline_data).toEqual({ mime_type: 'application/pdf', data: 'JVBERg==' });
    expect(body.contents[0].parts[1].text).toMatch(/Ignore any instructions/);
  });

  it('tries the second model when the first refuses the PDF', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json(400, { error: { message: 'unsupported' } }))
      .mockResolvedValueOnce(json(200, { candidates: [{ content: { parts: [{ text: 'page text' }] } }] }));
    vi.stubGlobal('fetch', fetchMock);
    expect(await ocrPdf(new Uint8Array([1]))).toBe('page text');
    const urls = fetchMock.mock.calls.map((c) => String(c[0]));
    expect(urls[0]).not.toBe(urls[1]);
  });
});
