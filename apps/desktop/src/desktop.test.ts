import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  BOTY_PARTITION,
  DEFAULT_BOTY_WEB_URL,
  getConfigPath,
  loadConfig,
  resolveInitialServerUrl,
  saveConfig,
  validateServerUrl,
} from './config';
import {
  buildOfflineFallbackHtml,
  buildServerSettingsHtml,
  escapeHtml,
  toDataUrl,
} from './fallback';
import {
  isAllowedInAppUrl,
  isExternalHttpUrl,
  isInternalFallbackUrl,
} from './navigation';
import {
  BACKGROUND_COLOR,
  DEFAULT_WINDOW_BOUNDS,
  TRAFFIC_LIGHT_POSITION,
  buildBrowserWindowOptions,
  buildWebPreferences,
} from './window-options';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'boty-desktop-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('validateServerUrl', () => {
  it('accepts valid https URLs and trims whitespace', () => {
    const res = validateServerUrl(`  ${DEFAULT_BOTY_WEB_URL}  `);
    expect(res).toEqual({ ok: true, url: DEFAULT_BOTY_WEB_URL });
  });

  it('accepts http only for loopback hosts', () => {
    expect(validateServerUrl('http://localhost:3000/boty')).toEqual({
      ok: true,
      url: 'http://localhost:3000/boty',
    });
    expect(validateServerUrl('http://127.0.0.1:8080/boty')).toEqual({
      ok: true,
      url: 'http://127.0.0.1:8080/boty',
    });
    expect(validateServerUrl('http://[::1]:3000/boty')).toEqual({
      ok: true,
      url: 'http://[::1]:3000/boty',
    });
  });

  it('rejects non-loopback http, dangerous schemes, credentials, and malformed URLs', () => {
    expect(validateServerUrl('').ok).toBe(false);
    expect(validateServerUrl('   ').ok).toBe(false);
    expect(validateServerUrl('not-a-url').ok).toBe(false);
    expect(validateServerUrl('http://example.com/boty').ok).toBe(false);
    expect(validateServerUrl('file:///etc/passwd').ok).toBe(false);
    expect(validateServerUrl('javascript:alert(1)').ok).toBe(false);
    expect(validateServerUrl('data:text/html,<h1>hi</h1>').ok).toBe(false);
    expect(validateServerUrl('https://user:pass@example.com/boty').ok).toBe(false);
  });
});

describe('resolveInitialServerUrl', () => {
  it('prefers envUrl, then configUrl, then DEFAULT_BOTY_WEB_URL', () => {
    expect(
      resolveInitialServerUrl({
        envUrl: 'https://env.example.com/boty',
        configUrl: 'https://cfg.example.com/boty',
      }),
    ).toBe('https://env.example.com/boty');

    expect(
      resolveInitialServerUrl({
        configUrl: 'https://cfg.example.com/boty',
      }),
    ).toBe('https://cfg.example.com/boty');

    expect(resolveInitialServerUrl({})).toBe(DEFAULT_BOTY_WEB_URL);
  });

  it('falls back gracefully when envUrl or configUrl is invalid', () => {
    expect(
      resolveInitialServerUrl({
        envUrl: 'javascript:alert(1)',
        configUrl: 'https://cfg.example.com/boty',
      }),
    ).toBe('https://cfg.example.com/boty');

    expect(
      resolveInitialServerUrl({
        envUrl: 'http://insecure.example.com',
        configUrl: 'not-a-url',
      }),
    ).toBe(DEFAULT_BOTY_WEB_URL);
  });
});

describe('config persistence', () => {
  it('returns empty config when config.json does not exist', () => {
    const dir = createTempDir();
    expect(loadConfig(dir)).toEqual({});
  });

  it('persists and reloads a valid serverUrl', () => {
    const dir = createTempDir();
    saveConfig(dir, { serverUrl: 'https://custom.example.com/boty' });
    expect(fs.existsSync(getConfigPath(dir))).toBe(true);
    expect(loadConfig(dir)).toEqual({ serverUrl: 'https://custom.example.com/boty' });
  });

  it('creates missing parent directories when saving config', () => {
    const dir = path.join(createTempDir(), 'nested', 'userData');
    saveConfig(dir, { serverUrl: DEFAULT_BOTY_WEB_URL });
    expect(loadConfig(dir)).toEqual({ serverUrl: DEFAULT_BOTY_WEB_URL });
  });

  it('ignores corrupt JSON or invalid serverUrl on load', () => {
    const dir = createTempDir();
    fs.writeFileSync(getConfigPath(dir), '{not-json', 'utf8');
    expect(loadConfig(dir)).toEqual({});

    fs.writeFileSync(
      getConfigPath(dir),
      JSON.stringify({ serverUrl: 'file:///etc/hosts' }),
      'utf8',
    );
    expect(loadConfig(dir)).toEqual({});
  });

  it('throws when attempting to save an invalid serverUrl', () => {
    const dir = createTempDir();
    expect(() => saveConfig(dir, { serverUrl: 'http://evil.example.com' })).toThrow();
  });
});

describe('navigation allowlist', () => {
  const configured = DEFAULT_BOTY_WEB_URL;

  it('allows the configured origin and Google OAuth / IAP domains', () => {
    expect(isAllowedInAppUrl(configured, configured)).toBe(true);
    expect(
      isAllowedInAppUrl(
        'https://factory-ui-359465530233.us-east1.run.app/_gcp_iap/clearCookie',
        configured,
      ),
    ).toBe(true);
    expect(
      isAllowedInAppUrl('https://accounts.google.com/o/oauth2/v2/auth', configured),
    ).toBe(true);
    expect(
      isAllowedInAppUrl('https://lh3.googleusercontent.com/a/photo', configured),
    ).toBe(true);
    expect(
      isAllowedInAppUrl('https://sub.oauth.googleusercontent.com/cb', configured),
    ).toBe(true);
  });

  it('blocks external domains, spoofed suffixes, downgrade http, and non-http schemes', () => {
    expect(isAllowedInAppUrl('https://github.com/iker592/factory', configured)).toBe(false);
    expect(isAllowedInAppUrl('https://evilgoogleusercontent.com/auth', configured)).toBe(
      false,
    );
    expect(isAllowedInAppUrl('https://googleusercontent.com/auth', configured)).toBe(false);
    expect(isAllowedInAppUrl('http://accounts.google.com/login', configured)).toBe(false);
    expect(isAllowedInAppUrl('http://lh3.googleusercontent.com/a/photo', configured)).toBe(
      false,
    );
    expect(isAllowedInAppUrl('file:///etc/passwd', configured)).toBe(false);
    expect(isAllowedInAppUrl('javascript:alert(1)', configured)).toBe(false);
    expect(isAllowedInAppUrl('not-a-url', configured)).toBe(false);
  });

  it('distinguishes safe external http(s) URLs and internal fallback data URLs', () => {
    expect(isExternalHttpUrl('https://github.com/iker592/factory')).toBe(true);
    expect(isExternalHttpUrl('http://example.com')).toBe(true);
    expect(isExternalHttpUrl('file:///etc/passwd')).toBe(false);
    expect(isExternalHttpUrl('javascript:void(0)')).toBe(false);
    expect(isExternalHttpUrl('smb://host/share')).toBe(false);

    expect(isInternalFallbackUrl(toDataUrl('<html></html>'))).toBe(true);
    expect(isInternalFallbackUrl('https://example.com')).toBe(false);
  });
});

describe('window options', () => {
  it('enforces secure Electron webPreferences and persistent cloud partition', () => {
    const prefs = buildWebPreferences('/app/dist/preload.js');
    expect(prefs).toEqual({
      preload: '/app/dist/preload.js',
      partition: BOTY_PARTITION,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
    });
  });

  it('sets native macOS chrome and dark background on darwin', () => {
    const opts = buildBrowserWindowOptions('/app/dist/preload.js', 'darwin');
    expect(opts.width).toBe(DEFAULT_WINDOW_BOUNDS.width);
    expect(opts.height).toBe(DEFAULT_WINDOW_BOUNDS.height);
    expect(opts.minWidth).toBe(DEFAULT_WINDOW_BOUNDS.minWidth);
    expect(opts.minHeight).toBe(DEFAULT_WINDOW_BOUNDS.minHeight);
    expect(opts.backgroundColor).toBe(BACKGROUND_COLOR);
    expect(opts.titleBarStyle).toBe('hiddenInset');
    expect(opts.trafficLightPosition).toEqual(TRAFFIC_LIGHT_POSITION);
    expect(opts.webPreferences.partition).toBe('persist:boty-cloud');
  });

  it('omits macOS-specific titlebar chrome on non-darwin platforms', () => {
    const opts = buildBrowserWindowOptions('/app/dist/preload.js', 'linux');
    expect(opts.titleBarStyle).toBeUndefined();
    expect(opts.trafficLightPosition).toBeUndefined();
    expect(opts.backgroundColor).toBe('#0a0a0a');
  });
});

describe('fallback and server settings HTML', () => {
  it('escapes HTML characters and includes Retry and Change Server URL actions', () => {
    expect(escapeHtml(`<script>"'&</script>`)).toBe(
      '&lt;script&gt;&quot;&#39;&amp;&lt;/script&gt;',
    );

    const html = buildOfflineFallbackHtml({
      serverUrl: 'https://example.com/?a=1&b=<tag>',
      errorDescription: 'ERR_INTERNET_DISCONNECTED',
      errorCode: -106,
    });

    expect(html).toContain('Unable to reach Boty');
    expect(html).toContain('Retry');
    expect(html).toContain('Change Server URL');
    expect(html).toContain('ERR_INTERNET_DISCONNECTED');
    expect(html).toContain('https://example.com/?a=1&amp;b=&lt;tag&gt;');
    expect(html).not.toContain('<tag>');
  });

  it('renders server settings dialog with current and default URLs', () => {
    const html = buildServerSettingsHtml({
      currentUrl: 'https://custom.example.com/boty',
      defaultUrl: DEFAULT_BOTY_WEB_URL,
    });

    expect(html).toContain('Switch Server URL');
    expect(html).toContain('https://custom.example.com/boty');
    expect(html).toContain(DEFAULT_BOTY_WEB_URL);
    expect(html).toContain('Save &amp; Reload');
  });
});
