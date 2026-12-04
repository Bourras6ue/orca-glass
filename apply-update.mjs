#!/usr/bin/env node
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const require = createRequire(import.meta.url);
const { OFFICIAL_ORCA_REQUIREMENT } = require('./resigned-updater.cjs');

const DEFAULT_TARGET_APP = '/Applications/Orca.app';
const DEFAULT_LOG_FILE = path.join(__dirname, 'last-update.log');
const CLEAN_PATH = `/opt/homebrew/opt/node@24/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:${path.join(os.homedir(), '.local', 'bin')}`;

function parseArgs(argv) {
  const opts = {
    waitPid: null,
    stagedApp: null,
    stageRoot: null,
    targetApp: DEFAULT_TARGET_APP,
    relaunch: null,
    logFile: DEFAULT_LOG_FILE,
    skipProcessScan: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--wait-pid' && i + 1 < argv.length) {
      opts.waitPid = Number(argv[++i]);
    } else if (arg.startsWith('--wait-pid=')) {
      opts.waitPid = Number(arg.slice('--wait-pid='.length));
    } else if (arg === '--staged-app' && i + 1 < argv.length) {
      opts.stagedApp = argv[++i];
    } else if (arg.startsWith('--staged-app=')) {
      opts.stagedApp = arg.slice('--staged-app='.length);
    } else if (arg === '--stage-root' && i + 1 < argv.length) {
      opts.stageRoot = argv[++i];
    } else if (arg.startsWith('--stage-root=')) {
      opts.stageRoot = arg.slice('--stage-root='.length);
    } else if (arg === '--target-app' && i + 1 < argv.length) {
      opts.targetApp = argv[++i];
    } else if (arg.startsWith('--target-app=')) {
      opts.targetApp = arg.slice('--target-app='.length);
    } else if (arg === '--relaunch' && i + 1 < argv.length) {
      opts.relaunch = argv[++i];
    } else if (arg.startsWith('--relaunch=')) {
      opts.relaunch = arg.slice('--relaunch='.length);
    } else if (arg === '--log-file' && i + 1 < argv.length) {
      opts.logFile = argv[++i];
    } else if (arg.startsWith('--log-file=')) {
      opts.logFile = arg.slice('--log-file='.length);
    } else if (arg === '--skip-process-scan') {
      opts.skipProcessScan = true;
    }
  }
  return opts;
}

function createLogger(logFile) {
  const resolvedLog = path.resolve(logFile);
  try {
    fs.mkdirSync(path.dirname(resolvedLog), { recursive: true });
  } catch {}
  return (msg) => {
    const line = `[${new Date().toISOString()}] ${msg}\n`;
    try {
      fs.appendFileSync(resolvedLog, line, 'utf8');
    } catch {}
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if (err && err.code === 'ESRCH') {
      return false;
    }
    return true;
  }
}

async function waitForPidExit(pid, timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) {
      return true;
    }
    await sleep(150);
  }
  return !isPidAlive(pid);
}

function findRunningOrcaMainPids() {
  try {
    const out = execFileSync('ps', ['-axo', 'pid=,comm='], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const pids = [];
    for (const rawLine of out.split('\n')) {
      const line = rawLine.trim();
      if (!line) continue;
      const spaceIdx = line.search(/\s/);
      if (spaceIdx === -1) continue;
      const pid = Number(line.slice(0, spaceIdx));
      const comm = line.slice(spaceIdx).trim();
      if (!Number.isInteger(pid) || pid === process.pid) continue;
      if (
        comm === '/Applications/Orca.app/Contents/MacOS/Orca' ||
        comm.endsWith('/Orca-Resigned.app/Contents/MacOS/Orca')
      ) {
        pids.push({ pid, comm });
      }
    }
    return pids;
  } catch {
    return [];
  }
}

async function waitForOrcaProcessesExit(timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const running = findRunningOrcaMainPids();
    if (running.length === 0) {
      return [];
    }
    await sleep(150);
  }
  return findRunningOrcaMainPids();
}

function isPgrepOrcaRunning() {
  try {
    execFileSync('pgrep', ['-x', 'Orca'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

async function waitForPgrepOrcaClear(timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPgrepOrcaRunning()) {
      return true;
    }
    await sleep(150);
  }
  return !isPgrepOrcaRunning();
}

function runRelaunchAndCapture(executable, env, log, timeoutMs = 60000) {
  return new Promise((resolve) => {
    let settled = false;
    let stdout = '';
    let stderr = '';
    let child;
    try {
      child = spawn(executable, [], {
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env,
      });
    } catch (err) {
      resolve({ ok: false, error: err?.message || String(err) });
      return;
    }

    log(`Spawned relaunch launcher ${executable} (pid=${child.pid})`);
    if (child.stdout) {
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        if (stdout.length < 32768) stdout += chunk;
      });
    }
    if (child.stderr) {
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk) => {
        if (stderr.length < 32768) stderr += chunk;
      });
    }

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      log(
        `Relaunch launcher ${executable} (pid=${child.pid}) still running after ${timeoutMs}ms; ` +
          `detaching without waiting further`
      );
      if (stdout.trim()) log(`[relaunch stdout] ${stdout.trim()}`);
      if (stderr.trim()) log(`[relaunch stderr] ${stderr.trim()}`);
      try {
        child.stdout?.destroy();
        child.stderr?.destroy();
      } catch {}
      child.unref();
      resolve({ ok: true, timedOut: true, pid: child.pid });
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();

    child.once('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ok: false, error: err?.message || String(err), stdout, stderr });
    });

    child.once('close', (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ok: code === 0, code, signal, stdout, stderr, pid: child.pid });
    });
  });
}

function verifyStagedOfficialSignature(appPath) {
  if (!appPath || !fs.existsSync(appPath)) {
    throw new Error(`Staged app missing: ${appPath}`);
  }
  execFileSync('codesign', ['--verify', '--deep', '--strict', appPath], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  execFileSync('codesign', ['--verify', `-R=${OFFICIAL_ORCA_REQUIREMENT}`, appPath], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function moveBundle(srcPath, destPath) {
  try {
    fs.renameSync(srcPath, destPath);
    return;
  } catch (err) {
    if (!err || err.code !== 'EXDEV') {
      throw err;
    }
  }
  try {
    execFileSync('cp', ['-cR', srcPath, destPath], { stdio: ['ignore', 'pipe', 'pipe'] });
  } catch {
    execFileSync('cp', ['-pR', srcPath, destPath], { stdio: ['ignore', 'pipe', 'pipe'] });
  }
}

function stripQuarantine(appPath) {
  try {
    execFileSync('xattr', ['-dr', 'com.apple.quarantine', appPath], { stdio: 'ignore' });
  } catch {}
}

function restoreBackup(backupApp, targetApp, log) {
  if (!fs.existsSync(backupApp) || fs.existsSync(targetApp)) return;
  try {
    fs.renameSync(backupApp, targetApp);
    log(`Restored backup ${backupApp} -> ${targetApp}`);
  } catch (restoreErr) {
    log(`CRITICAL: failed restoring backup ${backupApp}: ${restoreErr?.message || restoreErr}`);
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const log = createLogger(opts.logFile);

  if (!Number.isInteger(opts.waitPid) || opts.waitPid <= 0 || !opts.stagedApp) {
    const errMsg = `Invalid arguments: waitPid=${opts.waitPid} stagedApp=${opts.stagedApp}`;
    log(`ABORT: ${errMsg}`);
    console.error(errMsg);
    process.exit(1);
  }

  const stagedApp = path.resolve(opts.stagedApp);
  const targetApp = path.resolve(opts.targetApp);
  const stageRoot = opts.stageRoot ? path.resolve(opts.stageRoot) : null;

  log(
    `apply-update started (pid=${process.pid}, waitPid=${opts.waitPid}, stagedApp=${stagedApp}, ` +
      `targetApp=${targetApp}, relaunch=${opts.relaunch || 'none'})`
  );

  const exited = await waitForPidExit(opts.waitPid, 60000);
  if (!exited) {
    log(`ABORT: waitPid=${opts.waitPid} did not exit within 60s; leaving ${targetApp} untouched`);
    process.exit(1);
  }
  log(`waitPid=${opts.waitPid} exited`);

  if (!opts.skipProcessScan) {
    const remaining = await waitForOrcaProcessesExit(5000);
    if (remaining.length > 0) {
      log(
        `Warning: Orca process(es) still present after 5s wait: ${JSON.stringify(remaining)}; proceeding with atomic swap`
      );
    }
  }

  try {
    verifyStagedOfficialSignature(stagedApp);
    log(`Defense-in-depth signature verification passed for ${stagedApp}`);
  } catch (err) {
    log(`ABORT: staged signature verification failed: ${err?.stderr || err?.message || err}`);
    process.exit(1);
  }

  const targetParent = path.dirname(targetApp);
  const targetBase = path.basename(targetApp);
  const suffix = `${process.pid}.${Date.now()}`;
  const incomingApp = path.join(targetParent, `.${targetBase}.incoming.${suffix}`);
  const backupApp = path.join(targetParent, `.${targetBase}.backup.${suffix}`);

  fs.mkdirSync(targetParent, { recursive: true });

  let hadTarget = false;
  try {
    moveBundle(stagedApp, incomingApp);
    stripQuarantine(incomingApp);

    hadTarget = fs.existsSync(targetApp);
    if (hadTarget) {
      fs.renameSync(targetApp, backupApp);
    }

    try {
      fs.renameSync(incomingApp, targetApp);
    } catch (swapErr) {
      if (hadTarget) {
        restoreBackup(backupApp, targetApp, log);
      }
      throw swapErr;
    }

    try {
      execFileSync('codesign', ['--verify', targetApp], { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (verifyErr) {
      if (hadTarget && fs.existsSync(backupApp)) {
        try {
          fs.rmSync(targetApp, { recursive: true, force: true });
        } catch {}
        restoreBackup(backupApp, targetApp, log);
      }
      throw new Error(`Swapped target failed codesign --verify: ${verifyErr?.stderr || verifyErr?.message || verifyErr}`);
    }

    log(`Successfully swapped updated app into ${targetApp}`);
  } catch (err) {
    log(`ABORT: swap failed: ${err?.message || err}`);
    try {
      if (fs.existsSync(incomingApp)) {
        fs.rmSync(incomingApp, { recursive: true, force: true });
      }
    } catch {}
    process.exit(1);
  }

  try {
    if (hadTarget && fs.existsSync(backupApp)) {
      fs.rmSync(backupApp, { recursive: true, force: true });
    }
  } catch {}
  try {
    if (stageRoot && fs.existsSync(stageRoot)) {
      fs.rmSync(stageRoot, { recursive: true, force: true });
    }
  } catch {}

  if (opts.relaunch) {
    if (!opts.skipProcessScan) {
      const pgrepClear = await waitForPgrepOrcaClear(5000);
      if (!pgrepClear) {
        log('Warning: pgrep -x Orca still matched after 5s wait; attempting relaunch anyway');
      } else {
        log('pgrep -x Orca clear before relaunch');
      }
    }

    const relaunchEnv = { ...process.env, PATH: CLEAN_PATH };
    delete relaunchEnv.ELECTRON_RUN_AS_NODE;
    const res = await runRelaunchAndCapture(opts.relaunch, relaunchEnv, log, 60000);
    if (res.timedOut) {
      log(`Relaunched ${opts.relaunch} (pid=${res.pid}, detached after 60s timeout)`);
    } else if (res.error) {
      log(`Failed relaunching ${opts.relaunch}: ${res.error}`);
      process.exit(1);
    } else {
      if (res.stdout && res.stdout.trim()) log(`[relaunch stdout] ${res.stdout.trim()}`);
      if (res.stderr && res.stderr.trim()) log(`[relaunch stderr] ${res.stderr.trim()}`);
      log(`Relaunch launcher exited (pid=${res.pid}, code=${res.code}, signal=${res.signal})`);
      if (!res.ok) {
        process.exit(1);
      }
    }
  }

  log('apply-update finished cleanly');
}

main().catch((err) => {
  console.error(err && err.stack ? err.stack : String(err));
  process.exit(1);
});
