import { Request, Response } from 'express';
import { llmService } from '../services/llm.service';
import { logger } from '../utils/logger';

export class AIController {
  /**
   * Transcribe recorded speech to text with Gemini (voice input in the chat box).
   * POST /api/ai/transcribe (multipart form field "audio")
   */
  async transcribe(req: Request, res: Response): Promise<void> {
    try {
      if (!req.file) {
        res.status(400).json({ error: 'Audio file is required' });
        return;
      }
      const text = await llmService.transcribeAudio(req.file.buffer, req.file.mimetype);
      res.json({ text });
    } catch (error) {
      logger.error('Transcription failed', { error, userId: req.user?.userId });
      res.status(500).json({
        error: 'Failed to transcribe audio',
        message: error instanceof Error ? error.message : 'Unknown error',
      });
    }
  }
}

export const aiController = new AIController();
