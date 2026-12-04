#!/usr/bin/env node
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureResignedApp } from './ensure-resigned.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BASE_DIR = __dirname;
const ORCA_BIN = '/Applications/Orca.app/Contents/MacOS/Orca';
const CONFIG_PATH = path.join(BASE_DIR, 'config.json');
const INJECT_PATH = path.join(BASE_DIR, 'inject.cjs');

const VALID_BACKDROPS = new Set([
  'liquid-glass-regular',
  'liquid-glass-clear',
  'hud',
  'fullscreen-ui',
  'popover',
  'menu',
  'sidebar',
  'under-window',
  'under-page',
  'header',
  'titlebar',
  'appearance-based',
  'content',
  'window',
  'sheet',
  'tooltip',
  'selection',
  'off',
  'null',
]);

function printHelp() {
  console.log(`orca-glass — macOS Native Liquid Glass & Vibrancy launcher for Orca

Usage:
  orca-glass [options] [-- <orca-args...>]

Options:
  --backdrop <mode>                 Override backdrop mode:
                                      liquid-glass-regular (default, macOS 27 NSGlassEffectView .regular)
                                      liquid-glass-clear   (macOS 27 NSGlassEffectView .clear)
                                      hud | fullscreen-ui | popover | menu | sidebar |
                                      under-window | under-page | header | titlebar
                                      off | null           (disable backdrop)
  --vibrancy <material>             Alias for --backdrop
  --preset <liquid-glass|frosted>   Override CSS glass preset for this session
  --user-data-dir <dir>             Launch isolated instance with a custom user-data-dir
  --in-process                      Force in-process NSGlassEffectView via Orca-Resigned.app
  --no-resign                       Force launching /Applications/Orca.app with companion fallback
  --rebuild-clone                   Force re-cloning and re-signing Orca-Resigned.app
  --wait                            Keep launcher attached until Orca exits
  -h, --help                        Show this help
`);
}

function parseArgs(argv) {
  const opts = {
    backdrop: undefined,
    preset: undefined,
    userDataDir: undefined,
    inProcess: false,
    noResign: false,
    rebuildClone: false,
    wait: false,
    help: false,
    passthrough: [],
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') {
      opts.passthrough.push(...argv.slice(i + 1));
      break;
    }
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
    } else if (arg === '--wait') {
      opts.wait = true;
    } else if (arg === '--in-process') {
      opts.inProcess = true;
    } else if (arg === '--no-resign') {
      opts.noResign = true;
    } else if (arg === '--rebuild-clone') {
      opts.rebuildClone = true;
    } else if (arg === '--backdrop' && i + 1 < argv.length) {
      opts.backdrop = argv[++i];
    } else if (arg.startsWith('--backdrop=')) {
      opts.backdrop = arg.slice('--backdrop='.length);
    } else if (arg === '--vibrancy' && i + 1 < argv.length) {
      opts.backdrop = argv[++i];
    } else if (arg.startsWith('--vibrancy=')) {
      opts.backdrop = arg.slice('--vibrancy='.length);
    } else if (arg === '--preset' && i + 1 < argv.length) {
      opts.preset = argv[++i];
    } else if (arg.startsWith('--preset=')) {
      opts.preset = arg.slice('--preset='.length);
    } else if (arg === '--user-data-dir' && i + 1 < argv.length) {
      opts.userDataDir = argv[++i];
    } else if (arg.startsWith('--user-data-dir=')) {
      opts.userDataDir = arg.slice('--user-data-dir='.length);
    } else {
      opts.passthrough.push(arg);
    }
  }
  return opts;
}

function normalizeBackdrop(val) {
  if (val === undefined) return undefined;
  if (val === null || val === 'null' || val === 'off' || val === '') return null;
  return String(val).trim();
}

function readLauncherConfig() {
  let cfg = {};
  try {
    cfg = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  } catch {
    cfg = {};
  }
  if (cfg && cfg.backdrop === undefined && cfg.vibrancy !== undefined) {
    cfg.backdrop = cfg.vibrancy;
  }
  return cfg && typeof cfg === 'object' ? cfg : {};
}

function isRealOrcaRunning() {
  try {
    execFileSync('pgrep', ['-x', 'Orca'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

async function waitForInspectorUrl(port, childExitedRef, timeoutMs = 12000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (childExitedRef.exited) {
      throw new Error(`Orca exited early (code=${childExitedRef.code}, signal=${childExitedRef.signal})`);
    }
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`);
      if (res.ok) {
        const list = await res.json();
        if (Array.isArray(list) && list[0]?.webSocketDebuggerUrl) {
          return list[0].webSocketDebuggerUrl;
        }
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 75));
  }
  throw new Error(`Timed out waiting for Orca V8 inspector on 127.0.0.1:${port}`);
}

async function waitForInspectorClosed(port, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      await fetch(`http://127.0.0.1:${port}/json/list`);
      await new Promise((r) => setTimeout(r, 60));
    } catch {
      return true;
    }
  }
  return false;
}

async function injectViaCdp(wsUrl, overrides) {
  const ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', (e) => reject(new Error(`WebSocket error: ${e?.message || 'failed'}`)), { once: true });
  });

  let nextId = 1;
  let pausedResolve = null;
  const pausedPromise = new Promise((resolve) => {
    pausedResolve = resolve;
  });

  ws.addEventListener('message', (ev) => {
    try {
      const msg = JSON.parse(ev.data);
      if (msg.method === 'Debugger.paused' && pausedResolve) {
        const resolve = pausedResolve;
        pausedResolve = null;
        resolve(msg.params);
      }
    } catch {}
  });

  const cdp = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const onMsg = (ev) => {
        let data;
        try {
          data = JSON.parse(ev.data);
        } catch {
          return;
        }
        if (data.id === id) {
          ws.removeEventListener('message', onMsg);
          if (data.error) {
            reject(new Error(`CDP ${method} failed: ${JSON.stringify(data.error)}`));
          } else {
            resolve(data.result);
          }
        }
      };
      ws.addEventListener('message', onMsg);
      ws.send(JSON.stringify({ id, method, params }));
    });

  try {
    await cdp('Runtime.enable');
    await cdp('Debugger.enable');
    await cdp('Runtime.runIfWaitingForDebugger');

    const pausedParams = await Promise.race([
      pausedPromise,
      new Promise((_, reject) => setTimeout(() => reject(new Error('Timed out waiting for Debugger.paused')), 8000)),
    ]);

    const callFrameId = pausedParams?.callFrames?.[0]?.callFrameId;
    if (!callFrameId) {
      throw new Error('No top callFrameId available at --inspect-brk pause');
    }

    const expression = `(() => {
      globalThis.__ORCA_GLASS_OVERRIDES__ = ${JSON.stringify(overrides)};
      globalThis.__ORCA_GLASS_HOST_REQUIRE__ = require;
      require(${JSON.stringify(INJECT_PATH)});
      return Boolean(globalThis.__ORCA_GLASS_INSTALLED__);
    })()`;

    const evalRes = await cdp('Debugger.evaluateOnCallFrame', {
      callFrameId,
      expression,
      returnByValue: true,
    });

    if (evalRes?.exceptionDetails) {
      throw new Error(`Injection threw: ${evalRes.exceptionDetails.exception?.description || evalRes.exceptionDetails.text}`);
    }
    if (!evalRes?.result?.value) {
      throw new Error(`Unexpected injection return: ${JSON.stringify(evalRes)}`);
    }

    await cdp('Debugger.resume');
  } finally {
    try {
      ws.close();
    } catch {}
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    process.exit(0);
  }

  if (opts.preset !== undefined && opts.preset !== 'liquid-glass' && opts.preset !== 'frosted') {
    console.error(`Invalid --preset "${opts.preset}". Expected "liquid-glass" or "frosted".`);
    process.exit(1);
  }

  if (opts.backdrop !== undefined && !VALID_BACKDROPS.has(opts.backdrop)) {
    console.error(
      `Invalid --backdrop "${opts.backdrop}". Expected one of: ${Array.from(VALID_BACKDROPS).join(', ')}.`
    );
    process.exit(1);
  }

  if (!opts.userDataDir && isRealOrcaRunning()) {
    console.error(
      'Orca 已在运行中，请先完全退出 Orca（Cmd+Q）再运行 orca-glass，否则单实例锁会跳过注入。\n' +
        'Orca is already running. Please quit Orca first (Cmd+Q) before launching orca-glass so single-instance lock does not skip injection.'
    );
    process.exit(1);
  }

  const overrides = {};
  if (opts.preset !== undefined) overrides.preset = opts.preset;
  if (opts.backdrop !== undefined) {
    overrides.backdrop = opts.backdrop === 'off' || opts.backdrop === 'null' ? null : opts.backdrop;
  }
  if (opts.inProcess) {
    overrides.inProcessGlass = true;
  } else if (opts.noResign) {
    overrides.inProcessGlass = false;
  }

  const fileCfg = readLauncherConfig();
  const effectiveEnabled = fileCfg.enabled !== false;
  const effectiveInProcessGlass =
    overrides.inProcessGlass !== undefined ? Boolean(overrides.inProcessGlass) : fileCfg.inProcessGlass !== false;
  let effectiveBackdrop;
  if (overrides.backdrop !== undefined) {
    effectiveBackdrop = overrides.backdrop;
  } else {
    const normalizedBackdrop = normalizeBackdrop(fileCfg.backdrop);
    effectiveBackdrop = normalizedBackdrop === undefined ? 'liquid-glass-regular' : normalizedBackdrop;
  }

  const shouldUseResigned =
    effectiveEnabled &&
    effectiveInProcessGlass &&
    (effectiveBackdrop === 'liquid-glass-regular' || effectiveBackdrop === 'liquid-glass-clear') &&
    !opts.noResign;

  let orcaBin = ORCA_BIN;
  if (shouldUseResigned) {
    const { targetApp } = await ensureResignedApp({ force: opts.rebuildClone });
    orcaBin = path.join(targetApp, 'Contents', 'MacOS', 'Orca');
  }

  const port = await getFreePort();
  const spawnArgs = [`--inspect-brk=127.0.0.1:${port}`];
  if (opts.userDataDir) {
    spawnArgs.push(`--user-data-dir=${opts.userDataDir}`);
  }
  spawnArgs.push(...opts.passthrough);

  const child = spawn(orcaBin, spawnArgs, {
    detached: !opts.wait,
    stdio: opts.wait ? 'inherit' : 'ignore',
  });

  const childExited = { exited: false, code: null, signal: null };
  child.once('exit', (code, signal) => {
    childExited.exited = true;
    childExited.code = code;
    childExited.signal = signal;
  });

  try {
    const wsUrl = await waitForInspectorUrl(port, childExited);
    await injectViaCdp(wsUrl, overrides);
    const closed = await waitForInspectorClosed(port);
    if (!closed) {
      console.error(`Warning: inspector port 127.0.0.1:${port} did not close within 3s.`);
    }
    console.log(`orca-glass active (pid=${child.pid}, inspectorClosed=${closed})`);
  } catch (err) {
    console.error(`orca-glass launch failed: ${err && err.message ? err.message : String(err)}`);
    try {
      child.kill('SIGTERM');
    } catch {}
    process.exit(1);
  }

  if (opts.wait) {
    await new Promise((resolve) => {
      if (childExited.exited) return resolve();
      child.once('exit', resolve);
    });
    process.exit(childExited.code ?? 0);
  } else {
    child.unref();
    process.exit(0);
  }
}

main();
