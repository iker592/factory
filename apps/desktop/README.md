# Boty Desktop (`apps/desktop`)

Thin macOS Electron shell pointed at cloud `factory-ui` `/boty` (which streams exclusively from cloud `boty-gateway`). No local bash execution or local kernel is bundled.

## Configuration

- Default URL: `https://factory-ui-359465530233.us-east1.run.app/boty`
- Override via environment variable: `BOTY_WEB_URL=https://your-host/boty`
- Override in-app via **Boty → Switch Server URL…** (`Cmd+,`), persisted to `~/Library/Application Support/Boty/config.json`
- Google/IAP session cookies persist across restarts under Electron partition `persist:boty-cloud` (clear via **Boty → Clear Auth Session…**)

## Shortcuts

- `Cmd+N`: New Window
- `Cmd+R`: Reload
- `Cmd+,`: Switch Server URL
- `Alt+Cmd+I`: Toggle DevTools

## Development

`apps/desktop` is self-contained so Electron dependencies do not slow down root CI or Docker builds.

```bash
cd apps/desktop
npm install
npm run dev
```

## Testing

```bash
cd apps/desktop
npm test
```

## Packaging (macOS)

Produces `arm64` and `x64` `.dmg` and `.zip` artifacts in `apps/desktop/release/`:

```bash
cd apps/desktop
npm run dist:mac
```
