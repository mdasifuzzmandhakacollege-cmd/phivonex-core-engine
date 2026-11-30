/**
 * PHIVONEX — Database Configuration & Connection Drift Prevention Utility
 *
 * Explicitly reads DATABASE_URL from process.env, normalizes accidental Secret
 * Manager formatting artifacts (surrounding quotes, trailing newlines, or
 * pasted "DATABASE_URL=" prefixes), and validates the connection target against
 * the expected Cloud SQL instance (`ai-studio-phivonex-fed0bbbd`) to detect and
 * prevent silent connection drift during rollouts.
 *
 * Security Rules:
 * - Never hardcodes credentials, passwords, or live connection strings.
 * - Never logs or throws raw credentials; all URLs are sanitized before output.
 */

export const EXPECTED_CLOUD_SQL_INSTANCE = 'ai-studio-phivonex-fed0bbbd';
export const PRODUCTION_ACCEPTED_INSTANCES = [
  '34.173.50.120',
  'phivonex-prod-db',
  'ai-studio-phivonex-fed0bbbd',
  'ai-studio-fed0bbbd',
];

export type DatabaseHostMode = 'unix_socket' | 'tcp' | 'unknown';

export interface DatabaseInstanceValidationResult {
  valid: boolean;
  hasDatabaseUrl: boolean;
  instanceMatched: boolean;
  driftDetected: boolean;
  expectedInstance: string;
  detectedInstance: string | null;
  hostMode: DatabaseHostMode;
  host: string | null;
  port: number | null;
  databaseName: string | null;
  sslMode: string | null;
  maskedUrl: string;
  errors: string[];
  warnings: string[];
}

export interface DatabaseConfigSummary extends DatabaseInstanceValidationResult {
  databaseUrl: string;
}

export class DatabaseConfigDriftError extends Error {
  public readonly code: string;
  public readonly validation: DatabaseInstanceValidationResult;

  constructor(
    message: string,
    code: string,
    validation: DatabaseInstanceValidationResult
  ) {
    super(message);
    this.name = 'DatabaseConfigDriftError';
    this.code = code;
    this.validation = validation;
  }
}

/**
 * Scrubs passwords and sensitive query parameters from any PostgreSQL URL or message.
 */
export function sanitizeDatabaseUrl(input?: string | null): string {
  if (!input) return '';
  return String(input)
    .replace(/(postgres(?:ql)?:\/\/[^:]+:)[^@]+(@)/gi, '$1***$2')
    .replace(/(password\s*=\s*)(['"]?)[^\s;'"\\]+\2/gi, '$1***')
    .replace(/([?&](?:password|secret|token|apiKey)=)[^&]+/gi, '$1***');
}

/**
 * Explicitly pulls and normalizes DATABASE_URL from process.env.
 * Strips surrounding quotes, trailing newlines/whitespace, and accidental
 * `DATABASE_URL=` prefixes from Secret Manager entries.
 */
export function getDatabaseUrlFromEnv(): string | undefined {
  const raw = process.env.DATABASE_URL;
  if (!raw || !raw.trim()) {
    return undefined;
  }

  let cleaned = raw.trim().replace(/^(['"])(.*)\1$/, '$2').trim();
  cleaned = cleaned
    .replace(/^DATABASE_URL\s*=\s*/i, '')
    .trim()
    .replace(/^(['"])(.*)\1$/, '$2')
    .trim();
  cleaned = cleaned
    .replace(/^postgresql:\/\//i, 'postgresql://')
    .replace(/^postgres:\/\//i, 'postgres://');

  return cleaned || undefined;
}

/**
 * Extracts the Cloud SQL instance name or target host from a parsed PostgreSQL URL.
 * Supports:
 * - Unix socket query param: `?host=/cloudsql/<project>:<region>:<instance>`
 * - Unix socket path in host/URL: `/app/cloudsql/<project>:<region>:<instance>`
 * - TCP hostname / IP: `34.173.50.120` or `db.example.internal`
 */
export function extractCloudSqlInstance(parsedUrl: URL | null, rawUrl: string): {
  hostMode: DatabaseHostMode;
  host: string | null;
  port: number | null;
  detectedInstance: string | null;
} {
  const socketHostParam = (parsedUrl?.searchParams.get('host') || '').trim();
  const isUnixSocket = Boolean(
    socketHostParam.startsWith('/') ||
    rawUrl.includes('/cloudsql/') ||
    rawUrl.includes('host=/') ||
    rawUrl.includes('host=%2F') ||
    rawUrl.startsWith('/')
  );

  if (isUnixSocket) {
    const rawSocket = socketHostParam || rawUrl.match(/\/(?:app\/)?cloudsql\/([^?&\s]+)/i)?.[0] || '/cloudsql/unknown';
    const lastSegment = rawSocket.split('/').filter(Boolean).pop() || rawSocket;
    const colonParts = lastSegment.split(':');
    const instanceName = colonParts.length >= 3 ? colonParts[colonParts.length - 1] : lastSegment;
    return {
      hostMode: 'unix_socket',
      host: rawSocket,
      port: null,
      detectedInstance: instanceName || null,
    };
  }

  if (parsedUrl?.hostname) {
    const parsedPort = parsedUrl.port ? Number(parsedUrl.port) : 5432;
    return {
      hostMode: 'tcp',
      host: parsedUrl.hostname,
      port: Number.isFinite(parsedPort) ? parsedPort : 5432,
      detectedInstance: parsedUrl.hostname,
    };
  }

  return {
    hostMode: 'unknown',
    host: null,
    port: null,
    detectedInstance: null,
  };
}

/**
 * Validates that DATABASE_URL is a valid PostgreSQL connection string and checks
 * whether it targets the expected Cloud SQL instance (`ai-studio-phivonex-fed0bbbd`)
 * to prevent connection drift during rollout.
 */
export function validateDatabaseInstance(
  databaseUrlInput?: string,
  options: {
    expectedInstance?: string;
    acceptedInstances?: string[];
    strict?: boolean;
  } = {}
): DatabaseInstanceValidationResult {
  const expectedInstance =
    (options.expectedInstance || process.env.EXPECTED_CLOUD_SQL_INSTANCE || EXPECTED_CLOUD_SQL_INSTANCE).trim() ||
    EXPECTED_CLOUD_SQL_INSTANCE;
  const strict = options.strict ?? process.env.ENFORCE_DB_INSTANCE_MATCH === 'true';

  const normalizedUrl = (databaseUrlInput !== undefined ? databaseUrlInput : getDatabaseUrlFromEnv())?.trim() || '';
  const maskedUrl = normalizedUrl ? sanitizeDatabaseUrl(normalizedUrl) : '(unset)';
  const errors: string[] = [];
  const warnings: string[] = [];

  if (!normalizedUrl) {
    errors.push('DATABASE_URL is missing or empty in environment.');
    const result: DatabaseInstanceValidationResult = {
      valid: false,
      hasDatabaseUrl: false,
      instanceMatched: false,
      driftDetected: true,
      expectedInstance,
      detectedInstance: null,
      hostMode: 'unknown',
      host: null,
      port: null,
      databaseName: null,
      sslMode: null,
      maskedUrl,
      errors,
      warnings,
    };
    if (strict) {
      throw new DatabaseConfigDriftError(
        `[DatabaseConfig] DATABASE_URL is missing in environment (expected instance: ${expectedInstance}).`,
        'MISSING_DATABASE_URL',
        result
      );
    }
    return result;
  }

  const lowerUrl = normalizedUrl.toLowerCase();
  if (lowerUrl.includes('placeholder') || normalizedUrl.includes('YOUR_')) {
    errors.push('DATABASE_URL contains placeholder template tokens.');
  }
  if (!lowerUrl.startsWith('postgresql://') && !lowerUrl.startsWith('postgres://')) {
    errors.push('DATABASE_URL must use a valid postgresql:// or postgres:// scheme.');
  }

  let parsedUrl: URL | null = null;
  try {
    parsedUrl = new URL(normalizedUrl);
  } catch {
    // Cloud SQL Unix socket URIs omit the TCP hostname (e.g. postgresql://user:pass@/db?host=/cloudsql/...)
    if (
      normalizedUrl.includes('@/') &&
      (normalizedUrl.includes('/cloudsql/') || normalizedUrl.includes('host=/') || normalizedUrl.includes('host=%2F'))
    ) {
      try {
        parsedUrl = new URL(normalizedUrl.replace('@/', '@unix-socket/'));
      } catch {
        parsedUrl = null;
      }
    }
  }

  if (!parsedUrl && errors.length === 0) {
    errors.push(`DATABASE_URL could not be parsed as a valid URL (${maskedUrl}).`);
  }

  const { hostMode, host, port, detectedInstance } = extractCloudSqlInstance(parsedUrl, normalizedUrl);
  const databaseName = (parsedUrl?.pathname ? parsedUrl.pathname.replace(/^\//, '') : '') || null;
  const sslMode = (parsedUrl?.searchParams.get('sslmode') || '').trim().toLowerCase() || null;

  const acceptedTargets = (
    options.acceptedInstances && options.acceptedInstances.length > 0
      ? options.acceptedInstances
      : [expectedInstance]
  )
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
  const normalizedTarget = `${host || ''} ${detectedInstance || ''} ${maskedUrl}`.toLowerCase();
  const instanceMatched =
    errors.length === 0 && acceptedTargets.some((target) => normalizedTarget.includes(target));
  const driftDetected = !instanceMatched;

  if (driftDetected) {
    const driftMsg = `Connection drift detected: DATABASE_URL (${maskedUrl}, detected="${detectedInstance || 'unknown'}") does not match expected Cloud SQL instance "${expectedInstance}".`;
    if (strict) {
      errors.push(driftMsg);
    } else {
      warnings.push(driftMsg);
    }
  }

  const result: DatabaseInstanceValidationResult = {
    valid: errors.length === 0,
    hasDatabaseUrl: true,
    instanceMatched,
    driftDetected,
    expectedInstance,
    detectedInstance,
    hostMode,
    host,
    port,
    databaseName,
    sslMode,
    maskedUrl,
    errors,
    warnings,
  };

  if (strict && !result.valid) {
    const code = errors.some((e) => e.includes('Connection drift'))
      ? 'DATABASE_INSTANCE_DRIFT'
      : 'INVALID_DATABASE_URL';
    throw new DatabaseConfigDriftError(
      `[DatabaseConfig] ${errors.join(' ')}`,
      code,
      result
    );
  }

  return result;
}

/**
 * Pulls DATABASE_URL explicitly from process.env and validates instance alignment.
 * Set `{ strict: true }` (or `ENFORCE_DB_INSTANCE_MATCH=true`) to fail closed on drift.
 */
export function getDatabaseConfig(options: {
  expectedInstance?: string;
  strict?: boolean;
} = {}): DatabaseConfigSummary {
  const databaseUrl = getDatabaseUrlFromEnv() || '';
  const validation = validateDatabaseInstance(databaseUrl, options);

  return {
    ...validation,
    databaseUrl,
  };
}

/**
 * Strictly asserts that process.env.DATABASE_URL is configured and matches
 * the target Cloud SQL instance (`ai-studio-phivonex-fed0bbbd`), throwing
 * DatabaseConfigDriftError on mismatch or missing configuration.
 */
export function assertDatabaseInstanceMatch(expectedInstance?: string): DatabaseConfigSummary {
  return getDatabaseConfig({
    expectedInstance,
    strict: true,
  });
}
