export function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function toDataUrl(html: string): string {
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}

export interface OfflineFallbackParams {
  serverUrl: string;
  errorDescription: string;
  errorCode: number;
}

export function buildOfflineFallbackHtml(params: OfflineFallbackParams): string {
  const safeUrl = escapeHtml(params.serverUrl);
  const safeDesc = escapeHtml(params.errorDescription || 'Connection failed');
  const safeCode = escapeHtml(String(params.errorCode));

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline';" />
  <title>Boty — Offline</title>
  <style>
    :root { color-scheme: dark; }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      background: #0a0a0a;
      color: #f4f4f5;
      font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", sans-serif;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      padding: 32px;
      user-select: none;
    }
    .drag-bar {
      position: fixed;
      top: 0;
      left: 0;
      right: 0;
      height: 40px;
      -webkit-app-region: drag;
    }
    .card {
      width: 100%;
      max-width: 460px;
      background: #141416;
      border: 1px solid #27272a;
      border-radius: 14px;
      padding: 28px;
    }
    h1 {
      margin: 0 0 8px;
      font-size: 18px;
      font-weight: 600;
    }
    p {
      margin: 0 0 16px;
      font-size: 13px;
      line-height: 1.5;
      color: #a1a1aa;
    }
    .meta {
      background: #0a0a0a;
      border: 1px solid #27272a;
      border-radius: 8px;
      padding: 10px 12px;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 12px;
      color: #d4d4d8;
      word-break: break-all;
      margin-bottom: 20px;
      user-select: text;
    }
    .meta span {
      display: block;
      color: #71717a;
      margin-top: 4px;
    }
    .actions {
      display: flex;
      gap: 10px;
    }
    button {
      flex: 1;
      height: 36px;
      border-radius: 8px;
      border: 1px solid #27272a;
      font-size: 13px;
      font-weight: 500;
      cursor: pointer;
    }
    .primary {
      background: #f4f4f5;
      color: #09090b;
      border-color: #f4f4f5;
    }
    .primary:hover { background: #e4e4e7; }
    .secondary {
      background: #18181b;
      color: #f4f4f5;
    }
    .secondary:hover { background: #27272a; }
  </style>
</head>
<body>
  <div class="drag-bar"></div>
  <main class="card">
    <h1>Unable to reach Boty</h1>
    <p>Check your internet connection or verify the configured cloud server URL.</p>
    <div class="meta">
      ${safeUrl}
      <span>${safeDesc} (${safeCode})</span>
    </div>
    <div class="actions">
      <button id="retry-btn" class="primary" type="button">Retry</button>
      <button id="settings-btn" class="secondary" type="button">Change Server URL</button>
    </div>
  </main>
  <script>
    document.getElementById('retry-btn').addEventListener('click', () => {
      window.botyDesktop?.retry();
    });
    document.getElementById('settings-btn').addEventListener('click', () => {
      window.botyDesktop?.openServerSettings();
    });
  </script>
</body>
</html>`;
}

export function buildServerSettingsHtml(params: {
  currentUrl: string;
  defaultUrl: string;
}): string {
  const safeCurrent = escapeHtml(params.currentUrl);
  const safeDefault = escapeHtml(params.defaultUrl);

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline';" />
  <title>Switch Server URL</title>
  <style>
    :root { color-scheme: dark; }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 20px;
      background: #0a0a0a;
      color: #f4f4f5;
      font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", sans-serif;
      user-select: none;
    }
    label {
      display: block;
      font-size: 13px;
      font-weight: 500;
      margin-bottom: 8px;
    }
    input {
      width: 100%;
      height: 36px;
      padding: 0 10px;
      border-radius: 8px;
      border: 1px solid #3f3f46;
      background: #141416;
      color: #f4f4f5;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 12px;
      outline: none;
    }
    input:focus { border-color: #a1a1aa; }
    .hint {
      margin: 8px 0 0;
      font-size: 11px;
      color: #71717a;
      word-break: break-all;
    }
    .error {
      min-height: 18px;
      margin: 8px 0 14px;
      font-size: 12px;
      color: #f87171;
    }
    .actions {
      display: flex;
      justify-content: space-between;
      gap: 8px;
    }
    .right {
      display: flex;
      gap: 8px;
    }
    button {
      height: 32px;
      padding: 0 14px;
      border-radius: 7px;
      border: 1px solid #27272a;
      background: #18181b;
      color: #f4f4f5;
      font-size: 12px;
      font-weight: 500;
      cursor: pointer;
    }
    button:hover { background: #27272a; }
    .primary {
      background: #f4f4f5;
      color: #09090b;
      border-color: #f4f4f5;
    }
    .primary:hover { background: #e4e4e7; }
  </style>
</head>
<body>
  <form id="server-form">
    <label for="server-url">Boty Cloud Server URL</label>
    <input id="server-url" type="url" value="${safeCurrent}" autocomplete="off" spellcheck="false" required />
    <p class="hint">Default: ${safeDefault}</p>
    <div id="error" class="error" role="alert"></div>
    <div class="actions">
      <button id="reset-btn" type="button">Reset Default</button>
      <div class="right">
        <button id="cancel-btn" type="button">Cancel</button>
        <button class="primary" type="submit">Save &amp; Reload</button>
      </div>
    </div>
  </form>
  <script>
    const input = document.getElementById('server-url');
    const errorEl = document.getElementById('error');
    const defaultUrl = ${JSON.stringify(params.defaultUrl).replaceAll('<', '\\u003c')};

    input.focus();
    input.select();

    document.getElementById('reset-btn').addEventListener('click', () => {
      input.value = defaultUrl;
      errorEl.textContent = '';
      input.focus();
    });

    document.getElementById('cancel-btn').addEventListener('click', () => {
      window.botyDesktop?.closeServerSettings();
    });

    window.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        window.botyDesktop?.closeServerSettings();
      }
    });

    document.getElementById('server-form').addEventListener('submit', async (event) => {
      event.preventDefault();
      errorEl.textContent = '';
      const result = await window.botyDesktop?.saveServerUrl(input.value);
      if (result && !result.ok) {
        errorEl.textContent = result.error;
      }
    });
  </script>
</body>
</html>`;
}
