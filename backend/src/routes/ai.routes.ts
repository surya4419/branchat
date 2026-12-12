import { Router, RequestHandler } from 'express';
import multer from 'multer';
import { aiController } from '../controllers/ai.controller';
import { authenticate } from '../middleware/auth.middleware';
import { llmLimiter, restrictedMessageLimiter } from '../middleware/rateLimiter';
import { fail } from '../utils/http';

const router = Router();

// Audio is held in memory only for the duration of the transcription request.
const audioUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const allowed = ['audio/wav', 'audio/x-wav', 'audio/wave', 'audio/mpeg', 'audio/mp3', 'audio/ogg', 'audio/flac', 'audio/aac', 'audio/aiff'];
    if (allowed.includes(file.mimetype)) cb(null, true);
    else cb(Object.assign(new Error('Unsupported audio format'), { code: 'UNSUPPORTED_AUDIO' }));
  },
});

// Apply rate limiting to all AI routes
router.use(llmLimiter);

// Supports both registered users and guests
router.use(authenticate);
router.use(restrictedMessageLimiter);

/** Run the upload middleware and turn its errors into the standard 400 response. */
const receiveAudio: RequestHandler = (req, res, next) => {
  audioUpload.single('audio')(req, res, (error: unknown) => {
    if (!error) return next();
    const tooLarge = error instanceof multer.MulterError && error.code === 'LIMIT_FILE_SIZE';
    fail(res, 400, tooLarge ? 'AUDIO_TOO_LARGE' : 'UNSUPPORTED_AUDIO', tooLarge ? 'Audio must be 10 MB or smaller' : 'Unsupported audio format');
  });
};

router.post('/transcribe', receiveAudio, aiController.transcribe);

export { router as aiRoutes };
