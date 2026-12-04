# orca-glass

Non-invasive **macOS 26+ Native Liquid Glass & Vibrancy** launcher for the **Orca** desktop app (`/Applications/Orca.app`).

> Looking for Windows 11 Acrylic / Mica support? See the [`windows`](../../tree/windows) branch.

## Features

- **In-process `NSGlassEffectView` (`native/orca_native_glass.node`)**: Attaches macOS 26+ native Liquid Glass directly inside Electron `BrowserWindow` content views for crisp rounded corners, native light/dark adaptation, and zero window-tracking lag.
- **Automatic APFS re-signed clone (`Orca-Resigned.app`)**: Creates a local APFS copy-on-write clone of `/Applications/Orca.app` with `com.apple.security.cs.disable-library-validation` so the native `.node` addon loads cleanly without modifying `/Applications/Orca.app`.
- **In-app auto-update bridge (`resigned-updater.cjs` & `apply-update.mjs`)**: Verifies official Orca updates, applies them to `/Applications/Orca.app`, and refreshes the local APFS clone automatically.
- **Swift companion fallback (`--no-resign` / `orca-glass-backdrop`)**: Launches stock `/Applications/Orca.app` untouched and tracks window bounds with a borderless `NSGlassEffectView` companion panel.
- **Live `fs.watch` hot-reload**: Edits to `config.json`, `style.css`, and `webview.css` apply immediately to open Orca windows and plugin webviews without restarting.

## Requirements

- macOS 26.0+ (for `NSGlassEffectView`; older macOS releases fall back to `NSVisualEffectView` vibrancy modes)
- Node.js (v22+ / v24+ with N-API headers)
- Xcode Command Line Tools (`clang++`, `swiftc`, `codesign`)
- `/Applications/Orca.app` installed

## Build Native Binaries

Compiled binaries are gitignored. Build both locally from the repository root:

```bash
# 1. In-process N-API Objective-C++ glass addon
NODE_INC="$(node -e "console.log(require('path').resolve(process.execPath, '../../include/node'))")"
clang++ -ObjC++ -std=c++17 -fobjc-arc -O2 -bundle -undefined dynamic_lookup \
  -I"$NODE_INC" \
  -framework AppKit -framework CoreGraphics -framework Foundation -framework QuartzCore \
  native/orca_native_glass.mm -o native/orca_native_glass.node

# 2. Swift companion backdrop fallback (used with --no-resign)
swiftc -O glass-backdrop.swift -o orca-glass-backdrop
```

## Quick Usage

```bash
# Launch with in-process NSGlassEffectView (creates/reuses Orca-Resigned.app)
./orca-glass

# Launch stock /Applications/Orca.app with the Swift companion backdrop
./orca-glass --no-resign

# Force re-cloning and re-signing Orca-Resigned.app from /Applications/Orca.app
./orca-glass --rebuild-clone
```

Useful flags:
- `--backdrop <mode>`: `liquid-glass-regular` (default), `liquid-glass-clear`, `hud`, `sidebar`, `under-window`, `off`, etc.
- `--preset <liquid-glass|frosted>`: override CSS glass preset for the session.
- `--user-data-dir <dir>`: launch an isolated Orca instance.
- `--wait`: keep the launcher attached until Orca exits.

## Configuration (`config.json`)

Edit `config.json` (hot-reloaded live) to tune backdrop and transparency:

| Key | Description |
| --- | --- |
| `enabled` | Master toggle (`true` / `false`) |
| `inProcessGlass` | Use `native/orca_native_glass.node` (`true`) or Swift companion (`false`) |
| `backdrop` | `liquid-glass-regular`, `liquid-glass-clear`, NSVisualEffectView material, or `null`/`off` |
| `preset` | CSS theme preset (`liquid-glass` or `frosted`) |
| `visualEffectState` | `active`, `inactive`, or `followWindow` |
| `cornerRadius` | Window corner radius in points (default `12`) |
| `tintColorLight` / `tintColorDark` | Optional hex/rgba glass tint override |
| `*AlphaLight` / `*AlphaDark` | Layer opacity tuning for `surface`, `sidebar`, `chat`, `composer`, `card`, `titlebar`, `statusBar` |
| `forceAllWindows` | Apply glass styling to secondary windows |
| `transparentPluginWebviews` | Inject `webview.css` into embedded plugin webviews |
| `transparentEditor` | Make code/Monaco editor backgrounds transparent over glass |
