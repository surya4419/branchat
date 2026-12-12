import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import { config } from '../config/environment';
import { User } from '../models/User';
import { UserContext } from '../types';
import { logger } from '../utils/logger';
import { guestService } from './guest.service';

export interface AuthTokenPayload {
  userId: string;
  isGuest: boolean;
  memoryOptIn?: boolean;
  /** The shared demo account. */
  isDemo?: boolean;
  /** Must match the user's current tokenVersion, otherwise the token has been revoked. */
  tokenVersion?: number;
}

export interface LoginCredentials {
  email: string;
  password: string;
}

export interface RegisterData {
  email: string;
  password: string;
  name?: string;
}

export class AuthService {
  private readonly JWT_SECRET = config.jwt.secret;
  private readonly JWT_EXPIRES_IN = config.jwt.expiresIn;
  private readonly GUEST_ALLOWED = config.guest.allowed;

  /**
   * Generate JWT token for authenticated user
   */
  generateToken(payload: AuthTokenPayload, expiresIn: string = this.JWT_EXPIRES_IN): string {
    return jwt.sign(payload, this.JWT_SECRET, {
      expiresIn: expiresIn as jwt.SignOptions['expiresIn'],
    });
  }

  /**
   * Verify and decode JWT token
   */
  verifyToken(token: string): AuthTokenPayload {
    try {
      return jwt.verify(token, this.JWT_SECRET) as AuthTokenPayload;
    } catch (error) {
      logger.debug('Token verification failed', { error: error instanceof Error ? error.message : 'Unknown error' });
      throw new Error('Invalid or expired token');
    }
  }

  /**
   * Hash password for storage
   */
  async hashPassword(password: string): Promise<string> {
    const saltRounds = 12;
    return bcrypt.hash(password, saltRounds);
  }

  /**
   * Compare password with hash
   */
  async comparePassword(password: string, hash: string): Promise<boolean> {
    return bcrypt.compare(password, hash);
  }

  /**
   * Register new user
   */
  /**
   * Register new user. With `guestId`, the guest's chats, documents and memories move to the new
   * account, so nothing tried out as a guest is lost.
   */
  async register(data: RegisterData, guestId?: string): Promise<{ user: any; token: string; movedConversations: number }> {
    const { email, password, name } = data;

    // Check if user already exists (the demo account's email counts as taken)
    const existingUser = await User.findOne({ email });
    if (existingUser || email.toLowerCase() === config.demo.email.toLowerCase()) {
      throw new Error('User already exists with this email');
    }

    // Hash password
    const hashedPassword = await this.hashPassword(password);

    // Create user
    const user = new User({
      email,
      password: hashedPassword,
      name,
      memoryOptIn: true, // Default to true per requirements
    });

    await user.save();

    // Generate token
    const token = this.generateToken({
      userId: user._id.toString(),
      isGuest: false,
      memoryOptIn: user.memoryOptIn,
      tokenVersion: user.tokenVersion ?? 0,
    });

    // Return user without password
    const userResponse = {
      id: user._id,
      email: user.email,
      name: user.name,
      memoryOptIn: user.memoryOptIn,
      createdAt: user.createdAt,
    };

    let movedConversations = 0;
    if (guestId) {
      try {
        movedConversations = await guestService.moveGuestData(guestId, user._id.toString());
      } catch (error) {
        // The account exists either way; the guest data simply stays with the guest session.
        logger.warn('Could not move guest data to the new account', { userId: user._id, error });
      }
    }

    logger.info('User registered successfully', { userId: user._id, movedConversations });

    return { user: userResponse, token, movedConversations };
  }

  /**
   * Login user
   */
  async login(credentials: LoginCredentials): Promise<{ user: any; token: string }> {
    const { email, password } = credentials;

    // Find user
    const user = await User.findOne({ email }).select('+password');
    if (!user) {
      throw new Error('Invalid email or password');
    }

    // Verify password
    if (!user.password) {
      throw new Error('Invalid email or password');
    }
    
    const isValidPassword = await this.comparePassword(password, user.password);
    if (!isValidPassword) {
      throw new Error('Invalid email or password');
    }

    // Update last active
    user.lastActiveAt = new Date();
    await user.save();

    // Generate token
    const token = this.generateToken({
      userId: user._id.toString(),
      isGuest: false,
      memoryOptIn: user.memoryOptIn,
      tokenVersion: user.tokenVersion ?? 0,
    });

    // Return user without password
    const userResponse = {
      id: user._id,
      email: user.email,
      name: user.name,
      memoryOptIn: user.memoryOptIn,
      createdAt: user.createdAt,
      lastActiveAt: user.lastActiveAt,
    };

    logger.info('User logged in successfully', { userId: user._id });

    return { user: userResponse, token };
  }

  /**
   * Create guest token
   */
  createGuestToken(): string {
    if (!this.GUEST_ALLOWED) {
      throw new Error('Guest mode is not enabled');
    }

    // A unique guest id. It starts with the creation time, which the cleanup job uses to find
    // expired guest data (see guest.service). Random part from crypto, so it cannot be guessed.
    const guestId = `guest_${Date.now()}_${crypto.randomBytes(9).toString('base64url')}`;

    // Guests get long-term memory for the life of the session; the token expires when the
    // guest's data is deleted, so nothing outlives the session.
    return this.generateToken(
      { userId: guestId, isGuest: true, memoryOptIn: true },
      `${config.guest.dataTtlHours}h`
    );
  }

  /**
   * Validate guest mode request
   */
  validateGuestMode(): boolean {
    return this.GUEST_ALLOWED;
  }

  /**
   * Extract user context from token payload
   */
  extractUserContext(payload: AuthTokenPayload): UserContext {
    return {
      userId: payload.userId, // Use the actual userId (including unique guest IDs)
      isGuest: payload.isGuest,
      isDemo: payload.isDemo === true,
      memoryOptIn: payload.memoryOptIn || false,
    };
  }

  /**
   * Get user by ID (for authenticated users only)
   */
  async getUserById(userId: string): Promise<any> {
    if (userId.startsWith('guest_')) {
      throw new Error('Cannot retrieve guest user details');
    }

    const user = await User.findById(userId);
    if (!user) {
      throw new Error('User not found');
    }

    return {
      id: user._id,
      email: user.email,
      name: user.name,
      memoryOptIn: user.memoryOptIn,
      isDemo: user.isDemo === true,
      createdAt: user.createdAt,
      lastActiveAt: user.lastActiveAt,
    };
  }

  /**
   * Update user memory preference
   */
  async updateMemoryOptIn(userId: string, memoryOptIn: boolean): Promise<any> {
    if (userId.startsWith('guest_')) {
      throw new Error('Guest users cannot modify memory preferences');
    }

    const user = await User.findByIdAndUpdate(
      userId,
      { memoryOptIn },
      { new: true }
    );

    if (!user) {
      throw new Error('User not found');
    }

    logger.info('User memory preference updated', { userId, memoryOptIn });

    return {
      id: user._id,
      email: user.email,
      name: user.name,
      memoryOptIn: user.memoryOptIn,
      createdAt: user.createdAt,
      lastActiveAt: user.lastActiveAt,
    };
  }
}

export const authService = new AuthService();