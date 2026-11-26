import { escapeRegex, cosineSimilarity, parseJsonLoose, tokenize, truncate } from '../src/utils/text';

// The real llm.service module (no jest.mock here) is imported only for its pure helper.
process.env.MONGODB_URI = 'mongodb://localhost:27017/unused';
process.env.GEMINI_API_KEY = 'test-key';
process.env.JWT_SECRET = 'test-secret-test-secret';
process.env.LOG_LEVEL = 'error';

describe('text utils', () => {
  it('escapes regex metacharacters so user input is matched literally', () => {
    const input = '(a+)+$ [x] .* \\d';
    const re = new RegExp(escapeRegex(input));
    expect(re.test(`prefix ${input} suffix`)).toBe(true);
    expect(re.test('aaaa')).toBe(false);
  });

  it('computes cosine similarity', () => {
    expect(cosineSimilarity([1, 0], [1, 0])).toBeCloseTo(1);
    expect(cosineSimilarity([1, 0], [0, 1])).toBeCloseTo(0);
    expect(cosineSimilarity([1, 2], [1])).toBe(0);
    expect(cosineSimilarity([0, 0], [0, 0])).toBe(0);
  });

  it('parses JSON wrapped in markdown fences or prose', () => {
    expect(parseJsonLoose('{"a":1}')).toEqual({ a: 1 });
    expect(parseJsonLoose('```json\n{"a":2}\n```')).toEqual({ a: 2 });
    expect(parseJsonLoose('Here you go: {"a":3} hope it helps')).toEqual({ a: 3 });
    expect(parseJsonLoose('not json')).toBeNull();
  });

  it('tokenizes and drops stop words', () => {
    expect(tokenize('What is the Kubernetes pod?')).toEqual(['kubernetes', 'pod']);
  });

  it('truncates long text', () => {
    expect(truncate('abcdef', 3)).toBe('abc...');
    expect(truncate('abc', 3)).toBe('abc');
  });
});

describe('friendlyError', () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { friendlyError } = require('../src/services/llm.service');

  it('extracts the message from nested Gemini API error JSON', () => {
    const inner = JSON.stringify({ error: { code: 400, message: 'API key not valid. Please pass a valid API key.' } });
    const outer = new Error(JSON.stringify({ error: { message: inner, code: 400 } }));
    expect(friendlyError(outer)).toBe('API key not valid. Please pass a valid API key.');
  });

  it('passes plain errors through', () => {
    expect(friendlyError(new Error('boom'))).toBe('boom');
    expect(friendlyError('text')).toBe('text');
  });
});

describe('withRetry', () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { withRetry } = require('../src/services/llm.service');
  const rateLimited = (message = 'quota exceeded') => Object.assign(new Error(message), { status: 429 });

  it('retries a rate-limited call and returns the eventual result', async () => {
    let calls = 0;
    const result = await withRetry(async () => {
      calls++;
      if (calls < 2) throw rateLimited('Please retry in 0.01s');
      return 'ok';
    }, 'test');
    expect(result).toBe('ok');
    expect(calls).toBe(2);
  });

  it('does not retry permanent errors', async () => {
    let calls = 0;
    await expect(
      withRetry(async () => {
        calls++;
        throw Object.assign(new Error('bad key'), { status: 400 });
      }, 'test')
    ).rejects.toThrow('bad key');
    expect(calls).toBe(1);
  });

  it('gives up at once when Gemini asks for a long wait', async () => {
    let calls = 0;
    await expect(
      withRetry(async () => {
        calls++;
        throw rateLimited('"retryDelay": "45s"');
      }, 'test')
    ).rejects.toThrow();
    expect(calls).toBe(1);
  });
});

describe('capHistory', () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { capHistory } = require('../src/services/context.service');
  const msg = (content: string) => ({ role: 'assistant', content });

  it('cuts only messages older than the newest keepFull, and only if they are too long', () => {
    const input = [msg('x'.repeat(50)), msg('short'), msg('y'.repeat(50)), msg('z'.repeat(50))];
    const out = capHistory(input, 2, 10);
    expect(out[0].content.startsWith('x'.repeat(10))).toBe(true);
    expect(out[0].content).toContain('shortened');
    expect(out[1].content).toBe('short'); // old but already short
    expect(out[2].content).toBe('y'.repeat(50)); // newest two kept in full
    expect(out[3].content).toBe('z'.repeat(50));
  });

  it('leaves short histories alone', () => {
    const input = [msg('a'.repeat(100)), msg('b')];
    expect(capHistory(input, 10, 10)).toEqual(input);
  });
});

describe('toGeminiRequest', () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { toGeminiRequest } = require('../src/services/llm.service');

  it('moves system messages into systemInstruction and maps roles', () => {
    const { systemInstruction, contents } = toGeminiRequest([
      { role: 'system', content: 'be brief' },
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'hello' },
      { role: 'user', content: 'bye' },
    ]);
    expect(systemInstruction).toBe('be brief');
    expect(contents.map((c: any) => c.role)).toEqual(['user', 'model', 'user']);
  });

  it('merges consecutive same-role messages and starts with a user turn', () => {
    const { contents } = toGeminiRequest([
      { role: 'assistant', content: 'earlier answer' },
      { role: 'user', content: 'one' },
      { role: 'user', content: 'two' },
    ]);
    expect(contents[0].role).toBe('user');
    expect(contents).toHaveLength(3);
    expect(contents[2].parts[0].text).toBe('one\n\ntwo');
  });

  it('rejects an empty conversation', () => {
    expect(() => toGeminiRequest([{ role: 'system', content: 'only system' }])).toThrow();
  });
});
