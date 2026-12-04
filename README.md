# orca-glass (Windows 11)

Non-invasive **Windows 11 Native DWM Acrylic / Mica / Tabbed** launcher and translucent Liquid Glass UI layer for the **Orca** desktop app.

> Looking for macOS Liquid Glass (`NSGlassEffectView`)? See the [`main`](../../tree/main) branch.

## Features

- **Native DWM backdrop (`backgroundMaterial`)**: Applies Electron's native Windows 11 `acrylic`, `mica`, or `tabbed` backdrop to Orca windows without modifying `Orca.exe` or `app.asar`.
- **Live `fs.watch` hot-reload**: Edits to `config.json`, `style.css`, and `webview.css` update open Orca windows and embedded plugin webviews immediately.
- **Silent desktop shortcut launcher (`orca-glass-launcher.vbs`)**: Launches Orca without a flashing console window and activates an existing instance if already running (`--activate-if-running`).

## Requirements

- Windows 11 (22H2+ recommended for Acrylic/Mica/Tabbed)
- Node.js (v20+ / v22+ / v24+)
- Orca desktop app installed (auto-detected under `%LOCALAPPDATA%\Programs\orca` or `%ProgramFiles%\Orca`, or override with `ORCA_GLASS_ORCA_BIN`)

## Quick Usage

```cmd
:: Launch via Command Prompt
orca-glass.cmd

:: Or via PowerShell
.\orca-glass.ps1

:: Or silent GUI launcher (ideal for desktop/Start Menu shortcuts)
wscript.exe orca-glass-launcher.vbs
```

Useful flags:
- `--backdrop <mode>`: `acrylic` (default), `mica`, `tabbed`, `auto`, `none` / `off`
- `--preset <liquid-glass|frosted>`: override CSS glass preset for the session
- `--user-data-dir <dir>`: launch an isolated Orca instance
- `--activate-if-running`: focus/restore an already-running Orca window instead of exiting
- `--wait`: keep the launcher attached until Orca exits

### Custom Node.js / Orca Paths

- `ORCA_GLASS_NODE`: Full path to `node.exe` if Node.js is not on `PATH` or in a standard install folder (`%ProgramFiles%\nodejs`, `%LOCALAPPDATA%\Programs\nodejs`, `%ProgramFiles(x86)%\nodejs`).
- `ORCA_GLASS_ORCA_BIN`: Full path to `Orca.exe` if installed in a custom directory.

## Configuration (`config.json`)

Edit `config.json` (hot-reloaded live) to tune the backdrop and layer opacity:

| Key | Description |
| --- | --- |
| `enabled` | Master toggle (`true` / `false`) |
| `backdrop` | `acrylic`, `mica`, `tabbed`, `auto`, or `none`/`off` |
| `preset` | CSS theme preset (`liquid-glass` or `frosted`) |
| `cornerRadius` | Corner radius variable in px (default `12`) |
| `tintColorLight` / `tintColorDark` | Optional hex/rgba glass tint override |
| `*AlphaLight` / `*AlphaDark` | Layer opacity tuning for `surface`, `sidebar`, `chat`, `composer`, `card`, `titlebar`, `statusBar` |
| `forceAllWindows` | Apply glass styling to secondary windows |
| `transparentPluginWebviews` | Inject `webview.css` into embedded plugin webviews |
| `transparentEditor` | Make code/Monaco editor backgrounds transparent over glass |
