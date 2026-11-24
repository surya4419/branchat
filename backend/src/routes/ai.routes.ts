import { Router } from 'express';
import multer from 'multer';
import { aiController } from '../controllers/ai.controller';
import { authenticate } from '../middleware/auth.middleware';
import { llmLimiter } from '../middleware/rateLimiter';

const router = Router();

// Audio is held in memory only for the duration of the transcription request.
const audioUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const allowed = ['audio/wav', 'audio/x-wav', 'audio/wave', 'audio/mpeg', 'audio/mp3', 'audio/ogg', 'audio/flac', 'audio/aac', 'audio/aiff'];
    if (allowed.includes(file.mimetype)) cb(null, true);
    else cb(new Error('Unsupported audio format'));
  },
});

// Apply rate limiting to all AI routes
router.use(llmLimiter);

// Supports both registered users and guests
router.use(authenticate);

router.post('/transcribe', audioUpload.single('audio'), aiController.transcribe);

export { router as aiRoutes };
