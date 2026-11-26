import { GoogleGenAI, Content } from '@google/genai';
import { config } from '../config/environment';
import { logger } from '../utils/logger';
import { LLMMessage, StreamingOptions } from '../types';
import { metricsService } from './metrics.service';
import { parseJsonLoose, estimateTokens, tokenize } from '../utils/text';

export interface ChatCompletionOptions {
  /** Defaults to GEMINI_MODEL. */
  model?: string;
  temperature?: number;
  maxTokens?: number;
  signal?: AbortSignal;
}

/** Text Gemini read from a file. `truncated` means it ran out of output space before the end. */
export interface ExtractionResult {
  text: string;
  truncated: boolean;
}

export interface SummaryResult {
  summary: string;
  actions: string[];
  artifacts: string[];
  keywords: string[];
}

export interface LLMProvider {
  chatCompletion(messages: LLMMessage[], options?: ChatCompletionOptions): Promise<string>;
  chatCompletionStream(
    messages: LLMMessage[],
    options?: ChatCompletionOptions & StreamingOptions
  ): AsyncGenerator<string>;
  summarizeText(text: string): Promise<SummaryResult>;
  createEmbedding(text: string): Promise<number[]>;
  createEmbeddings(texts: string[]): Promise<Array<number[] | undefined>>;
  transcribeAudio(audio: Buffer, mimeType: string): Promise<string>;
  extractTextFromFile(file: Buffer, mimeType: string, pageCount?: number): Promise<ExtractionResult>;
  summarizeDocument(filename: string, text: string): Promise<string>;
}

/**
 * The Gemini SDK reports API failures as an Error whose message is itself a JSON document
 * (sometimes nested). Pull out the human-readable part for logs and for the user.
 */
export function friendlyError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error ?? 'Unknown error');
  let message = raw;
  for (let depth = 0; depth < 3; depth++) {
    const parsed = parseJsonLoose<{ error?: { message?: string }; message?: string }>(message);
    const inner = parsed?.error?.message ?? parsed?.message;
    if (typeof inner !== 'string' || inner === message) break;
    message = inner;
  }
  return message.replace(/\s+/g, ' ').trim().slice(0, 300) || 'Unknown error';
}
/**
 * Convert provider-neutral messages to the Gemini wire format.
 * - system messages become the systemInstruction
 * - assistant maps to "model", everything else to "user"
 * - consecutive messages with the same role are merged
 * - the conversation always starts with a user turn
 */
export function toGeminiRequest(messages: LLMMessage[]): {
  systemInstruction?: string;
  contents: Content[];
} {
  const system: string[] = [];
  const contents: Content[] = [];

  for (const msg of messages) {
    if (!msg.content || !msg.content.trim()) continue;

    if (msg.role === 'system') {
      system.push(msg.content);
      continue;
    }

    const role = msg.role === 'assistant' ? 'model' : 'user';
    const last = contents[contents.length - 1];
    if (last && last.role === role) {
      last.parts = [{ text: `${last.parts?.[0]?.text ?? ''}\n\n${msg.content}` }];
    } else {
      contents.push({ role, parts: [{ text: msg.content }] });
    }
  }

  if (contents.length === 0) {
    throw new Error('Message content cannot be empty');
  }
  if (contents[0].role === 'model') {
    contents.unshift({ role: 'user', parts: [{ text: '(conversation start)' }] });
  }

  return {
    systemInstruction: system.length > 0 ? system.join('\n\n') : undefined,
    contents,
  };
}

/** Errors worth retrying: rate limits and temporary server problems. */
function isTransient(error: unknown): boolean {
  const status = (error as { status?: number })?.status;
  return status === 429 || status === 500 || status === 503 || status === 504;
}

/** Seconds Gemini asks us to wait, if it says (for example "retryDelay": "17s"). */
function retryDelayMs(error: unknown): number | null {
  const match = /retry(?:Delay)?\D{0,6}(\d+(?:\.\d+)?)s/i.exec(error instanceof Error ? error.message : String(error));
  return match ? Math.ceil(parseFloat(match[1]) * 1000) : null;
}

const TRANSCRIBE_TIMEOUT_MS = 60000;
/** Gemini accepts up to 100 texts in one embedding request. */
const EMBED_BATCH_SIZE = 100;

/** Reject if a call takes longer than \`ms\` (the Interactions API can otherwise wait indefinitely). */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(Object.assign(new Error(`Timed out after ${ms} ms`), { status: 504 })), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      }
    );
  });
}

const RETRY_ATTEMPTS = 3;
const MAX_RETRY_WAIT_MS = 20000;

/**
 * Run a Gemini call, retrying rate-limit and temporary server errors with backoff.
 * Gives up early when Gemini asks for a longer wait than we are willing to hold a request for.
 */
export async function withRetry<T>(fn: () => Promise<T>, label: string): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (error) {
      if (!isTransient(error) || attempt >= RETRY_ATTEMPTS) throw error;
      const wait = retryDelayMs(error) ?? 1000 * 2 ** attempt;
      if (wait > MAX_RETRY_WAIT_MS) throw error;
      logger.warn('Gemini call failed, retrying', { label, attempt, waitMs: wait, status: (error as { status?: number }).status });
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
  }
}

export class GeminiProvider implements LLMProvider {
  private ai: GoogleGenAI;
  /** The Interactions API (used by the transcription model) is served on v1beta. */
  private aiBeta: GoogleGenAI;

  constructor() {
    if (!config.gemini.apiKey) {
      throw new Error('Gemini API key is required');
    }
    this.ai = new GoogleGenAI({ apiKey: config.gemini.apiKey });
    this.aiBeta = new GoogleGenAI({ apiKey: config.gemini.apiKey, httpOptions: { apiVersion: 'v1beta' } });
  }

  private generationConfig(options: ChatCompletionOptions, systemInstruction?: string) {
    const temperature = options.temperature ?? config.gemini.temperature;
    return {
      systemInstruction,
      maxOutputTokens: options.maxTokens ?? config.gemini.maxTokens,
      ...(temperature !== undefined ? { temperature } : {}),
      ...(options.signal ? { abortSignal: options.signal } : {}),
    };
  }

  async chatCompletion(messages: LLMMessage[], options: ChatCompletionOptions = {}): Promise<string> {
    try {
      const { systemInstruction, contents } = toGeminiRequest(messages);
      const response = await withRetry(
        () =>
          this.ai.models.generateContent({
            model: options.model ?? config.gemini.model,
            contents,
            config: this.generationConfig(options, systemInstruction),
          }),
        'chat'
      );

      const text = response.text;
      if (!text) {
        throw new Error('No content received from Gemini');
      }

      const inputChars = messages.reduce((sum, m) => sum + m.content.length, 0);
      metricsService.logTokenUsage({
        totalTokens: Math.ceil(inputChars / 4) + estimateTokens(text),
        model: options.model ?? config.gemini.model,
        operation: 'chat',
      });

      return text;
    } catch (error) {
      logger.error('Gemini chat completion failed', { error });
      throw new Error(
        `Gemini chat completion failed: ${friendlyError(error)}`
      );
    }
  }

  async *chatCompletionStream(
    messages: LLMMessage[],
    options: ChatCompletionOptions & StreamingOptions = {}
  ): AsyncGenerator<string> {
    try {
      const { systemInstruction, contents } = toGeminiRequest(messages);
      // Retries only cover opening the stream. Once tokens flow, a failure is reported to the user.
      const stream = await withRetry(
        () =>
          this.ai.models.generateContentStream({
            model: config.gemini.model,
            contents,
            config: this.generationConfig(options, systemInstruction),
          }),
        'stream'
      );

      let full = '';
      for await (const chunk of stream) {
        const text = chunk.text;
        if (!text) continue;
        full += text;
        options.onToken?.(text);
        yield text;
      }

      if (!full) {
        throw new Error('No content received from Gemini');
      }

      options.onComplete?.(full);
      const inputChars = messages.reduce((sum, m) => sum + m.content.length, 0);
      metricsService.logTokenUsage({
        totalTokens: Math.ceil(inputChars / 4) + estimateTokens(full),
        model: config.gemini.model,
        operation: 'chat',
      });
    } catch (error) {
      logger.error('Gemini streaming failed', { error });
      const wrapped = new Error(
        `Gemini streaming failed: ${friendlyError(error)}`
      );
      options.onError?.(wrapped);
      throw wrapped;
    }
  }

  async summarizeText(text: string): Promise<SummaryResult> {
    const prompt = `Analyze the following conversation transcript and respond with a JSON object with exactly these fields:
- "summary": a concise but complete overview of what was discussed, including any concrete facts, definitions, numbers and conclusions worth remembering (max ~200 words)
- "actions": an array of specific decisions or action items (empty array if none)
- "artifacts": an array of concrete deliverables mentioned or produced, such as code snippets, documents, names, commands or formulas (empty array if none)
- "keywords": an array of 3-10 important keywords or topics for future retrieval

Transcript:
${text}`;

    const raw = await this.chatCompletion(
      [
        {
          role: 'system',
          content:
            'You create structured summaries of conversations. Respond with valid JSON only, no markdown.',
        },
        { role: 'user', content: prompt },
      ],
      // Generous cap: thinking models spend part of the output budget on reasoning before the JSON.
      { model: config.gemini.summaryModel, temperature: 0.3, maxTokens: 8192 }
    );

    const parsed = parseJsonLoose<Partial<SummaryResult>>(raw);
    if (parsed && typeof parsed.summary === 'string' && parsed.summary.trim()) {
      const asStrings = (value: unknown): string[] =>
        Array.isArray(value) ? value.map((v) => String(v).trim()).filter(Boolean) : [];
      return {
        summary: parsed.summary.trim(),
        actions: asStrings(parsed.actions),
        artifacts: asStrings(parsed.artifacts),
        keywords: asStrings(parsed.keywords).map((k) => k.toLowerCase()),
      };
    }

    logger.warn('Summary was not valid JSON, using plain-text fallback');
    const plain = raw.replace(/```[a-z]*|```/gi, '').trim();
    return {
      summary: plain.slice(0, 1500),
      actions: [],
      artifacts: [],
      keywords: Array.from(new Set(tokenize(plain))).slice(0, 10),
    };
  }

  async createEmbedding(text: string): Promise<number[]> {
    try {
      const response = await withRetry(() => this.ai.models.embedContent({
        model: config.gemini.embeddingModel,
        contents: text.slice(0, 8000),
        config: { outputDimensionality: config.gemini.embeddingDimensions },
      }), 'embedding');
      const values = response.embeddings?.[0]?.values;
      if (!values || values.length === 0) {
        throw new Error('No embedding received from Gemini');
      }

      metricsService.logTokenUsage({
        totalTokens: estimateTokens(text),
        model: config.gemini.embeddingModel,
        operation: 'embedding',
      });
      return values;
    } catch (error) {
      logger.error('Embedding creation failed', { error });
      throw new Error(
        `Embedding creation failed: ${friendlyError(error)}`
      );
    }
  }

  /**
   * Embed many texts with as few requests as possible (up to 100 texts per request).
   * Returns one entry per text, in order. If a batch fails, that batch and the rest come back
   * undefined, so callers can still store the items and find them by keywords.
   */
  async createEmbeddings(texts: string[]): Promise<Array<number[] | undefined>> {
    const results: Array<number[] | undefined> = new Array(texts.length).fill(undefined);
    for (let start = 0; start < texts.length; start += EMBED_BATCH_SIZE) {
      const batch = texts.slice(start, start + EMBED_BATCH_SIZE).map((t) => t.slice(0, 8000));
      try {
        const response = await withRetry(
          () =>
            this.ai.models.embedContent({
              model: config.gemini.embeddingModel,
              contents: batch,
              config: { outputDimensionality: config.gemini.embeddingDimensions },
            }),
          'embedding-batch'
        );
        response.embeddings?.forEach((e, i) => {
          if (e.values && e.values.length > 0) results[start + i] = e.values;
        });
        metricsService.logTokenUsage({
          totalTokens: batch.reduce((sum, t) => sum + estimateTokens(t), 0),
          model: config.gemini.embeddingModel,
          operation: 'embedding',
        });
      } catch (error) {
        logger.warn('Batch embedding failed; remaining items will be keyword-searchable only', {
          embedded: start,
          total: texts.length,
          error: friendlyError(error),
        });
        break;
      }
    }
    return results;
  }

  /**
   * Transcribe recorded speech to text.
   *
   * Uses Gemini's dedicated speech-to-text model (GEMINI_TRANSCRIBE_MODEL) in "smart" mode, which
   * removes filler words and applies punctuation, with TRANSCRIBE_LANGUAGE (English by default) as
   * the language hint. `store: false` keeps Google from storing the recording as an interaction.
   * If that model is not available to the API key, falls back to the general chat model.
   */
  async transcribeAudio(audio: Buffer, mimeType: string): Promise<string> {
    const language = config.gemini.transcribeLanguage;
    try {
      const response = await withRetry(
        () =>
          withTimeout(
            this.aiBeta.interactions.create({
              model: config.gemini.transcribeModel,
              input: [{ type: 'audio', data: audio.toString('base64'), mime_type: mimeType as never }],
              generation_config: {
                transcription_config: { mode: 'smart', ...(language ? { language_codes: [language] } : {}) },
              },
              store: false,
            }),
            TRANSCRIBE_TIMEOUT_MS
          ),
        'transcribe'
      );
      return (response.output_text ?? '').trim();
    } catch (error) {
      const status = (error as { status?: number }).status;
      if (status !== 400 && status !== 403 && status !== 404) {
        logger.error('Audio transcription failed', { error });
        throw new Error(`Audio transcription failed: ${friendlyError(error)}`);
      }
      logger.warn('Transcription model unavailable, falling back to the chat model', { status, model: config.gemini.transcribeModel });
    }

    try {
      const response = await withRetry(
        () =>
          this.ai.models.generateContent({
            model: config.gemini.model,
            contents: [
              {
                role: 'user',
                parts: [
                  { inlineData: { mimeType, data: audio.toString('base64') } },
                  {
                    text: `Transcribe this ${language ? `${language} ` : ''}speech in English, word for word. Return only the spoken words as plain text with natural punctuation. If there is no speech, return an empty string.`,
                  },
                ],
              },
            ],
            config: { temperature: 0 },
          }),
        'transcribe-fallback'
      );
      return (response.text ?? '').trim();
    } catch (error) {
      logger.error('Audio transcription failed', { error });
      throw new Error(`Audio transcription failed: ${friendlyError(error)}`);
    }
  }

  /**
   * Read the text of a scanned PDF (or a part of one) or an image with Gemini.
   * For PDFs each page is introduced by a "--- Page N ---" line, numbered from 1 within this file.
   * `truncated` is true when Gemini stopped because its output limit was reached, in which case
   * the caller should retry with fewer pages.
   */
  async extractTextFromFile(file: Buffer, mimeType: string, pageCount?: number): Promise<ExtractionResult> {
    const instruction =
      mimeType === 'application/pdf'
        ? `Extract all readable text from this PDF${pageCount ? ` (it has ${pageCount} page${pageCount === 1 ? '' : 's'})` : ''}, preserving reading order. Start each page with a line of the form "--- Page N ---", numbering pages from 1. Return only the extracted text and those page lines, with no commentary.`
        : 'Extract all readable text from this image, in whatever language it is written, preserving reading order. Return only the extracted text, with no commentary.';
    try {
      const response = await withRetry(
        () =>
          this.ai.models.generateContent({
            model: config.gemini.model,
            contents: [{ role: 'user', parts: [{ inlineData: { mimeType, data: file.toString('base64') } }, { text: instruction }] }],
            config: { temperature: 0, maxOutputTokens: Math.max(config.gemini.maxTokens, 16384) },
          }),
        'extract'
      );
      const finishReason = String(response.candidates?.[0]?.finishReason ?? '');
      return { text: (response.text ?? '').trim(), truncated: finishReason === 'MAX_TOKENS' };
    } catch (error) {
      logger.error('Document text extraction failed', { error });
      throw new Error(`Document text extraction failed: ${friendlyError(error)}`);
    }
  }

  /**
   * A short overview of a long document, written once at upload, for answering questions about
   * the document as a whole without sending its full text every time.
   */
  async summarizeDocument(filename: string, text: string): Promise<string> {
    const reply = await this.chatCompletion(
      [
        {
          role: 'system',
          content:
            'You write overviews of documents for an assistant that will answer questions about them. Plain text, no markdown headings.',
        },
        {
          role: 'user',
          content: `Write an overview of the document "${filename}" in 200-400 words: what it is, its main sections or topics (with page numbers where the text marks pages as "--- Page N ---"), and its most important facts, figures and definitions.\n\n${text}`,
        },
      ],
      { model: config.gemini.summaryModel, temperature: 0.2, maxTokens: 2048 }
    );
    return reply.trim();
  }
}

export const llmService: LLMProvider = new GeminiProvider();
