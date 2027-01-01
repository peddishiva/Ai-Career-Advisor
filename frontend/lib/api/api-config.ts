/**
 * Centralized frontend API base URL resolution and backend error extraction.
 *
 * - Development/test: defaults to http://localhost:5000 when NEXT_PUBLIC_API_URL is unset.
 * - Production: requires NEXT_PUBLIC_API_URL to be an explicit HTTPS URL and rejects localhost.
 */

const LOCAL_DEV_DEFAULT_API_URL = 'http://localhost:5000';

const LOCAL_HOSTNAMES = new Set([
  'localhost',
  '127.0.0.1',
  '0.0.0.0',
  '::1',
  '[::1]',
]);

export class ApiConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ApiConfigError';
  }
}

function isLocalHostname(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase();
  return LOCAL_HOSTNAMES.has(normalized) || normalized.endsWith('.localhost');
}

export interface ResolveApiBaseUrlOptions {
  envUrl?: string;
  nodeEnv?: string;
}

export function resolveApiBaseUrl(options: ResolveApiBaseUrlOptions = {}): string {
  const rawUrl = (
    options.envUrl !== undefined ? options.envUrl : process.env.NEXT_PUBLIC_API_URL || ''
  ).trim();
  const nodeEnv = (
    options.nodeEnv !== undefined ? options.nodeEnv : process.env.NODE_ENV || 'development'
  ).trim();
  const isProduction = nodeEnv === 'production';

  if (!rawUrl) {
    if (isProduction) {
      throw new ApiConfigError(
        'Backend API URL is not configured for production. Set NEXT_PUBLIC_API_URL to your deployed HTTPS FastAPI backend URL.'
      );
    }
    return LOCAL_DEV_DEFAULT_API_URL;
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new ApiConfigError(
      'Invalid NEXT_PUBLIC_API_URL configuration. Provide a valid absolute backend URL.'
    );
  }

  if (isProduction) {
    if (parsed.protocol !== 'https:') {
      throw new ApiConfigError(
        'Invalid production NEXT_PUBLIC_API_URL. Production deployments require an HTTPS backend URL.'
      );
    }
    if (isLocalHostname(parsed.hostname)) {
      throw new ApiConfigError(
        'Invalid production NEXT_PUBLIC_API_URL. A deployed frontend cannot use localhost as its production backend.'
      );
    }
  } else if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ApiConfigError(
      'Invalid NEXT_PUBLIC_API_URL protocol. Expected http:// or https://.'
    );
  }

  return rawUrl.replace(/\/+$/, '');
}

/**
 * Extract a user-safe error message from FastAPI HTTPException (`detail`)
 * or structured JSONResponse (`message`) payloads.
 */
export function extractApiErrorMessage(payload: unknown, fallback: string): string {
  if (payload && typeof payload === 'object') {
    const record = payload as Record<string, unknown>;
    if (typeof record.message === 'string' && record.message.trim()) {
      return record.message.trim();
    }
    if (typeof record.detail === 'string' && record.detail.trim()) {
      return record.detail.trim();
    }
    if (Array.isArray(record.detail) && record.detail.length > 0) {
      const first = record.detail[0];
      if (first && typeof first === 'object' && typeof (first as Record<string, unknown>).msg === 'string') {
        const cleaned = ((first as Record<string, unknown>).msg as string)
          .replace(/^Value error,\s*/i, '')
          .trim();
        if (cleaned) return cleaned;
      }
    }
  }
  return fallback;
}
