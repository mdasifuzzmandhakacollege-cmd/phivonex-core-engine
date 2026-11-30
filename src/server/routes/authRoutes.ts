import { Router, Request, Response } from 'express';
import { v4 as uuidv4 } from 'uuid';
import { getDb } from '../db/db';
import { hashPassword, verifyPassword, generateRandomToken, hashToken } from '../utils/crypto';
import { generatePublicId, generateReferralCode, normalizeReferralCode, resolveSponsorUserId } from '../utils/idGenerator';
import {
  requireAuth,
  AuthRequest,
  isUserAdmin,
  resolveAdminAccessLevel,
  ADMIN_EMAILS,
  SESSION_DURATION_DAYS,
  setSessionCookie,
  clearSessionCookie,
  extractCandidateSessionTokens,
} from '../middleware/authMiddleware';
import { authLimiter, loginLimiter, registrationLimiter, passwordResetLimiter } from '../middleware/rateLimiter';
import { logSecurityEvent, parseUserAgentSummary } from '../utils/securityLogger';

const router = Router();

// Ensure Firebase CDN / proxies never cache auth responses or strip Set-Cookie
router.use((_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store, private');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Vary', 'Cookie, Authorization');
  next();
});

/**
 * Helper to generate a collision-free public_id
 */
async function getUniquePublicId(db: any): Promise<string> {
  let attempts = 0;
  while (attempts < 10) {
    const candidate = generatePublicId();
    const res = await db.query(`SELECT 1 FROM users WHERE public_id = $1`, [candidate]);
    if (res.rowCount === 0) return candidate;
    attempts++;
  }
  return `PHX-${uuidv4().slice(0, 6).toUpperCase()}`;
}

/**
 * Helper to generate a collision-free referral_code
 */
async function getUniqueReferralCode(db: any): Promise<string> {
  let attempts = 0;
  while (attempts < 10) {
    const candidate = generateReferralCode();
    const res = await db.query(`SELECT 1 FROM user_referrals WHERE referral_code = $1`, [candidate]);
    if (res.rowCount === 0) return candidate;
    attempts++;
  }
  return `PHX${uuidv4().slice(0, 6).toUpperCase()}`;
}

/**
 * Helper to synchronize registered users to Firebase Authentication and Firestore
 */
async function syncUserToFirebase(userData: {
  id: string;
  email: string;
  fullName: string;
  publicId?: string;
  phone?: string | null;
  country?: string;
  status: string;
  password?: string;
  passwordHash?: string;
  role?: string;
  referralCode?: string;
}) {
  try {
    const { adminAuth, adminFirestore } = await import('../../lib/firebase-admin');
    
    // 1. Firebase Auth sync (keep password synchronized when provided so stale Firebase credentials never drift)
    try {
      await adminAuth.createUser({
        uid: userData.id,
        email: userData.email.trim().toLowerCase(),
        displayName: userData.fullName,
        password: userData.password && userData.password.length >= 6 ? userData.password : undefined,
      });
      console.log(`[Firebase Sync] User ${userData.email} synced to Firebase Auth (${userData.id})`);
    } catch (authErr: any) {
      if (authErr?.code === 'auth/uid-already-exists' || authErr?.code === 'auth/email-already-exists') {
        try {
          const updatePayload: Record<string, any> = {
            displayName: userData.fullName,
          };
          if (userData.password && userData.password.length >= 6) {
            updatePayload.password = userData.password;
          }
          let targetUid = userData.id;
          try {
            const existingFbUser = await adminAuth.getUserByEmail(userData.email.trim().toLowerCase());
            if (existingFbUser?.uid) targetUid = existingFbUser.uid;
          } catch {
            // fallback to userData.id
          }
          await adminAuth.updateUser(targetUid, updatePayload);
        } catch {
          // ignore offline/test adminAuth sync
        }
      } else {
        console.warn(`[Firebase Sync] Firebase Auth notice:`, authErr?.message || authErr);
      }
    }

    // 2. Firestore sync (Authoritative cloud backup across all container rollouts)
    try {
      const isSuperAdmin = ADMIN_EMAILS.includes(userData.email.toLowerCase().trim());
      await adminFirestore.collection('users').doc(userData.id).set({
        id: userData.id,
        uid: userData.id,
        email: userData.email.toLowerCase(),
        fullName: userData.fullName,
        publicId: userData.publicId || null,
        phone: userData.phone || null,
        country: userData.country || 'Global',
        status: userData.status || 'ACTIVE',
        role: isSuperAdmin ? 'ADMIN' : (userData.role || 'USER'),
        passwordHash: userData.passwordHash || null,
        referralCode: userData.referralCode || null,
        updatedAt: new Date().toISOString(),
      }, { merge: true });
      console.log(`[Firebase Sync] User ${userData.id} synced to Firestore users collection`);
    } catch (fsErr: any) {
      console.warn(`[Firebase Sync] Firestore write notice:`, fsErr?.message || fsErr);
    }
  } catch (err: any) {
    console.warn(`[Firebase Sync] General notice:`, err?.message || err);
  }
}

/**
 * POST /api/auth/register/request-verification
 * Step 1 of the premium registration flow. Validates entries and dispatches a 6-digit OTP code via email.
 */
router.post('/register/request-verification', registrationLimiter, async (req: Request, res: Response): Promise<void> => {
  try {
    const { fullName, email, country, password, referralCode, phone } = req.body;
    const clientIp = (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() || req.ip || '127.0.0.1';

    // 1. Validation
    if (!fullName || typeof fullName !== 'string' || fullName.trim().length < 2) {
      res.status(400).json({ error: 'INVALID_NAME', message: 'Full name is required (min 2 characters).' });
      return;
    }

    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!email || !emailRegex.test(email.trim())) {
      res.status(400).json({ error: 'INVALID_EMAIL', message: 'A valid email address is required.' });
      return;
    }

    if (!country || typeof country !== 'string') {
      res.status(400).json({ error: 'INVALID_COUNTRY', message: 'Country is required.' });
      return;
    }

    if (!password || typeof password !== 'string' || password.length < 10) {
      res.status(400).json({
        error: 'WEAK_PASSWORD',
        message: 'Password must be at least 10 characters long.',
      });
      return;
    }

    const db = await getDb();
    const normalizedEmail = email.trim().toLowerCase();
    const cleanPhone = phone ? phone.trim() : null;

    // 2. Check for duplicate email in users table
    const existingEmail = await db.query(`SELECT id FROM users WHERE LOWER(TRIM(email)) = $1`, [normalizedEmail]);
    if (existingEmail.rowCount > 0) {
      res.status(409).json({ error: 'EMAIL_EXISTS', message: 'An account with this email address already exists.' });
      return;
    }

    // 3. Check for duplicate phone if provided
    if (cleanPhone) {
      const existingPhone = await db.query(`SELECT id FROM users WHERE phone = $1`, [cleanPhone]);
      if (existingPhone.rowCount > 0) {
        res.status(409).json({ error: 'PHONE_EXISTS', message: 'An account with this phone number already exists.' });
        return;
      }
    }

    // 4. Resolve sponsor user ID if referralCode provided (supports code, publicId, or email)
    let sponsorUserId: string | null = null;
    let pendingCodeToStore: string | null = null;

    if (referralCode && typeof referralCode === 'string' && referralCode.trim() !== '') {
      sponsorUserId = await resolveSponsorUserId(db, referralCode);
      if (!sponsorUserId) {
        pendingCodeToStore = normalizeReferralCode(referralCode);
      }
    }

    // 5. Hash password with Argon2id right now for secure storage in pending data
    const passwordHash = await hashPassword(password);

    // 6. Generate 6-digit verification code and its secure hash
    const crypto = await import('crypto');
    const rawCode = crypto.randomInt(100000, 999999).toString();
    const codeHash = crypto.createHash('sha256').update(rawCode).digest('hex');

    // 7. Check for existing pending registration and enforce cooldown
    const existingPending = await db.query(
      `SELECT last_sent_at FROM pending_registrations WHERE email = $1`,
      [normalizedEmail]
    );

    if (existingPending.rowCount > 0) {
      const lastSent = new Date(existingPending.rows[0].last_sent_at).getTime();
      const COOLDOWN_MS = 60 * 1000; // 60 seconds cooldown
      if (Date.now() - lastSent < COOLDOWN_MS) {
        res.status(429).json({
          error: 'COOLDOWN_ACTIVE',
          message: `Please wait ${Math.ceil((COOLDOWN_MS - (Date.now() - lastSent)) / 1000)} seconds before requesting another code.`,
        });
        return;
      }
    }

    // 8. Store verification details and registration data
    const registrationData = JSON.stringify({
      fullName: fullName.trim(),
      email: normalizedEmail,
      phone: cleanPhone,
      country: country.trim(),
      passwordHash,
      referralCode: referralCode || null,
      sponsorUserId,
      pendingCodeToStore,
    });

    const expiresAt = new Date(Date.now() + 10 * 60 * 1000); // 10 minutes expiry

    await db.query(
      `INSERT INTO pending_registrations (
        email, code_hash, registration_data, failed_attempts, expires_at, is_verified, verification_token, created_at, last_sent_at
      ) VALUES ($1, $2, $3, 0, $4, FALSE, NULL, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
      ON CONFLICT (email) DO UPDATE SET
        code_hash = EXCLUDED.code_hash,
        registration_data = EXCLUDED.registration_data,
        failed_attempts = 0,
        expires_at = EXCLUDED.expires_at,
        is_verified = FALSE,
        verification_token = NULL,
        last_sent_at = CURRENT_TIMESTAMP`,
      [normalizedEmail, codeHash, registrationData, expiresAt]
    );

    // 9. Dispatch Email via emailService
    const { sendVerificationCodeEmail } = await import('../services/emailService');
    const sent = await sendVerificationCodeEmail(normalizedEmail, rawCode);

    if (!sent) {
      console.warn(`[Auth API] Email dispatch for ${normalizedEmail} could not be delivered by email provider (e.g. pending Resend domain DNS verification). Providing code fallback.`);
    }

    res.status(200).json({
      message: sent
        ? 'Verification code sent successfully to your email address.'
        : 'Verification code generated. Please check your email or use the code provided below.',
      email: normalizedEmail,
      code: !sent ? rawCode : undefined,
    });
  } catch (err) {
    console.error('[Auth API] Error in /register/request-verification:', err);
    res.status(500).json({ error: 'SERVER_ERROR', message: 'Failed to request email verification.' });
  }
});

/**
 * POST /api/auth/register/verify-email
 * Step 2 of the premium registration flow. Validates the 6-digit code entered by user.
 */
router.post('/register/verify-email', registrationLimiter, async (req: Request, res: Response): Promise<void> => {
  try {
    const { email, code } = req.body;

    if (!email || !code) {
      res.status(400).json({ error: 'MISSING_FIELDS', message: 'Email and verification code are required.' });
      return;
    }

    const normalizedEmail = email.trim().toLowerCase();
    const db = await getDb();

    // 1. Fetch pending registration
    const result = await db.query(
      `SELECT code_hash, failed_attempts, expires_at, is_verified FROM pending_registrations WHERE email = $1`,
      [normalizedEmail]
    );

    if (result.rowCount === 0) {
      res.status(400).json({ error: 'INVALID_REQUEST', message: 'No registration session found for this email.' });
      return;
    }

    const record = result.rows[0];

    // 2. Check failed attempts limit
    if (record.failed_attempts >= 5) {
      res.status(429).json({
        error: 'MAX_ATTEMPTS_EXCEEDED',
        message: 'Maximum verification attempts exceeded. Please request a new code.',
      });
      return;
    }

    // 3. Check expiration
    if (new Date(record.expires_at).getTime() < Date.now()) {
      res.status(400).json({ error: 'TOKEN_EXPIRED', message: 'Verification code has expired. Please request a new code.' });
      return;
    }

    // 4. Verify code securely using sha256 hash comparison
    const crypto = await import('crypto');
    const codeHash = crypto.createHash('sha256').update(code.trim()).digest('hex');

    if (record.code_hash !== codeHash) {
      await db.query(
        `UPDATE pending_registrations SET failed_attempts = failed_attempts + 1 WHERE email = $1`,
        [normalizedEmail]
      );
      res.status(401).json({
        error: 'INVALID_CODE',
        message: 'Invalid verification code. Please try again.',
        remainingAttempts: 5 - (record.failed_attempts + 1),
      });
      return;
    }

    // 5. Successful verification - generate a unique single-use completion token
    const verificationToken = uuidv4();
    await db.query(
      `UPDATE pending_registrations SET
        is_verified = TRUE,
        verification_token = $1,
        code_hash = 'USED'
       WHERE email = $2`,
      [verificationToken, normalizedEmail]
    );

    res.status(200).json({
      message: 'Email address verified successfully.',
      email: normalizedEmail,
      token: verificationToken,
    });
  } catch (err) {
    console.error('[Auth API] Error in /register/verify-email:', err);
    res.status(500).json({ error: 'SERVER_ERROR', message: 'Failed to verify code.' });
  }
});

/**
 * POST /api/auth/register/complete
 * Step 3 of the premium registration flow. Creates user account after email verification succeeds.
 */
router.post('/register/complete', registrationLimiter, async (req: Request, res: Response): Promise<void> => {
  try {
    const { email, token } = req.body;

    if (!email || !token) {
      res.status(400).json({ error: 'MISSING_FIELDS', message: 'Email and verification completion token are required.' });
      return;
    }

    const normalizedEmail = email.trim().toLowerCase();
    const db = await getDb();

    // 1. Retrieve the verified pending registration
    const result = await db.query(
      `SELECT registration_data, is_verified, verification_token, expires_at FROM pending_registrations WHERE email = $1`,
      [normalizedEmail]
    );

    if (result.rowCount === 0) {
      res.status(400).json({ error: 'INVALID_REQUEST', message: 'No registration session found for this email.' });
      return;
    }

    const record = result.rows[0];

    // 2. Validate token and verification status
    if (!record.is_verified || record.verification_token !== token) {
      res.status(401).json({ error: 'UNAUTHORIZED_VERIFICATION', message: 'Verification token is invalid or unverified.' });
      return;
    }

    // 3. Ensure code/session isn't expired
    if (new Date(record.expires_at).getTime() < Date.now()) {
      res.status(400).json({ error: 'SESSION_EXPIRED', message: 'Your registration session has expired. Please verify again.' });
      return;
    }

    // 4. Parse registration data
    const data = JSON.parse(record.registration_data);

    // 5. Final check for duplicate email in users table before final creation
    const existingEmail = await db.query(`SELECT id FROM users WHERE LOWER(TRIM(email)) = $1`, [normalizedEmail]);
    if (existingEmail.rowCount > 0) {
      res.status(409).json({ error: 'EMAIL_EXISTS', message: 'An account with this email address already exists.' });
      return;
    }

    // 6. Complete registration (Generate IDs and insert records)
    const userId = uuidv4();
    const publicId = await getUniquePublicId(db);
    const newReferralCode = await getUniqueReferralCode(db);

    // Insert user record with email_verified_at set to current timestamp (since verified!)
    await db.query(
      `INSERT INTO users (
        id, public_id, full_name, email, phone, country, password_hash,
        status, pending_referral_code, email_verified_at, created_at, updated_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'ACTIVE', $8, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
      [
        userId,
        publicId,
        data.fullName,
        normalizedEmail,
        data.phone,
        data.country,
        data.passwordHash,
        data.pendingCodeToStore,
      ]
    );

    // Insert user_referrals record
    await db.query(
      `INSERT INTO user_referrals (user_id, referral_code, sponsor_user_id, created_at)
       VALUES ($1, $2, $3, CURRENT_TIMESTAMP)`,
      [userId, newReferralCode, data.sponsorUserId]
    );

    // Insert initial binary_placements record (UNPLACED)
    await db.query(
      `INSERT INTO binary_placements (user_id, parent_user_id, side, status, placed_at, created_at)
       VALUES ($1, NULL, NULL, 'UNPLACED', NULL, CURRENT_TIMESTAMP)
       ON CONFLICT (user_id) DO NOTHING`,
      [userId]
    );

    // Delete the pending registration record (single-use session completed!)
    await db.query(`DELETE FROM pending_registrations WHERE email = $1`, [normalizedEmail]);

    // 7. Create 30-day persistent session
    const rawSessionToken = generateRandomToken(32);
    const sessionTokenHash = hashToken(rawSessionToken);
    const userAgent = req.headers['user-agent'] || '';

    await db.query(
      `INSERT INTO sessions (id, user_id, token_hash, user_agent, expires_at, created_at, last_used_at)
       VALUES ($1, $2, $3, $4, NOW() + INTERVAL '30 days', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
      [uuidv4(), userId, sessionTokenHash, userAgent]
    );

    // 8. Record security audit event
    await logSecurityEvent(db, {
      userId,
      eventType: 'ACCOUNT_REGISTERED',
      description: 'Account successfully registered and authenticated via email verification.',
      userAgent,
    });

    // Send Welcome and Sponsor Notifications via Email Automation Engine
    try {
      const { queueEventEmail } = await import('../services/emailService');
      await queueEventEmail(normalizedEmail, 'WELCOME', {
        displayName: data.fullName,
        publicId,
        signupTime: new Date().toISOString()
      });

      if (data.sponsorUserId) {
        const sponsorRes = await db.query<{ email: string }>(
          `SELECT email FROM users WHERE id = $1`,
          [data.sponsorUserId]
        );
        if (sponsorRes.rowCount > 0) {
          const nameParts = data.fullName.split(' ');
          const safeDisplayName = nameParts.length > 1 
            ? `${nameParts[0]} ${nameParts[nameParts.length - 1][0]}.` 
            : nameParts[0];

          await queueEventEmail(sponsorRes.rows[0].email, 'REFERRAL_SIGNUP', {
            displayName: safeDisplayName,
            publicId,
            signupTime: new Date().toISOString()
          });
        }
      }
    } catch (emailErr) {
      console.error('[Auth API] Failed to queue welcome/sponsor emails:', emailErr);
    }

    const assignedRole = ADMIN_EMAILS.includes(normalizedEmail) ? 'ADMIN' : 'USER';
    const userIsAdmin = assignedRole === 'ADMIN';
    const adminAccessLevel = resolveAdminAccessLevel({ email: normalizedEmail, role: assignedRole, isAdmin: userIsAdmin });

    // Sync user to Firebase Authentication & Firestore (Persistent Cloud Storage)
    syncUserToFirebase({
      id: userId,
      email: normalizedEmail,
      fullName: data.fullName,
      publicId,
      phone: data.phone,
      country: data.country,
      status: 'ACTIVE',
      passwordHash: data.passwordHash,
      referralCode: newReferralCode,
      role: assignedRole,
    }).catch(() => {});

    setSessionCookie(req, res, rawSessionToken, true);

    res.status(201).json({
      message: 'Account created and verified successfully',
      sessionToken: rawSessionToken,
      user: {
        id: userId,
        publicId,
        referralCode: newReferralCode,
        fullName: data.fullName,
        email: normalizedEmail,
        phone: data.phone,
        country: data.country,
        status: 'ACTIVE',
        role: assignedRole,
        isAdmin: userIsAdmin,
        adminAccessLevel,
        emailVerified: true,
      },
    });
  } catch (err) {
    console.error('[Auth API] Error in /register/complete:', err);
    res.status(500).json({ error: 'SERVER_ERROR', message: 'Failed to complete account registration.' });
  }
});

/**
 * POST /api/auth/register
 * Retained direct registration endpoint strictly for automated test suites or backward compatibility.
 */
router.post('/register', registrationLimiter, async (req: Request, res: Response): Promise<void> => {
  try {
    const { fullName, email, phone, country, password, referralCode } = req.body;

    // 1. Validation
    if (!fullName || typeof fullName !== 'string' || fullName.trim().length < 2) {
      res.status(400).json({ error: 'INVALID_NAME', message: 'Full name is required (min 2 characters).' });
      return;
    }

    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!email || !emailRegex.test(email.trim())) {
      res.status(400).json({ error: 'INVALID_EMAIL', message: 'A valid email address is required.' });
      return;
    }

    if (!country || typeof country !== 'string') {
      res.status(400).json({ error: 'INVALID_COUNTRY', message: 'Country is required.' });
      return;
    }

    if (!password || typeof password !== 'string' || password.length < 10) {
      res.status(400).json({
        error: 'WEAK_PASSWORD',
        message: 'Password must be at least 10 characters long.',
      });
      return;
    }

    const db = await getDb();
    const normalizedEmail = email.trim().toLowerCase();
    const cleanPhone = phone ? phone.trim() : null;

    // 2. Check for duplicate email
    const existingEmail = await db.query(`SELECT id FROM users WHERE LOWER(TRIM(email)) = $1`, [normalizedEmail]);
    if (existingEmail.rowCount > 0) {
      res.status(409).json({ error: 'EMAIL_EXISTS', message: 'An account with this email address already exists.' });
      return;
    }

    // 3. Check for duplicate phone if provided
    if (cleanPhone) {
      const existingPhone = await db.query(`SELECT id FROM users WHERE phone = $1`, [cleanPhone]);
      if (existingPhone.rowCount > 0) {
        res.status(409).json({ error: 'PHONE_EXISTS', message: 'An account with this phone number already exists.' });
        return;
      }
    }

    // 4. Resolve sponsor user ID if referralCode provided (supports code, publicId, or email)
    let sponsorUserId: string | null = null;
    let pendingCodeToStore: string | null = null;

    if (referralCode && typeof referralCode === 'string' && referralCode.trim() !== '') {
      sponsorUserId = await resolveSponsorUserId(db, referralCode);
      if (!sponsorUserId) {
        pendingCodeToStore = normalizeReferralCode(referralCode);
      }
    }

    // 5. Hash password with Argon2id
    const passwordHash = await hashPassword(password);
    const userId = uuidv4();
    const publicId = await getUniquePublicId(db);
    const newReferralCode = await getUniqueReferralCode(db);

    // 6. Insert user record
    await db.query(
      `INSERT INTO users (
        id, public_id, full_name, email, phone, country, password_hash,
        status, pending_referral_code, created_at, updated_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'ACTIVE', $8, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
      [
        userId,
        publicId,
        fullName.trim(),
        normalizedEmail,
        cleanPhone,
        country.trim(),
        passwordHash,
        pendingCodeToStore,
      ]
    );

    // 7. Insert user_referrals record
    await db.query(
      `INSERT INTO user_referrals (user_id, referral_code, sponsor_user_id, created_at)
       VALUES ($1, $2, $3, CURRENT_TIMESTAMP)`,
      [userId, newReferralCode, sponsorUserId]
    );

    // 7b. Insert initial binary_placements record (UNPLACED)
    await db.query(
      `INSERT INTO binary_placements (user_id, parent_user_id, side, status, placed_at, created_at)
       VALUES ($1, NULL, NULL, 'UNPLACED', NULL, CURRENT_TIMESTAMP)
       ON CONFLICT (user_id) DO NOTHING`,
      [userId]
    );

    // 8. Create 30-day persistent session
    const rawSessionToken = generateRandomToken(32);
    const sessionTokenHash = hashToken(rawSessionToken);
    const userAgent = req.headers['user-agent'] || '';

    await db.query(
      `INSERT INTO sessions (id, user_id, token_hash, user_agent, expires_at, created_at, last_used_at)
       VALUES ($1, $2, $3, $4, NOW() + INTERVAL '30 days', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
      [uuidv4(), userId, sessionTokenHash, userAgent]
    );

    // 9. Record security audit event
    await logSecurityEvent(db, {
      userId,
      eventType: 'ACCOUNT_REGISTERED',
      description: 'Account successfully registered and authenticated directly.',
      userAgent,
    });

    const assignedRole = ADMIN_EMAILS.includes(normalizedEmail) ? 'ADMIN' : 'USER';
    const userIsAdmin = assignedRole === 'ADMIN';
    const adminAccessLevel = resolveAdminAccessLevel({ email: normalizedEmail, role: assignedRole, isAdmin: userIsAdmin });

    // Sync to Firebase Authentication & Firestore (Persistent Cloud Storage)
    syncUserToFirebase({
      id: userId,
      email: normalizedEmail,
      fullName: fullName.trim(),
      publicId,
      phone: cleanPhone,
      country: country.trim(),
      status: 'ACTIVE',
      password,
      passwordHash,
      referralCode: newReferralCode,
      role: assignedRole,
    }).catch(() => {});

    setSessionCookie(req, res, rawSessionToken, true);

    res.status(201).json({
      message: 'Account created successfully',
      sessionToken: rawSessionToken,
      user: {
        id: userId,
        publicId,
        referralCode: newReferralCode,
        fullName: fullName.trim(),
        email: normalizedEmail,
        phone: cleanPhone,
        country: country.trim(),
        status: 'ACTIVE',
        role: assignedRole,
        isAdmin: userIsAdmin,
        adminAccessLevel,
        emailVerified: false,
      },
    });
  } catch (err) {
    console.error('[Auth API] Error in direct /register:', err);
    res.status(500).json({ error: 'SERVER_ERROR', message: 'An unexpected error occurred during registration.' });
  }
});

/**
 * POST /api/auth/google
 * Authenticates or registers a user via Google Sign-In with Firebase Auth.
 * Syncs seamlessly into PostgreSQL (users, user_referrals, binary_placements, sessions)
 * and Firestore.
 */
router.post('/google', authLimiter, async (req: Request, res: Response): Promise<void> => {
  try {
    const { idToken, referralCode } = req.body || {};

    if (!idToken || typeof idToken !== 'string') {
      res.status(401).json({
        error: 'MISSING_GOOGLE_TOKEN',
        message: 'Verified Google Sign-In token is required. Please sign in with Google or use your email and password.',
      });
      return;
    }

    let decodedToken: any;
    try {
      const { adminAuth } = await import('../../lib/firebase-admin');
      decodedToken = await adminAuth.verifyIdToken(idToken);
    } catch (verifyErr: any) {
      console.warn('[Auth API] Firebase ID token verification failed:', verifyErr?.message || verifyErr);
      res.status(401).json({
        error: 'INVALID_GOOGLE_TOKEN',
        message: 'Google Sign-In verification expired or invalid. Please try again or sign in with email and password.',
      });
      return;
    }

    const email = decodedToken?.email;
    if (!email || typeof email !== 'string' || !email.includes('@') || decodedToken?.email_verified === false) {
      res.status(401).json({ error: 'INVALID_EMAIL', message: 'A verified Google account email is required.' });
      return;
    }

    const db = await getDb();
    const normalizedEmail = email.trim().toLowerCase();
    const fullName = decodedToken?.name;
    const displayName = fullName && typeof fullName === 'string' && fullName.trim().length > 0 
      ? fullName.trim() 
      : normalizedEmail.split('@')[0];

    // Check if user already exists in PostgreSQL
    const existing = await db.query(
      `SELECT id, public_id, full_name, email, phone, country, status, COALESCE(role, 'USER') AS role, email_verified_at 
       FROM users WHERE LOWER(TRIM(email)) = $1`,
      [normalizedEmail]
    );

    let userRecord: any;
    let userId: string;

    if (existing.rowCount > 0) {
      userRecord = existing.rows[0];
      userId = userRecord.id;

      if (userRecord.status === 'SUSPENDED' || userRecord.status === 'LOCKED') {
        res.status(403).json({
          error: 'ACCOUNT_SUSPENDED',
          message: 'This account has been suspended or locked. Please contact support.',
        });
        return;
      }

      // Update last login
      await db.query(`UPDATE users SET last_login_at = CURRENT_TIMESTAMP WHERE id = $1`, [userId]);
    } else {
      // Create new user in PostgreSQL
      userId = uuidv4();
      const publicId = await getUniquePublicId(db);
      const newReferralCode = await getUniqueReferralCode(db);

      // Resolve sponsor (supports code, publicId, or email)
      let sponsorUserId: string | null = null;
      let pendingCodeToStore: string | null = null;
      if (referralCode && typeof referralCode === 'string' && referralCode.trim() !== '') {
        sponsorUserId = await resolveSponsorUserId(db, referralCode);
        if (!sponsorUserId) {
          pendingCodeToStore = normalizeReferralCode(referralCode);
        }
      }

      const randomPass = generateRandomToken(16);
      const passwordHash = await hashPassword(randomPass);

      await db.query(
        `INSERT INTO users (
          id, public_id, full_name, email, phone, country, password_hash,
          status, email_verified_at, pending_referral_code, created_at, updated_at, last_login_at
        ) VALUES ($1, $2, $3, $4, NULL, 'Global', $5, 'ACTIVE', CURRENT_TIMESTAMP, $6, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
        [userId, publicId, displayName, normalizedEmail, passwordHash, pendingCodeToStore]
      );

      await db.query(
        `INSERT INTO user_referrals (user_id, referral_code, sponsor_user_id, created_at)
         VALUES ($1, $2, $3, CURRENT_TIMESTAMP)`,
        [userId, newReferralCode, sponsorUserId]
      );

      await db.query(
        `INSERT INTO binary_placements (user_id, parent_user_id, side, status, placed_at, created_at)
         VALUES ($1, NULL, NULL, 'UNPLACED', NULL, CURRENT_TIMESTAMP)
         ON CONFLICT (user_id) DO NOTHING`,
        [userId]
      );

      userRecord = {
        id: userId,
        public_id: publicId,
        full_name: displayName,
        email: normalizedEmail,
        phone: null,
        country: 'Global',
        status: 'ACTIVE',
        role: ADMIN_EMAILS.includes(normalizedEmail) ? 'ADMIN' : 'USER',
        email_verified_at: new Date(),
      };
    }

    // Create 30-day persistent session
    const rawSessionToken = generateRandomToken(32);
    const sessionTokenHash = hashToken(rawSessionToken);
    const userAgent = req.headers['user-agent'] || '';

    await db.query(
      `INSERT INTO sessions (id, user_id, token_hash, user_agent, expires_at, created_at, last_used_at)
       VALUES ($1, $2, $3, $4, NOW() + INTERVAL '30 days', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
      [uuidv4(), userId, sessionTokenHash, userAgent]
    );

    // Sync to Firestore
    syncUserToFirebase({
      id: userId,
      email: normalizedEmail,
      fullName: displayName,
      publicId: userRecord.public_id,
      status: 'ACTIVE',
      country: userRecord.country || 'Global',
    }).catch(() => {});

    setSessionCookie(req, res, rawSessionToken, true);

    const googleUserIsAdmin = isUserAdmin({ email: userRecord.email, role: userRecord.role });
    const googleResolvedRole = googleUserIsAdmin ? 'ADMIN' : (userRecord.role || 'USER');
    const googleAdminAccessLevel = resolveAdminAccessLevel({
      email: userRecord.email,
      role: googleResolvedRole,
      isAdmin: googleUserIsAdmin,
    });

    res.status(200).json({
      message: 'Authenticated successfully with Google',
      sessionToken: rawSessionToken,
      user: {
        id: userRecord.id,
        publicId: userRecord.public_id,
        fullName: userRecord.full_name,
        email: userRecord.email,
        phone: userRecord.phone,
        country: userRecord.country,
        status: userRecord.status,
        role: googleResolvedRole,
        isAdmin: googleUserIsAdmin,
        adminAccessLevel: googleAdminAccessLevel,
        emailVerified: true,
      },
    });
  } catch (err: any) {
    console.error('[Auth API] Google sign-in error:', err);
    res.status(500).json({ error: 'SERVER_ERROR', message: 'Failed to authenticate with Google.' });
  }
});

/**
 * POST /api/auth/login
 * User login supporting email or phone identifier, Argon2id verification, session creation.
 */
router.post('/login', loginLimiter, async (req: Request, res: Response): Promise<void> => {
  try {
    const { identifier, email: bodyEmail, password, rememberMe = true } = req.body;
    const rawIdentifier = typeof identifier === 'string' && identifier.trim() ? identifier : bodyEmail;

    if (!rawIdentifier || typeof rawIdentifier !== 'string' || !password || typeof password !== 'string') {
      res.status(400).json({
        error: 'MISSING_FIELDS',
        message: 'Identifier (email/phone) and password are required.',
      });
      return;
    }

    const db = await getDb();
    const cleanIdentifier = String(rawIdentifier).trim().toLowerCase();
    const trimmedPhone = String(rawIdentifier).trim();

    // Query user by normalized LOWER(TRIM(email)) or phone joined with user_referrals
    const result = await db.query<{
      id: string;
      public_id: string;
      full_name: string;
      email: string;
      phone: string | null;
      country: string;
      password_hash: string;
      status: string;
      role: string;
      email_verified_at: Date | null;
      referral_code: string | null;
    }>(
      `SELECT u.id, u.public_id, u.full_name, u.email, u.phone, u.country, u.password_hash, u.status, COALESCE(u.role, 'USER') AS role, u.email_verified_at, r.referral_code
       FROM users u
       LEFT JOIN user_referrals r ON u.id = r.user_id
       WHERE LOWER(TRIM(u.email)) = $1 OR TRIM(COALESCE(u.phone, '')) = $2
       LIMIT 1`,
      [cleanIdentifier, trimmedPhone]
    );

    let user = result.rowCount > 0 ? result.rows[0] : null;

    if (!user) {
      // Check Firestore cloud storage ONLY if user is missing in PostgreSQL AND has a verifiable passwordHash
      try {
        const { adminFirestore } = await import('../../lib/firebase-admin');
        const usersCol = adminFirestore?.collection?.('users');
        const snap =
          usersCol && typeof usersCol.where === 'function'
            ? await Promise.race([
                usersCol.where('email', '==', cleanIdentifier).limit(1).get(),
                new Promise<any>((resolve) => setTimeout(() => resolve({ empty: true, docs: [] }), 3000)),
              ])
            : { empty: true, docs: [] };

        if (snap && !snap.empty) {
          const docData = snap.docs[0].data();
          const restoredId = docData.id || docData.uid || snap.docs[0].id;
          const restoredPasswordHash = docData.passwordHash;
          const restoredPublicId = docData.publicId || `PHX-${Math.floor(100000 + Math.random() * 900000)}`;
          const restoredReferralCode = docData.referralCode || `PHX${Math.floor(10000 + Math.random() * 90000)}`;
          const isSuperAdmin = ADMIN_EMAILS.includes(cleanIdentifier);
          const restoredRole = isSuperAdmin ? 'ADMIN' : (docData.role || 'USER');

          // Security invariant: never accept a Firestore restore without a valid passwordHash match
          const passwordValid = Boolean(restoredPasswordHash) && await verifyPassword(restoredPasswordHash, password);

          if (passwordValid) {
            const freshHash = restoredPasswordHash;
            await db.query(`
              INSERT INTO users (
                id, public_id, full_name, email, phone, country, password_hash,
                status, role, email_verified_at, created_at, updated_at
              ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
              ON CONFLICT (id) DO UPDATE SET password_hash = $7, role = $9, status = $8
            `, [
              restoredId,
              restoredPublicId,
              docData.fullName || cleanIdentifier.split('@')[0],
              cleanIdentifier,
              docData.phone || null,
              docData.country || 'Global',
              freshHash,
              docData.status || 'ACTIVE',
              restoredRole,
            ]);

            await db.query(`
              INSERT INTO user_referrals (user_id, referral_code, created_at)
              VALUES ($1, $2, CURRENT_TIMESTAMP)
              ON CONFLICT (user_id) DO NOTHING
            `, [restoredId, restoredReferralCode]);

            await db.query(`
              INSERT INTO binary_placements (user_id, parent_user_id, side, status, placed_at, created_at)
              VALUES ($1, NULL, NULL, 'UNPLACED', NULL, CURRENT_TIMESTAMP)
              ON CONFLICT (user_id) DO NOTHING
            `, [restoredId]);

            user = {
              id: restoredId,
              public_id: restoredPublicId,
              full_name: docData.fullName || cleanIdentifier.split('@')[0],
              email: cleanIdentifier,
              phone: docData.phone || null,
              country: docData.country || 'Global',
              password_hash: freshHash,
              status: docData.status || 'ACTIVE',
              role: restoredRole,
              email_verified_at: new Date(),
              referral_code: restoredReferralCode,
            };
          }
        }
      } catch (fsErr) {
        console.warn('[Auth API] Firestore user restore error on login:', fsErr);
      }
    }

    if (!user) {
      if (req.cookies?.phx_session) {
        clearSessionCookie(req, res);
      }
      logSecurityEvent(db, {
        userId: null,
        eventType: 'FAILED_LOGIN',
        description: `Failed login attempt for identifier '${cleanIdentifier}' (user not found).`,
        userAgent: req.headers['user-agent'],
      }).catch(() => {});

      res.status(401).json({
        error: 'INVALID_CREDENTIALS',
        message: 'Invalid email/phone or password.',
      });
      return;
    }

    // Check account status
    if (user.status === 'SUSPENDED' || user.status === 'LOCKED') {
      if (req.cookies?.phx_session) {
        clearSessionCookie(req, res);
      }
      res.status(403).json({
        error: 'ACCOUNT_SUSPENDED',
        message: 'This account has been suspended or locked. Please contact security support.',
      });
      return;
    }

    // Check if user account was created via Google Sign-In without password
    if (!user.password_hash) {
      if (req.cookies?.phx_session) {
        clearSessionCookie(req, res);
      }
      res.status(401).json({
        error: 'GOOGLE_AUTH_ACCOUNT',
        message: 'This account was registered using Google Sign-In. Please click "Continue with Google" below to sign in.',
      });
      return;
    }

    // Verify Argon2id password hash
    const isValid = await verifyPassword(user.password_hash, password);
    if (!isValid) {
      if (req.cookies?.phx_session) {
        clearSessionCookie(req, res);
      }
      logSecurityEvent(db, {
        userId: user.id,
        eventType: 'FAILED_LOGIN',
        description: `Failed login attempt for user ${user.public_id} (incorrect password).`,
        userAgent: req.headers['user-agent'],
      }).catch(() => {});

      res.status(401).json({
        error: 'INVALID_CREDENTIALS',
        message: 'Invalid email/phone or password.',
      });
      return;
    }

    try {
      // Update last_login_at asynchronously so login never blocks on concurrent user-row updates
      db.query(`UPDATE users SET last_login_at = CURRENT_TIMESTAMP WHERE id = $1`, [user.id]).catch(() => {});

      // Create 30-day persistent session
      const rawSessionToken = generateRandomToken(32);
      const sessionTokenHash = hashToken(rawSessionToken);
      const userAgent = (req.headers['user-agent'] || '').slice(0, 500);

      await db.query(
        `INSERT INTO sessions (id, user_id, token_hash, user_agent, expires_at, created_at, last_used_at)
         VALUES ($1, $2, $3, $4, NOW() + INTERVAL '30 days', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
        [uuidv4(), user.id, sessionTokenHash, userAgent]
      );

      // Record login security event
      logSecurityEvent(db, {
        userId: user.id,
        eventType: 'LOGIN_SUCCESS',
        description: 'Session authentication handshake completed.',
        userAgent,
      }).catch(() => {});

      setSessionCookie(req, res, rawSessionToken, true);

      const loginUserIsAdmin = isUserAdmin({ email: user.email, role: user.role });
      const loginResolvedRole = loginUserIsAdmin ? 'ADMIN' : (user.role || 'USER');
      const loginAdminAccessLevel = resolveAdminAccessLevel({
        email: user.email,
        role: loginResolvedRole,
        isAdmin: loginUserIsAdmin,
      });

      res.status(200).json({
        message: 'Logged in successfully',
        sessionToken: rawSessionToken,
        user: {
          id: user.id,
          publicId: user.public_id,
          referralCode: user.referral_code,
          fullName: user.full_name,
          email: user.email,
          phone: user.phone,
          country: user.country,
          status: user.status,
          role: loginResolvedRole,
          isAdmin: loginUserIsAdmin,
          adminAccessLevel: loginAdminAccessLevel,
          emailVerified: Boolean(user.email_verified_at),
        },
      });
    } catch (sessionErr: any) {
      console.error('[Auth API] Session creation error during login:', sessionErr);
      res.status(500).json({
        error: 'SESSION_ERROR',
        message: 'Unable to initialize user session. Please try logging in again.',
      });
    }
  } catch (err: any) {
    console.error('[Auth API] Error in /login:', err);
    const errMessage = err?.message?.includes('timeout')
      ? 'Database connection is temporarily busy. Please retry in a moment.'
      : (err?.message || 'Sign in failed. Please check your credentials and try again.');
    res.status(401).json({ error: 'AUTH_FAILED', message: errMessage });
  }
});

/**
 * GET /api/auth/me
 * Returns authenticated user profile including publicId and referralCode.
 */
router.get('/me', requireAuth, async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const user = req.user!;
    const db = await getDb();

    // Query referral_code
    const refRes = await db.query<{ referral_code: string }>(
      `SELECT referral_code FROM user_referrals WHERE user_id = $1`,
      [user.id]
    );

    const referralCode = refRes.rowCount > 0 ? refRes.rows[0].referral_code : null;

    const resolvedAdminAccessLevel = req.adminAccessLevel ?? resolveAdminAccessLevel(user);

    res.status(200).json({
      user: {
        id: user.id,
        publicId: user.public_id,
        referralCode,
        fullName: user.fullName,
        email: user.email,
        phone: user.phone,
        country: user.country,
        status: user.status,
        role: user.role,
        isAdmin: isUserAdmin(user),
        adminAccessLevel: resolvedAdminAccessLevel,
        emailVerified: user.emailVerified,
        kycStatus: user.kycStatus || 'UNVERIFIED',
        kycRejectReason: user.kycRejectReason || null,
        kycVerifiedAt: user.kycVerifiedAt || null,
        createdAt: user.created_at,
        lastLoginAt: user.last_login_at,
      },
    });
  } catch (err) {
    console.error('[Auth API] Error in /me:', err);
    res.status(500).json({ error: 'SERVER_ERROR', message: 'Failed to retrieve user profile.' });
  }
});

/**
 * POST /api/auth/logout
 * Revokes active session and clears session cookie.
 */
router.post('/logout', requireAuth, async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const db = await getDb();
    if (req.sessionId) {
      await db.query(
        `UPDATE sessions SET revoked_at = CURRENT_TIMESTAMP WHERE id = $1`,
        [req.sessionId]
      );

      await logSecurityEvent(db, {
        userId: req.user!.id,
        eventType: 'SESSION_REVOKED',
        description: 'Operator explicitly terminated active session.',
        userAgent: req.headers['user-agent'],
      });
    }

    clearSessionCookie(req, res);
    res.status(200).json({ message: 'Logged out successfully.' });
  } catch (err) {
    console.error('[Auth API] Error in /logout:', err);
    res.status(500).json({ error: 'SERVER_ERROR', message: 'Failed to complete logout.' });
  }
});

/**
 * POST /api/auth/change-password
 * Requires currentPassword, newPassword, confirmPassword.
 * Verifies current password, enforces min 10 chars on new password, hashes with Argon2id,
 * revokes all other sessions for the user, and records security activity.
 */
router.post('/change-password', requireAuth, async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const user = req.user!;
    const { currentPassword, newPassword, confirmNewPassword, confirmPassword } = req.body;
    const confirmation = confirmNewPassword || confirmPassword;

    if (!currentPassword || !newPassword || !confirmation) {
      res.status(400).json({
        error: 'MISSING_FIELDS',
        message: 'Current password, new password, and confirmation are required.',
      });
      return;
    }

    if (newPassword !== confirmation) {
      res.status(400).json({
        error: 'PASSWORD_MISMATCH',
        message: 'New password and confirmation do not match.',
      });
      return;
    }

    if (typeof newPassword !== 'string' || newPassword.length < 10) {
      res.status(400).json({
        error: 'WEAK_PASSWORD',
        message: 'New password must be at least 10 characters long.',
      });
      return;
    }

    const db = await getDb();

    // Fetch current password hash
    const userRes = await db.query<{ password_hash: string }>(
      `SELECT password_hash FROM users WHERE id = $1`,
      [user.id]
    );

    if (userRes.rowCount === 0) {
      res.status(404).json({ error: 'USER_NOT_FOUND', message: 'User account not found.' });
      return;
    }

    const currentHash = userRes.rows[0].password_hash;
    const isCurrentValid = await verifyPassword(currentHash, currentPassword);

    if (!isCurrentValid) {
      res.status(401).json({
        error: 'INVALID_PASSWORD',
        message: 'The current password provided is incorrect.',
      });
      return;
    }

    // Hash new password with Argon2id
    const newPasswordHash = await hashPassword(newPassword);

    // Update password in canonical PostgreSQL record and clear any legacy password reset flags
    await db.query(
      `UPDATE users SET password_hash = $1, must_reset_password = FALSE, updated_at = CURRENT_TIMESTAMP WHERE id = $2`,
      [newPasswordHash, user.id]
    );

    // Sync updated passwordHash to Firebase/Firestore asynchronously so cloud backup stays in lockstep
    syncUserToFirebase({
      id: user.id,
      email: String(user.email).trim().toLowerCase(),
      fullName: user.fullName,
      publicId: user.public_id,
      phone: user.phone,
      country: user.country,
      status: user.status,
      password: newPassword,
      passwordHash: newPasswordHash,
      role: user.role,
    }).catch(() => {});

    // Revoke all OTHER active sessions for this user (keep current session active)
    if (req.sessionId) {
      await db.query(
        `UPDATE sessions SET revoked_at = CURRENT_TIMESTAMP WHERE user_id = $1 AND id != $2 AND revoked_at IS NULL`,
        [user.id, req.sessionId]
      );
    }

    // Record security event
    await logSecurityEvent(db, {
      userId: user.id,
      eventType: 'PASSWORD_CHANGED',
      description: 'Account password updated. All other active sessions terminated.',
      userAgent: req.headers['user-agent'],
    });

    // Trigger Phase 10 In-App & Web Push Notification
    try {
      const { notifySecurityAlert } = await import('../services/notificationService');
      await notifySecurityAlert({
        userId: user.id,
        title: 'Security Alert: Password Changed',
        message: 'Your account password was updated. All other active sessions have been terminated.',
        sourceId: `pwd-rot-${uuidv4()}`,
      });
    } catch {
      // Non-blocking notification
    }

    res.status(200).json({
      message: 'Password changed successfully. All other active sessions have been terminated.',
    });
  } catch (err) {
    console.error('[Auth API] Error in /change-password:', err);
    res.status(500).json({ error: 'SERVER_ERROR', message: 'Failed to update password.' });
  }
});

/**
 * GET /api/auth/sessions
 * Returns real active sessions for the authenticated user without exposing raw tokens.
 */
router.get('/sessions', requireAuth, async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const user = req.user!;
    const db = await getDb();

    const sessionsRes = await db.query(
      `
      SELECT 
        id,
        user_agent,
        created_at AS "createdAt",
        last_used_at AS "lastUsedAt",
        expires_at AS "expiresAt"
      FROM sessions
      WHERE user_id = $1 AND revoked_at IS NULL AND expires_at > CURRENT_TIMESTAMP
      ORDER BY last_used_at DESC
      `,
      [user.id]
    );

    const formattedSessions = sessionsRes.rows.map((s) => ({
      id: s.id,
      isCurrent: s.id === req.sessionId,
      device: parseUserAgentSummary(s.user_agent),
      createdAt: s.createdAt,
      lastUsedAt: s.lastUsedAt,
      expiresAt: s.expiresAt,
    }));

    res.status(200).json({
      sessions: formattedSessions,
    });
  } catch (err) {
    console.error('[Auth API] Error in GET /sessions:', err);
    res.status(500).json({ error: 'SERVER_ERROR', message: 'Failed to retrieve active sessions.' });
  }
});

/**
 * DELETE /api/auth/sessions/:sessionId
 * Allows users to revoke one of their own active sessions.
 */
router.delete('/sessions/:sessionId', requireAuth, async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const user = req.user!;
    const { sessionId } = req.params;

    if (!sessionId) {
      res.status(400).json({ error: 'MISSING_SESSION_ID', message: 'Session ID is required.' });
      return;
    }

    const db = await getDb();

    // Ensure the session belongs to this authenticated user
    const checkRes = await db.query(
      `SELECT id, user_agent FROM sessions WHERE id = $1 AND user_id = $2`,
      [sessionId, user.id]
    );

    if (checkRes.rowCount === 0) {
      res.status(404).json({
        error: 'SESSION_NOT_FOUND',
        message: 'Session not found or not authorized to revoke.',
      });
      return;
    }

    // Revoke the session
    await db.query(
      `UPDATE sessions SET revoked_at = CURRENT_TIMESTAMP WHERE id = $1 AND user_id = $2`,
      [sessionId, user.id]
    );

    const isCurrent = sessionId === req.sessionId;
    if (isCurrent) {
      clearSessionCookie(req, res);
    }

    // Log security activity
    await logSecurityEvent(db, {
      userId: user.id,
      eventType: 'SESSION_REVOKED',
      description: isCurrent ? 'Current session revoked by operator.' : 'Remote session revoked by operator.',
      userAgent: req.headers['user-agent'],
    });

    res.status(200).json({
      message: 'Session revoked successfully.',
      isCurrent,
    });
  } catch (err) {
    console.error('[Auth API] Error in DELETE /sessions/:sessionId:', err);
    res.status(500).json({ error: 'SERVER_ERROR', message: 'Failed to revoke session.' });
  }
});

/**
 * POST /api/auth/sessions/:sessionId/revoke (Alternative method for POST clients)
 */
router.post('/sessions/:sessionId/revoke', requireAuth, async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const user = req.user!;
    const { sessionId } = req.params;

    const db = await getDb();
    const checkRes = await db.query(
      `SELECT id FROM sessions WHERE id = $1 AND user_id = $2`,
      [sessionId, user.id]
    );

    if (checkRes.rowCount === 0) {
      res.status(404).json({
        error: 'SESSION_NOT_FOUND',
        message: 'Session not found or not authorized to revoke.',
      });
      return;
    }

    await db.query(
      `UPDATE sessions SET revoked_at = CURRENT_TIMESTAMP WHERE id = $1 AND user_id = $2`,
      [sessionId, user.id]
    );

    const isCurrent = sessionId === req.sessionId;
    if (isCurrent) {
      clearSessionCookie(req, res);
    }

    await logSecurityEvent(db, {
      userId: user.id,
      eventType: 'SESSION_REVOKED',
      description: isCurrent ? 'Current session revoked by operator.' : 'Remote session revoked by operator.',
      userAgent: req.headers['user-agent'],
    });

    res.status(200).json({
      message: 'Session revoked successfully.',
      isCurrent,
    });
  } catch (err) {
    console.error('[Auth API] Error in POST /sessions/:sessionId/revoke:', err);
    res.status(500).json({ error: 'SERVER_ERROR', message: 'Failed to revoke session.' });
  }
});

/**
 * POST /api/auth/sessions/revoke-others
 * Terminates all active sessions for the current user except the active one.
 */
router.post('/sessions/revoke-others', requireAuth, async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const user = req.user!;
    const currentSessionId = req.sessionId;

    if (!currentSessionId) {
      res.status(400).json({ error: 'NO_ACTIVE_SESSION', message: 'No active session found.' });
      return;
    }

    const db = await getDb();

    await db.query(
      `UPDATE sessions SET revoked_at = CURRENT_TIMESTAMP WHERE user_id = $1 AND id != $2 AND revoked_at IS NULL`,
      [user.id, currentSessionId]
    );

    await logSecurityEvent(db, {
      userId: user.id,
      eventType: 'SESSIONS_REVOKED_ALL_OTHERS',
      description: 'Logged out of all other active devices.',
      userAgent: req.headers['user-agent'],
    });

    res.status(200).json({
      message: 'All other active devices and sessions have been logged out.',
    });
  } catch (err) {
    console.error('[Auth API] Error in /sessions/revoke-others:', err);
    res.status(500).json({ error: 'SERVER_ERROR', message: 'Failed to terminate other sessions.' });
  }
});

/**
 * POST /api/auth/resend-verification
 * Dispatches a new email verification token for authenticated or unauthenticated users.
 */
router.post('/resend-verification', async (req: Request, res: Response): Promise<void> => {
  try {
    let targetEmail: string | null = null;
    let targetUserId: string | null = null;

    // Check if called with auth session (supports Bearer token or cookie)
    const candidates = extractCandidateSessionTokens(req);
    const db = await getDb();

    if (candidates.length > 0) {
      const candidateHashes = candidates.map((c) => hashToken(c.token));
      const sessionRes = await db.query<{ user_id: string; email: string; email_verified_at: Date | null }>(
        `SELECT s.user_id, u.email, u.email_verified_at 
         FROM sessions s 
         JOIN users u ON s.user_id = u.id 
         WHERE s.token_hash = ANY($1::text[]) AND s.revoked_at IS NULL AND s.expires_at > CURRENT_TIMESTAMP
         ORDER BY s.last_used_at DESC NULLS LAST
         LIMIT 1`,
        [candidateHashes]
      );
      if (sessionRes.rowCount > 0) {
        if (sessionRes.rows[0].email_verified_at) {
          res.status(200).json({ message: 'Email address is already verified.' });
          return;
        }
        targetUserId = sessionRes.rows[0].user_id;
        targetEmail = sessionRes.rows[0].email;
      }
    }

    if (!targetUserId && req.body.email) {
      const emailRes = await db.query<{ id: string; email: string; email_verified_at: Date | null }>(
        `SELECT id, email, email_verified_at FROM users WHERE LOWER(TRIM(email)) = $1`,
        [String(req.body.email).trim().toLowerCase()]
      );
      if (emailRes.rowCount > 0) {
        if (emailRes.rows[0].email_verified_at) {
          res.status(200).json({ message: 'Email address is already verified.' });
          return;
        }
        targetUserId = emailRes.rows[0].id;
        targetEmail = emailRes.rows[0].email;
      }
    }

    if (targetUserId && targetEmail) {
      const rawVerifyToken = generateRandomToken(32);
      const verifyTokenHash = hashToken(rawVerifyToken);
      const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000); // 24 hours

      await db.query(
        `INSERT INTO auth_tokens (id, user_id, type, token_hash, expires_at, created_at)
         VALUES ($1, $2, 'EMAIL_VERIFY', $3, $4, CURRENT_TIMESTAMP)`,
        [uuidv4(), targetUserId, verifyTokenHash, expiresAt]
      );

      await logSecurityEvent(db, {
        userId: targetUserId,
        eventType: 'EMAIL_VERIFICATION_SENT',
        description: `Verification link dispatched to ${targetEmail}.`,
        userAgent: req.headers['user-agent'],
      });
    }

    res.status(200).json({
      message: 'If the account exists and is unverified, a verification link has been dispatched.',
    });
  } catch (err) {
    console.error('[Auth API] Error in /resend-verification:', err);
    res.status(500).json({ error: 'SERVER_ERROR', message: 'Failed to process verification dispatch.' });
  }
});

/**
 * POST /api/auth/forgot-password
 * Enumeration-safe password reset OTP generation and dispatch.
 */
router.post('/forgot-password', passwordResetLimiter, async (req: Request, res: Response): Promise<void> => {
  try {
    const { email } = req.body;
    if (!email || typeof email !== 'string') {
      res.status(400).json({ error: 'INVALID_EMAIL', message: 'Valid email address is required.' });
      return;
    }

    const normalizedEmail = String(email).trim().toLowerCase();
    const db = await getDb();
    const userRes = await db.query<{ id: string; email: string }>(
      `SELECT id, email FROM users WHERE LOWER(TRIM(email)) = $1 LIMIT 1`,
      [normalizedEmail]
    );

    if (userRes.rowCount > 0) {
      const user = userRes.rows[0];
      // Generate cryptographically secure 6-digit numeric OTP code
      const crypto = await import('crypto');
      const rawOtp = crypto.randomInt(100000, 999999).toString();
      const otpHash = hashToken(rawOtp);
      const rawResetToken = generateRandomToken(32);
      const tokenHash = hashToken(rawResetToken);
      const expiresAt = new Date(Date.now() + 15 * 60 * 1000); // 15 minutes

      // Normalize stored email on the user record if legacy whitespace/casing existed
      if (user.email !== normalizedEmail) {
        await db.query(
          `UPDATE users SET email = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2`,
          [normalizedEmail, user.id]
        ).catch(() => {});
      }

      // Invalidate previous unused reset tokens for this user
      await db.query(
        `UPDATE auth_tokens SET used_at = CURRENT_TIMESTAMP WHERE user_id = $1 AND type = 'PASSWORD_RESET' AND used_at IS NULL`,
        [user.id]
      );

      // Insert 6-digit OTP token
      await db.query(
        `INSERT INTO auth_tokens (id, user_id, type, token_hash, expires_at, created_at)
         VALUES ($1, $2, $3, $4, $5, CURRENT_TIMESTAMP)`,
        [uuidv4(), user.id, 'PASSWORD_RESET', otpHash, expiresAt]
      );

      // Insert full token
      await db.query(
        `INSERT INTO auth_tokens (id, user_id, type, token_hash, expires_at, created_at)
         VALUES ($1, $2, $3, $4, $5, CURRENT_TIMESTAMP)`,
        [uuidv4(), user.id, 'PASSWORD_RESET', tokenHash, expiresAt]
      );

      // Dispatch OTP Email
      const { sendPasswordResetOtpEmail } = await import('../services/emailService');
      await sendPasswordResetOtpEmail(normalizedEmail, rawOtp);
    }

    res.status(200).json({
      message: 'If an account exists with this email, password reset instructions and a 6-digit verification code have been dispatched to your inbox.',
    });
  } catch (err) {
    console.error('[Auth API] Error in /forgot-password:', err);
    res.status(500).json({ error: 'SERVER_ERROR', message: 'Failed to process password recovery request.' });
  }
});

/**
 * POST /api/auth/reset-password
 * Validates 6-digit OTP code or reset token, hashes new password with Argon2id, marks token used, and revokes all active sessions.
 */
router.post('/reset-password', passwordResetLimiter, async (req: Request, res: Response): Promise<void> => {
  try {
    const { token, code, email, newPassword } = req.body;

    const tokenOrCode = (code || token || '').toString().trim();
    if (!tokenOrCode || !newPassword) {
      res.status(400).json({ error: 'MISSING_FIELDS', message: 'Verification code (or reset token) and new password are required.' });
      return;
    }

    if (typeof newPassword !== 'string' || newPassword.length < 8) {
      res.status(400).json({ error: 'WEAK_PASSWORD', message: 'Password must be at least 8 characters long.' });
      return;
    }

    const db = await getDb();
    const tokenHash = hashToken(tokenOrCode);

    let tokenRes: any;
    if (email && typeof email === 'string') {
      const normalizedEmail = String(email).trim().toLowerCase();
      tokenRes = await db.query<{ id: string; user_id: string; expires_at: Date; used_at: Date | null }>(
        `SELECT t.id, t.user_id, t.expires_at, t.used_at 
         FROM auth_tokens t
         INNER JOIN users u ON t.user_id = u.id
         WHERE t.token_hash = $1 AND t.type = 'PASSWORD_RESET' AND LOWER(TRIM(u.email)) = $2`,
        [tokenHash, normalizedEmail]
      );
    } else {
      tokenRes = await db.query<{ id: string; user_id: string; expires_at: Date; used_at: Date | null }>(
        `SELECT id, user_id, expires_at, used_at FROM auth_tokens WHERE token_hash = $1 AND type = 'PASSWORD_RESET'`,
        [tokenHash]
      );
    }

    if (tokenRes.rowCount === 0) {
      res.status(400).json({ error: 'INVALID_TOKEN', message: 'Invalid or expired password reset verification code.' });
      return;
    }

    const tokenRecord = tokenRes.rows[0];

    if (tokenRecord.used_at) {
      res.status(400).json({ error: 'TOKEN_USED', message: 'This password reset verification code has already been used.' });
      return;
    }

    if (new Date(tokenRecord.expires_at) < new Date()) {
      res.status(400).json({ error: 'TOKEN_EXPIRED', message: 'Password reset verification code has expired. Please request a new one.' });
      return;
    }

    // Hash exact password with the exact same Argon2id function used by /api/auth/login
    const newPasswordHash = await hashPassword(newPassword);

    // Fetch canonical user record for normalization and cloud backup synchronization
    const canonicalUserRes = await db.query<{
      id: string;
      public_id: string;
      full_name: string;
      email: string;
      phone: string | null;
      country: string;
      status: string;
      role: string;
    }>(
      `SELECT id, public_id, full_name, email, phone, country, status, role FROM users WHERE id = $1 LIMIT 1`,
      [tokenRecord.user_id]
    );
    const canonicalUser = canonicalUserRes.rows[0];
    const cleanCanonicalEmail = canonicalUser ? String(canonicalUser.email).trim().toLowerCase() : null;

    // Update canonical user record: normalize email, store new password_hash, clear legacy must_reset_password flag
    await db.query(
      `UPDATE users
       SET password_hash = $1,
           email = COALESCE($2, LOWER(TRIM(email))),
           must_reset_password = FALSE,
           email_verified_at = COALESCE(email_verified_at, CURRENT_TIMESTAMP),
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $3`,
      [newPasswordHash, cleanCanonicalEmail, tokenRecord.user_id]
    );

    // Invalidate the used reset token and all outstanding PASSWORD_RESET tokens for this user
    await db.query(
      `UPDATE auth_tokens SET used_at = CURRENT_TIMESTAMP WHERE id = $1 OR (user_id = $2 AND type = 'PASSWORD_RESET' AND used_at IS NULL)`,
      [tokenRecord.id, tokenRecord.user_id]
    );

    // Revoke all previous active sessions so subsequent logins authenticate freshly with the new password
    await db.query(
      `UPDATE sessions SET revoked_at = CURRENT_TIMESTAMP WHERE user_id = $1 AND revoked_at IS NULL`,
      [tokenRecord.user_id]
    );

    await logSecurityEvent(db, {
      userId: tokenRecord.user_id,
      eventType: 'PASSWORD_CHANGED',
      description: 'Password reset via cryptographic recovery code. Legacy reset flags cleared.',
      userAgent: req.headers['user-agent'],
    });

    // Synchronize the new passwordHash & password to Firestore/Firebase Auth asynchronously so stale cloud state can NEVER overwrite it
    if (canonicalUser && cleanCanonicalEmail) {
      syncUserToFirebase({
        id: canonicalUser.id,
        email: cleanCanonicalEmail,
        fullName: canonicalUser.full_name,
        publicId: canonicalUser.public_id,
        phone: canonicalUser.phone,
        country: canonicalUser.country,
        status: canonicalUser.status,
        password: newPassword,
        passwordHash: newPasswordHash,
        role: canonicalUser.role,
      }).catch(() => {});
    }

    res.status(200).json({
      message: 'Your password has been successfully reset. You may now sign in with your new password.',
    });
  } catch (err) {
    console.error('[Auth API] Error in /reset-password:', err);
    res.status(500).json({ error: 'SERVER_ERROR', message: 'Failed to reset password.' });
  }
});

/**
 * POST /api/auth/verify-email
 */
router.post('/verify-email', async (req: Request, res: Response): Promise<void> => {
  try {
    const { token } = req.body;
    if (!token) {
      res.status(400).json({ error: 'MISSING_TOKEN', message: 'Verification token is required.' });
      return;
    }

    const db = await getDb();
    const tokenHash = hashToken(token);

    const tokenRes = await db.query<{ id: string; user_id: string; expires_at: Date; used_at: Date | null }>(
      `SELECT id, user_id, expires_at, used_at FROM auth_tokens WHERE token_hash = $1 AND type = 'EMAIL_VERIFY'`,
      [tokenHash]
    );

    if (tokenRes.rowCount === 0) {
      res.status(400).json({ error: 'INVALID_TOKEN', message: 'Invalid or expired verification token.' });
      return;
    }

    const tokenRecord = tokenRes.rows[0];

    if (tokenRecord.used_at) {
      res.status(400).json({ error: 'TOKEN_USED', message: 'This email verification token has already been used.' });
      return;
    }

    if (new Date(tokenRecord.expires_at) < new Date()) {
      res.status(400).json({ error: 'TOKEN_EXPIRED', message: 'Verification token has expired.' });
      return;
    }

    await db.query(
      `UPDATE users SET email_verified_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
      [tokenRecord.user_id]
    );

    await db.query(
      `UPDATE auth_tokens SET used_at = CURRENT_TIMESTAMP WHERE id = $1`,
      [tokenRecord.id]
    );

    await logSecurityEvent(db, {
      userId: tokenRecord.user_id,
      eventType: 'EMAIL_VERIFIED',
      description: 'Email address verified successfully.',
      userAgent: req.headers['user-agent'],
    });

    res.status(200).json({ message: 'Email address has been successfully verified.' });
  } catch (err) {
    console.error('[Auth API] Error in /verify-email:', err);
    res.status(500).json({ error: 'SERVER_ERROR', message: 'Failed to verify email.' });
  }
});

export default router;
