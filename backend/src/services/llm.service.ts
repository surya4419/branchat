import { GoogleGenAI, Content } from '@google/genai';
import { config } from '../config/environment';
import { logger } from '../utils/logger';
import { LLMMessage, StreamingOptions } from '../types';
import { metricsService } from './metrics.service';
import { parseJsonLoose, estimateTokens, tokenize } from '../utils/text';

export interface ChatCompletionOptions {
  temperature?: number;
  maxTokens?: number;
  signal?: AbortSignal;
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
  transcribeAudio(audio: Buffer, mimeType: string): Promise<string>;
  extractTextFromFile(file: Buffer, mimeType: string): Promise<string>;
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

export class GeminiProvider implements LLMProvider {
  private ai: GoogleGenAI;

  constructor() {
    if (!config.gemini.apiKey) {
      throw new Error('Gemini API key is required');
    }
    this.ai = new GoogleGenAI({ apiKey: config.gemini.apiKey });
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
      const response = await this.ai.models.generateContent({
        model: config.gemini.model,
        contents,
        config: this.generationConfig(options, systemInstruction),
      });

      const text = response.text;
      if (!text) {
        throw new Error('No content received from Gemini');
      }

      const inputChars = messages.reduce((sum, m) => sum + m.content.length, 0);
      metricsService.logTokenUsage({
        totalTokens: Math.ceil(inputChars / 4) + estimateTokens(text),
        model: config.gemini.model,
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
      const stream = await this.ai.models.generateContentStream({
        model: config.gemini.model,
        contents,
        config: this.generationConfig(options, systemInstruction),
      });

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
      { temperature: 0.3, maxTokens: 8192 }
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
      const response = await this.ai.models.embedContent({
        model: config.gemini.embeddingModel,
        contents: text.slice(0, 8000),
        config: { outputDimensionality: config.gemini.embeddingDimensions },
      });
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

  /** Transcribe recorded speech with Gemini's native audio understanding. */
  async transcribeAudio(audio: Buffer, mimeType: string): Promise<string> {
    try {
      const response = await this.ai.models.generateContent({
        model: config.gemini.model,
        contents: [
          {
            role: 'user',
            parts: [
              { inlineData: { mimeType, data: audio.toString('base64') } },
              {
                text:
                  'Transcribe this audio verbatim. Return only the spoken words as plain text, with natural punctuation. If there is no speech, return an empty string.',
              },
            ],
          },
        ],
        config: { temperature: 0 },
      });
      return (response.text ?? '').trim();
    } catch (error) {
      logger.error('Audio transcription failed', { error });
      throw new Error(
        `Audio transcription failed: ${friendlyError(error)}`
      );
    }
  }

  /** Extract text from a scanned PDF or image using Gemini's document understanding. */
  async extractTextFromFile(file: Buffer, mimeType: string): Promise<string> {
    try {
      const response = await this.ai.models.generateContent({
        model: config.gemini.model,
        contents: [
          {
            role: 'user',
            parts: [
              { inlineData: { mimeType, data: file.toString('base64') } },
              {
                text:
                  'Extract all readable text from this document, preserving reading order. Return only the extracted text, with no commentary.',
              },
            ],
          },
        ],
        config: { temperature: 0, maxOutputTokens: Math.max(config.gemini.maxTokens, 16384) },
      });
      return (response.text ?? '').trim();
    } catch (error) {
      logger.error('Document text extraction failed', { error });
      throw new Error(
        `Document text extraction failed: ${friendlyError(error)}`
      );
    }
  }
}

export const llmService: LLMProvider = new GeminiProvider();
