'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const childProcess = require('child_process');
const { EventEmitter } = require('events');
const { pipeline } = require('stream/promises');

const OFFICIAL_ORCA_REQUIREMENT =
  'identifier "com.stablyai.orca" and anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] /* exists */ and certificate leaf[field.1.2.840.113635.100.6.1.13] /* exists */ and certificate leaf[subject.OU] = "6CX3WHS9HZ"';

const DEFAULT_TARGET_APP = '/Applications/Orca.app';
const RESIGNED_MARKER_SEGMENT = `${path.sep}Orca-Resigned.app${path.sep}Contents${path.sep}MacOS${path.sep}`;

function safeRealpath(targetPath) {
  try {
    return fs.realpathSync(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

function isRunningResignedApp(execPath, baseDir) {
  if (!execPath || typeof execPath !== 'string') {
    return false;
  }
  const resolvedExec = safeRealpath(execPath);
  const resolvedFallback = path.resolve(execPath);

  if (baseDir && typeof baseDir === 'string') {
    const resolvedBase = safeRealpath(baseDir);
    const baseFallback = path.resolve(baseDir);
    const expectedRealPrefix = path.join(resolvedBase, 'Orca-Resigned.app', 'Contents', 'MacOS') + path.sep;
    const expectedFallbackPrefix = path.join(baseFallback, 'Orca-Resigned.app', 'Contents', 'MacOS') + path.sep;
    return resolvedExec.startsWith(expectedRealPrefix) || resolvedFallback.startsWith(expectedFallbackPrefix);
  }

  return resolvedExec.includes(RESIGNED_MARKER_SEGMENT) || resolvedFallback.includes(RESIGNED_MARKER_SEGMENT);
}

function parseDesignatedRequirement(out) {
  const match = /^(?:#\s*)?designated\s*=>\s*(.+)$/m.exec(out || '');
  if (!match) return null;
  const req = match[1].trim();
  if (!req.includes('subject.OU') || /\bcdhash\b/i.test(req)) {
    return null;
  }
  return req;
}

function extractDesignatedRequirement(appPath) {
  if (!appPath || !fs.existsSync(appPath)) {
    return null;
  }
  try {
    const out = childProcess.execFileSync('codesign', ['-d', '-r-', appPath], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return parseDesignatedRequirement(out);
  } catch {
    return null;
  }
}

async function extractDesignatedRequirementAsync(appPath) {
  if (!appPath || !fs.existsSync(appPath)) {
    return null;
  }
  try {
    const { stdout } = await execFileAsync('codesign', ['-d', '-r-', appPath]);
    return parseDesignatedRequirement(stdout);
  } catch {
    return null;
  }
}

function formatExecError(err) {
  if (!err) return 'Unknown error';
  const parts = [];
  if (err.stderr) {
    const text = String(err.stderr).trim();
    if (text) parts.push(text);
  }
  if (err.stdout) {
    const text = String(err.stdout).trim();
    if (text) parts.push(text);
  }
  if (parts.length > 0) return parts.join(' | ');
  return err.message ? err.message : String(err);
}

function verifyOfficialOrcaSignature(appPath, officialAppPath = DEFAULT_TARGET_APP) {
  if (!appPath || typeof appPath !== 'string' || !fs.existsSync(appPath)) {
    return { ok: false, error: `Target app does not exist: ${appPath}` };
  }

  const dynamicReq = extractDesignatedRequirement(officialAppPath);
  const requirement = dynamicReq || OFFICIAL_ORCA_REQUIREMENT;

  try {
    childProcess.execFileSync('codesign', ['--verify', '--deep', '--strict', appPath], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    return {
      ok: false,
      error: `codesign --verify --deep --strict failed: ${formatExecError(err)}`,
    };
  }

  try {
    childProcess.execFileSync('codesign', ['--verify', `-R=${requirement}`, appPath], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    return {
      ok: false,
      error: `codesign requirement check failed: ${formatExecError(err)}`,
    };
  }

  return { ok: true, requirement };
}

async function verifyOfficialOrcaSignatureAsync(appPath, officialAppPath = DEFAULT_TARGET_APP) {
  if (!appPath || typeof appPath !== 'string' || !fs.existsSync(appPath)) {
    return { ok: false, error: `Target app does not exist: ${appPath}` };
  }

  const dynamicReq = await extractDesignatedRequirementAsync(officialAppPath);
  const requirement = dynamicReq || OFFICIAL_ORCA_REQUIREMENT;

  try {
    await execFileAsync('codesign', ['--verify', '--deep', '--strict', appPath]);
  } catch (err) {
    return {
      ok: false,
      error: `codesign --verify --deep --strict failed: ${formatExecError(err)}`,
    };
  }

  try {
    await execFileAsync('codesign', ['--verify', `-R=${requirement}`, appPath]);
  } catch (err) {
    return {
      ok: false,
      error: `codesign requirement check failed: ${formatExecError(err)}`,
    };
  }

  return { ok: true, requirement };
}

function execFileAsync(cmd, args) {
  return new Promise((resolve, reject) => {
    childProcess.execFile(cmd, args, { encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        err.stdout = stdout;
        err.stderr = stderr;
        reject(err);
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}

function requestStream(rawUrl, headers = {}, maxRedirects = 5) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(rawUrl);
    const transport = parsed.protocol === 'https:' ? https : parsed.protocol === 'http:' ? http : null;
    if (!transport) {
      reject(new Error(`Unsupported URL protocol: ${parsed.protocol}`));
      return;
    }

    const req = transport.request(
      parsed,
      {
        method: 'GET',
        headers,
      },
      (res) => {
        const status = res.statusCode || 0;
        if (status >= 300 && status < 400 && res.headers.location) {
          res.resume();
          if (maxRedirects <= 0) {
            reject(new Error(`Too many redirects fetching ${rawUrl}`));
            return;
          }
          const nextUrl = new URL(res.headers.location, parsed).toString();
          const nextParsed = new URL(nextUrl);
          const nextHeaders = { ...headers };
          if (nextParsed.origin !== parsed.origin) {
            delete nextHeaders.Authorization;
            delete nextHeaders.authorization;
          }
          requestStream(nextUrl, nextHeaders, maxRedirects - 1).then(resolve, reject);
          return;
        }
        resolve(res);
      }
    );

    req.setTimeout(120000, () => {
      req.destroy(new Error(`Request timed out for ${rawUrl}`));
    });
    req.on('error', reject);
    req.end();
  });
}

async function fetchJsonFeed(feedUrl, headers) {
  const res = await requestStream(feedUrl, headers);
  const chunks = [];
  for await (const chunk of res) {
    chunks.push(chunk);
  }
  const body = Buffer.concat(chunks).toString('utf8').trim();
  const status = res.statusCode || 0;

  if (status === 204 || (status >= 200 && status < 300 && body.length === 0)) {
    return null;
  }
  if (status < 200 || status >= 300) {
    throw new Error(`Feed request failed (${status} ${res.statusMessage || ''}): ${body}`.trim());
  }

  try {
    return JSON.parse(body);
  } catch (err) {
    throw new Error(`Invalid JSON from update feed: ${err.message}`);
  }
}

async function downloadToFile(zipUrl, destPath, headers) {
  const res = await requestStream(zipUrl, headers);
  const status = res.statusCode || 0;
  if (status < 200 || status >= 300) {
    res.resume();
    throw new Error(`Update archive download failed (${status} ${res.statusMessage || ''})`.trim());
  }
  const out = fs.createWriteStream(destPath);
  await pipeline(res, out);
}

function findExtractedApp(extractDir) {
  const direct = path.join(extractDir, 'Orca.app');
  if (fs.existsSync(direct) && fs.statSync(direct).isDirectory()) {
    return direct;
  }
  const entries = fs.readdirSync(extractDir, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const candidate = path.join(extractDir, entry.name);
    if (entry.name === 'Orca.app') {
      return candidate;
    }
    const nested = path.join(candidate, 'Orca.app');
    if (fs.existsSync(nested) && fs.statSync(nested).isDirectory()) {
      return nested;
    }
  }
  return null;
}

function readBundleShortVersion(appPath) {
  try {
    const infoPlist = path.join(appPath, 'Contents', 'Info.plist');
    if (!fs.existsSync(infoPlist)) return '';
    const jsonStr = childProcess.execFileSync('plutil', ['-convert', 'json', '-o', '-', infoPlist], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const parsed = JSON.parse(jsonStr);
    return typeof parsed.CFBundleShortVersionString === 'string' ? parsed.CFBundleShortVersionString : '';
  } catch {
    return '';
  }
}

function cleanupOldStageDirs(stagingRootDir, keepDirName) {
  try {
    if (!fs.existsSync(stagingRootDir)) return;
    for (const entry of fs.readdirSync(stagingRootDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name === keepDirName) continue;
      fs.rmSync(path.join(stagingRootDir, entry.name), { recursive: true, force: true });
    }
  } catch {}
}

function resolveNodeBinary() {
  const candidates = [
    process.env.ORCA_GLASS_NODE,
    '/opt/homebrew/opt/node@24/bin/node',
    '/opt/homebrew/bin/node',
    '/usr/local/bin/node',
  ].filter(Boolean);

  for (const candidate of candidates) {
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return { nodeBin: candidate, useElectronAsNode: false };
    } catch {}
  }

  try {
    const found = childProcess
      .execFileSync('which', ['node'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
      .trim();
    if (found) {
      fs.accessSync(found, fs.constants.X_OK);
      return { nodeBin: found, useElectronAsNode: false };
    }
  } catch {}

  return { nodeBin: process.execPath, useElectronAsNode: true };
}

function createResignedAutoUpdater({
  app,
  baseDir,
  targetApp = DEFAULT_TARGET_APP,
  launcherBin = path.join(baseDir, 'orca-glass'),
  applyScript = path.join(baseDir, 'apply-update.mjs'),
  applyLogFile,
  skipProcessScan = false,
  log = () => {},
} = {}) {
  if (!baseDir) {
    throw new Error('createResignedAutoUpdater requires baseDir');
  }

  const updater = new EventEmitter();
  const stagingRootDir = path.join(baseDir, 'update-staging');

  let feedUrl = '';
  let feedHeaders = {};
  let checkingPromise = null;
  let staged = null;
  let pendingInstallMode = 'quit-only';
  let installSpawned = false;

  updater.setFeedURL = (options) => {
    const nextUrl =
      typeof options === 'string'
        ? options
        : options && typeof options.url === 'string'
          ? options.url
          : '';
    const nextHeaders =
      options && typeof options === 'object' && options.headers && typeof options.headers === 'object'
        ? { ...options.headers }
        : {};

    if (nextUrl !== feedUrl || JSON.stringify(nextHeaders) !== JSON.stringify(feedHeaders)) {
      if (staged && staged.stageRoot && !installSpawned) {
        try {
          fs.rmSync(staged.stageRoot, { recursive: true, force: true });
        } catch {}
      }
      staged = null;
      pendingInstallMode = 'quit-only';
    }
    feedUrl = nextUrl;
    feedHeaders = nextHeaders;
  };

  updater.getFeedURL = () => feedUrl || '';

  updater.checkForUpdates = () => {
    if (checkingPromise) {
      return checkingPromise;
    }

    if (!feedUrl) {
      const err = new Error('Update feed URL is not set');
      log(`resigned-updater checkForUpdates error: ${err.message}`);
      setImmediate(() => updater.emit('error', err));
      return Promise.resolve();
    }

    if (staged && staged.feedUrl === feedUrl && fs.existsSync(staged.stagedAppPath)) {
      log(`resigned-updater reusing staged update for ${feedUrl}`);
      setImmediate(() => {
        updater.emit('update-downloaded', {}, '', staged.version || '', new Date(), feedUrl);
      });
      return Promise.resolve();
    }

    const activeFeedUrl = feedUrl;
    const activeHeaders = { ...feedHeaders };

    checkingPromise = (async () => {
      let stageRoot = null;
      try {
        updater.emit('checking-for-update');
        log(`resigned-updater checking feed: ${activeFeedUrl}`);

        const feedData = await fetchJsonFeed(activeFeedUrl, activeHeaders);
        if (!feedData || typeof feedData.url !== 'string' || !feedData.url) {
          log('resigned-updater no update available from feed');
          updater.emit('update-not-available');
          return;
        }

        const zipUrl = new URL(feedData.url, activeFeedUrl).toString();
        updater.emit('update-available');
        log(`resigned-updater update available, downloading archive from ${zipUrl}`);

        const stageName = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
        stageRoot = path.join(stagingRootDir, stageName);
        const zipPath = path.join(stageRoot, 'update.zip');
        const extractDir = path.join(stageRoot, 'extracted');
        fs.mkdirSync(extractDir, { recursive: true });

        const downloadHeaders =
          new URL(zipUrl).origin === new URL(activeFeedUrl).origin ? activeHeaders : {};
        await downloadToFile(zipUrl, zipPath, downloadHeaders);

        log(`resigned-updater extracting archive via ditto to ${extractDir}`);
        await execFileAsync('/usr/bin/ditto', ['-xk', zipPath, extractDir]);

        const stagedAppPath = findExtractedApp(extractDir);
        if (!stagedAppPath) {
          throw new Error('Downloaded update archive did not contain Orca.app');
        }

        const verifyRes = await verifyOfficialOrcaSignatureAsync(stagedAppPath, targetApp);
        if (!verifyRes.ok) {
          throw new Error(`Official Orca signature verification failed: ${verifyRes.error}`);
        }

        try {
          fs.rmSync(zipPath, { force: true });
        } catch {}
        cleanupOldStageDirs(stagingRootDir, stageName);

        const version = readBundleShortVersion(stagedAppPath);
        staged = {
          stagedAppPath,
          stageRoot,
          feedUrl: activeFeedUrl,
          version,
        };

        log(
          `resigned-updater staged verified Orca.app (version=${version || 'unknown'}, path=${stagedAppPath})`
        );
        updater.emit('update-downloaded', {}, '', version || '', new Date(), activeFeedUrl);
      } catch (err) {
        if (stageRoot) {
          try {
            fs.rmSync(stageRoot, { recursive: true, force: true });
          } catch {}
        }
        staged = null;
        const errorObj = err instanceof Error ? err : new Error(String(err));
        log(`resigned-updater error: ${errorObj.message}`);
        updater.emit('error', errorObj);
      } finally {
        checkingPromise = null;
      }
    })();

    return checkingPromise;
  };

  updater.quitAndInstall = () => {
    if (!staged || !staged.stagedAppPath || !fs.existsSync(staged.stagedAppPath)) {
      const err = new Error('No verified update staged for quitAndInstall');
      log(`resigned-updater quitAndInstall error: ${err.message}`);
      updater.emit('error', err);
      return;
    }

    pendingInstallMode = 'relaunch';
    updater.emit('before-quit-for-update');
    if (app && typeof app.quit === 'function') {
      app.quit();
    }
  };

  if (app && typeof app.on === 'function') {
    app.on('will-quit', (event) => {
      if (event && event.defaultPrevented) {
        log('resigned-updater will-quit prevented; skipping apply-update spawn');
        return;
      }
      if (!staged || !staged.stagedAppPath || !fs.existsSync(staged.stagedAppPath) || installSpawned) {
        return;
      }

      installSpawned = true;
      const { nodeBin, useElectronAsNode } = resolveNodeBinary();
      const args = [
        applyScript,
        '--wait-pid',
        String(process.pid),
        '--staged-app',
        staged.stagedAppPath,
        '--stage-root',
        staged.stageRoot,
        '--target-app',
        targetApp,
      ];

      if (pendingInstallMode === 'relaunch') {
        args.push('--relaunch', launcherBin);
      }
      if (applyLogFile) {
        args.push('--log-file', applyLogFile);
      }
      if (skipProcessScan) {
        args.push('--skip-process-scan');
      }

      const spawnEnv = { ...process.env };
      if (useElectronAsNode) {
        spawnEnv.ELECTRON_RUN_AS_NODE = '1';
      } else {
        delete spawnEnv.ELECTRON_RUN_AS_NODE;
      }

      try {
        const child = childProcess.spawn(nodeBin, args, {
          detached: true,
          stdio: 'ignore',
          env: spawnEnv,
        });
        if (typeof child.unref === 'function') {
          child.unref();
        }
        log(
          `resigned-updater spawned apply-update helper (pid=${child.pid}, mode=${pendingInstallMode}, node=${nodeBin})`
        );
      } catch (err) {
        installSpawned = false;
        log(`resigned-updater failed spawning apply-update helper: ${err && err.message ? err.message : String(err)}`);
      }
    });
  }

  return updater;
}

module.exports = {
  OFFICIAL_ORCA_REQUIREMENT,
  isRunningResignedApp,
  verifyOfficialOrcaSignature,
  verifyOfficialOrcaSignatureAsync,
  createResignedAutoUpdater,
};
