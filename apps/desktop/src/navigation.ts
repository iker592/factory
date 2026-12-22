const ALLOWED_EXACT_AUTH_HOSTS = new Set(['accounts.google.com']);
const ALLOWED_AUTH_SUFFIXES = ['.googleusercontent.com'];

export function isAllowedInAppUrl(
  targetUrl: string,
  configuredServerUrl: string,
): boolean {
  let target: URL;
  let configured: URL;

  try {
    target = new URL(targetUrl);
    configured = new URL(configuredServerUrl);
  } catch {
    return false;
  }

  if (target.protocol !== 'https:' && target.protocol !== 'http:') {
    return false;
  }

  if (target.origin === configured.origin) {
    return true;
  }

  if (target.protocol !== 'https:') {
    return false;
  }

  const host = target.hostname.toLowerCase();
  if (ALLOWED_EXACT_AUTH_HOSTS.has(host)) {
    return true;
  }

  return ALLOWED_AUTH_SUFFIXES.some(
    (suffix) => host.length > suffix.length && host.endsWith(suffix),
  );
}

export function isExternalHttpUrl(targetUrl: string): boolean {
  try {
    const parsed = new URL(targetUrl);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

export function isInternalFallbackUrl(targetUrl: string): boolean {
  return targetUrl.startsWith('data:text/html;');
}
