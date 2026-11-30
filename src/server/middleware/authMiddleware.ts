import { Request, Response, NextFunction } from 'express';
import { v4 as uuidv4 } from 'uuid';
import { getDb } from '../db/db';
import { hashToken } from '../utils/crypto';

export type AdminAccessLevel = 'SUPER_ADMIN' | 'VIEW_ONLY' | null;

export const PRIMARY_SUPER_ADMIN_EMAIL = 'phivonexcore@gmail.com';

export interface AuthenticatedUser {
  id: string;
  public_id: string;
  fullName: string;
  email: string;
  phone: string | null;
  country: string;
  status: string;
  role: string;
  adminAccessLevel?: AdminAccessLevel;
  emailVerified: boolean;
  emailVerifiedAt: string | null;
  kycStatus?: 'UNVERIFIED' | 'PENDING' | 'VERIFIED' | 'REJECTED';
  kycRejectReason?: string | null;
  kycVerifiedAt?: string | null;
  created_at?: string;
  last_login_at?: string;
}

export interface AuthRequest extends Request {
  user?: AuthenticatedUser;
  adminAccessLevel?: AdminAccessLevel;
  sessionTokenHash?: string;
  sessionId?: string;
}

export const ADMIN_EMAILS = [
  PRIMARY_SUPER_ADMIN_EMAIL,
  'shahjalal639832@gmail.com',
  'md.asifuzzman.dhakacollege@gmail.com',
  'mdasifuzzman.official@gmail.com',
  'admin@phivonex.com',
  (process.env.ADMIN_EMAIL || '').toLowerCase().trim(),
].filter(Boolean);

export const SESSION_COOKIE_NAME = 'phx_session';
export const SESSION_DURATION_DAYS = 30;
export const SESSION_DURATION_MS = SESSION_DURATION_DAYS * 24 * 60 * 60 * 1000;
export const SLIDING_RENEWAL_THRESHOLD_MS = 15 * 24 * 60 * 60 * 1000;

export function isHttpsRequest(req: Request): boolean {
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  const isProdEnv =
    (process.env.NODE_ENV || '').toLowerCase() === 'production' ||
    (process.env.APP_ENV || '').toLowerCase() === 'production';
  return req.secure || proto === 'https' || isProdEnv;
}

function isCrossSitePreviewContext(req: Request): boolean {
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').toLowerCase();
  const secFetchDest = String(req.headers['sec-fetch-dest'] || '').toLowerCase();
  const secFetchSite = String(req.headers['sec-fetch-site'] || '').toLowerCase();
  return (
    secFetchDest === 'iframe' ||
    secFetchSite === 'cross-site' ||
    host.includes('usercontent.goog') ||
    host.includes('aistudio.google.com')
  );
}

export function buildSessionCookieOptions(req: Request, persistent = true): Record<string, any> {
  const secure = isHttpsRequest(req);
  const useCrossSite = secure && isCrossSitePreviewContext(req);
  const options: Record<string, any> = {
    httpOnly: true,
    secure,
    sameSite: useCrossSite ? 'none' : 'lax',
    ...(useCrossSite ? { partitioned: true } : {}),
    path: '/',
  };
  if (persistent) {
    options.maxAge = SESSION_DURATION_MS;
    options.expires = new Date(Date.now() + SESSION_DURATION_MS);
  }
  return options;
}

export function setSessionCookie(req: Request, res: Response, rawToken: string, persistent = true): void {
  res.setHeader('Cache-Control', 'no-store, private');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Vary', 'Cookie, Authorization');
  res.cookie(SESSION_COOKIE_NAME, rawToken, buildSessionCookieOptions(req, persistent));
}

export function clearSessionCookie(req: Request, res: Response): void {
  res.setHeader('Cache-Control', 'no-store, private');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Vary', 'Cookie, Authorization');
  const opts = buildSessionCookieOptions(req, false);
  delete opts.maxAge;
  delete opts.expires;
  res.clearCookie(SESSION_COOKIE_NAME, opts);
}

export function extractCandidateSessionTokens(req: Request): Array<{ token: string; source: 'bearer' | 'cookie' }> {
  const candidates: Array<{ token: string; source: 'bearer' | 'cookie' }> = [];
  const seen = new Set<string>();

  const authHeader = typeof req.headers.authorization === 'string' ? req.headers.authorization.trim() : '';
  if (authHeader.toLowerCase().startsWith('bearer ')) {
    const bearer = authHeader.slice(7).trim();
    if (bearer && !seen.has(bearer)) {
      seen.add(bearer);
      candidates.push({ token: bearer, source: 'bearer' });
    }
  }

  const cookieToken = typeof req.cookies?.phx_session === 'string' ? req.cookies.phx_session.trim() : '';
  if (cookieToken && !seen.has(cookieToken)) {
    seen.add(cookieToken);
    candidates.push({ token: cookieToken, source: 'cookie' });
  }

  return candidates;
}

export function isUserAdmin(user?: { email?: string; role?: string; isAdmin?: boolean } | null): boolean {
  if (!user) return false;
  if (user.isAdmin === true) return true;
  const roleUpper = (user.role || '').toUpperCase().trim();
  if (roleUpper === 'ADMIN' || roleUpper === 'SUPER_ADMIN') return true;
  if (user.email && ADMIN_EMAILS.includes(user.email.toLowerCase().trim())) return true;
  return false;
}

export function resolveAdminAccessLevel(
  user?: { email?: string; role?: string; isAdmin?: boolean } | null
): AdminAccessLevel {
  if (!isUserAdmin(user)) return null;
  const normalizedEmail = (user?.email || '').toLowerCase().trim();
  if (normalizedEmail === PRIMARY_SUPER_ADMIN_EMAIL) {
    return 'SUPER_ADMIN';
  }
  return 'VIEW_ONLY';
}

export function isReadOnlyAdminHttpMethod(method?: string): boolean {
  const upper = (method || 'GET').toUpperCase();
  return upper === 'GET' || upper === 'HEAD' || upper === 'OPTIONS';
}

export async function logBlockedReadOnlyMutation(
  req: AuthRequest,
  accessLevel: AdminAccessLevel
): Promise<void> {
  try {
    const db = await getDb();
    await db.query(
      `INSERT INTO security_audit_logs (trace_id, actor_user_id, action_type, severity, payload, created_at)
       VALUES ($1, $2, $3, $4, $5::jsonb, CURRENT_TIMESTAMP)`,
      [
        `RBAC-${uuidv4()}`,
        req.user?.id || null,
        'BLOCKED_READ_ONLY_ADMIN_MUTATION',
        'WARN',
        JSON.stringify({
          method: req.method,
          path: req.originalUrl,
          actorEmail: req.user?.email || null,
          actorPublicId: req.user?.public_id || null,
          adminAccessLevel: accessLevel,
        }),
      ]
    );
  } catch (err) {
    console.warn('[RBAC Audit Log Notice] Failed to record blocked read-only mutation:', err);
  }
}

function enforceAdminAccess(req: AuthRequest, res: Response, next: NextFunction): void {
  if (!isUserAdmin(req.user)) {
    res.status(403).json({
      error: 'FORBIDDEN',
      message: 'Access denied. Administrative privileges required.',
    });
    return;
  }

  const accessLevel = resolveAdminAccessLevel(req.user);
  req.adminAccessLevel = accessLevel;
  if (req.user) {
    req.user.adminAccessLevel = accessLevel;
  }

  if (isReadOnlyAdminHttpMethod(req.method)) {
    return next();
  }

  if (accessLevel !== 'SUPER_ADMIN') {
    logBlockedReadOnlyMutation(req, accessLevel).catch(() => {});
    res.status(403).json({
      success: false,
      error: 'READ_ONLY_ADMIN_FORBIDDEN',
      message: `View-Only Admin Access: Only the Primary Super Admin (${PRIMARY_SUPER_ADMIN_EMAIL}) can execute changes.`,
    });
    return;
  }

  return next();
}

export async function requireAuth(req: AuthRequest, res: Response, next: NextFunction): Promise<void> {
  res.setHeader('Cache-Control', 'no-store, private');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Vary', 'Cookie, Authorization');

  const candidates = extractCandidateSessionTokens(req);

  if (candidates.length === 0) {
    res.status(401).json({
      error: 'UNAUTHORIZED',
      message: 'Authentication required. No active session found.',
    });
    return;
  }

  try {
    const db = await getDb();
    const hashedCandidates = candidates.map((c) => ({
      ...c,
      tokenHash: hashToken(c.token),
    }));
    const candidateHashes = hashedCandidates.map((c) => c.tokenHash);

    // Query all matching session rows (check active non-revoked, non-expired sessions first so a stale cookie never overrides a valid Bearer token)
    const sessionRes = await db.query(
      `
      SELECT 
        s.id AS session_id,
        s.token_hash,
        s.expires_at,
        s.revoked_at,
        u.id AS user_id,
        u.public_id,
        u.full_name,
        u.email,
        u.phone,
        u.country,
        u.status,
        COALESCE(u.role, 'USER') AS role,
        u.email_verified_at,
        COALESCE(u.kyc_status, 'UNVERIFIED') AS kyc_status,
        u.kyc_reject_reason,
        u.kyc_verified_at,
        u.created_at,
        u.last_login_at
      FROM sessions s
      JOIN users u ON s.user_id = u.id
      WHERE s.token_hash = ANY($1::text[])
      ORDER BY
        CASE WHEN s.revoked_at IS NULL AND s.expires_at > NOW() THEN 0 ELSE 1 END ASC,
        s.last_used_at DESC NULLS LAST
      LIMIT 5
      `,
      [candidateHashes]
    );

    if (sessionRes.rows.length === 0) {
      if (req.cookies?.phx_session) {
        clearSessionCookie(req, res);
      }
      res.status(401).json({
        error: 'UNAUTHORIZED',
        message: 'Invalid session token.',
      });
      return;
    }

    const activeRow = sessionRes.rows.find(
      (r: any) => !r.revoked_at && new Date(r.expires_at).getTime() > Date.now()
    );

    if (!activeRow) {
      if (req.cookies?.phx_session) {
        clearSessionCookie(req, res);
      }
      res.status(401).json({
        error: 'SESSION_EXPIRED',
        message: 'Session has expired or been revoked.',
      });
      return;
    }

    const row = activeRow;
    const tokenHash = row.token_hash;
    const matchedCandidate = hashedCandidates.find((c) => c.tokenHash === tokenHash) || hashedCandidates[0];
    const token = matchedCandidate.token;

    // Check user account status
    if (row.status === 'SUSPENDED') {
      res.status(403).json({
        error: 'ACCOUNT_SUSPENDED',
        message: 'Account is suspended. Please contact support.',
      });
      return;
    }

    if (row.status === 'LOCKED') {
      res.status(403).json({
        error: 'ACCOUNT_LOCKED',
        message: 'Account is locked for security reasons.',
      });
      return;
    }

    // Sliding session renewal & self-healing cookie: if < 15 days remain, extend DB expires_at by 30 days.
    // If authenticated via Bearer token while phx_session cookie was missing or stale, re-issue the cookie too.
    const remainingMs = new Date(row.expires_at).getTime() - Date.now();
    const cookieWasMissingOrStale =
      matchedCandidate.source === 'bearer' && req.cookies?.phx_session !== token;

    if (remainingMs < SLIDING_RENEWAL_THRESHOLD_MS) {
      db.query(
        `UPDATE sessions
         SET expires_at = NOW() + INTERVAL '30 days',
             last_used_at = CURRENT_TIMESTAMP
         WHERE token_hash = $1`,
        [tokenHash]
      ).catch(console.error);
      setSessionCookie(req, res, token, true);
    } else {
      if (cookieWasMissingOrStale) {
        setSessionCookie(req, res, token, true);
      }
      // Update last_used_at timestamp asynchronously
      db.query(`UPDATE sessions SET last_used_at = CURRENT_TIMESTAMP WHERE token_hash = $1`, [tokenHash]).catch(console.error);
    }

    let resolvedRole = row.role || 'USER';
    const emailLower = (row.email || '').toLowerCase().trim();
    const isHardcodedAdmin = ADMIN_EMAILS.includes(emailLower);
    const isRoleAdmin = resolvedRole.toUpperCase() === 'ADMIN' || resolvedRole.toUpperCase() === 'SUPER_ADMIN';

    if (isHardcodedAdmin || isRoleAdmin) {
      resolvedRole = 'ADMIN';
      if (row.role !== 'ADMIN') {
        db.query(`UPDATE users SET role = 'ADMIN' WHERE id = $1`, [row.user_id]).catch(console.error);
      }
    }

    const adminAccessLevel = resolveAdminAccessLevel({
      email: row.email,
      role: resolvedRole,
    });

    req.user = {
      id: row.user_id,
      public_id: row.public_id,
      fullName: row.full_name,
      email: row.email,
      phone: row.phone,
      country: row.country,
      status: row.status,
      role: resolvedRole,
      adminAccessLevel,
      emailVerified: !!row.email_verified_at,
      emailVerifiedAt: row.email_verified_at,
      kycStatus: row.kyc_status || 'UNVERIFIED',
      kycRejectReason: row.kyc_reject_reason || null,
      kycVerifiedAt: row.kyc_verified_at || null,
      created_at: row.created_at,
      last_login_at: row.last_login_at,
    };
    req.adminAccessLevel = adminAccessLevel;
    req.sessionId = row.session_id;
    req.sessionTokenHash = tokenHash;

    next();
  } catch (err) {
    console.error('[Auth Middleware Error]', err);
    res.status(500).json({
      error: 'INTERNAL_ERROR',
      message: 'An internal authentication error occurred.',
    });
  }
}

/**
 * requireAdmin
 * Strict two-tier administrative authorization middleware (SUPER_ADMIN vs VIEW_ONLY).
 * Normal users receive 403 FORBIDDEN; VIEW_ONLY admins may perform read-only methods
 * (GET/HEAD/OPTIONS) and receive 403 READ_ONLY_ADMIN_FORBIDDEN on mutations.
 */
export async function requireAdmin(req: AuthRequest, res: Response, next: NextFunction): Promise<void> {
  const adminKey = req.headers['x-admin-key'];
  const expectedKey = process.env.ADMIN_API_KEY;

  if (adminKey && expectedKey && adminKey === expectedKey) {
    req.adminAccessLevel = 'SUPER_ADMIN';
    return next();
  }

  // If already authenticated by preceding auth middleware
  if (req.user) {
    return enforceAdminAccess(req, res, next);
  }

  // Otherwise, enforce session auth and verify ADMIN role + tier
  await requireAuth(req, res, () => {
    enforceAdminAccess(req, res, next);
  });
}

/**
 * requireSuperAdmin
 * Strictly enforces PRIMARY_SUPER_ADMIN_EMAIL (phivonexcore@gmail.com) access for BOTH
 * read (GET) and write operations on sensitive administrative controls (e.g. database snapshots).
 * VIEW_ONLY admins receive 403 READ_ONLY_ADMIN_FORBIDDEN; standard users receive 403 FORBIDDEN.
 */
export async function requireSuperAdmin(req: AuthRequest, res: Response, next: NextFunction): Promise<void> {
  const adminKey = req.headers['x-admin-key'];
  const expectedKey = process.env.ADMIN_API_KEY;

  if (adminKey && expectedKey && adminKey === expectedKey) {
    req.adminAccessLevel = 'SUPER_ADMIN';
    return next();
  }

  const verifySuperAdmin = () => {
    if (!isUserAdmin(req.user)) {
      res.status(403).json({
        error: 'FORBIDDEN',
        message: 'Access denied. Administrative privileges required.',
      });
      return;
    }

    const accessLevel = resolveAdminAccessLevel(req.user);
    req.adminAccessLevel = accessLevel;
    if (req.user) {
      req.user.adminAccessLevel = accessLevel;
    }

    if (accessLevel !== 'SUPER_ADMIN') {
      logBlockedReadOnlyMutation(req, accessLevel).catch(() => {});
      res.status(403).json({
        success: false,
        error: 'READ_ONLY_ADMIN_FORBIDDEN',
        message: `Super Admin Access Required: Only the Primary Super Admin (${PRIMARY_SUPER_ADMIN_EMAIL}) can perform this operation.`,
      });
      return;
    }

    return next();
  };

  if (req.user) {
    verifySuperAdmin();
    return;
  }

  await requireAuth(req, res, () => {
    verifySuperAdmin();
  });
}

/**
 * optionalAuth
 * Resolves `req.user` if a valid session token is present; otherwise continues as an unauthenticated request.
 */
export async function optionalAuth(req: AuthRequest, _res: Response, next: NextFunction): Promise<void> {
  const candidates = extractCandidateSessionTokens(req);

  if (candidates.length === 0) {
    return next();
  }

  try {
    const db = await getDb();
    const candidateHashes = candidates.map((c) => hashToken(c.token));
    const sessionRes = await db.query(
      `
      SELECT
        s.id AS session_id,
        s.expires_at,
        s.revoked_at,
        u.id AS user_id,
        u.public_id,
        u.full_name,
        u.email,
        u.phone,
        u.country,
        u.status,
        COALESCE(u.role, 'USER') AS role,
        u.email_verified_at
      FROM sessions s
      JOIN users u ON s.user_id = u.id
      WHERE s.token_hash = ANY($1::text[])
        AND s.revoked_at IS NULL
        AND s.expires_at > NOW()
      ORDER BY s.last_used_at DESC NULLS LAST
      LIMIT 1
      `,
      [candidateHashes]
    );

    if (sessionRes.rows.length > 0) {
      const row = sessionRes.rows[0];
      if (row.status === 'ACTIVE') {
        const resolvedRole = isUserAdmin({ email: row.email, role: row.role }) ? 'ADMIN' : (row.role || 'USER');
        const adminAccessLevel = resolveAdminAccessLevel({ email: row.email, role: resolvedRole });
        req.user = {
          id: row.user_id,
          public_id: row.public_id,
          fullName: row.full_name,
          email: row.email,
          phone: row.phone,
          country: row.country,
          status: row.status,
          role: resolvedRole,
          adminAccessLevel,
          emailVerified: !!row.email_verified_at,
          emailVerifiedAt: row.email_verified_at,
        };
        req.adminAccessLevel = adminAccessLevel;
      }
    }
  } catch {
    // Ignore optional auth lookup errors
  }

  next();
}


