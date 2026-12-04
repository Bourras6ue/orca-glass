#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const DEFAULT_SOURCE_APP = '/Applications/Orca.app';
const DEFAULT_TARGET_APP = path.join(__dirname, 'Orca-Resigned.app');
const DISABLE_LIBRARY_VALIDATION_KEY = 'com.apple.security.cs.disable-library-validation';

function getStampPath(targetApp) {
  return path.join(path.dirname(path.resolve(targetApp)), 'resigned-stamp.json');
}

function readSourceFingerprint(sourceApp) {
  const infoPlistPath = path.join(sourceApp, 'Contents', 'Info.plist');
  const binaryPath = path.join(sourceApp, 'Contents', 'MacOS', 'Orca');

  const plistJson = execFileSync('plutil', ['-convert', 'json', '-o', '-', infoPlistPath], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const info = JSON.parse(plistJson);
  const stat = fs.statSync(binaryPath);

  return {
    sourceApp: path.resolve(sourceApp),
    CFBundleVersion: String(info.CFBundleVersion ?? ''),
    CFBundleShortVersionString: String(info.CFBundleShortVersionString ?? ''),
    binarySize: stat.size,
    binaryMtimeMs: stat.mtimeMs,
  };
}

function fingerprintsMatch(a, b) {
  if (!a || !b) return false;
  return (
    a.sourceApp === b.sourceApp &&
    a.CFBundleVersion === b.CFBundleVersion &&
    a.CFBundleShortVersionString === b.CFBundleShortVersionString &&
    a.binarySize === b.binarySize &&
    a.binaryMtimeMs === b.binaryMtimeMs
  );
}

function verifyCodesign(appPath) {
  try {
    execFileSync('codesign', ['--verify', appPath], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function extractAndPatchEntitlements(sourceApp, tmpEntitlementsPath) {
  let xml = '';
  try {
    xml = execFileSync('codesign', ['-d', '--entitlements', '-', '--xml', sourceApp], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch {
    xml = '';
  }

  if (!xml || !xml.includes('<plist')) {
    xml =
      '<?xml version="1.0" encoding="UTF-8"?>\n' +
      '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n' +
      '<plist version="1.0">\n<dict>\n</dict>\n</plist>\n';
  }

  if (!xml.includes(`<key>${DISABLE_LIBRARY_VALIDATION_KEY}</key>`)) {
    const closeDictIdx = xml.lastIndexOf('</dict>');
    if (closeDictIdx === -1) {
      throw new Error('Failed to parse extracted entitlements XML (missing </dict>)');
    }
    const insertion = `<key>${DISABLE_LIBRARY_VALIDATION_KEY}</key><true/>`;
    xml = `${xml.slice(0, closeDictIdx)}${insertion}${xml.slice(closeDictIdx)}`;
  }

  fs.writeFileSync(tmpEntitlementsPath, xml, 'utf8');
  execFileSync('plutil', ['-lint', tmpEntitlementsPath], { stdio: ['ignore', 'ignore', 'pipe'] });
}

export async function ensureResignedApp({
  sourceApp = DEFAULT_SOURCE_APP,
  targetApp = DEFAULT_TARGET_APP,
  force = false,
} = {}) {
  const resolvedSource = path.resolve(sourceApp);
  const resolvedTarget = path.resolve(targetApp);
  const stampPath = getStampPath(resolvedTarget);
  const targetBinary = path.join(resolvedTarget, 'Contents', 'MacOS', 'Orca');

  const fingerprint = readSourceFingerprint(resolvedSource);

  if (!force && fs.existsSync(targetBinary)) {
    let stamp = null;
    try {
      stamp = JSON.parse(fs.readFileSync(stampPath, 'utf8'));
    } catch {
      stamp = null;
    }

    if (
      stamp &&
      stamp.targetApp === resolvedTarget &&
      fingerprintsMatch(stamp.fingerprint, fingerprint) &&
      verifyCodesign(resolvedTarget)
    ) {
      return {
        rebuilt: false,
        targetApp: resolvedTarget,
        stampPath,
        fingerprint,
      };
    }
  }

  const parentDir = path.dirname(resolvedTarget);
  const baseName = path.basename(resolvedTarget);
  const suffix = `${process.pid}.${Date.now()}`;
  const tmpApp = path.join(parentDir, `${baseName}.tmp.${suffix}`);
  const backupApp = path.join(parentDir, `${baseName}.old.${suffix}`);
  const tmpEntitlements = path.join(parentDir, `.entitlements.tmp.${suffix}.plist`);

  fs.mkdirSync(parentDir, { recursive: true });

  try {
    execFileSync('cp', ['-cR', resolvedSource, tmpApp], { stdio: ['ignore', 'ignore', 'pipe'] });
    extractAndPatchEntitlements(resolvedSource, tmpEntitlements);

    const tmpBinary = path.join(tmpApp, 'Contents', 'MacOS', 'Orca');
    execFileSync(
      'codesign',
      ['--force', '--sign', '-', '--options', 'runtime', '--entitlements', tmpEntitlements, tmpBinary],
      { stdio: ['ignore', 'ignore', 'pipe'] }
    );
    execFileSync(
      'codesign',
      ['--force', '--sign', '-', '--options', 'runtime', '--entitlements', tmpEntitlements, tmpApp],
      { stdio: ['ignore', 'ignore', 'pipe'] }
    );
    execFileSync('codesign', ['--verify', tmpApp], { stdio: ['ignore', 'ignore', 'pipe'] });

    const hadExisting = fs.existsSync(resolvedTarget);
    if (hadExisting) {
      fs.renameSync(resolvedTarget, backupApp);
    }
    try {
      fs.renameSync(tmpApp, resolvedTarget);
    } catch (swapErr) {
      if (hadExisting && fs.existsSync(backupApp) && !fs.existsSync(resolvedTarget)) {
        try {
          fs.renameSync(backupApp, resolvedTarget);
        } catch {}
      }
      throw swapErr;
    }

    if (hadExisting && fs.existsSync(backupApp)) {
      fs.rmSync(backupApp, { recursive: true, force: true });
    }

    const stampData = {
      targetApp: resolvedTarget,
      updatedAt: new Date().toISOString(),
      fingerprint,
    };
    const tmpStamp = `${stampPath}.tmp.${suffix}`;
    fs.writeFileSync(tmpStamp, `${JSON.stringify(stampData, null, 2)}\n`, 'utf8');
    fs.renameSync(tmpStamp, stampPath);

    return {
      rebuilt: true,
      targetApp: resolvedTarget,
      stampPath,
      fingerprint,
    };
  } finally {
    fs.rmSync(tmpEntitlements, { force: true });
    if (fs.existsSync(tmpApp)) {
      fs.rmSync(tmpApp, { recursive: true, force: true });
    }
  }
}

function isExecutedAsCli() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(__filename);
  } catch {
    return false;
  }
}

if (isExecutedAsCli()) {
  const args = new Set(process.argv.slice(2));
  const force = args.has('--force');
  const startMs = Date.now();
  ensureResignedApp({ force })
    .then((res) => {
      const elapsedMs = Date.now() - startMs;
      console.log(JSON.stringify({ ...res, elapsedMs }));
    })
    .catch((err) => {
      console.error(err && err.stack ? err.stack : String(err));
      process.exit(1);
    });
}
