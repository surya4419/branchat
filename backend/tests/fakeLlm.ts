/**
 * Deterministic stand-in for the Gemini-backed llmService, used by integration tests.
 * Embeddings are hashed bags of words, so texts that share words are similar.
 */
import { tokenize } from '../src/utils/text';
import { PDFDocument } from 'pdf-lib';

const DIMENSIONS = 128;

export function fakeEmbedding(text: string): number[] {
  const vector = new Array(DIMENSIONS).fill(0);
  for (const word of tokenize(text)) {
    let hash = 0;
    for (let i = 0; i < word.length; i++) hash = (hash * 31 + word.charCodeAt(i)) >>> 0;
    vector[hash % DIMENSIONS] += 1;
  }
  const norm = Math.sqrt(vector.reduce((s, v) => s + v * v, 0)) || 1;
  return vector.map((v) => v / norm);
}

export interface LlmCall {
  kind: 'chat' | 'stream' | 'summary' | 'extract' | 'overview';
  messages?: { role: string; content: string }[];
  text?: string;
}

export function createFakeLlm() {
  const calls: LlmCall[] = [];
  let failNext = false;

  const lastUser = (messages: { role: string; content: string }[]) =>
    [...messages].reverse().find((m) => m.role === 'user')?.content ?? '';

  const fake = {
    calls,
    failNextChat() {
      failNext = true;
    },
    reset() {
      calls.length = 0;
      failNext = false;
    },
    async chatCompletion(messages: { role: string; content: string }[]) {
      calls.push({ kind: 'chat', messages });
      if (failNext) {
        failNext = false;
        throw new Error('simulated model failure');
      }
      return `Reply to: ${lastUser(messages)}`;
    },
    async *chatCompletionStream(messages: { role: string; content: string }[]) {
      calls.push({ kind: 'stream', messages });
      if (failNext) {
        failNext = false;
        throw new Error('simulated model failure');
      }
      const words = `Streamed reply to: ${lastUser(messages)}`.split(' ');
      for (const word of words) yield `${word} `;
    },
    async summarizeText(text: string) {
      calls.push({ kind: 'summary', text });
      const userLines = text
        .split('\n')
        .filter((l) => l.startsWith('User: '))
        .map((l) => l.slice(6));
      const branches = text
        .split('\n')
        .map((l) => /^\d+\. Sub-chat about: "([^"]+)"/.exec(l)?.[1])
        .filter((b): b is string => !!b);
      return {
        summary: `Discussed ${userLines.join(' and ')}${branches.length ? `; branches: ${branches.join(', ')}` : ''}`,
        actions: ['Decide on approach'],
        artifacts: [`snippet for ${userLines[0] ?? 'topic'}`],
        keywords: Array.from(new Set(userLines.flatMap((l) => tokenize(l)))).slice(0, 5),
      };
    },
    async createEmbedding(text: string) {
      return fakeEmbedding(text);
    },
    async createEmbeddings(texts: string[]) {
      return texts.map((t) => fakeEmbedding(t));
    },
    async transcribeAudio(audio: Buffer, mimeType: string) {
      return `transcript of ${audio.length} bytes as ${mimeType}`;
    },
    /** Pages per extraction call before the fake reports that its output was cut off. */
    maxPagesPerExtraction: Infinity,
    async extractTextFromFile(file: Buffer, mimeType: string) {
      if (mimeType !== 'application/pdf') {
        calls.push({ kind: 'extract', text: mimeType });
        return { text: 'text extracted from image', truncated: false };
      }
      let pages = 0;
      try {
        pages = (await PDFDocument.load(file, { ignoreEncryption: true })).getPageCount();
      } catch {
        calls.push({ kind: 'extract', text: 'unsplittable' });
        return { text: 'text extracted from scanned file', truncated: false };
      }
      calls.push({ kind: 'extract', text: String(pages) });
      const shown = Math.min(pages, fake.maxPagesPerExtraction);
      const text = Array.from({ length: shown }, (_, i) => `--- Page ${i + 1} ---\nscanned text of local page ${i + 1} of ${pages}`).join('\n');
      return { text, truncated: shown < pages };
    },
    async summarizeDocument(filename: string, text: string) {
      calls.push({ kind: 'overview', text });
      return `Overview of ${filename}: ${text.slice(0, 60)}`;
    },
  };
  return fake;
}

export type FakeLlm = ReturnType<typeof createFakeLlm>;
