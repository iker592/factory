import { BOTY_PARTITION } from './config';

export const BACKGROUND_COLOR = '#0a0a0a';

export const DEFAULT_WINDOW_BOUNDS = {
  width: 1280,
  height: 840,
  minWidth: 800,
  minHeight: 600,
} as const;

export const TRAFFIC_LIGHT_POSITION = {
  x: 16,
  y: 16,
} as const;

export interface SecureWebPreferences {
  preload: string;
  partition: string;
  contextIsolation: true;
  nodeIntegration: false;
  sandbox: true;
  webSecurity: true;
  allowRunningInsecureContent: false;
}

export interface MainWindowOptions {
  width: number;
  height: number;
  minWidth: number;
  minHeight: number;
  backgroundColor: string;
  show: boolean;
  titleBarStyle?: 'hiddenInset';
  trafficLightPosition?: { x: number; y: number };
  webPreferences: SecureWebPreferences;
}

export function buildWebPreferences(preloadPath: string): SecureWebPreferences {
  return {
    preload: preloadPath,
    partition: BOTY_PARTITION,
    contextIsolation: true,
    nodeIntegration: false,
    sandbox: true,
    webSecurity: true,
    allowRunningInsecureContent: false,
  };
}

export function buildBrowserWindowOptions(
  preloadPath: string,
  platform: NodeJS.Platform = process.platform,
): MainWindowOptions {
  const base: MainWindowOptions = {
    width: DEFAULT_WINDOW_BOUNDS.width,
    height: DEFAULT_WINDOW_BOUNDS.height,
    minWidth: DEFAULT_WINDOW_BOUNDS.minWidth,
    minHeight: DEFAULT_WINDOW_BOUNDS.minHeight,
    backgroundColor: BACKGROUND_COLOR,
    show: false,
    webPreferences: buildWebPreferences(preloadPath),
  };

  if (platform === 'darwin') {
    base.titleBarStyle = 'hiddenInset';
    base.trafficLightPosition = { ...TRAFFIC_LIGHT_POSITION };
  }

  return base;
}
