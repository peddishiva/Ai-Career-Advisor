import { supabase } from '@/lib/supabase';
import {
  ApiConfigError,
  RequestCancelledError,
  RequestTimeoutError,
  STANDARD_API_TIMEOUT_MS,
  extractApiErrorMessage,
  fetchJsonWithTimeout,
  resolveApiBaseUrl,
} from '@/lib/api/api-config';

export const DEFAULT_API_TIMEOUT_MS = STANDARD_API_TIMEOUT_MS;

export class ApiError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

export interface ApiRequestOptions extends RequestInit {
  timeoutMs?: number;
}

export async function authenticatedApiRequest<T>(
  path: string,
  init: ApiRequestOptions = {}
): Promise<T> {
  if (!supabase) {
    throw new ApiError(503, 'Authentication is not configured for this environment.');
  }

  let apiUrl: string;
  try {
    apiUrl = resolveApiBaseUrl();
  } catch (err) {
    const message =
      err instanceof ApiConfigError
        ? err.message
        : 'Backend API URL is not configured for this environment.';
    throw new ApiError(503, message);
  }

  const { data, error } = await supabase.auth.getSession();
  if (error) {
    throw new ApiError(401, 'Unable to retrieve your authentication session.');
  }

  const accessToken = data.session?.access_token;
  if (!accessToken) {
    throw new ApiError(401, 'Please sign in to continue.');
  }

  const { timeoutMs = DEFAULT_API_TIMEOUT_MS, signal: externalSignal, ...fetchInit } = init;
  const headers = new Headers(fetchInit.headers);
  headers.set('Authorization', `Bearer ${accessToken}`);
  if (fetchInit.body && !(fetchInit.body instanceof FormData) && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  let response: Response;
  let payload: unknown;
  try {
    const result = await fetchJsonWithTimeout<unknown>(`${apiUrl}${path}`, {
      ...fetchInit,
      headers,
      signal: externalSignal,
      timeoutMs,
    });
    response = result.response;
    payload = result.data ?? {};
  } catch (err) {
    if (err instanceof RequestTimeoutError) {
      throw new ApiError(504, err.message);
    }
    if (err instanceof RequestCancelledError) {
      throw new ApiError(499, err.message);
    }
    throw new ApiError(
      0,
      'Unable to reach the server. Please check your connection and try again.'
    );
  }

  if (!response.ok) {
    if (response.status === 401) {
      throw new ApiError(401, 'Your session has expired. Please sign in again.');
    }
    const message = extractApiErrorMessage(payload, 'The request could not be completed.');
    throw new ApiError(response.status, message);
  }

  return payload as T;
}
