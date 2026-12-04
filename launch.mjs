#!/usr/bin/env node
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BASE_DIR = __dirname;
const INJECT_PATH = path.join(BASE_DIR, 'inject.cjs');
const IS_WIN32 = process.platform === 'win32';
const IS_DARWIN = process.platform === 'darwin';

const VALID_BACKDROPS = new Set([
  // Windows 11 DWM backgroundMaterial values
  'acrylic',
  'mica',
  'tabbed',
  'auto',
  'none',
  // macOS Liquid Glass & NSVisualEffectView values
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
  // Common disable aliases
  'off',
  'null',
]);

function resolveOrcaBin() {
  if (process.env.ORCA_GLASS_ORCA_BIN && fs.existsSync(process.env.ORCA_GLASS_ORCA_BIN)) {
    return process.env.ORCA_GLASS_ORCA_BIN;
  }

  if (IS_WIN32) {
    const localAppData = process.env.LOCALAPPDATA || '';
    const programFiles = process.env.PROGRAMFILES || 'C:\\Program Files';
    const programFilesX86 = process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)';
    const candidates = [
      localAppData && path.join(localAppData, 'Programs', 'orca', 'Orca.exe'),
      localAppData && path.join(localAppData, 'Programs', 'Orca', 'Orca.exe'),
      path.join(programFiles, 'Orca', 'Orca.exe'),
      path.join(programFilesX86, 'Orca', 'Orca.exe'),
    ].filter(Boolean);

    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    }
    throw new Error(
      `Orca.exe not found in default locations (${candidates.join(', ')}). ` +
        'Set ORCA_GLASS_ORCA_BIN to the full path of Orca.exe.'
    );
  }

  if (IS_DARWIN) {
    return '/Applications/Orca.app/Contents/MacOS/Orca';
  }

  throw new Error(`Unsupported platform: ${process.platform}`);
}

function printHelp() {
  if (IS_WIN32) {
    console.log(`orca-glass — Windows 11 Native DWM Acrylic/Mica & Liquid Glass UI launcher for Orca

Usage:
  orca-glass [options] [-- <orca-args...>]

Options:
  --backdrop <mode>                 Override Windows 11 backdrop material:
                                      acrylic (default, live blurred desktop behind window)
                                      mica    (subtle wallpaper-tinted translucent glass)
                                      tabbed  (Mica Alt stronger wallpaper-tinted glass)
                                      auto | none | off | null
  --vibrancy <material>             Alias for --backdrop
  --preset <liquid-glass|frosted>   Override CSS glass preset for this session
  --user-data-dir <dir>             Launch isolated instance with a custom user-data-dir
  --activate-if-running             If Orca is already running, focus/restore it instead of erroring
  --wait                            Keep launcher attached until Orca exits
  -h, --help                        Show this help
`);
    return;
  }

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
  --activate-if-running             If Orca is already running, focus it instead of erroring
  --wait                            Keep launcher attached until Orca exits
  -h, --help                        Show this help
`);
}

function parseArgs(argv) {
  const opts = {
    backdrop: undefined,
    preset: undefined,
    userDataDir: undefined,
    activateIfRunning: false,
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
    } else if (arg === '--activate-if-running') {
      opts.activateIfRunning = true;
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

function isRealOrcaRunning() {
  if (IS_WIN32) {
    try {
      const psScript = [
        "$defaultProfile = Join-Path $env:APPDATA 'Orca'",
        "$procs = Get-CimInstance Win32_Process -Filter \"Name='Orca.exe'\" -ErrorAction SilentlyContinue",
        'foreach ($p in $procs) {',
        '  $cmd = [string]$p.CommandLine',
        '  if ($cmd -match "(?:^|\\s)--type=") { continue }',
        '  if ($cmd -match "--user-data-dir=(?:`"([^`"]+)`"|(\\S+))") {',
        '    $udd = if ($Matches[1]) { $Matches[1] } else { $Matches[2] }',
        '    if ($udd -and ($udd.TrimEnd("\\/") -ine $defaultProfile.TrimEnd("\\/"))) { continue }',
        '  }',
        '  Write-Output $p.ProcessId',
        '  exit 0',
        '}',
        'exit 1',
      ].join('; ');
      const out = execFileSync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', psScript],
        { encoding: 'utf8', windowsHide: true, timeout: 8000 }
      );
      return Boolean(out && out.trim().length > 0);
    } catch (err) {
      if (err && typeof err.status === 'number' && err.status === 1) {
        return false;
      }
      // Fallback to tasklist if CIM/PowerShell is unavailable
      try {
        const out = execFileSync(
          'tasklist.exe',
          ['/FI', 'IMAGENAME eq Orca.exe', '/FO', 'CSV', '/NH'],
          { encoding: 'utf8', windowsHide: true, timeout: 5000 }
        );
        return /"Orca\.exe"/i.test(out);
      } catch {
        return false;
      }
    }
  }

  try {
    execFileSync('pgrep', ['-x', 'Orca'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function focusRunningOrca(orcaBin) {
  if (IS_WIN32) {
    // Invoking Orca.exe again hits Electron's single-instance lock,
    // which signals the live main process to restore/focus its window (even from system tray).
    const child = spawn(orcaBin, [], {
      detached: true,
      stdio: 'ignore',
      windowsHide: false,
    });
    child.unref();
    return;
  }
  if (IS_DARWIN) {
    execFileSync('open', ['-a', '/Applications/Orca.app'], { stdio: 'ignore' });
  }
}

function killSpawnedTree(child) {
  if (!child || !child.pid) return;
  if (IS_WIN32) {
    try {
      execFileSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
        timeout: 5000,
      });
      return;
    } catch {}
  }
  try {
    child.kill('SIGTERM');
  } catch {}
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

async function waitForInspectorUrl(port, childExitedRef, timeoutMs = 15000) {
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

  const orcaBin = resolveOrcaBin();

  if (!opts.userDataDir && isRealOrcaRunning()) {
    if (opts.activateIfRunning) {
      focusRunningOrca(orcaBin);
      console.log('orca-glass: Orca is already running; brought existing window to front.');
      process.exit(0);
    }
    if (IS_WIN32) {
      console.error(
        'Orca 已在运行中，请先从右下角系统托盘彻底退出 Orca 再运行 orca-glass，否则单实例锁会跳过注入。\n' +
          'Orca is already running. Please quit Orca completely (including from the Windows system tray) before launching orca-glass so single-instance lock does not skip injection.'
      );
    } else {
      console.error(
        'Orca 已在运行中，请先完全退出 Orca（Cmd+Q）再运行 orca-glass，否则单实例锁会跳过注入。\n' +
          'Orca is already running. Please quit Orca first (Cmd+Q) before launching orca-glass so single-instance lock does not skip injection.'
      );
    }
    process.exit(1);
  }

  const overrides = {};
  if (opts.preset !== undefined) overrides.preset = opts.preset;
  if (opts.backdrop !== undefined) {
    overrides.backdrop = opts.backdrop === 'off' || opts.backdrop === 'null' ? null : opts.backdrop;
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
    windowsHide: false,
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
    console.log(`orca-glass active (pid=${child.pid}, platform=${process.platform}, inspectorClosed=${closed})`);
  } catch (err) {
    console.error(`orca-glass launch failed: ${err && err.message ? err.message : String(err)}`);
    killSpawnedTree(child);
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
