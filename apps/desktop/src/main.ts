import * as path from 'node:path';
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  session,
  shell,
  type MenuItemConstructorOptions,
} from 'electron';
import {
  BOTY_PARTITION,
  DEFAULT_BOTY_WEB_URL,
  loadConfig,
  resolveInitialServerUrl,
  saveConfig,
  validateServerUrl,
  type UrlValidationResult,
} from './config';
import {
  buildOfflineFallbackHtml,
  buildServerSettingsHtml,
  toDataUrl,
} from './fallback';
import {
  isAllowedInAppUrl,
  isExternalHttpUrl,
  isInternalFallbackUrl,
} from './navigation';
import {
  BACKGROUND_COLOR,
  buildBrowserWindowOptions,
  buildWebPreferences,
} from './window-options';

const PRELOAD_PATH = path.join(__dirname, 'preload.js');
const ERR_ABORTED = -3;

let currentServerUrl = DEFAULT_BOTY_WEB_URL;
const mainWindows = new Set<BrowserWindow>();
let settingsWindow: BrowserWindow | null = null;

function createMainWindow(initialUrl: string = currentServerUrl): BrowserWindow {
  const win = new BrowserWindow(buildBrowserWindowOptions(PRELOAD_PATH));
  mainWindows.add(win);

  win.once('ready-to-show', () => {
    win.show();
  });

  win.on('closed', () => {
    mainWindows.delete(win);
  });

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isAllowedInAppUrl(url, currentServerUrl)) {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          backgroundColor: BACKGROUND_COLOR,
          webPreferences: buildWebPreferences(PRELOAD_PATH),
        },
      };
    }

    if (isExternalHttpUrl(url)) {
      void shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  win.webContents.on('will-navigate', (event, targetUrl) => {
    if (isInternalFallbackUrl(targetUrl) || isAllowedInAppUrl(targetUrl, currentServerUrl)) {
      return;
    }

    event.preventDefault();
    if (isExternalHttpUrl(targetUrl)) {
      void shell.openExternal(targetUrl);
    }
  });

  win.webContents.on(
    'did-fail-load',
    (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
      if (!isMainFrame || errorCode === ERR_ABORTED) {
        return;
      }

      const failedUrl = validatedURL || currentServerUrl;
      const html = buildOfflineFallbackHtml({
        serverUrl: failedUrl,
        errorDescription,
        errorCode,
      });
      void win.loadURL(toDataUrl(html));
    },
  );

  void win.loadURL(initialUrl);
  return win;
}

function openServerSettingsDialog(parentWindow?: BrowserWindow | null): void {
  if (settingsWindow && !settingsWindow.isDestroyed()) {
    settingsWindow.focus();
    return;
  }

  const parent =
    parentWindow && !parentWindow.isDestroyed()
      ? parentWindow
      : BrowserWindow.getFocusedWindow() ?? mainWindows.values().next().value;

  const dialogWin = new BrowserWindow({
    width: 480,
    height: 240,
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    modal: Boolean(parent),
    ...(parent ? { parent } : {}),
    backgroundColor: BACKGROUND_COLOR,
    title: 'Switch Server URL',
    show: false,
    webPreferences: buildWebPreferences(PRELOAD_PATH),
  });

  settingsWindow = dialogWin;
  dialogWin.setMenuBarVisibility(false);

  dialogWin.once('ready-to-show', () => {
    dialogWin.show();
  });

  dialogWin.on('closed', () => {
    if (settingsWindow === dialogWin) {
      settingsWindow = null;
    }
  });

  dialogWin.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  dialogWin.webContents.on('will-navigate', (event, targetUrl) => {
    if (!isInternalFallbackUrl(targetUrl)) {
      event.preventDefault();
    }
  });

  const html = buildServerSettingsHtml({
    currentUrl: currentServerUrl,
    defaultUrl: DEFAULT_BOTY_WEB_URL,
  });
  void dialogWin.loadURL(toDataUrl(html));
}

async function clearAuthSession(): Promise<void> {
  const focused = BrowserWindow.getFocusedWindow();
  const options = {
    type: 'warning' as const,
    buttons: ['Cancel', 'Clear Auth Session'],
    defaultId: 1,
    cancelId: 0,
    title: 'Clear Auth Session',
    message: 'Clear saved authentication session?',
    detail:
      'This removes persisted Google/IAP cookies and storage for Boty, and reloads all windows.',
  };
  const response = focused
    ? await dialog.showMessageBox(focused, options)
    : await dialog.showMessageBox(options);

  if (response.response !== 1) {
    return;
  }

  const botySession = session.fromPartition(BOTY_PARTITION);
  await botySession.clearStorageData();
  await botySession.clearCache();

  for (const win of mainWindows) {
    if (!win.isDestroyed()) {
      void win.loadURL(currentServerUrl);
    }
  }
}

function buildAppMenu(): Menu {
  const isMac = process.platform === 'darwin';

  const template: MenuItemConstructorOptions[] = [
    ...(isMac
      ? [
          {
            label: app.name,
            submenu: [
              { role: 'about' as const },
              { type: 'separator' as const },
              {
                label: 'Switch Server URL…',
                accelerator: 'CommandOrControl+,',
                click: (): void => openServerSettingsDialog(),
              },
              {
                label: 'Clear Auth Session…',
                click: (): void => {
                  void clearAuthSession();
                },
              },
              { type: 'separator' as const },
              { role: 'services' as const },
              { type: 'separator' as const },
              { role: 'hide' as const },
              { role: 'hideOthers' as const },
              { role: 'unhide' as const },
              { type: 'separator' as const },
              { role: 'quit' as const },
            ],
          },
        ]
      : []),
    {
      label: 'File',
      submenu: [
        {
          label: 'New Window',
          accelerator: 'CommandOrControl+N',
          click: (): void => {
            createMainWindow();
          },
        },
        ...(!isMac
          ? [
              {
                label: 'Switch Server URL…',
                accelerator: 'CommandOrControl+,',
                click: (): void => openServerSettingsDialog(),
              },
              {
                label: 'Clear Auth Session…',
                click: (): void => {
                  void clearAuthSession();
                },
              },
            ]
          : []),
        { type: 'separator' },
        isMac ? { role: 'close' } : { role: 'quit' },
      ],
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'selectAll' },
      ],
    },
    {
      label: 'View',
      submenu: [
        {
          label: 'Reload',
          accelerator: 'CommandOrControl+R',
          click: (_item, focusedWindow): void => {
            if (focusedWindow instanceof BrowserWindow && !focusedWindow.isDestroyed()) {
              focusedWindow.webContents.reload();
            }
          },
        },
        {
          label: 'Force Reload',
          accelerator: 'Shift+CommandOrControl+R',
          click: (_item, focusedWindow): void => {
            if (focusedWindow instanceof BrowserWindow && !focusedWindow.isDestroyed()) {
              focusedWindow.webContents.reloadIgnoringCache();
            }
          },
        },
        {
          label: 'Toggle Developer Tools',
          accelerator: isMac ? 'Alt+Command+I' : 'Ctrl+Shift+I',
          click: (_item, focusedWindow): void => {
            if (focusedWindow instanceof BrowserWindow && !focusedWindow.isDestroyed()) {
              focusedWindow.webContents.toggleDevTools();
            }
          },
        },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
    {
      label: 'Window',
      submenu: [
        { role: 'minimize' },
        { role: 'zoom' },
        ...(isMac ? [{ type: 'separator' as const }, { role: 'front' as const }] : []),
      ],
    },
  ];

  return Menu.buildFromTemplate(template);
}

function registerIpcHandlers(): void {
  ipcMain.handle('boty:get-server-url', () => currentServerUrl);

  ipcMain.handle('boty:retry', (event) => {
    const senderWindow = BrowserWindow.fromWebContents(event.sender);
    if (senderWindow && mainWindows.has(senderWindow) && !senderWindow.isDestroyed()) {
      void senderWindow.loadURL(currentServerUrl);
    }
  });

  ipcMain.handle('boty:open-server-settings', (event) => {
    const senderWindow = BrowserWindow.fromWebContents(event.sender);
    if (senderWindow && mainWindows.has(senderWindow)) {
      openServerSettingsDialog(senderWindow);
    }
  });

  ipcMain.handle(
    'boty:save-server-url',
    (event, rawUrl: unknown): UrlValidationResult => {
      const senderWindow = BrowserWindow.fromWebContents(event.sender);
      if (!senderWindow || senderWindow !== settingsWindow) {
        return { ok: false, error: 'Unauthorized settings request.' };
      }

      if (typeof rawUrl !== 'string') {
        return { ok: false, error: 'Server URL must be a string.' };
      }

      const validated = validateServerUrl(rawUrl);
      if (!validated.ok) {
        return validated;
      }

      saveConfig(app.getPath('userData'), { serverUrl: validated.url });
      currentServerUrl = validated.url;

      for (const win of mainWindows) {
        if (!win.isDestroyed()) {
          void win.loadURL(currentServerUrl);
        }
      }

      if (!senderWindow.isDestroyed()) {
        senderWindow.close();
      }

      return validated;
    },
  );

  ipcMain.handle('boty:close-server-settings', (event) => {
    const senderWindow = BrowserWindow.fromWebContents(event.sender);
    if (senderWindow && senderWindow === settingsWindow && !senderWindow.isDestroyed()) {
      senderWindow.close();
    }
  });
}

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.setName('Boty');

  app.on('second-instance', () => {
    const existing = mainWindows.values().next().value;
    if (existing && !existing.isDestroyed()) {
      if (existing.isMinimized()) {
        existing.restore();
      }
      existing.focus();
    } else {
      createMainWindow();
    }
  });

  void app.whenReady().then(() => {
    const persisted = loadConfig(app.getPath('userData'));
    currentServerUrl = resolveInitialServerUrl({
      envUrl: process.env['BOTY_WEB_URL'],
      configUrl: persisted.serverUrl,
    });

    Menu.setApplicationMenu(buildAppMenu());
    registerIpcHandlers();
    createMainWindow();

    app.on('activate', () => {
      if (mainWindows.size === 0) {
        createMainWindow();
      }
    });
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
      app.quit();
    }
  });
}
