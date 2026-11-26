import { Request, Response } from 'express';
import { llmService } from '../services/llm.service';
import { logger } from '../utils/logger';
import { fail, ok } from '../utils/http';
import { wavRms, SILENCE_RMS } from '../utils/audio';

export class AIController {
  /**
   * Transcribe recorded speech to text with Gemini (voice input in the chat box).
   * POST /api/ai/transcribe (multipart form field "audio")
   * Response: { success: true, data: { text } }
   */
  async transcribe(req: Request, res: Response): Promise<void> {
    try {
      if (!req.file) {
        fail(res, 400, 'AUDIO_REQUIRED', 'Audio file is required');
        return;
      }
      const level = wavRms(req.file.buffer);
      if (level !== null && level < SILENCE_RMS) {
        // Silence: Gemini would make something up, so do not ask it.
        ok(res, { text: '' });
        return;
      }
      const text = await llmService.transcribeAudio(req.file.buffer, req.file.mimetype);
      ok(res, { text });
    } catch (error) {
      logger.error('Transcription failed', { error, userId: req.user?.userId });
      fail(res, 502, 'TRANSCRIPTION_FAILED', error instanceof Error ? error.message : 'Failed to transcribe audio');
    }
  }
}

export const aiController = new AIController();
