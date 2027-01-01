/**
 * Validates an untrusted external URL before rendering it in an anchor href.
 * Only absolute http: and https: URLs with a valid hostname are accepted.
 */
export function getSafeExternalUrl(rawUrl: unknown): string | null {
  if (typeof rawUrl !== 'string') return null;

  const trimmed = rawUrl.trim();
  if (!trimmed) return null;

  // Reject ASCII control characters (newlines, tabs, null bytes) that can obfuscate schemes
  if (/[\u0000-\u001F\u007F]/.test(trimmed)) return null;

  // Reject protocol-relative URLs (e.g. //example.com) and relative paths
  if (trimmed.startsWith('//') || trimmed.startsWith('/')) return null;

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    if (!parsed.hostname) {
      return null;
    }
    if (parsed.username || parsed.password) {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}
