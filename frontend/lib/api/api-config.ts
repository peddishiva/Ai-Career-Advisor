/**
 * Centralized frontend API base URL resolution, timeout deadlines, and error extraction.
 *
 * Timeout budgets align with Render Free cold starts (~60s) and backend Gemini
 * worst-case retry duration (2 × (5s connect + 25s read) + 2s backoff = 62s):
 * - STANDARD_API_TIMEOUT_MS (65s): uploads, CRUD, session init, auth-backed reads.
 * - AI_API_TIMEOUT_MS (90s): AI guidance, improvements, and job recommendations.
 *
 * - Development/test: defaults to http://localhost:5000 when NEXT_PUBLIC_API_URL is unset.
 * - Production: requires NEXT_PUBLIC_API_URL to be an explicit HTTPS URL and rejects localhost.
 */

const LOCAL_DEV_DEFAULT_API_URL = 'http://localhost:5000';

export const STANDARD_API_TIMEOUT_MS = 65_000;
export const AI_API_TIMEOUT_MS = 90_000;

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

export class RequestTimeoutError extends Error {
  status = 504;

  constructor(
    message = 'The server took too long to respond (free-tier instances can take up to 60 seconds to wake up, and AI requests may retry once). Your inputs are preserved — please retry.'
  ) {
    super(message);
    this.name = 'RequestTimeoutError';
  }
}

export class RequestCancelledError extends Error {
  status = 499;

  constructor(message = 'The request was cancelled.') {
    super(message);
    this.name = 'RequestCancelledError';
  }
}

export interface FetchWithTimeoutInit extends RequestInit {
  timeoutMs?: number;
}

export interface FetchJsonResult<T = unknown> {
  response: Response;
  data: T | null;
}

function isAbortLikeError(err: unknown): boolean {
  return (
    (err instanceof Error && err.name === 'AbortError') ||
    (typeof DOMException !== 'undefined' &&
      err instanceof DOMException &&
      err.name === 'AbortError')
  );
}

/**
 * Execute fetch() while keeping timeout and external cancellation active across
 * BOTH header retrieval AND response body consumption (.json/.text/.arrayBuffer/.blob).
 */
export async function fetchWithTimeout(
  input: RequestInfo | URL,
  init: FetchWithTimeoutInit = {}
): Promise<Response> {
  const { timeoutMs = STANDARD_API_TIMEOUT_MS, signal: externalSignal, ...fetchInit } = init;
  const controller = new AbortController();
  let timedOut = false;
  let cleanedUp = false;
  let responseRef: Response | null = null;
  let activeReader: ReadableStreamDefaultReader<Uint8Array> | null = null;

  const cancelStream = () => {
    if (activeReader) {
      void activeReader.cancel().catch(() => {});
      return;
    }
    if (responseRef?.body && !responseRef.body.locked) {
      void responseRef.body.cancel().catch(() => {});
    }
  };

  const cleanup = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    if (timer !== undefined) clearTimeout(timer);
    if (externalSignal) {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
  };

  const toAbortError = (): Error =>
    timedOut ? new RequestTimeoutError() : new RequestCancelledError();

  const onExternalAbort = () => {
    cancelStream();
    controller.abort();
  };
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort();
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  const timer =
    timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          cancelStream();
          controller.abort();
        }, timeoutMs)
      : undefined;

  const readBytesWithAbort = async (): Promise<Uint8Array> => {
    if (controller.signal.aborted) {
      cancelStream();
      cleanup();
      throw toAbortError();
    }
    if (!response.body) {
      cleanup();
      return new Uint8Array(0);
    }
    const reader = response.body.getReader();
    activeReader = reader;
    const chunks: Uint8Array[] = [];
    let totalLength = 0;

    const readLoop = async (): Promise<Uint8Array> => {
      while (true) {
        if (controller.signal.aborted) {
          await reader.cancel().catch(() => {});
          throw toAbortError();
        }
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) {
          chunks.push(value);
          totalLength += value.byteLength;
        }
      }
      const merged = new Uint8Array(totalLength);
      let offset = 0;
      for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return merged;
    };

    return new Promise<Uint8Array>((resolve, reject) => {
      const onAbort = () => {
        void reader.cancel().catch(() => {});
        activeReader = null;
        cleanup();
        reject(toAbortError());
      };
      controller.signal.addEventListener('abort', onAbort, { once: true });
      readLoop().then(
        (merged) => {
          controller.signal.removeEventListener('abort', onAbort);
          activeReader = null;
          cleanup();
          resolve(merged);
        },
        (err: unknown) => {
          controller.signal.removeEventListener('abort', onAbort);
          void reader.cancel().catch(() => {});
          const wasAborted = controller.signal.aborted || isAbortLikeError(err);
          activeReader = null;
          cleanup();
          if (timedOut) {
            reject(new RequestTimeoutError());
          } else if (wasAborted || externalSignal?.aborted) {
            reject(new RequestCancelledError());
          } else {
            reject(err);
          }
        }
      );
    });
  };

  let response: Response;
  try {
    response = await fetch(input, {
      ...fetchInit,
      signal: controller.signal,
    });
    responseRef = response;
  } catch (err) {
    cleanup();
    if (timedOut) {
      throw new RequestTimeoutError();
    }
    if (isAbortLikeError(err) || externalSignal?.aborted) {
      throw new RequestCancelledError();
    }
    throw err;
  }

  if (response.body === null) {
    cleanup();
    return response;
  }

  const readTextWithAbort = async (): Promise<string> => {
    const bytes = await readBytesWithAbort();
    return new TextDecoder().decode(bytes);
  };

  Object.defineProperties(response, {
    text: { value: () => readTextWithAbort(), configurable: true },
    json: {
      value: async () => JSON.parse(await readTextWithAbort()),
      configurable: true,
    },
    arrayBuffer: {
      value: async () => {
        const bytes = await readBytesWithAbort();
        return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      },
      configurable: true,
    },
    blob: {
      value: async () => {
        const bytes = await readBytesWithAbort();
        const copy = new Uint8Array(bytes.byteLength);
        copy.set(bytes);
        return new Blob([copy], {
          type: response.headers.get('content-type') || '',
        });
      },
      configurable: true,
    },
  });

  return response;
}

/**
 * Fetch and parse JSON while keeping timeout/cancellation active until the full
 * body is consumed, and without swallowing RequestTimeoutError/RequestCancelledError.
 */
export async function fetchJsonWithTimeout<T = unknown>(
  input: RequestInfo | URL,
  init: FetchWithTimeoutInit = {}
): Promise<FetchJsonResult<T>> {
  const response = await fetchWithTimeout(input, init);
  const rawText = await response.text();
  if (!rawText || !rawText.trim()) {
    return { response, data: null };
  }
  try {
    return { response, data: JSON.parse(rawText) as T };
  } catch {
    return { response, data: null };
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
