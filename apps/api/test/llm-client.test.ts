import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

process.env.OPENAI_API_KEY = 'sk-test';
process.env.LLM_PROVIDER = 'openai';
const { embed, answerQuestion } = await import('../src/llm.js');

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

beforeEach(() => {
  process.env.OPENAI_API_KEY = 'sk-test';
  process.env.LLM_PROVIDER = 'openai';
  delete process.env.GROQ_API_KEY;
});
afterEach(() => vi.unstubAllGlobals());
const v = (x: number) => new Array<number>(1536).fill(x);

describe('OpenAI REST client', () => {
  it('sends embeddings requests with model, dimensions and auth, and keeps input order', async () => {
    const fetchMock = vi.fn(async () =>
      json(200, { data: [{ index: 1, embedding: v(2) }, { index: 0, embedding: v(1) }] }),
    );
    vi.stubGlobal('fetch', fetchMock);
    expect((await embed(['a', 'b'])).map((e) => e[0])).toEqual([1, 2]);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.openai.com/v1/embeddings');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer sk-test');
    expect(JSON.parse(String(init.body))).toMatchObject({
      model: 'text-embedding-3-small',
      dimensions: 1536,
      input: ['a', 'b'],
    });
  });

  it('retries on 429 and then succeeds', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json(429, { error: { message: 'slow down' } }))
      .mockResolvedValueOnce(json(200, { data: [{ index: 0, embedding: v(9) }] }));
    vi.stubGlobal('fetch', fetchMock);
    expect((await embed(['x']))[0]?.[0]).toBe(9);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('does not retry a bad API key', async () => {
    const fetchMock = vi.fn(async () => json(401, { error: { message: 'Incorrect API key' } }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(embed(['x'])).rejects.toThrow(/401.*Incorrect API key/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('requests strict structured output for answers and parses it', async () => {
    const answer = { status: 'answered', answer: 'Yes [S1].', citations: [{ source: 'S1', quote: 'yes' }] };
    const fetchMock = vi.fn(async () => json(200, { choices: [{ message: { content: JSON.stringify(answer) } }] }));
    vi.stubGlobal('fetch', fetchMock);
    const result = await answerQuestion('q?', [], []);
    expect(result).toEqual(answer);
    const body = JSON.parse(String((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body));
    expect(body.model).toBe('gpt-5.4-mini');
    expect(body.response_format.json_schema.strict).toBe(true);
    expect(body.messages[0].role).toBe('system');
  });
});
