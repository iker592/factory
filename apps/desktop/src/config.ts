import * as fs from 'node:fs';
import * as path from 'node:path';

export const DEFAULT_BOTY_WEB_URL =
  'https://factory-ui-359465530233.us-east1.run.app/boty';

export const BOTY_PARTITION = 'persist:boty-cloud';

export interface DesktopConfig {
  serverUrl?: string;
}

export type UrlValidationResult =
  | { ok: true; url: string }
  | { ok: false; error: string };

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

export function validateServerUrl(raw: string): UrlValidationResult {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { ok: false, error: 'Server URL cannot be empty.' };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: 'Enter a valid URL (for example, https://example.com/boty).' };
  }

  if (parsed.username !== '' || parsed.password !== '') {
    return { ok: false, error: 'Server URL must not include embedded credentials.' };
  }

  if (parsed.protocol === 'https:') {
    return { ok: true, url: parsed.toString() };
  }

  if (parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    return { ok: true, url: parsed.toString() };
  }

  return {
    ok: false,
    error: 'Server URL must use https:// (http:// is only permitted for localhost).',
  };
}

export function resolveInitialServerUrl(options: {
  envUrl?: string | undefined;
  configUrl?: string | undefined;
}): string {
  if (options.envUrl !== undefined) {
    const validated = validateServerUrl(options.envUrl);
    if (validated.ok) {
      return validated.url;
    }
  }

  if (options.configUrl !== undefined) {
    const validated = validateServerUrl(options.configUrl);
    if (validated.ok) {
      return validated.url;
    }
  }

  return DEFAULT_BOTY_WEB_URL;
}

export function getConfigPath(userDataDir: string): string {
  return path.join(userDataDir, 'config.json');
}

export function loadConfig(userDataDir: string): DesktopConfig {
  const configPath = getConfigPath(userDataDir);
  if (!fs.existsSync(configPath)) {
    return {};
  }

  try {
    const raw = fs.readFileSync(configPath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return {};
    }

    const record = parsed as Record<string, unknown>;
    if (typeof record['serverUrl'] === 'string') {
      const validated = validateServerUrl(record['serverUrl']);
      if (validated.ok) {
        return { serverUrl: validated.url };
      }
    }

    return {};
  } catch {
    return {};
  }
}

export function saveConfig(userDataDir: string, config: DesktopConfig): void {
  const normalized: DesktopConfig = {};
  if (config.serverUrl !== undefined) {
    const validated = validateServerUrl(config.serverUrl);
    if (!validated.ok) {
      throw new Error(validated.error);
    }
    normalized.serverUrl = validated.url;
  }

  fs.mkdirSync(userDataDir, { recursive: true });
  const configPath = getConfigPath(userDataDir);
  fs.writeFileSync(configPath, `${JSON.stringify(normalized, null, 2)}\n`, 'utf8');
}
