import React, { createContext, useContext, useEffect, useState, useCallback, useRef } from 'react';
import { auth, db, googleAuthProvider } from '../lib/firebase';
import {
  signInWithPopup,
  signInWithRedirect,
  getRedirectResult,
  signOut as fbSignOut,
} from 'firebase/auth';
import { doc, setDoc, onSnapshot } from 'firebase/firestore';

export interface UserProfile {
  id: string;
  publicId?: string;
  referralCode?: string;
  fullName: string;
  email: string;
  phone?: string | null;
  country?: string;
  status: string;
  role?: string;
  isAdmin?: boolean;
  adminAccessLevel?: 'SUPER_ADMIN' | 'VIEW_ONLY' | null;
  emailVerified: boolean;
  kycStatus?: 'UNVERIFIED' | 'PENDING' | 'VERIFIED' | 'REJECTED';
  kycRejectReason?: string | null;
  kycVerifiedAt?: string | null;
  createdAt?: string;
  lastLoginAt?: string;
}

export interface ReferralDetails {
  publicId: string;
  referralCode: string;
  referralUrl: string;
  sponsor: {
    publicId: string;
    displayName: string;
  } | null;
}

interface AuthContextType {
  user: UserProfile | null;
  isAuthenticated: boolean;
  loading: boolean;
  register: (data: {
    fullName: string;
    email: string;
    phone?: string;
    country: string;
    password: string;
    referralCode?: string;
  }) => Promise<UserProfile>;
  login: (data: {
    identifier: string;
    password: string;
    rememberMe?: boolean;
    captchaToken?: string;
  }) => Promise<UserProfile>;
  loginWithGoogle: (referralCode?: string) => Promise<UserProfile>;
  logout: () => Promise<void>;
  forgotPassword: (email: string, captchaToken?: string) => Promise<{ message: string }>;
  resetPassword: (tokenOrCode: string, newPassword: string, email?: string) => Promise<{ message: string }>;
  verifyEmail: (token: string) => Promise<{ message: string }>;
  resendVerification: (email?: string) => Promise<{ message: string }>;
  refreshUser: () => Promise<void>;
  setUser: React.Dispatch<React.SetStateAction<UserProfile | null>>;
}

const TRANSIENT_GATEWAY_STATUSES = new Set([502, 503, 504]);

interface SafeJsonResponse {
  res: Response;
  data: any;
  isGatewayError: boolean;
}

/**
 * Performs an API fetch with safe non-JSON response handling and automatic
 * bounded retries when Cloud Run / Envoy returns a transient 502/503/504 or
 * resets an idle upstream connection (prevents raw `Unexpected token 'u', "upstream c"...` errors).
 */
export async function fetchJsonWithRetry(
  url: string,
  init: RequestInit,
  maxRetries = 1,
  timeoutMs = 12000
): Promise<SafeJsonResponse> {
  let lastError: any = null;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const controller = new AbortController();
    const externalSignal = init.signal;
    const onExternalAbort = () => controller.abort();
    if (externalSignal) {
      if (externalSignal.aborted) {
        controller.abort();
      } else {
        externalSignal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        ...init,
        credentials: init.credentials ?? 'include',
        signal: controller.signal,
      });
      const rawText = await res.text();
      clearTimeout(timer);
      if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort);
      let parsed: any = null;
      let isJson = false;

      if (rawText) {
        try {
          parsed = JSON.parse(rawText);
          isJson = true;
        } catch {
          isJson = false;
        }
      } else {
        parsed = {};
        isJson = true;
      }

      const looksLikeUpstreamProxyError =
        !isJson &&
        (TRANSIENT_GATEWAY_STATUSES.has(res.status) ||
          /upstream|bad gateway|service unavailable|gateway timeout|reset reason/i.test(rawText));

      if (looksLikeUpstreamProxyError && attempt < maxRetries) {
        await new Promise((r) => setTimeout(r, 600 * (attempt + 1)));
        continue;
      }

      if (TRANSIENT_GATEWAY_STATUSES.has(res.status) && parsed?.error === 'DATABASE_UNAVAILABLE' && attempt < maxRetries) {
        await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
        continue;
      }

      if (!isJson) {
        return {
          res,
          data: {
            error: 'UPSTREAM_UNAVAILABLE',
            message: 'The server is temporarily reconnecting. Please try again in a moment.',
          },
          isGatewayError: true,
        };
      }

      return { res, data: parsed ?? {}, isGatewayError: false };
    } catch (networkErr: any) {
      clearTimeout(timer);
      lastError = networkErr;
      if (attempt < maxRetries) {
        await new Promise((r) => setTimeout(r, 600 * (attempt + 1)));
        continue;
      }
    }
  }

  if (lastError?.name === 'AbortError') {
    throw new Error('Request timed out while contacting the server. Please try signing in again.');
  }

  throw new Error(
    lastError?.message && !/unexpected token|not valid json/i.test(String(lastError.message))
      ? 'Network connection interrupted. Please check your internet connection and try again.'
      : 'The server is temporarily reconnecting. Please try again in a moment.'
  );
}

export function notifySessionExpired(): void {
  try {
    window.dispatchEvent(new CustomEvent('phivonex:session-expired'));
  } catch {
    // ignore outside browser
  }
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [user, setUser] = useState<UserProfile | null>(null);
  const [loading, setLoading] = useState(true);
  const userRef = useRef<UserProfile | null>(null);
  userRef.current = user;
  const refreshInFlightRef = useRef(false);
  const authEpochRef = useRef(0);
  const meAbortRef = useRef<AbortController | null>(null);
  const lastAuthMutationAtRef = useRef(0);
  const lastMeCheckAtRef = useRef(0);

  const settleAuthenticatedUser = useCallback((nextUser: UserProfile) => {
    authEpochRef.current += 1;
    lastAuthMutationAtRef.current = Date.now();
    if (meAbortRef.current) {
      meAbortRef.current.abort();
      meAbortRef.current = null;
    }
    refreshInFlightRef.current = false;
    setUser(nextUser);
    setLoading(false);
  }, []);

  // Fetch current authenticated user from session (/api/auth/me)
  const refreshUser = useCallback(async () => {
    if (refreshInFlightRef.current) return;
    refreshInFlightRef.current = true;
    const requestEpoch = authEpochRef.current;
    const controller = new AbortController();
    meAbortRef.current = controller;
    lastMeCheckAtRef.current = Date.now();

    try {
      const { res, data, isGatewayError } = await fetchJsonWithRetry(
        '/api/auth/me',
        {
          method: 'GET',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'include',
          signal: controller.signal,
        },
        0,
        8000
      );

      // Discard stale pre-login/pre-logout /api/auth/me responses so they can NEVER overwrite newer auth state
      if (requestEpoch !== authEpochRef.current) {
        return;
      }

      if (res.ok && !isGatewayError && (data.user || data?.id)) {
        setUser(data.user || data);
      } else if (res.status === 401) {
        // ONLY clear session when the backend explicitly rejects the session with HTTP 401
        setUser(null);
      }
      // Transient 500/502/503/504 or gateway errors preserve the existing user state
    } catch (err: any) {
      if (err?.name !== 'AbortError') {
        console.warn('[AuthContext] /api/auth/me transient error (session preserved):', err);
      }
    } finally {
      if (meAbortRef.current === controller) {
        meAbortRef.current = null;
      }
      refreshInFlightRef.current = false;
      if (requestEpoch === authEpochRef.current) {
        setLoading(false);
      }
    }
  }, []);

  // Keep same-origin /api fetches carrying credentials and reacting immediately to 401 session rejection
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.fetch !== 'function') return;
    const nativeFetch = window.fetch.bind(window);
    const ownDescriptor = Object.getOwnPropertyDescriptor(window, 'fetch');
    if (ownDescriptor && ownDescriptor.configurable === false && !ownDescriptor.writable) {
      return;
    }

    const AUTH_FORM_PATHS = [
      '/api/auth/login',
      '/api/auth/register',
      '/api/auth/google',
      '/api/auth/forgot-password',
      '/api/auth/reset-password',
      '/api/auth/verify-email',
      '/api/auth/resend-verification',
      '/api/auth/logout',
    ];

    const wrappedFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const urlStr = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input);
      let isSameOriginApi = false;
      let pathname = urlStr;
      try {
        const parsed = new URL(urlStr, window.location.origin);
        isSameOriginApi = parsed.origin === window.location.origin && parsed.pathname.startsWith('/api/');
        pathname = parsed.pathname;
      } catch {
        isSameOriginApi = urlStr.startsWith('/api/');
      }

      if (!isSameOriginApi) {
        return nativeFetch(input, init);
      }

      const nextInit: RequestInit = {
        ...init,
        credentials: init?.credentials ?? 'include',
      };
      const res = await nativeFetch(input, nextInit);

      if (
        res.status === 401 &&
        userRef.current &&
        !AUTH_FORM_PATHS.some((p) => pathname.startsWith(p))
      ) {
        notifySessionExpired();
      }
      return res;
    };

    let installed = false;
    try {
      Object.defineProperty(window, 'fetch', {
        value: wrappedFetch,
        configurable: true,
        writable: true,
        enumerable: ownDescriptor ? ownDescriptor.enumerable : true,
      });
      installed = true;
    } catch {
      // Environment prevents redefining window.fetch (getter-only/non-configurable); fall back cleanly
    }

    return () => {
      if (!installed) return;
      try {
        if (ownDescriptor) {
          Object.defineProperty(window, 'fetch', ownDescriptor);
        } else {
          delete (window as any).fetch;
        }
      } catch {
        // Ignore cleanup errors on locked-down window properties
      }
    };
  }, []);

  // Complete any pending mobile Google redirect login on mount, then verify session
  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const redirectCred = await getRedirectResult(auth);
        if (active && redirectCred?.user) {
          const idToken = await redirectCred.user.getIdToken();
          const { res, data: result } = await fetchJsonWithRetry('/api/auth/google', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            credentials: 'include',
            body: JSON.stringify({ idToken }),
          });
          if (res.ok && result?.user) {
            settleAuthenticatedUser(result.user);
            return;
          }
        }
      } catch (redirectErr) {
        console.warn('[Google Redirect Auth Notice]:', redirectErr);
      }
      if (active) {
        refreshUser();
      }
    })();

    const handleProfileUpdate = (e: any) => {
      const detail = e?.detail;
      if (detail?.user) {
        setUser((prev) => {
          if (!prev) return null;
          return {
            ...prev,
            fullName: detail.user.fullName ?? detail.user.full_name ?? prev.fullName,
            phone: detail.user.phone !== undefined ? detail.user.phone : prev.phone,
            country: detail.user.country ?? prev.country,
            status: detail.user.status ?? prev.status,
          };
        });
      }
      refreshUser();
    };

    const handleVisibilityOrFocus = () => {
      if (document.visibilityState !== 'visible') return;
      const now = Date.now();
      if (now - lastAuthMutationAtRef.current < 5000) return;
      if (now - lastMeCheckAtRef.current < 15000) return;
      refreshUser();
    };

    const handleSessionExpired = () => {
      if (Date.now() - lastAuthMutationAtRef.current < 2000) return;
      authEpochRef.current += 1;
      if (meAbortRef.current) {
        meAbortRef.current.abort();
        meAbortRef.current = null;
      }
      refreshInFlightRef.current = false;
      setUser(null);
      setLoading(false);
    };

    window.addEventListener('phivonex:profile-updated', handleProfileUpdate);
    window.addEventListener('phivonex:session-expired', handleSessionExpired);
    window.addEventListener('focus', handleVisibilityOrFocus);
    document.addEventListener('visibilitychange', handleVisibilityOrFocus);

    return () => {
      active = false;
      window.removeEventListener('phivonex:profile-updated', handleProfileUpdate);
      window.removeEventListener('phivonex:session-expired', handleSessionExpired);
      window.removeEventListener('focus', handleVisibilityOrFocus);
      document.removeEventListener('visibilitychange', handleVisibilityOrFocus);
    };
  }, [refreshUser, settleAuthenticatedUser]);

  // Real-time Firestore sync for user KYC status & instant admin updates (< seconds)
  useEffect(() => {
    if (!user?.id) return;

    // Listen to custom window events triggered on KYC submit/review
    const handleKycEvent = (e: any) => {
      const status = e?.detail?.status;
      if (status) {
        setUser((prev) => (prev ? { ...prev, kycStatus: status } : null));
      }
      refreshUser();
    };
    window.addEventListener('phivonex:kyc-updated', handleKycEvent);

    let unsubUserDoc: (() => void) | undefined;
    let unsubKycDoc: (() => void) | undefined;

    try {
      // 1. Listen to user profile document
      unsubUserDoc = onSnapshot(doc(db, 'users', user.id), (snap) => {
        if (snap.exists()) {
          const data = snap.data();
          setUser((prev) => {
            if (!prev) return null;
            return {
              ...prev,
              kycStatus: data.kycStatus || prev.kycStatus,
              kycRejectReason: data.kycRejectReason !== undefined ? data.kycRejectReason : prev.kycRejectReason,
              status: data.status || prev.status,
              role: data.role || prev.role,
            };
          });
        }
      }, () => {});

      // 2. Listen to user's KYC verification document
      unsubKycDoc = onSnapshot(doc(db, 'kyc_verifications', user.id), (snap) => {
        if (snap.exists()) {
          const data = snap.data();
          if (data.status) {
            setUser((prev) => {
              if (!prev) return null;
              return {
                ...prev,
                kycStatus: data.status,
                kycRejectReason: data.rejection_reason || null,
              };
            });
          }
        }
      }, () => {});
    } catch {
      // fallback to polling gracefully
    }

    return () => {
      window.removeEventListener('phivonex:kyc-updated', handleKycEvent);
      if (unsubUserDoc) unsubUserDoc();
      if (unsubKycDoc) unsubKycDoc();
    };
  }, [user?.id, refreshUser]);

  // 1. Register with backend API (PostgreSQL Single Source of Truth)
  const register = async (data: {
    fullName: string;
    email: string;
    phone?: string;
    country: string;
    password: string;
    referralCode?: string;
  }): Promise<UserProfile> => {
    const normalizedPayload = {
      ...data,
      email: String(data.email || '').trim().toLowerCase(),
    };
    const { res, data: result } = await fetchJsonWithRetry('/api/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify(normalizedPayload),
    });

    if (!res.ok) {
      const errMessage = result.message || result.error || 'Registration failed. Please try again.';
      throw new Error(errMessage);
    }

    settleAuthenticatedUser(result.user);
    return result.user;
  };

  // 2. Login with backend API (PostgreSQL Single Source of Truth — zero Firebase Auth password desync)
  const login = async (data: {
    identifier: string;
    password: string;
    rememberMe?: boolean;
    captchaToken?: string;
  }): Promise<UserProfile> => {
    // Cancel any in-flight pre-login /api/auth/me probe immediately
    authEpochRef.current += 1;
    if (meAbortRef.current) {
      meAbortRef.current.abort();
      meAbortRef.current = null;
    }
    refreshInFlightRef.current = false;

    const normalizedIdentifier = String(data.identifier || '').trim();
    const { res, data: result } = await fetchJsonWithRetry('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({
        ...data,
        rememberMe: data.rememberMe ?? true,
        identifier: normalizedIdentifier.includes('@') ? normalizedIdentifier.toLowerCase() : normalizedIdentifier,
      }),
    });

    if (!res.ok) {
      const errMessage = result.message || result.error || 'Invalid email/phone or password.';
      throw new Error(errMessage);
    }

    settleAuthenticatedUser(result.user);
    return result.user;
  };

  // 3. Login with Google (Cryptographically verified Firebase ID token)
  const loginWithGoogle = async (referralCode?: string): Promise<UserProfile> => {
    let fbUser: any = null;
    try {
      const cred = await signInWithPopup(auth, googleAuthProvider);
      fbUser = cred.user;
    } catch (fbErr: any) {
      const code = String(fbErr?.code || '');
      if (
        code === 'auth/popup-blocked' ||
        code === 'auth/operation-not-supported-in-this-environment'
      ) {
        await signInWithRedirect(auth, googleAuthProvider);
        throw new Error('Redirecting to Google Sign-In...');
      }
      if (code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request') {
        throw new Error('Google Sign-In was cancelled.');
      }
      if (code === 'auth/unauthorized-domain') {
        throw new Error('Google Sign-In popup is not authorized for this domain yet. Please sign in with your email and password.');
      }
      throw new Error(fbErr?.message || 'Unable to launch Google Sign-In. Please sign in with your email and password.');
    }

    try {
      const idToken = await fbUser.getIdToken();
      const { res, data: result } = await fetchJsonWithRetry('/api/auth/google', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({
          idToken,
          referralCode,
        }),
      });

      if (!res.ok) {
        throw new Error(result.message || result.error || 'Failed to authenticate with Google.');
      }

      // Also ensure Firestore document exists if possible
      try {
        await setDoc(doc(db, 'users', fbUser.uid), {
          uid: fbUser.uid,
          email: fbUser.email,
          fullName: fbUser.displayName || 'Google User',
          publicId: result.user?.publicId,
          lastLoginAt: new Date().toISOString(),
          status: 'ACTIVE',
        }, { merge: true });
      } catch (e) {
        console.warn('[Firestore] Sync note:', e);
      }

      settleAuthenticatedUser(result.user);
      return result.user;
    } catch (err: any) {
      console.error('[Google Auth] Sign-in error:', err);
      throw new Error(err.message || 'Failed to authenticate with Google.');
    }
  };

  // 4. Logout
  const logout = async (): Promise<void> => {
    authEpochRef.current += 1;
    lastAuthMutationAtRef.current = Date.now();
    if (meAbortRef.current) {
      meAbortRef.current.abort();
      meAbortRef.current = null;
    }
    refreshInFlightRef.current = false;

    try {
      await fetch('/api/auth/logout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
      });
    } catch (err) {
      console.warn('[AuthContext] Logout fetch failed:', err);
    } finally {
      try {
        await fbSignOut(auth);
      } catch {}
      setUser(null);
      setLoading(false);
    }
  };

  // 4. Forgot Password
  const forgotPassword = async (email: string, captchaToken?: string) => {
    const { res, data: result } = await fetchJsonWithRetry('/api/auth/forgot-password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ email, captchaToken }),
    });

    if (!res.ok) {
      throw new Error(result.message || 'Failed to process forgot password request.');
    }
    return result;
  };

  // 5. Reset Password
  const resetPassword = async (tokenOrCode: string, newPassword: string, email?: string) => {
    const { res, data: result } = await fetchJsonWithRetry('/api/auth/reset-password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({
        token: tokenOrCode,
        code: tokenOrCode,
        email,
        newPassword
      }),
    });

    if (!res.ok) {
      throw new Error(result.message || 'Failed to reset password.');
    }
    return result;
  };

  // 6. Verify Email
  const verifyEmail = async (token: string) => {
    const { res, data: result } = await fetchJsonWithRetry('/api/auth/verify-email', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ token }),
    });

    if (!res.ok) {
      throw new Error(result.message || 'Failed to verify email.');
    }
    await refreshUser();
    return result;
  };

  // 7. Resend Verification
  const resendVerification = async (email?: string) => {
    const { res, data: result } = await fetchJsonWithRetry('/api/auth/resend-verification', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ email: email || user?.email }),
    });

    if (!res.ok) {
      throw new Error(result.message || 'Failed to resend verification.');
    }
    return result;
  };

  return (
    <AuthContext.Provider
      value={{
        user,
        isAuthenticated: Boolean(user),
        loading,
        register,
        login,
        loginWithGoogle,
        logout,
        forgotPassword,
        resetPassword,
        verifyEmail,
        resendVerification,
        refreshUser,
        setUser,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
};

export const useAuth = (): AuthContextType => {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
};
