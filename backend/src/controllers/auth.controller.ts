import { Request, Response } from 'express';
import Joi from 'joi';
import { authService } from '../services/auth.service';
import { logger } from '../utils/logger';
import { ApiResponse } from '../types';
import { config } from '../config/environment';
import { demoService } from '../services/demo.service';
import { User } from '../models/User';
import { fail, ok } from '../utils/http';
import { isGuestId } from '../utils/ids';

/** The guest id of a valid guest token sent with the request, if any (sign-up moves its data). */
function guestIdFromRequest(req: Request): string | undefined {
  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer ')) return undefined;
  try {
    const payload = authService.verifyToken(header.slice(7));
    return payload.isGuest && isGuestId(payload.userId) ? payload.userId : undefined;
  } catch {
    return undefined;
  }
}

// Validation schemas
const registerSchema = Joi.object({
  email: Joi.string().email().required(),
  password: Joi.string().min(8).required(),
  name: Joi.string().optional().allow(''),
});

const loginSchema = Joi.object({
  email: Joi.string().email().required(),
  password: Joi.string().required(),
});

const updateMemorySchema = Joi.object({
  memoryOptIn: Joi.boolean().required(),
});

export class AuthController {
  /**
   * Register new user
   * POST /api/auth/register
   */
  async register(req: Request, res: Response): Promise<void> {
    try {
      // Validate request body
      const { error, value } = registerSchema.validate(req.body);
      if (error) {
        res.status(400).json({
          success: false,
          error: {
            code: 'VALIDATION_ERROR',
            message: error.details[0].message,
            timestamp: new Date().toISOString(),
          },
        } as ApiResponse);
        return;
      }

      const { email, password, name } = value;

      // Register user
      const result = await authService.register({ email, password, name }, guestIdFromRequest(req));

      logger.info('User registered successfully', { 
        userId: result.user.id,
        email: result.user.email,
      });

      res.status(201).json({
        success: true,
        data: {
          user: result.user,
          token: result.token,
          movedConversations: result.movedConversations,
        },
      } as ApiResponse);
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      logger.error('Registration failed', { error: errorMessage });

      if (errorMessage.includes('already exists')) {
        res.status(409).json({
          success: false,
          error: {
            code: 'USER_EXISTS',
            message: errorMessage,
            timestamp: new Date().toISOString(),
          },
        } as ApiResponse);
        return;
      }

      res.status(500).json({
        success: false,
        error: {
          code: 'REGISTRATION_FAILED',
          message: 'Failed to register user',
          timestamp: new Date().toISOString(),
        },
      } as ApiResponse);
    }
  }

  /**
   * Login user
   * POST /api/auth/login
   */
  async login(req: Request, res: Response): Promise<void> {
    try {
      // Validate request body
      const { error, value } = loginSchema.validate(req.body);
      if (error) {
        res.status(400).json({
          success: false,
          error: {
            code: 'VALIDATION_ERROR',
            message: error.details[0].message,
            timestamp: new Date().toISOString(),
          },
        } as ApiResponse);
        return;
      }

      const { email, password } = value;

      // Login user
      const result = await authService.login({ email, password });

      logger.info('User logged in successfully', { 
        userId: result.user.id,
        email: result.user.email,
      });

      res.status(200).json({
        success: true,
        data: {
          user: result.user,
          token: result.token,
        },
      } as ApiResponse);

    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      logger.error('Login failed', { error: errorMessage });

      if (errorMessage.includes('Invalid email or password')) {
        res.status(401).json({
          success: false,
          error: {
            code: 'INVALID_CREDENTIALS',
            message: 'Invalid email or password',
            timestamp: new Date().toISOString(),
          },
        } as ApiResponse);
        return;
      }

      res.status(500).json({
        success: false,
        error: {
          code: 'LOGIN_FAILED',
          message: 'Failed to login user',
          timestamp: new Date().toISOString(),
        },
      } as ApiResponse);
    }
  }

  /**
   * Create guest token
   * POST /api/auth/guest
   */
  async createGuestToken(_req: Request, res: Response): Promise<void> {
    try {
      // Check if guest mode is enabled
      if (!authService.validateGuestMode()) {
        res.status(403).json({
          success: false,
          error: {
            code: 'GUEST_MODE_DISABLED',
            message: 'Guest mode is not enabled on this server',
            timestamp: new Date().toISOString(),
          },
        } as ApiResponse);
        return;
      }

      const token = authService.createGuestToken();

      logger.info('Guest token created');

      res.status(200).json({
        success: true,
        data: {
          token,
          user: {
            id: 'guest',
            isGuest: true,
            memoryOptIn: true,
          },
        },
      } as ApiResponse);
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      logger.error('Guest token creation failed', { error: errorMessage });

      res.status(500).json({
        success: false,
        error: {
          code: 'GUEST_TOKEN_FAILED',
          message: 'Failed to create guest token',
          timestamp: new Date().toISOString(),
        },
      } as ApiResponse);
    }
  }

  /**
   * Sign in to the shared demo account
   * POST /api/auth/demo
   */
  async demo(_req: Request, res: Response): Promise<void> {
    if (!config.demo.enabled) {
      fail(res, 404, 'DEMO_DISABLED', 'The demo account is not enabled on this server');
      return;
    }
    try {
      const userId = await demoService.getDemoUserId();
      const user = await User.findById(userId);
      if (!user) throw new Error('Demo user missing after reset');
      const token = authService.generateToken({
        userId,
        isGuest: false,
        isDemo: true,
        memoryOptIn: true,
        tokenVersion: user.tokenVersion ?? 0,
      });
      logger.info('Demo session started');
      ok(res, {
        token,
        user: { id: user.id, email: user.email, name: user.name, memoryOptIn: true, isDemo: true, createdAt: user.createdAt },
      });
    } catch (error) {
      logger.error('Demo sign-in failed', { error: error instanceof Error ? error.message : error });
      fail(res, 500, 'DEMO_FAILED', 'The demo account is not available right now');
    }
  }

  /**
   * Get current user profile
   * GET /api/auth/me
   */
  async getProfile(req: Request, res: Response): Promise<void> {
    try {
      if (!req.user) {
        res.status(401).json({
          success: false,
          error: {
            code: 'AUTHENTICATION_REQUIRED',
            message: 'Authentication required',
            timestamp: new Date().toISOString(),
          },
        } as ApiResponse);
        return;
      }

      if (req.user.isGuest) {
        res.status(200).json({
          success: true,
          data: {
            user: {
              id: 'guest',
              isGuest: true,
              memoryOptIn: true,
            },
          },
        } as ApiResponse);
        return;
      }

      // Get full user details for authenticated users
      const user = await authService.getUserById(req.user.userId!);

      res.status(200).json({
        success: true,
        data: {
          user,
        },
      } as ApiResponse);

    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      if (errorMessage === 'User not found') {
        res.status(401).json({
          success: false,
          error: {
            code: 'USER_NOT_FOUND',
            message: 'This account no longer exists',
            timestamp: new Date().toISOString(),
          },
        } as ApiResponse);
        return;
      }
      logger.error('Get profile failed', { error: errorMessage });

      res.status(500).json({
        success: false,
        error: {
          code: 'PROFILE_FETCH_FAILED',
          message: 'Failed to fetch user profile',
          timestamp: new Date().toISOString(),
        },
      } as ApiResponse);
    }
  }

  /**
   * Update user memory preference
   * PUT /api/auth/memory-settings
   */
  async updateMemorySettings(req: Request, res: Response): Promise<void> {
    try {
      if (!req.user) {
        res.status(401).json({
          success: false,
          error: {
            code: 'AUTHENTICATION_REQUIRED',
            message: 'Authentication required',
            timestamp: new Date().toISOString(),
          },
        } as ApiResponse);
        return;
      }

      if (req.user.isGuest) {
        res.status(403).json({
          success: false,
          error: {
            code: 'GUEST_NOT_ALLOWED',
            message: 'Guest sessions always keep memory for the session. Sign up to choose.',
            timestamp: new Date().toISOString(),
          },
        } as ApiResponse);
        return;
      }
      if (req.user.isDemo) {
        fail(res, 403, 'DEMO_READ_ONLY', 'The demo account is shared, so its settings cannot be changed. Sign up for your own account.');
        return;
      }

      // Validate request body
      const { error, value } = updateMemorySchema.validate(req.body);
      if (error) {
        res.status(400).json({
          success: false,
          error: {
            code: 'VALIDATION_ERROR',
            message: error.details[0].message,
            timestamp: new Date().toISOString(),
          },
        } as ApiResponse);
        return;
      }

      const { memoryOptIn } = value;

      // Update memory preference
      const user = await authService.updateMemoryOptIn(req.user.userId!, memoryOptIn);

      logger.info('Memory settings updated', { 
        userId: req.user.userId,
        memoryOptIn,
      });

      res.status(200).json({
        success: true,
        data: {
          user,
        },
      } as ApiResponse);

    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      logger.error('Memory settings update failed', { error: errorMessage });

      res.status(500).json({
        success: false,
        error: {
          code: 'MEMORY_SETTINGS_UPDATE_FAILED',
          message: 'Failed to update memory settings',
          timestamp: new Date().toISOString(),
        },
      } as ApiResponse);
    }
  }

  /**
   * Logout user (client-side token removal)
   * POST /api/auth/logout
   */
  async logout(req: Request, res: Response): Promise<void> {
    try {
      // For JWT tokens, logout is handled client-side by removing the token
      // We can log the logout event for monitoring purposes
      
      if (req.user && !req.user.isGuest) {
        logger.info('User logged out', { userId: req.user.userId });
      } else if (req.user?.isGuest) {
        logger.info('Guest user session ended');
      }

      res.status(200).json({
        success: true,
        data: {
          message: 'Logged out successfully',
        },
      } as ApiResponse);

    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      logger.error('Logout failed', { error: errorMessage });

      res.status(500).json({
        success: false,
        error: {
          code: 'LOGOUT_FAILED',
          message: 'Failed to logout',
          timestamp: new Date().toISOString(),
        },
      } as ApiResponse);
    }
  }

  /**
   * Validate token endpoint
   * GET /api/auth/validate
   */
  async validateToken(req: Request, res: Response): Promise<void> {
    try {
      if (!req.user) {
        res.status(401).json({
          success: false,
          error: {
            code: 'INVALID_TOKEN',
            message: 'Invalid or expired token',
            timestamp: new Date().toISOString(),
          },
        } as ApiResponse);
        return;
      }

      res.status(200).json({
        success: true,
        data: {
          valid: true,
          user: req.user.isGuest ? {
            id: 'guest',
            isGuest: true,
            memoryOptIn: true,
          } : {
            userId: req.user.userId,
            isGuest: req.user.isGuest,
            memoryOptIn: req.user.memoryOptIn,
          },
        },
      } as ApiResponse);

    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      logger.error('Token validation failed', { error: errorMessage });

      res.status(500).json({
        success: false,
        error: {
          code: 'VALIDATION_FAILED',
          message: 'Failed to validate token',
          timestamp: new Date().toISOString(),
        },
      } as ApiResponse);
    }
  }
}

export const authController = new AuthController();