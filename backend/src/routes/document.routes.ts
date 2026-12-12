import { Router, RequestHandler } from 'express';
import multer from 'multer';
import path from 'path';
import crypto from 'crypto';
import { documentController } from '../controllers/document.controller';
import { authenticate } from '../middleware/auth.middleware';
import { fail } from '../utils/http';
import { restrictedUploadLimiter } from '../middleware/rateLimiter';

const router = Router();

const MAX_UPLOAD_BYTES = 10 * 1024 * 1024; // 10 MB
const ALLOWED_TYPES = ['application/pdf', 'image/jpeg', 'image/jpg', 'image/png', 'image/gif', 'image/bmp'];

const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, path.join(__dirname, '../../uploads')),
    // A random name on disk; the original name is only kept as data, never used as a path.
    filename: (_req, file, cb) => cb(null, `${Date.now()}-${crypto.randomUUID()}${path.extname(file.originalname).toLowerCase()}`),
  }),
  limits: { fileSize: MAX_UPLOAD_BYTES, files: 1 },
  fileFilter: (_req, file, cb) => {
    if (ALLOWED_TYPES.includes(file.mimetype)) cb(null, true);
    else cb(Object.assign(new Error('Only PDF and image files (JPG, PNG, GIF, BMP) are allowed'), { code: 'UNSUPPORTED_FILE_TYPE' }));
  },
});

/** Run the upload middleware and turn its errors into 400 responses in the standard format. */
const receiveFile: RequestHandler = (req, res, next) => {
  upload.single('file')(req, res, (error: unknown) => {
    if (!error) return next();
    if (error instanceof multer.MulterError && error.code === 'LIMIT_FILE_SIZE') {
      fail(res, 400, 'FILE_TOO_LARGE', 'Files must be 10 MB or smaller');
    } else if (error instanceof multer.MulterError) {
      fail(res, 400, 'INVALID_UPLOAD', error.message);
    } else if ((error as { code?: string }).code === 'UNSUPPORTED_FILE_TYPE') {
      fail(res, 400, 'UNSUPPORTED_FILE_TYPE', (error as Error).message);
    } else {
      next(error);
    }
  });
};

// Supports both registered users and guests
router.use(authenticate);

router.post('/upload', restrictedUploadLimiter, receiveFile, documentController.upload);
router.post('/search', documentController.search);
router.get('/list', documentController.list);
router.get('/:documentId', documentController.get);
router.delete('/:documentId', documentController.delete);
router.post('/clear', documentController.clear);

export { router as documentRoutes };
