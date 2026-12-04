'use strict';

if (globalThis.__ORCA_GLASS_INSTALLED__) {
  return;
}
globalThis.__ORCA_GLASS_INSTALLED__ = true;

const fs = process.getBuiltinModule('fs');
const path = process.getBuiltinModule('path');
const Module = process.getBuiltinModule('module');
const inspector = process.getBuiltinModule('inspector');
const childProcess = process.getBuiltinModule('child_process');
const workerThreads = process.getBuiltinModule('worker_threads');

const BASE_DIR = __dirname;
const CONFIG_PATH = path.join(BASE_DIR, 'config.json');
const STYLE_PATH = path.join(BASE_DIR, 'style.css');
const WEBVIEW_STYLE_PATH = path.join(BASE_DIR, 'webview.css');
const LOG_PATH = path.join(BASE_DIR, 'last-run.log');
const BACKDROP_BIN = path.join(BASE_DIR, 'orca-glass-backdrop');
const NATIVE_GLASS_ADDON_PATH = path.join(BASE_DIR, 'native', 'orca_native_glass.node');
const ORCA_ASAR_PKG = path.join(
  process.resourcesPath || '/Applications/Orca.app/Contents/Resources',
  'app.asar',
  'package.json'
);

const DEFAULT_CONFIG = {
  enabled: true,
  inProcessGlass: true,
  backdrop: 'liquid-glass-regular',
  preset: 'liquid-glass',
  visualEffectState: 'active',
  cornerRadius: 12,
  tintColorLight: null,
  tintColorDark: null,
  surfaceAlphaLight: 0.14,
  surfaceAlphaDark: 0.22,
  sidebarAlphaLight: 0.08,
  sidebarAlphaDark: 0.16,
  chatAlphaLight: 0.14,
  chatAlphaDark: 0.22,
  composerAlphaLight: 0.44,
  composerAlphaDark: 0.14,
  cardAlphaLight: 0.40,
  cardAlphaDark: 0.12,
  titlebarAlphaLight: 0.10,
  titlebarAlphaDark: 0.18,
  statusBarAlphaLight: 0.10,
  statusBarAlphaDark: 0.18,
  forceAllWindows: true,
  transparentPluginWebviews: true,
  transparentEditor: true,
};

function ts() {
  return new Date().toISOString();
}

function initLog() {
  try {
    fs.writeFileSync(LOG_PATH, `[${ts()}] orca-glass v2 inject.cjs started (pid=${process.pid}, base=${BASE_DIR})\n`, 'utf8');
  } catch {}
}

function log(msg) {
  try {
    fs.appendFileSync(LOG_PATH, `[${ts()}] ${msg}\n`, 'utf8');
  } catch {}
}

initLog();

const INSPECT_ARG_RE = /^--inspect(?:-brk|-port|-wait)?(?:=|$)/;

function stripInspectArgsInPlace(arr) {
  if (!Array.isArray(arr)) return 0;
  let removed = 0;
  for (let i = arr.length - 1; i >= 0; i--) {
    if (typeof arr[i] === 'string' && INSPECT_ARG_RE.test(arr[i])) {
      arr.splice(i, 1);
      removed++;
    }
  }
  return removed;
}

function stripInspectArgs(arr) {
  if (!Array.isArray(arr)) return [];
  return arr.filter((arg) => typeof arg !== 'string' || !INSPECT_ARG_RE.test(arg));
}

const strippedExecArgvCount = stripInspectArgsInPlace(process.execArgv);
const strippedArgvCount = stripInspectArgsInPlace(process.argv);
const cleanExecArgv = stripInspectArgs(process.execArgv);
log(
  `sanitized startup args: stripped ${strippedExecArgvCount} from process.execArgv, ` +
    `${strippedArgvCount} from process.argv`
);

const OrigWorker = workerThreads && typeof workerThreads.Worker === 'function' ? workerThreads.Worker : null;
let PatchedWorker = null;
if (OrigWorker) {
  PatchedWorker = new Proxy(OrigWorker, {
    construct(target, args, newTarget) {
      const nextArgs = Array.isArray(args) ? args.slice() : [];
      const rawOpts = nextArgs[1];
      const nextOpts = rawOpts && typeof rawOpts === 'object' ? Object.assign({}, rawOpts) : {};
      nextOpts.execArgv = Array.isArray(nextOpts.execArgv)
        ? stripInspectArgs(nextOpts.execArgv)
        : cleanExecArgv.slice();
      nextArgs[1] = nextOpts;
      const ctorTarget = newTarget === PatchedWorker ? target : newTarget;
      return Reflect.construct(target, nextArgs, ctorTarget);
    },
  });
  try {
    workerThreads.Worker = PatchedWorker;
    log('patched worker_threads.Worker to strip --inspect* execArgv');
  } catch (err) {
    log(`failed patching worker_threads.Worker: ${err && err.message ? err.message : String(err)}`);
  }
}

function sanitizeForkOptions(options) {
  const nextOpts = options && typeof options === 'object' ? Object.assign({}, options) : {};
  nextOpts.execArgv = Array.isArray(nextOpts.execArgv)
    ? stripInspectArgs(nextOpts.execArgv)
    : cleanExecArgv.slice();
  return nextOpts;
}

const origFork = childProcess && typeof childProcess.fork === 'function' ? childProcess.fork : null;
let patchedFork = null;
if (origFork) {
  patchedFork = function orcaGlassPatchedFork(modulePath, args, options) {
    if (Array.isArray(args)) {
      return origFork.call(this, modulePath, args, sanitizeForkOptions(options));
    }
    if (args !== undefined && args !== null && typeof args === 'object') {
      return origFork.call(this, modulePath, sanitizeForkOptions(args));
    }
    return origFork.call(this, modulePath, [], sanitizeForkOptions(options));
  };
  try {
    childProcess.fork = patchedFork;
    log('patched child_process.fork to strip --inspect* execArgv');
  } catch (err) {
    log(`failed patching child_process.fork: ${err && err.message ? err.message : String(err)}`);
  }
}

function clampAlpha(val, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(1, Math.max(0, n));
}

function clampNonNeg(val, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, n);
}

function normalizeBackdrop(val) {
  if (val === undefined) return undefined;
  if (val === null || val === 'null' || val === 'off' || val === '') return null;
  return String(val).trim();
}

function isLiquidGlassBackdrop(backdrop) {
  return backdrop === 'liquid-glass-regular' || backdrop === 'liquid-glass-clear';
}

function getLiquidGlassStyle(backdrop) {
  return backdrop === 'liquid-glass-clear' ? 'clear' : 'regular';
}

function isVibrancyBackdrop(backdrop) {
  return Boolean(backdrop) && !isLiquidGlassBackdrop(backdrop);
}

function normalizeTint(val) {
  if (typeof val !== 'string') return null;
  const trimmed = val.trim();
  if (!trimmed || trimmed.toLowerCase() === 'null') return null;
  return trimmed;
}

function loadConfig() {
  let fileCfg = {};
  try {
    const raw = fs.readFileSync(CONFIG_PATH, 'utf8');
    fileCfg = JSON.parse(raw);
  } catch (err) {
    log(`config.json read fallback (${err && err.message ? err.message : String(err)})`);
  }
  if (fileCfg && fileCfg.backdrop === undefined && fileCfg.vibrancy !== undefined) {
    fileCfg.backdrop = fileCfg.vibrancy;
  }

  const rawOverrides =
    globalThis.__ORCA_GLASS_OVERRIDES__ && typeof globalThis.__ORCA_GLASS_OVERRIDES__ === 'object'
      ? Object.assign({}, globalThis.__ORCA_GLASS_OVERRIDES__)
      : {};
  if (rawOverrides.backdrop === undefined && rawOverrides.vibrancy !== undefined) {
    rawOverrides.backdrop = rawOverrides.vibrancy;
  }

  const merged = Object.assign({}, DEFAULT_CONFIG, fileCfg, rawOverrides);
  merged.enabled = merged.enabled !== false;
  merged.preset = merged.preset === 'frosted' ? 'frosted' : 'liquid-glass';
  const normalizedBackdrop = normalizeBackdrop(merged.backdrop);
  merged.backdrop = normalizedBackdrop === undefined ? DEFAULT_CONFIG.backdrop : normalizedBackdrop;
  merged.visualEffectState = ['active', 'followWindow', 'inactive'].includes(merged.visualEffectState)
    ? merged.visualEffectState
    : 'active';
  merged.cornerRadius = clampNonNeg(merged.cornerRadius, DEFAULT_CONFIG.cornerRadius);
  merged.tintColorLight = normalizeTint(merged.tintColorLight);
  merged.tintColorDark = normalizeTint(merged.tintColorDark);

  merged.surfaceAlphaLight = clampAlpha(merged.surfaceAlphaLight, DEFAULT_CONFIG.surfaceAlphaLight);
  merged.surfaceAlphaDark = clampAlpha(merged.surfaceAlphaDark, DEFAULT_CONFIG.surfaceAlphaDark);
  merged.sidebarAlphaLight = clampAlpha(merged.sidebarAlphaLight, DEFAULT_CONFIG.sidebarAlphaLight);
  merged.sidebarAlphaDark = clampAlpha(merged.sidebarAlphaDark, DEFAULT_CONFIG.sidebarAlphaDark);
  merged.chatAlphaLight = clampAlpha(merged.chatAlphaLight, DEFAULT_CONFIG.chatAlphaLight);
  merged.chatAlphaDark = clampAlpha(merged.chatAlphaDark, DEFAULT_CONFIG.chatAlphaDark);
  merged.composerAlphaLight = clampAlpha(merged.composerAlphaLight, DEFAULT_CONFIG.composerAlphaLight);
  merged.composerAlphaDark = clampAlpha(merged.composerAlphaDark, DEFAULT_CONFIG.composerAlphaDark);
  merged.cardAlphaLight = clampAlpha(merged.cardAlphaLight, DEFAULT_CONFIG.cardAlphaLight);
  merged.cardAlphaDark = clampAlpha(merged.cardAlphaDark, DEFAULT_CONFIG.cardAlphaDark);
  merged.titlebarAlphaLight = clampAlpha(merged.titlebarAlphaLight, DEFAULT_CONFIG.titlebarAlphaLight);
  merged.titlebarAlphaDark = clampAlpha(merged.titlebarAlphaDark, DEFAULT_CONFIG.titlebarAlphaDark);
  merged.statusBarAlphaLight = clampAlpha(merged.statusBarAlphaLight, DEFAULT_CONFIG.statusBarAlphaLight);
  merged.statusBarAlphaDark = clampAlpha(merged.statusBarAlphaDark, DEFAULT_CONFIG.statusBarAlphaDark);
  merged.forceAllWindows = merged.forceAllWindows !== false;
  merged.transparentPluginWebviews = merged.transparentPluginWebviews !== false;
  merged.transparentEditor = merged.transparentEditor !== false;
  merged.inProcessGlass = merged.inProcessGlass !== false;
  return merged;
}

function readStyleFile(filePath) {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    log(`style file optional/missing (${path.basename(filePath)}): ${err && err.message ? err.message : String(err)}`);
    return '';
  }
}

function buildMainCss(cfg) {
  const editorLight = cfg.transparentEditor ? cfg.surfaceAlphaLight : 1;
  const editorDark = cfg.transparentEditor ? cfg.surfaceAlphaDark : 1;
  const baseCss = readStyleFile(STYLE_PATH);
  const dynamicVars = `
:root {
  --og-corner-radius: ${cfg.cornerRadius}px;
  --og-surface-alpha: ${cfg.surfaceAlphaLight};
  --og-sidebar-alpha: ${cfg.sidebarAlphaLight};
  --og-chat-alpha: ${cfg.chatAlphaLight};
  --og-composer-alpha: ${cfg.composerAlphaLight};
  --og-card-alpha: ${cfg.cardAlphaLight};
  --og-titlebar-alpha: ${cfg.titlebarAlphaLight};
  --og-status-bar-alpha: ${cfg.statusBarAlphaLight};
  --og-editor-alpha: ${editorLight};
}
:root.dark {
  --og-surface-alpha: ${cfg.surfaceAlphaDark};
  --og-sidebar-alpha: ${cfg.sidebarAlphaDark};
  --og-chat-alpha: ${cfg.chatAlphaDark};
  --og-composer-alpha: ${cfg.composerAlphaDark};
  --og-card-alpha: ${cfg.cardAlphaDark};
  --og-titlebar-alpha: ${cfg.titlebarAlphaDark};
  --og-status-bar-alpha: ${cfg.statusBarAlphaDark};
  --og-editor-alpha: ${editorDark};
}
`;
  return baseCss ? `${baseCss}\n${dynamicVars}` : dynamicVars;
}

function buildWebviewCss(cfg) {
  const baseCss = readStyleFile(WEBVIEW_STYLE_PATH);
  const dynamicVars = `
:root, html.light {
  --og-card-alpha: ${cfg.cardAlphaLight};
  --og-surface-alpha: ${cfg.surfaceAlphaLight};
  --og-sidebar-alpha: ${cfg.sidebarAlphaLight};
  --og-composer-alpha: ${cfg.composerAlphaLight};
  --og-wv-card-bg: rgba(255, 255, 255, ${cfg.cardAlphaLight});
  --og-wv-surface-bg: rgba(244, 246, 250, ${cfg.sidebarAlphaLight});
}
@media (prefers-color-scheme: dark) {
  :root:not(.light):not([data-theme="light"]) {
    --og-card-alpha: ${cfg.cardAlphaDark};
    --og-surface-alpha: ${cfg.surfaceAlphaDark};
    --og-sidebar-alpha: ${cfg.sidebarAlphaDark};
    --og-composer-alpha: ${cfg.composerAlphaDark};
    --og-wv-card-bg: rgba(28, 31, 40, ${cfg.cardAlphaDark});
    --og-wv-surface-bg: rgba(14, 16, 22, ${cfg.sidebarAlphaDark});
  }
}
html.dark, :root.dark, :root[data-theme="dark"], :root[data-color-scheme="dark"], :root[data-orca-glass-dark="1"]:not(.light) {
  --og-card-alpha: ${cfg.cardAlphaDark};
  --og-surface-alpha: ${cfg.surfaceAlphaDark};
  --og-sidebar-alpha: ${cfg.sidebarAlphaDark};
  --og-composer-alpha: ${cfg.composerAlphaDark};
  --og-wv-card-bg: rgba(28, 31, 40, ${cfg.cardAlphaDark});
  --og-wv-surface-bg: rgba(14, 16, 22, ${cfg.sidebarAlphaDark});
}
`;
  return baseCss ? `${baseCss}\n${dynamicVars}` : dynamicVars;
}

let currentCfg = loadConfig();
let currentMainCss = buildMainCss(currentCfg);
let currentWebviewCss = buildWebviewCss(currentCfg);

log(
  `config loaded: enabled=${currentCfg.enabled} inProcess=${currentCfg.inProcessGlass} backdrop=${JSON.stringify(currentCfg.backdrop)} ` +
    `preset=${currentCfg.preset} state=${currentCfg.visualEffectState} cornerRadius=${currentCfg.cornerRadius} forceAll=${currentCfg.forceAllWindows}`
);

const hostRequire =
  typeof globalThis.__ORCA_GLASS_HOST_REQUIRE__ === 'function'
    ? globalThis.__ORCA_GLASS_HOST_REQUIRE__
    : Module.createRequire(ORCA_ASAR_PKG);

const electron = hostRequire('electron');
const OrigBrowserWindow = electron.BrowserWindow;
const { app, nativeTheme } = electron;

const managedWindows = new Set();
const rawSetVibrancyMap = new WeakMap();
const rawSetBgColorMap = new WeakMap();
const windowForceModeMap = new WeakMap();
const windowCgIdMap = new WeakMap();
const windowHiddenSet = new WeakSet();
const windowSyncedOnceSet = new WeakSet();
const windowVisibleSyncedOnceSet = new WeakSet();
const windowLastLoggedVisibleMap = new WeakMap();
const windowRestoreSettleTimers = new WeakMap();
const windowCgRetryTimers = new WeakMap();
const windowInProcessAttachedSet = new WeakSet();
const windowInProcessLastStateMap = new WeakMap();
const hookedMainWebContents = new WeakSet();
const mainWebContents = new Set();
const mainCssKeys = new Map();
const mainCssQueues = new Map();
const hookedGuestWebContents = new WeakSet();
const webviewAttachHandlers = new WeakMap();
const pluginWebviews = new Set();
const webviewCssKeys = new Map();
const webviewCssQueues = new Map();

let isAppQuitting = false;
let isAppHidden = false;
let backdropProc = null;
let backdropStartTime = 0;
let backdropConsecutiveFailures = 0;
let backdropRestartTimer = null;
let nativeGlassAddon = null;
let nativeGlassLoadAttempted = false;
let nativeGlassLoadError = null;

function isLiquidGlassActive(cfg = currentCfg) {
  return Boolean(cfg.enabled && isLiquidGlassBackdrop(cfg.backdrop));
}

function isVibrancyActive(cfg = currentCfg) {
  return Boolean(cfg.enabled && isVibrancyBackdrop(cfg.backdrop));
}

function loadNativeGlassAddon() {
  if (nativeGlassLoadAttempted) {
    return nativeGlassAddon;
  }
  nativeGlassLoadAttempted = true;
  try {
    const mod = require(NATIVE_GLASS_ADDON_PATH);
    if (
      !mod ||
      typeof mod.attachGlass !== 'function' ||
      typeof mod.updateGlass !== 'function' ||
      typeof mod.detachGlass !== 'function'
    ) {
      throw new Error('Missing attachGlass/updateGlass/detachGlass exports');
    }
    nativeGlassAddon = mod;
    log(`loaded in-process native glass addon (${NATIVE_GLASS_ADDON_PATH})`);
    return nativeGlassAddon;
  } catch (err) {
    nativeGlassAddon = null;
    nativeGlassLoadError = err && err.message ? err.message : String(err);
    log(
      `in-process native glass addon unavailable (${NATIVE_GLASS_ADDON_PATH}): ` +
        `${nativeGlassLoadError}; falling back to Swift orca-glass-backdrop`
    );
    return null;
  }
}

function useInProcessGlass(cfg = currentCfg) {
  return Boolean(isLiquidGlassActive(cfg) && cfg.inProcessGlass && loadNativeGlassAddon());
}

function getInProcessGlassParams(win, cfg = currentCfg) {
  const isFullscreen = Boolean(
    (typeof win.isFullScreen === 'function' && win.isFullScreen()) ||
      (typeof win.isSimpleFullScreen === 'function' && win.isSimpleFullScreen())
  );
  const isDark = Boolean(nativeTheme && nativeTheme.shouldUseDarkColors);
  return {
    style: getLiquidGlassStyle(cfg.backdrop),
    cornerRadius: isFullscreen ? 0 : cfg.cornerRadius,
    tint: isDark ? cfg.tintColorDark : cfg.tintColorLight,
    appearance: 'system',
  };
}

function applyInProcessGlass(win, reason = 'attach') {
  if (!win || win.isDestroyed() || !useInProcessGlass() || !windowForceModeMap.get(win)) {
    return false;
  }
  const addon = loadNativeGlassAddon();
  if (!addon) return false;
  try {
    const handle = win.getNativeWindowHandle();
    const params = getInProcessGlassParams(win);
    const wasAttached = windowInProcessAttachedSet.has(win);
    const res = wasAttached ? addon.updateGlass(handle, params) : addon.attachGlass(handle, params);
    windowInProcessAttachedSet.add(win);
    const stateKey = JSON.stringify(params);
    if (!wasAttached || windowInProcessLastStateMap.get(win) !== stateKey) {
      windowInProcessLastStateMap.set(win, stateKey);
      log(
        `in-process native glass ${wasAttached ? 'updated' : 'attached'} (${reason}): ` +
          `winId=${win.id} windowNumber=${res?.windowNumber ?? 0} style=${params.style} ` +
          `cornerRadius=${params.cornerRadius} appearance=${params.appearance} tint=${JSON.stringify(params.tint)}`
      );
    }
    return true;
  } catch (err) {
    log(`applyInProcessGlass error (${reason}, winId=${win.id}): ${err && err.message ? err.message : String(err)}`);
    return false;
  }
}

function detachInProcessGlass(win, reason = 'detach') {
  if (!win || win.isDestroyed() || !windowInProcessAttachedSet.has(win)) {
    return false;
  }
  const addon = nativeGlassAddon;
  if (!addon) {
    windowInProcessAttachedSet.delete(win);
    windowInProcessLastStateMap.delete(win);
    return false;
  }
  try {
    const res = addon.detachGlass(win.getNativeWindowHandle());
    windowInProcessAttachedSet.delete(win);
    windowInProcessLastStateMap.delete(win);
    log(`in-process native glass detached (${reason}): winId=${win.id} removed=${Boolean(res?.removed)}`);
    return true;
  } catch (err) {
    log(`detachInProcessGlass error (${reason}, winId=${win.id}): ${err && err.message ? err.message : String(err)}`);
    return false;
  }
}

function ensureBackdropHelper() {
  if (isAppQuitting || !isLiquidGlassActive() || useInProcessGlass()) return null;
  if (backdropProc && !backdropProc.killed && backdropProc.exitCode === null && backdropProc.signalCode === null) {
    return backdropProc;
  }
  if (!fs.existsSync(BACKDROP_BIN)) {
    log(`orca-glass-backdrop binary missing at ${BACKDROP_BIN}`);
    return null;
  }

  try {
    backdropStartTime = Date.now();
    const proc = childProcess.spawn(
      BACKDROP_BIN,
      ['--parent-pid', String(process.pid), '--target-pid', String(process.pid)],
      {
        stdio: ['pipe', 'ignore', 'pipe'],
      }
    );
    backdropProc = proc;
    log(`spawned orca-glass-backdrop (pid=${proc.pid}, targetPid=${process.pid})`);

    if (proc.stderr) {
      proc.stderr.setEncoding('utf8');
      proc.stderr.on('data', (chunk) => {
        const text = String(chunk || '').trim();
        if (text) log(`[backdrop stderr] ${text}`);
      });
    }

    if (proc.stdin) {
      proc.stdin.on('error', (err) => {
        if (!isAppQuitting) {
          log(`backdrop stdin error: ${err && err.message ? err.message : String(err)}`);
        }
      });
    }

    proc.once('exit', (code, signal) => {
      if (backdropProc === proc) {
        backdropProc = null;
      }
      if (isAppQuitting || !isLiquidGlassActive()) {
        log(`orca-glass-backdrop exited cleanly (code=${code}, signal=${signal})`);
        return;
      }
      const uptimeMs = Date.now() - backdropStartTime;
      backdropConsecutiveFailures = uptimeMs > 10000 ? 1 : backdropConsecutiveFailures + 1;
      log(`orca-glass-backdrop exited unexpectedly (code=${code}, signal=${signal}, uptime=${uptimeMs}ms, failures=${backdropConsecutiveFailures})`);
      if (backdropConsecutiveFailures <= 5 && !backdropRestartTimer) {
        backdropRestartTimer = setTimeout(() => {
          backdropRestartTimer = null;
          if (!isAppQuitting && isLiquidGlassActive()) {
            ensureBackdropHelper();
            for (const win of managedWindows) {
              if (windowForceModeMap.get(win)) {
                syncWindowToBackdrop(win, 'helper-restart');
              }
            }
          }
        }, 500);
        if (typeof backdropRestartTimer.unref === 'function') backdropRestartTimer.unref();
      }
    });

    return proc;
  } catch (err) {
    log(`failed spawning orca-glass-backdrop: ${err && err.message ? err.message : String(err)}`);
    backdropProc = null;
    return null;
  }
}

function sendToBackdrop(payload) {
  const proc = ensureBackdropHelper();
  if (!proc || !proc.stdin || proc.stdin.destroyed || !proc.stdin.writable) {
    return false;
  }
  try {
    proc.stdin.write(`${JSON.stringify(payload)}\n`);
    return true;
  } catch (err) {
    log(`sendToBackdrop error: ${err && err.message ? err.message : String(err)}`);
    return false;
  }
}

function stopBackdropHelper(reason) {
  if (backdropRestartTimer) {
    clearTimeout(backdropRestartTimer);
    backdropRestartTimer = null;
  }
  const proc = backdropProc;
  backdropProc = null;
  if (!proc) return;
  try {
    if (proc.stdin && !proc.stdin.destroyed && proc.stdin.writable) {
      proc.stdin.write('{"cmd":"quit"}\n');
      proc.stdin.end();
    }
  } catch {}
  try {
    if (proc.exitCode === null && proc.signalCode === null) {
      proc.kill('SIGTERM');
    }
  } catch {}
  log(`stopped orca-glass-backdrop (${reason})`);
}

function getCgWindowId(win) {
  if (!win || win.isDestroyed()) return 0;
  const cached = windowCgIdMap.get(win);
  if (cached && cached > 0) return cached;
  if (typeof win.getMediaSourceId !== 'function') return 0;
  try {
    const raw = String(win.getMediaSourceId() || '');
    const m = /^window:(\d+):/.exec(raw);
    const id = m ? Number(m[1]) || 0 : 0;
    if (id > 0) {
      windowCgIdMap.set(win, id);
    }
    return id;
  } catch {
    return 0;
  }
}

function clearCgRetryTimer(win) {
  const timer = windowCgRetryTimers.get(win);
  if (timer) {
    clearTimeout(timer);
    windowCgRetryTimers.delete(win);
  }
}

function scheduleCgRetry(win) {
  if (!win || win.isDestroyed() || windowCgRetryTimers.has(win)) return;
  let attempts = 0;
  const tick = () => {
    windowCgRetryTimers.delete(win);
    if (win.isDestroyed() || !isLiquidGlassActive() || !windowForceModeMap.get(win)) return;
    const cgId = getCgWindowId(win);
    if (cgId > 0) {
      syncWindowToBackdrop(win, 'cgWindowId-retry');
      return;
    }
    attempts += 1;
    if (attempts < 10) {
      const nextTimer = setTimeout(tick, 100);
      if (typeof nextTimer.unref === 'function') nextTimer.unref();
      windowCgRetryTimers.set(win, nextTimer);
    }
  };
  const timer = setTimeout(tick, 60);
  if (typeof timer.unref === 'function') timer.unref();
  windowCgRetryTimers.set(win, timer);
}

function clearRestoreSettleTimers(win) {
  const timers = windowRestoreSettleTimers.get(win);
  if (!timers) return;
  for (const timer of timers) {
    clearTimeout(timer);
  }
  windowRestoreSettleTimers.delete(win);
}

function scheduleRestoreSettle(win, reason, { clearStaleHiddenOnSettle = false } = {}) {
  if (!win || win.isDestroyed()) return;
  clearRestoreSettleTimers(win);
  const timers = [120, 380].map((delayMs) => {
    const timer = setTimeout(() => {
      const activeTimers = windowRestoreSettleTimers.get(win);
      if (activeTimers) {
        const idx = activeTimers.indexOf(timer);
        if (idx !== -1) activeTimers.splice(idx, 1);
        if (activeTimers.length === 0) windowRestoreSettleTimers.delete(win);
      }
      if (!win || win.isDestroyed() || isAppHidden) return;
      if (!win.isVisible() || win.isMinimized()) return;
      if (clearStaleHiddenOnSettle) {
        windowHiddenSet.delete(win);
      }
      if (windowHiddenSet.has(win)) return;
      syncWindowToBackdrop(win, `${reason}-settle`, true);
    }, delayMs);
    if (typeof timer.unref === 'function') timer.unref();
    return timer;
  });
  windowRestoreSettleTimers.set(win, timers);
}

function syncWindowToBackdrop(win, reason = 'sync', explicitVisible) {
  if (!win || win.isDestroyed() || !isLiquidGlassActive() || useInProcessGlass() || !windowForceModeMap.get(win)) return;
  if (explicitVisible === false && reason !== 'app-hide') {
    windowHiddenSet.add(win);
  }
  const cgWindowId = getCgWindowId(win);
  if (cgWindowId <= 0) {
    scheduleCgRetry(win);
  } else {
    clearCgRetryTimer(win);
  }

  let bounds;
  try {
    bounds = win.getBounds();
  } catch {
    return;
  }
  const isDark = Boolean(nativeTheme && nativeTheme.shouldUseDarkColors);
  const visible =
    explicitVisible === true
      ? true
      : explicitVisible === false
        ? false
        : Boolean(!isAppHidden && !windowHiddenSet.has(win) && win.isVisible() && !win.isMinimized());
  const fullscreen = Boolean(
    (typeof win.isFullScreen === 'function' && win.isFullScreen()) ||
      (typeof win.isSimpleFullScreen === 'function' && win.isSimpleFullScreen())
  );
  const style = getLiquidGlassStyle(currentCfg.backdrop);
  const tint = isDark ? currentCfg.tintColorDark : currentCfg.tintColorLight;

  const sent = sendToBackdrop({
    cmd: 'sync',
    id: String(win.id),
    cgWindowId,
    x: bounds.x,
    y: bounds.y,
    w: bounds.width,
    h: bounds.height,
    visible,
    style,
    cornerRadius: currentCfg.cornerRadius,
    appearance: isDark ? 'dark' : 'light',
    fullscreen,
    tint,
  });

  const prevLoggedVisible = windowLastLoggedVisibleMap.get(win);
  const visibilityChanged = prevLoggedVisible !== visible;
  if (sent && cgWindowId > 0 && (!windowSyncedOnceSet.has(win) || visibilityChanged)) {
    windowSyncedOnceSet.add(win);
    windowLastLoggedVisibleMap.set(win, visible);
    if (visible) windowVisibleSyncedOnceSet.add(win);
    log(
      `Swift backdrop synced (${reason}): winId=${win.id} cgWindowId=${cgWindowId} ` +
        `style=${style} bounds=${bounds.x},${bounds.y},${bounds.width}x${bounds.height} visible=${visible}`
    );
  }
}

function sendOrderToBackdrop(win) {
  if (!win || win.isDestroyed() || !isLiquidGlassActive() || useInProcessGlass() || !windowForceModeMap.get(win)) return;
  if (isAppHidden || windowHiddenSet.has(win) || !win.isVisible() || win.isMinimized()) return;
  const cgWindowId = getCgWindowId(win);
  if (cgWindowId <= 0) return;
  sendToBackdrop({
    cmd: 'order',
    id: String(win.id),
    cgWindowId,
  });
}

function removeWindowFromBackdrop(winId) {
  if (!backdropProc) return;
  sendToBackdrop({
    cmd: 'remove',
    id: String(winId),
  });
}

function shouldGlassWindow(opts, cfg) {
  if (!opts || typeof opts !== 'object') return cfg.forceAllWindows;
  const wp = opts.webPreferences;
  if (wp && wp.offscreen === true) return false;
  if (opts.show === false && !(wp && wp.preload)) return false;
  if (cfg.forceAllWindows) return true;
  return Boolean(opts.titleBarStyle === 'hiddenInset' || (wp && wp.webviewTag === true));
}

function patchBrowserWindowOptions(opts, cfg) {
  if (!cfg.enabled || !cfg.backdrop || !shouldGlassWindow(opts, cfg)) {
    return { opts, managed: false };
  }
  const nextOpts = Object.assign({}, opts);
  const hadTransparent = Boolean(nextOpts.transparent);
  const prevBg = nextOpts.backgroundColor;

  if (isLiquidGlassBackdrop(cfg.backdrop)) {
    const useInProc = Boolean(cfg.inProcessGlass && loadNativeGlassAddon());
    nextOpts.backgroundColor = '#00000000';
    if (useInProc) {
      nextOpts.transparent = true;
      nextOpts.hasShadow = true;
    } else {
      nextOpts.transparent = true;
      nextOpts.hasShadow = false;
    }
    if ('vibrancy' in nextOpts) delete nextOpts.vibrancy;
    if ('visualEffectState' in nextOpts) delete nextOpts.visualEffectState;
  } else {
    nextOpts.backgroundColor = '#00000000';
    if ('transparent' in nextOpts) delete nextOpts.transparent;
    nextOpts.vibrancy = cfg.backdrop;
    nextOpts.visualEffectState = cfg.visualEffectState || 'active';
    nextOpts.hasShadow = true;
  }

  if (nextOpts.webPreferences && typeof nextOpts.webPreferences === 'object') {
    const nextWp = Object.assign({}, nextOpts.webPreferences);
    const prevArgs = Array.isArray(nextWp.additionalArguments) ? nextWp.additionalArguments : [];
    const filtered = prevArgs.filter(
      (arg) => typeof arg !== 'string' || !arg.startsWith('--orca-window-material=')
    );
    filtered.push('--orca-window-material=blur');
    nextWp.additionalArguments = filtered;
    nextOpts.webPreferences = nextWp;
  }

  log(
    `BrowserWindow intercepted: title=${JSON.stringify(nextOpts.title || '')} ` +
      `backdrop=${JSON.stringify(cfg.backdrop)} prevBg=${JSON.stringify(prevBg)} ` +
      `hadTransparent=${hadTransparent} transparent=${Boolean(nextOpts.transparent)} ` +
      `hasShadow=${Boolean(nextOpts.hasShadow)} vibrancy=${JSON.stringify(nextOpts.vibrancy || null)} ` +
      `state=${JSON.stringify(nextOpts.visualEffectState || null)}`
  );
  return { opts: nextOpts, managed: true };
}

const hookedBackdropWindowEvents = new WeakSet();

function updateWindowFullscreenAttr(win, isFull) {
  if (!win || win.isDestroyed() || !win.webContents || win.webContents.isDestroyed()) return;
  const flag = isFull ? '1' : '0';
  win.webContents.executeJavaScript(
    `document.documentElement.dataset.orcaFullscreen = '${flag}';`,
    true
  ).catch(() => {});
}

function attachBackdropWindowListeners(win) {
  if (!win || win.isDestroyed() || hookedBackdropWindowEvents.has(win)) return;
  hookedBackdropWindowEvents.add(win);

  const winId = win.id;
  const syncBoundsChange = (reason) => {
    if (useInProcessGlass()) return;
    if (!isAppHidden && win.isVisible() && !win.isMinimized()) {
      windowHiddenSet.delete(win);
    }
    syncWindowToBackdrop(win, reason);
  };
  win.on('ready-to-show', () => {
    if (useInProcessGlass()) {
      if (windowInProcessAttachedSet.has(win)) {
        applyInProcessGlass(win, 'ready-to-show');
      }
    } else {
      syncWindowToBackdrop(win, 'ready-to-show');
    }
  });
  win.on('show', () => {
    windowHiddenSet.delete(win);
    isAppHidden = false;
    if (useInProcessGlass()) return;
    syncWindowToBackdrop(win, 'show', true);
    scheduleRestoreSettle(win, 'show');
  });
  win.on('hide', () => {
    clearRestoreSettleTimers(win);
    windowHiddenSet.add(win);
    if (useInProcessGlass()) return;
    syncWindowToBackdrop(win, 'hide', false);
  });
  win.on('minimize', () => {
    clearRestoreSettleTimers(win);
    windowHiddenSet.add(win);
    if (useInProcessGlass()) return;
    syncWindowToBackdrop(win, 'minimize', false);
  });
  win.on('restore', () => {
    windowHiddenSet.delete(win);
    isAppHidden = false;
    if (useInProcessGlass()) return;
    syncWindowToBackdrop(win, 'restore', true);
    scheduleRestoreSettle(win, 'restore');
  });
  win.on('move', () => syncBoundsChange('move'));
  win.on('resize', () => syncBoundsChange('resize'));
  win.on('moved', () => syncBoundsChange('moved'));
  win.on('resized', () => syncBoundsChange('resized'));
  win.on('focus', () => {
    windowHiddenSet.delete(win);
    isAppHidden = false;
    if (useInProcessGlass()) return;
    syncWindowToBackdrop(win, 'focus', !win.isMinimized() ? true : undefined);
    scheduleRestoreSettle(win, 'focus');
  });
  win.on('blur', () => {
    if (useInProcessGlass()) return;
    if (!isAppHidden && !windowHiddenSet.has(win) && win.isVisible() && !win.isMinimized()) {
      sendOrderToBackdrop(win);
    }
  });
  win.on('enter-full-screen', () => {
    if (useInProcessGlass()) {
      applyInProcessGlass(win, 'enter-full-screen');
    } else {
      syncWindowToBackdrop(win, 'enter-full-screen');
    }
    updateWindowFullscreenAttr(win, true);
  });
  win.on('leave-full-screen', () => {
    if (useInProcessGlass()) {
      applyInProcessGlass(win, 'leave-full-screen');
    } else {
      syncWindowToBackdrop(win, 'leave-full-screen');
    }
    updateWindowFullscreenAttr(win, false);
  });
  win.once('closed', () => {
    clearRestoreSettleTimers(win);
    windowHiddenSet.delete(win);
    windowLastLoggedVisibleMap.delete(win);
    windowInProcessAttachedSet.delete(win);
    windowInProcessLastStateMap.delete(win);
    clearCgRetryTimer(win);
    removeWindowFromBackdrop(winId);
  });
}

function wrapWindow(win, isTargetWindow = true) {
  if (!win || win.isDestroyed() || rawSetVibrancyMap.has(win)) return;
  const rawSetVibrancy = typeof win.setVibrancy === 'function' ? win.setVibrancy.bind(win) : () => {};
  const rawSetBgColor = typeof win.setBackgroundColor === 'function' ? win.setBackgroundColor.bind(win) : () => {};
  rawSetVibrancyMap.set(win, rawSetVibrancy);
  rawSetBgColorMap.set(win, rawSetBgColor);
  windowForceModeMap.set(win, isTargetWindow);
  managedWindows.add(win);

  win.setVibrancy = (type) => {
    if (currentCfg.enabled && currentCfg.backdrop && windowForceModeMap.get(win)) {
      if (isLiquidGlassBackdrop(currentCfg.backdrop)) {
        if (type !== null) {
          log(`blocked Orca win.setVibrancy(${JSON.stringify(type)}) in liquid-glass mode on window id=${win.id}`);
        }
        return rawSetVibrancy(null);
      }
      if (type === null) {
        log(`blocked Orca win.setVibrancy(null) on window id=${win.id}`);
        return;
      }
    }
    return rawSetVibrancy(type);
  };

  if (typeof win.setBackgroundColor === 'function') {
    win.setBackgroundColor = (color) => {
      if (currentCfg.enabled && currentCfg.backdrop && windowForceModeMap.get(win)) {
        if (typeof color === 'string' && color.toLowerCase() !== '#00000000') {
          log(`blocked Orca win.setBackgroundColor(${JSON.stringify(color)}) on window id=${win.id}`);
          return rawSetBgColor('#00000000');
        }
      }
      return rawSetBgColor(color);
    };
  }

  if (isTargetWindow && currentCfg.enabled && currentCfg.backdrop) {
    try {
      rawSetBgColor('#00000000');
    } catch {}
  }

  attachBackdropWindowListeners(win);

  if (isTargetWindow && isLiquidGlassActive()) {
    if (useInProcessGlass()) {
      stopBackdropHelper('in-process-active');
    } else {
      ensureBackdropHelper();
      syncWindowToBackdrop(win, 'init');
    }
  }

  win.once('closed', () => {
    managedWindows.delete(win);
  });
}

function applyWindowBackdrop(win, { applyVibrancy = true, reason = 'apply' } = {}) {
  if (!win || win.isDestroyed()) return;
  const rawSetVibrancy = rawSetVibrancyMap.get(win);
  const rawSetBgColor = rawSetBgColorMap.get(win);
  if (!rawSetVibrancy) return;
  const isTarget = Boolean(windowForceModeMap.get(win));

  try {
    if (!currentCfg.enabled || !currentCfg.backdrop || !isTarget) {
      detachInProcessGlass(win, reason);
      rawSetVibrancy(null);
      removeWindowFromBackdrop(win.id);
      if (typeof win.setHasShadow === 'function') {
        win.setHasShadow(true);
      }
      return;
    }

    if (rawSetBgColor) {
      rawSetBgColor('#00000000');
    }

    if (isLiquidGlassBackdrop(currentCfg.backdrop)) {
      rawSetVibrancy(null);
      if (useInProcessGlass()) {
        removeWindowFromBackdrop(win.id);
        if (typeof win.setHasShadow === 'function') {
          win.setHasShadow(true);
        }
        const canAttachNow =
          reason !== 'apply' ||
          windowInProcessAttachedSet.has(win) ||
          (win.webContents && !win.webContents.isLoadingMainFrame() && win.webContents.getURL());
        if (canAttachNow) {
          applyInProcessGlass(win, reason);
        }
      } else {
        detachInProcessGlass(win, reason);
        if (typeof win.setHasShadow === 'function') {
          win.setHasShadow(false);
        }
        ensureBackdropHelper();
        syncWindowToBackdrop(win, reason);
      }
    } else {
      detachInProcessGlass(win, reason);
      removeWindowFromBackdrop(win.id);
      if (typeof win.setHasShadow === 'function') {
        win.setHasShadow(true);
      }
      if (applyVibrancy) {
        rawSetVibrancy(currentCfg.backdrop);
        log(`applied vibrancy=${JSON.stringify(currentCfg.backdrop)} on window id=${win.id}`);
      }
    }
  } catch (err) {
    log(`applyWindowBackdrop error (id=${win.id}): ${err && err.message ? err.message : String(err)}`);
  }
}

function enqueueWebContentsTask(queueMap, wcId, fn) {
  const prev = queueMap.get(wcId) || Promise.resolve();
  const next = prev.then(fn, fn).finally(() => {
    if (queueMap.get(wcId) === next) {
      queueMap.delete(wcId);
    }
  });
  queueMap.set(wcId, next);
  return next;
}

function applyMainCss(wc) {
  if (!wc || wc.isDestroyed()) return Promise.resolve();
  return enqueueWebContentsTask(mainCssQueues, wc.id, async () => {
    if (!wc || wc.isDestroyed()) return;
    const prevKey = mainCssKeys.get(wc.id);
    if (prevKey) {
      mainCssKeys.delete(wc.id);
      try {
        await wc.removeInsertedCSS(prevKey);
      } catch {}
    }
    if (wc.isDestroyed()) return;

    if (currentCfg.enabled) {
      try {
        const key = await wc.insertCSS(currentMainCss, { cssOrigin: 'author' });
        mainCssKeys.set(wc.id, key);
        const presetJson = JSON.stringify(currentCfg.preset);
        const backdropJson = JSON.stringify(currentCfg.backdrop || 'off');
        const editorAttr = currentCfg.transparentEditor ? '1' : '0';
        await wc.executeJavaScript(
          `(() => {
            const el = document.documentElement;
            el.dataset.orcaGlass = ${presetJson};
            el.dataset.orcaBackdrop = ${backdropJson};
            el.dataset.orcaGlassEnabled = '1';
            el.dataset.orcaEditorTransparent = '${editorAttr}';
            el.dataset.windowMaterial = 'blur';
          })();`,
          true
        );
        log(`injected CSS + dataset into main webContents id=${wc.id} url=${wc.getURL()}`);
      } catch (err) {
        log(`applyMainCss error (id=${wc.id}): ${err && err.message ? err.message : String(err)}`);
      }
    } else {
      try {
        await wc.executeJavaScript(
          `(() => {
            const el = document.documentElement;
            el.dataset.orcaGlassEnabled = '0';
            delete el.dataset.orcaGlass;
            delete el.dataset.orcaBackdrop;
            delete el.dataset.orcaEditorTransparent;
          })();`,
          true
        );
        log(`disabled glass CSS on main webContents id=${wc.id}`);
      } catch {}
    }
  });
}

function isDeclarativeHostUrl(url) {
  return typeof url === 'string' && url.includes('/__orca/declarative-host.html');
}

function applyGuestCss(wc) {
  if (!wc || wc.isDestroyed()) return Promise.resolve();
  const url = wc.getURL() || '';
  if (!url.startsWith('orca-plugin-frame://') || isDeclarativeHostUrl(url)) return Promise.resolve();
  return enqueueWebContentsTask(webviewCssQueues, wc.id, async () => {
    if (!wc || wc.isDestroyed()) return;
    const currentUrl = wc.getURL() || '';
    if (!currentUrl.startsWith('orca-plugin-frame://') || isDeclarativeHostUrl(currentUrl)) return;

    const prevKey = webviewCssKeys.get(wc.id);
    if (prevKey) {
      webviewCssKeys.delete(wc.id);
      try {
        await wc.removeInsertedCSS(prevKey);
      } catch {}
    }
    if (wc.isDestroyed()) return;

    if (currentCfg.enabled && currentCfg.transparentPluginWebviews) {
      try {
        if (typeof wc.setBackgroundColor === 'function') {
          wc.setBackgroundColor('#00000000');
        }
      } catch {}
      try {
        const key = await wc.insertCSS(currentWebviewCss, { cssOrigin: 'author' });
        webviewCssKeys.set(wc.id, key);
        const isDark = nativeTheme.shouldUseDarkColors ? '1' : '0';
        await wc.executeJavaScript(
          `(() => {
            document.documentElement.dataset.orcaGlassDark = '${isDark}';
          })();`,
          true
        );
        log(`injected webview.css into plugin webview id=${wc.id} url=${currentUrl}`);
      } catch (err) {
        log(`applyGuestCss error (id=${wc.id}): ${err && err.message ? err.message : String(err)}`);
      }
    }
  });
}

function createWebviewAttachHandler() {
  return (_event, webPreferences, params) => {
    const src = typeof params?.src === 'string' ? params.src : '';
    if (isDeclarativeHostUrl(src)) return;
    const part = typeof webPreferences?.partition === 'string' ? webPreferences.partition : '';
    const isPluginFrame = src.startsWith('orca-plugin-frame://') || part.startsWith('persist:orca-plugin-');
    if (!isPluginFrame) return;
    if (currentCfg.enabled && currentCfg.transparentPluginWebviews) {
      try {
        webPreferences.transparent = true;
        if (typeof params.webpreferences === 'string' && params.webpreferences.trim().length > 0) {
          let wpStr = params.webpreferences.replace(/\btransparent\s*=\s*(?:false|no|0)\b/gi, 'transparent=yes');
          if (!/\btransparent\s*=/i.test(wpStr)) {
            wpStr = `${wpStr},transparent=yes`;
          }
          params.webpreferences = wpStr;
        } else {
          params.webpreferences = 'transparent=yes';
        }
        log(`will-attach-webview: set transparent=true for plugin frame src=${src || '(none)'} partition=${part} webpreferences=${params.webpreferences}`);
      } catch (err) {
        log(`will-attach-webview error: ${err && err.message ? err.message : String(err)}`);
      }
    }
  };
}

function ensureWebviewHookLast(wc) {
  if (!wc || wc.isDestroyed()) return;
  let handler = webviewAttachHandlers.get(wc);
  if (!handler) {
    handler = createWebviewAttachHandler();
    webviewAttachHandlers.set(wc, handler);
  }
  const listeners = wc.listeners('will-attach-webview');
  if (listeners.length > 0 && listeners[listeners.length - 1] === handler) {
    return;
  }
  wc.removeListener('will-attach-webview', handler);
  wc.on('will-attach-webview', handler);
  log(`will-attach-webview listener ordered last (id=${wc.id}, count=${wc.listenerCount('will-attach-webview')})`);
}

function hookMainWebContents(wc) {
  if (!wc || wc.isDestroyed() || hookedMainWebContents.has(wc)) return;
  hookedMainWebContents.add(wc);
  mainWebContents.add(wc);

  const attachInProcessGlassAfterLoad = () => {
    if (!useInProcessGlass()) return;
    const win = OrigBrowserWindow.fromWebContents(wc);
    if (!win || win.isDestroyed() || !windowForceModeMap.get(win)) return;
    applyInProcessGlass(win, 'did-finish-load');
    if (typeof win.setWindowButtonVisibility === 'function') {
      try {
        win.setWindowButtonVisibility(true);
      } catch {}
    }
  };

  // Defer attachment via setImmediate + dom-ready/did-finish-load so Orca's listener runs first
  setImmediate(() => ensureWebviewHookLast(wc));

  wc.on('dom-ready', () => {
    ensureWebviewHookLast(wc);
    applyMainCss(wc);
  });
  wc.once('did-finish-load', attachInProcessGlassAfterLoad);
  wc.on('did-finish-load', () => {
    ensureWebviewHookLast(wc);
    applyMainCss(wc);
  });
  wc.once('destroyed', () => {
    mainWebContents.delete(wc);
    mainCssKeys.delete(wc.id);
  });

  if (!wc.isLoadingMainFrame() && wc.getURL()) {
    ensureWebviewHookLast(wc);
    applyMainCss(wc);
    attachInProcessGlassAfterLoad();
  }
}

let constructingManaged = null;

const PatchedBrowserWindow = new Proxy(OrigBrowserWindow, {
  construct(target, args, newTarget) {
    const opts = args && args[0];
    const { opts: nextOpts, managed } = patchBrowserWindowOptions(opts, currentCfg);
    const ctorTarget = newTarget === PatchedBrowserWindow ? target : newTarget;
    constructingManaged = managed;
    let win;
    try {
      win = Reflect.construct(target, [nextOpts, ...(args ? args.slice(1) : [])], ctorTarget);
    } finally {
      constructingManaged = null;
    }
    wrapWindow(win, managed);
    if (managed) {
      hookMainWebContents(win.webContents);
    }
    return win;
  },
});

function createModuleProxy(loaded, overrides) {
  return new Proxy(
    {},
    {
      get(_t, prop) {
        if (Object.prototype.hasOwnProperty.call(overrides, prop)) {
          return overrides[prop];
        }
        return loaded[prop];
      },
      has(_t, prop) {
        return Object.prototype.hasOwnProperty.call(overrides, prop) || prop in loaded;
      },
      ownKeys() {
        return Reflect.ownKeys(loaded);
      },
      getOwnPropertyDescriptor(_t, prop) {
        if (Object.prototype.hasOwnProperty.call(overrides, prop)) {
          return {
            enumerable: true,
            configurable: true,
            writable: true,
            value: overrides[prop],
          };
        }
        const desc = Object.getOwnPropertyDescriptor(loaded, prop);
        if (!desc) return undefined;
        return {
          enumerable: desc.enumerable,
          configurable: true,
          get: () => loaded[prop],
        };
      },
    }
  );
}

let resignedAutoUpdater = null;
try {
  const resignedUpdaterMod = require(path.join(BASE_DIR, 'resigned-updater.cjs'));
  if (
    resignedUpdaterMod &&
    typeof resignedUpdaterMod.isRunningResignedApp === 'function' &&
    typeof resignedUpdaterMod.createResignedAutoUpdater === 'function' &&
    resignedUpdaterMod.isRunningResignedApp(process.execPath, BASE_DIR)
  ) {
    resignedAutoUpdater = resignedUpdaterMod.createResignedAutoUpdater({
      app,
      baseDir: BASE_DIR,
      log,
    });
    log(`in-app autoUpdater bridge active for Orca-Resigned.app (execPath=${process.execPath})`);
  }
} catch (err) {
  resignedAutoUpdater = null;
  log(`resigned-updater init error: ${err && err.message ? err.message : String(err)}`);
}

// Hook Module._load before Orca's main entry executes require('electron')
let electronProxy = null;
let workerThreadsProxy = null;
let childProcessProxy = null;
const electronOverrides = { BrowserWindow: PatchedBrowserWindow };
if (resignedAutoUpdater) {
  electronOverrides.autoUpdater = resignedAutoUpdater;
}
const origModuleLoad = Module._load;
Module._load = function orcaGlassModuleLoad(request, _parent, _isMain) {
  const loaded = origModuleLoad.apply(this, arguments);
  if (request === 'electron' && loaded && loaded.BrowserWindow === OrigBrowserWindow) {
    if (!electronProxy) {
      electronProxy = createModuleProxy(loaded, electronOverrides);
    }
    return electronProxy;
  }
  if ((request === 'worker_threads' || request === 'node:worker_threads') && PatchedWorker && loaded) {
    if (!workerThreadsProxy) {
      workerThreadsProxy = createModuleProxy(loaded, { Worker: PatchedWorker });
    }
    return workerThreadsProxy;
  }
  if ((request === 'child_process' || request === 'node:child_process') && patchedFork && loaded) {
    if (!childProcessProxy) {
      childProcessProxy = createModuleProxy(loaded, { fork: patchedFork });
    }
    return childProcessProxy;
  }
  return loaded;
};
log('hooked Module._load for electron.BrowserWindow, worker_threads.Worker, and child_process.fork');

// Fallback / live support for already-created windows and future windows
for (const win of OrigBrowserWindow.getAllWindows()) {
  const wc = win.webContents;
  const isTarget = Boolean(currentCfg.forceAllWindows || wc?.getURL()?.includes('index.html'));
  wrapWindow(win, isTarget);
  if (isTarget) {
    applyWindowBackdrop(win, { applyVibrancy: true });
    hookMainWebContents(wc);
  }
}

app.on('browser-window-created', (_ev, win) => {
  if (!win || win.isDestroyed()) return;
  if (!rawSetVibrancyMap.has(win)) {
    const wc = win.webContents;
    const isTarget = constructingManaged !== null
      ? constructingManaged
      : Boolean(currentCfg.forceAllWindows && !wc?.isOffscreen?.());
    wrapWindow(win, isTarget);
    if (isTarget) {
      if (constructingManaged === null) {
        applyWindowBackdrop(win, { applyVibrancy: true });
      }
      hookMainWebContents(wc);
    }
  }
});

app.on('browser-window-focus', (_ev, win) => {
  if (isLiquidGlassActive() && !useInProcessGlass() && managedWindows.has(win) && windowForceModeMap.get(win)) {
    sendOrderToBackdrop(win);
  }
});

app.on('hide', () => {
  isAppHidden = true;
  for (const win of managedWindows) {
    clearRestoreSettleTimers(win);
    if (isLiquidGlassActive() && !useInProcessGlass() && windowForceModeMap.get(win)) {
      syncWindowToBackdrop(win, 'app-hide', false);
    }
  }
});

app.on('show', () => {
  isAppHidden = false;
  if (!isLiquidGlassActive() || useInProcessGlass()) return;
  for (const win of managedWindows) {
    if (!windowForceModeMap.get(win) || win.isDestroyed()) continue;
    windowHiddenSet.delete(win);
    if (!win.isMinimized() && win.isVisible()) {
      syncWindowToBackdrop(win, 'app-show', true);
    }
    scheduleRestoreSettle(win, 'app-show', { clearStaleHiddenOnSettle: true });
  }
});

app.on('activate', () => {
  isAppHidden = false;
  if (!isLiquidGlassActive() || useInProcessGlass()) return;
  for (const win of managedWindows) {
    if (!windowForceModeMap.get(win) || win.isDestroyed()) continue;
    if (!win.isMinimized() && win.isVisible()) {
      windowHiddenSet.delete(win);
      syncWindowToBackdrop(win, 'app-activate', true);
    }
    scheduleRestoreSettle(win, 'app-activate', { clearStaleHiddenOnSettle: true });
  }
});

app.whenReady().then(() => {
  try {
    if (electron.screen && typeof electron.screen.on === 'function') {
      electron.screen.on('display-metrics-changed', () => {
        if (!isLiquidGlassActive() || useInProcessGlass()) return;
        for (const win of managedWindows) {
          if (windowForceModeMap.get(win)) {
            syncWindowToBackdrop(win, 'display-metrics-changed');
          }
        }
      });
    }
  } catch (err) {
    log(`screen.on setup error: ${err && err.message ? err.message : String(err)}`);
  }
});

const shutdownBackdrop = (reason) => {
  isAppQuitting = true;
  stopBackdropHelper(reason);
};

app.on('before-quit', () => shutdownBackdrop('before-quit'));
app.on('will-quit', () => shutdownBackdrop('will-quit'));
process.on('exit', () => shutdownBackdrop('process-exit'));

app.on('web-contents-created', (_ev, wc) => {
  if (!wc || wc.isDestroyed() || hookedGuestWebContents.has(wc)) return;
  if (wc.getType() !== 'webview') return;
  hookedGuestWebContents.add(wc);

  const ensureTransparentBg = (candidateUrl) => {
    if (wc.isDestroyed()) return;
    if (!(currentCfg.enabled && currentCfg.transparentPluginWebviews)) return;
    const url = typeof candidateUrl === 'string' ? candidateUrl : (wc.getURL() || '');
    if (url.startsWith('orca-plugin-frame://') && !isDeclarativeHostUrl(url)) {
      try {
        if (typeof wc.setBackgroundColor === 'function') {
          wc.setBackgroundColor('#00000000');
        }
      } catch {}
    }
  };

  ensureTransparentBg();

  const maybeInject = () => {
    if (wc.isDestroyed()) return;
    const url = wc.getURL() || '';
    if (url.startsWith('orca-plugin-frame://') && !isDeclarativeHostUrl(url)) {
      ensureTransparentBg(url);
      pluginWebviews.add(wc);
      applyGuestCss(wc);
    }
  };

  wc.on('did-start-navigation', (_e, url) => ensureTransparentBg(url));
  wc.on('dom-ready', maybeInject);
  wc.on('did-finish-load', maybeInject);
  wc.on('did-navigate', maybeInject);
  wc.once('destroyed', () => {
    pluginWebviews.delete(wc);
    webviewCssKeys.delete(wc.id);
  });
});

// Live hot-reload via fs.watch (debounced 150ms) and nativeTheme changes
let reloadTimer = null;
function reloadAll(reason) {
  currentCfg = loadConfig();
  currentMainCss = buildMainCss(currentCfg);
  currentWebviewCss = buildWebviewCss(currentCfg);
  log(
    `hot-reload (${reason}): enabled=${currentCfg.enabled} inProcess=${currentCfg.inProcessGlass} backdrop=${JSON.stringify(currentCfg.backdrop)} ` +
      `preset=${currentCfg.preset} cornerRadius=${currentCfg.cornerRadius}`
  );

  if (!isLiquidGlassActive() || useInProcessGlass()) {
    stopBackdropHelper(`reload:${reason}`);
  } else {
    ensureBackdropHelper();
  }

  const skipNativeThemeGlassUpdate =
    reason === 'nativeTheme' &&
    useInProcessGlass() &&
    currentCfg.tintColorLight === currentCfg.tintColorDark;

  if (!skipNativeThemeGlassUpdate) {
    for (const win of managedWindows) {
      applyWindowBackdrop(win, { applyVibrancy: true, reason });
    }
  }
  for (const wc of mainWebContents) {
    applyMainCss(wc);
  }
  for (const wc of pluginWebviews) {
    applyGuestCss(wc);
  }
}

if (nativeTheme && typeof nativeTheme.on === 'function') {
  nativeTheme.on('updated', () => reloadAll('nativeTheme'));
}

try {
  const watcher = fs.watch(BASE_DIR, (_eventType, filename) => {
    if (!filename) return;
    if (filename !== 'config.json' && filename !== 'style.css' && filename !== 'webview.css') return;
    if (reloadTimer) clearTimeout(reloadTimer);
    reloadTimer = setTimeout(() => {
      reloadTimer = null;
      reloadAll(filename);
    }, 150);
    if (typeof reloadTimer.unref === 'function') reloadTimer.unref();
  });
  if (typeof watcher.unref === 'function') watcher.unref();
  log('fs.watch active on ' + BASE_DIR);
} catch (err) {
  log(`fs.watch setup failed: ${err && err.message ? err.message : String(err)}`);
}

// Close Node V8 inspector cleanly once event loop resumes after injection
let inspectorClosed = false;
function closeInspector(source) {
  if (inspectorClosed) return true;
  inspectorClosed = true;
  try {
    inspector.close();
    log(`inspector.close() succeeded (${source})`);
    return true;
  } catch (err) {
    log(`inspector.close() error (${source}): ${err && err.message ? err.message : String(err)}`);
    return false;
  }
}
globalThis.__ORCA_GLASS_CLOSE_INSPECTOR__ = closeInspector;
setImmediate(() => closeInspector('setImmediate'));
