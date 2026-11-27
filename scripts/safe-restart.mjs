#!/usr/bin/env node
/**
 * dsh-safe-restart — Zero-dependency deterministic safe restart & rollback CLI for DeepSeek Harness.
 *
 * Subcommands:
 *   status           Inspect live DSH Web process, Remote status, snapshots, and last switch outcome
 *   snapshot         Capture a known-good rollback snapshot BEFORE modifying profile plugins/configs
 *   preflight        Boot an isolated canary DSH Web instance on a random port (never touches live PID or Remote)
 *   schedule-switch  Spawn a detached turn-aware watchdog that waits for turn/end, switches, verifies HTTP+Remote, and auto-rolls back on failure
 *   rollback         Immediately restore a snapshot (and optionally restart DSH Web)
 */

import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const __filename = fileURLToPath(import.meta.url);

const PROFILE_CONFIG_FILES = [
  'package.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'cordis.patch.yml',
  'cordis.yml',
];

const POLLUTED_ENV_PREFIXES = [
  'GIT_CONFIG_',
  'CODEX_',
  'BROWSER_USE_',
];

const POLLUTED_ENV_KEYS = new Set([
  'DSH_SESSION_ID',
  'DSH_SHELL',
  'DSH_WEB_URL',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'AGY_ADC_AUTH',
  'DSH_AGY_LOCAL_KEY',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
]);

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function nowIso() {
  return new Date().toISOString();
}

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export async function stopPidGracefully(pid, graceMs = 8_000) {
  if (!isPidAlive(pid)) return;
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    return;
  }
  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return;
    await sleep(150);
  }
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // Process already exited
  }
  await sleep(300);
}

export function allocateFreeLoopbackPort(host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, host, () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function rawHttpGet(urlStr, headers = {}, timeoutMs = 3_000) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const req = http.request(
      {
        hostname: u.hostname,
        port: u.port || 80,
        path: `${u.pathname}${u.search}`,
        method: 'GET',
        headers: {
          Connection: 'close',
          ...headers,
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('timeout', () => {
      req.destroy(new Error(`HTTP GET timeout after ${timeoutMs}ms: ${urlStr}`));
    });
    req.on('error', reject);
    req.end();
  });
}

/**
 * Verify DSH Web HTTP readiness, properly handling the `/?token=...` -> `303 See Other`
 * + `Set-Cookie: dsh-auth-...` -> `GET /` -> `200 OK` bootstrap authentication handshake.
 */
export async function verifyDshHttpBootstrap(bootstrapUrl, timeoutMs = 3_000) {
  const step1 = await rawHttpGet(bootstrapUrl, {}, timeoutMs);
  if (step1.statusCode === 200 && step1.body.length > 0) {
    return { ok: true, statusCode: 200 };
  }

  if ([301, 302, 303, 307, 308].includes(step1.statusCode)) {
    const rawSetCookie = step1.headers['set-cookie'];
    const cookies = (Array.isArray(rawSetCookie) ? rawSetCookie : rawSetCookie ? [rawSetCookie] : [])
      .map((c) => c.split(';')[0]?.trim())
      .filter(Boolean);
    const location = step1.headers.location || './';
    const nextUrl = new URL(location, bootstrapUrl).toString();
    const step2 = await rawHttpGet(
      nextUrl,
      cookies.length > 0 ? { Cookie: cookies.join('; ') } : {},
      timeoutMs,
    );
    if (step2.statusCode === 200 && step2.body.length > 0) {
      return { ok: true, statusCode: 200, redirectedTo: nextUrl, cookieCount: cookies.length };
    }
    return {
      ok: false,
      statusCode: step2.statusCode,
      reason: `Redirect target ${nextUrl} returned HTTP ${step2.statusCode}`,
    };
  }

  return {
    ok: false,
    statusCode: step1.statusCode,
    reason: `Bootstrap URL returned HTTP ${step1.statusCode}`,
  };
}

const ZSTD_FRAME_MAGIC = 0xfd2fb528;
const ZSTD_SKIPPABLE_MASK = 0xfffffff0;
const ZSTD_SKIPPABLE_MAGIC = 0x184d2a50;

/**
 * Scan structurally complete Zstandard frames (RFC 8878) in a concatenated
 * `.v4.jsonl.zstd` buffer without relying on magic-byte heuristics.
 * Tolerates a truncated final frame during concurrent DSH log appends.
 */
export function scanZstdFrames(buffer) {
  const frames = [];
  let offset = 0;

  while (offset < buffer.length) {
    const start = offset;
    if (buffer.length - offset < 4) return { frames, tornStart: start };
    const magic = buffer.readUInt32LE(offset);

    if ((magic & ZSTD_SKIPPABLE_MASK) === ZSTD_SKIPPABLE_MAGIC) {
      if (buffer.length - offset < 8) return { frames, tornStart: start };
      const skipSize = buffer.readUInt32LE(offset + 4);
      const end = offset + 8 + skipSize;
      if (end > buffer.length) return { frames, tornStart: start };
      offset = end;
      continue;
    }

    if (magic !== ZSTD_FRAME_MAGIC) {
      throw new Error(`Invalid Zstandard frame magic 0x${magic.toString(16)} at byte ${offset}`);
    }
    offset += 4;

    if (offset >= buffer.length) return { frames, tornStart: start };
    const descriptor = buffer.readUInt8(offset);
    offset += 1;
    if ((descriptor & 0x18) !== 0) {
      throw new Error(`Invalid Zstandard reserved header bit at byte ${offset - 1}`);
    }

    const contentSizeFlag = descriptor >>> 6;
    const singleSegment = (descriptor & 0x20) !== 0;
    const checksum = (descriptor & 0x04) !== 0;
    const dictFlag = descriptor & 0x03;
    const dictBytes = dictFlag === 3 ? 4 : dictFlag;
    const contentSizeBytes =
      contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag;
    const headerTailBytes = (singleSegment ? 0 : 1) + dictBytes + contentSizeBytes;
    if (buffer.length - offset < headerTailBytes) return { frames, tornStart: start };
    offset += headerTailBytes;

    for (;;) {
      if (buffer.length - offset < 3) return { frames, tornStart: start };
      const blockHeader = buffer.readUIntLE(offset, 3);
      offset += 3;
      const lastBlock = (blockHeader & 1) !== 0;
      const blockType = (blockHeader >>> 1) & 0x03;
      const blockSize = blockHeader >>> 3;
      if (blockType === 0x03) {
        throw new Error(`Invalid Zstandard reserved block type at byte ${offset - 3}`);
      }
      // RLE block (type 1) stores 1 byte on wire; Raw (0) and Compressed (2) store blockSize bytes
      const payloadBytes = blockType === 0x01 ? 1 : blockSize;
      if (buffer.length - offset < payloadBytes) return { frames, tornStart: start };
      offset += payloadBytes;
      if (lastBlock) break;
    }

    if (checksum) {
      if (buffer.length - offset < 4) return { frames, tornStart: start };
      offset += 4;
    }
    frames.push({ start, end: offset });
  }

  return { frames };
}

/**
 * Decompress all complete Zstandard frames in a DSH `.v4.jsonl.zstd` session log.
 * Node's `zlib.zstdDecompressSync` decodes only one frame per call, so multi-frame
 * DSH logs must be sliced by frame boundary before decompressing each frame.
 */
export function readZstdJsonlEvents(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return [];
  let text = '';
  const compressed = fs.readFileSync(filePath);
  if (compressed.byteLength === 0) return [];
  try {
    if (typeof zlib.zstdDecompressSync === 'function') {
      const { frames } = scanZstdFrames(compressed);
      const chunks = [];
      for (const { start, end } of frames) {
        chunks.push(zlib.zstdDecompressSync(compressed.subarray(start, end)));
      }
      text = Buffer.concat(chunks).toString('utf8');
    } else {
      text = execFileSync('zstd', ['-dc', filePath], {
        encoding: 'utf8',
        maxBuffer: 128 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
    }
  } catch {
    try {
      text = execFileSync('zstd', ['-dc', filePath], {
        encoding: 'utf8',
        maxBuffer: 128 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
    } catch {
      return [];
    }
  }

  const events = [];
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      events.push(JSON.parse(trimmed));
    } catch {
      // Ignore trailing partial line during concurrent flush
    }
  }
  return events;
}

/**
 * Inspect a DSH session event log to see if a turn is currently open (`turn/start` without matching `turn/end`).
 */
export function inspectSessionTurnState(sessionFilePath) {
  const events = readZstdJsonlEvents(sessionFilePath);
  let lastTurnStart = null;
  let lastTurnEnd = null;
  for (const ev of events) {
    if (ev?.type === 'turn/start' && typeof ev?.data?.turn === 'number') {
      lastTurnStart = { seq: ev.seq ?? 0, turn: ev.data.turn };
    } else if (ev?.type === 'turn/end' && typeof ev?.data?.turn === 'number') {
      lastTurnEnd = { seq: ev.seq ?? 0, turn: ev.data.turn };
    }
  }
  const turnOpen = Boolean(
    lastTurnStart && (!lastTurnEnd || lastTurnStart.seq > lastTurnEnd.seq),
  );
  return {
    eventCount: events.length,
    turnOpen,
    openTurn: turnOpen ? lastTurnStart.turn : null,
    lastTurnStart,
    lastTurnEnd,
  };
}

/**
 * Wait until any open turn in `sessionFilePath` settles (`turn/end` written to disk),
 * plus a settle grace period so WebSocket/Remote frames finish flushing to the client.
 */
export async function waitForTurnQuiescence(sessionFilePath, opts = {}) {
  const timeoutMs = opts.timeoutMs ?? 300_000;
  const pollMs = opts.pollMs ?? 400;
  const settleMs = opts.settleMs ?? 1_500;

  if (!sessionFilePath || !fs.existsSync(sessionFilePath)) {
    await sleep(settleMs);
    return { settled: true, waitedForTurn: null };
  }

  const initial = inspectSessionTurnState(sessionFilePath);
  if (!initial.turnOpen) {
    await sleep(Math.min(settleMs, 500));
    return { settled: true, waitedForTurn: null };
  }

  const targetTurn = initial.openTurn;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await sleep(pollMs);
    const cur = inspectSessionTurnState(sessionFilePath);
    if (
      !cur.turnOpen &&
      cur.lastTurnEnd &&
      cur.lastTurnEnd.turn >= targetTurn
    ) {
      await sleep(settleMs);
      return { settled: true, waitedForTurn: targetTurn };
    }
  }
  return { settled: false, waitedForTurn: targetTurn };
}

export function buildCleanDshEnv(baseEnv, overrides = {}) {
  const clean = {};
  const nodeBinDir = path.dirname(process.execPath);
  for (const [k, v] of Object.entries(baseEnv)) {
    if (v === undefined) continue;
    if (POLLUTED_ENV_KEYS.has(k)) continue;
    if (POLLUTED_ENV_PREFIXES.some((p) => k.startsWith(p))) continue;
    clean[k] = v;
  }
  const existingPath = clean.PATH || '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin';
  const pathParts = existingPath.split(path.delimiter).filter(Boolean);
  if (!pathParts.includes(nodeBinDir)) {
    pathParts.unshift(nodeBinDir);
  }
  clean.PATH = pathParts.join(path.delimiter);
  for (const [k, v] of Object.entries(overrides)) {
    if (v !== undefined && v !== '') {
      clean[k] = String(v);
    }
  }
  return clean;
}

function findSessionFileById(dshHome, sessionId) {
  if (!dshHome || !sessionId) return undefined;
  const normalized = sessionId.startsWith('session-') ? sessionId : `session-${sessionId}`;
  const sessionsRoot = path.join(dshHome, 'sessions');
  if (!fs.existsSync(sessionsRoot)) return undefined;
  for (const wsEntry of fs.readdirSync(sessionsRoot, { withFileTypes: true })) {
    if (!wsEntry.isDirectory()) continue;
    const candidate = path.join(sessionsRoot, wsEntry.name, normalized, 'session.v4.jsonl.zstd');
    if (fs.existsSync(candidate)) return candidate;
  }
  return undefined;
}

function hasPairedRemoteCredentials(dshHome, profileDir) {
  const pkgPath = path.join(profileDir, 'package.json');
  let hasRemoteBundle = false;
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      const bundles = pkg?.dsh?.profile?.bundles ?? [];
      const deps = Object.keys(pkg?.dependencies ?? {});
      hasRemoteBundle =
        bundles.includes('ds-harness-remote') || deps.includes('ds-harness-remote');
    } catch {
      // ignore
    }
  }
  if (!hasRemoteBundle) return false;

  const serversDir = path.join(dshHome, 'ds-harness-remote', 'servers');
  if (!fs.existsSync(serversDir)) return false;
  const stack = [serversDir];
  while (stack.length > 0) {
    const dir = stack.pop();
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        stack.push(full);
      } else if (ent.name === 'server-credentials.json') {
        return true;
      }
    }
  }
  return false;
}

function discoverLiveWebPid(port, pidFile) {
  if (pidFile && fs.existsSync(pidFile)) {
    const raw = Number.parseInt(fs.readFileSync(pidFile, 'utf8').trim(), 10);
    if (isPidAlive(raw)) return raw;
  }
  try {
    const out = execFileSync('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    const first = Number.parseInt(out.split('\n')[0] ?? '', 10);
    if (isPidAlive(first)) return first;
  } catch {
    // ignore
  }
  return undefined;
}

function discoverProcessCwd(pid) {
  if (!pid || !isPidAlive(pid)) return undefined;
  try {
    if (process.platform === 'linux' && fs.existsSync(`/proc/${pid}/cwd`)) {
      return fs.realpathSync(`/proc/${pid}/cwd`);
    }
    const out = execFileSync('lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    for (const line of out.split('\n')) {
      if (line.startsWith('n/')) return line.slice(1).trim();
    }
  } catch {
    // ignore
  }
  return undefined;
}

function discoverDshBin(explicitBin, livePid) {
  if (explicitBin && fs.existsSync(explicitBin)) return path.resolve(explicitBin);
  if (process.env.DSH_INSTALL_DIR) {
    const candidate = path.resolve(process.env.DSH_INSTALL_DIR, '..', '..', '.bin', 'dsh');
    if (fs.existsSync(candidate)) return candidate;
  }
  if (livePid && isPidAlive(livePid)) {
    try {
      const cmd = execFileSync('ps', ['-o', 'command=', '-p', String(livePid)], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      const match = /(\S+\/dsh)(?:\s|$)/.exec(cmd);
      if (match?.[1] && fs.existsSync(match[1])) return match[1];
    } catch {
      // ignore
    }
  }
  const homeBin = path.join(os.homedir(), '.local', 'bin', 'dsh');
  if (fs.existsSync(homeBin)) return homeBin;
  return 'dsh';
}

function discoverSiblingWorkFiles(dshHome) {
  const parent = path.dirname(dshHome);
  const webPid = path.join(parent, 'dsh-web.pid');
  const webLog = path.join(parent, 'dsh-web.log');
  const webErr = path.join(parent, 'dsh-web.err');
  const agyBin = path.join(parent, 'agy-bin', 'agy');
  return {
    pidFile: fs.existsSync(webPid) ? webPid : path.join(dshHome, 'safe-restart', 'dsh-web.pid'),
    webLog: fs.existsSync(webLog) ? webLog : path.join(dshHome, 'safe-restart', 'dsh-web.log'),
    webErr: fs.existsSync(webErr) ? webErr : path.join(dshHome, 'safe-restart', 'dsh-web.err'),
    agyBin: process.env.AGY_BIN || (fs.existsSync(agyBin) ? agyBin : undefined),
  };
}

export function resolveRuntimeContext(flags = {}) {
  const dshHome = path.resolve(
    flags['dsh-home'] || process.env.DSH_HOME || path.join(os.homedir(), '.dsh'),
  );
  const profile = String(flags.profile || process.env.DSH_PROFILE || 'web');
  const profileDir = path.join(dshHome, 'profiles', profile);

  let defaultHost = '127.0.0.1';
  let defaultPort = 3080;
  if (process.env.DSH_WEB_URL) {
    try {
      const u = new URL(process.env.DSH_WEB_URL);
      if (u.hostname) defaultHost = u.hostname;
      if (u.port) defaultPort = Number.parseInt(u.port, 10);
    } catch {
      // ignore
    }
  }
  const host = String(flags.host || defaultHost);
  const port = Number.parseInt(String(flags.port || defaultPort), 10);

  const siblings = discoverSiblingWorkFiles(dshHome);
  const stateDir = path.resolve(flags['state-dir'] || path.join(dshHome, 'safe-restart'));
  const pidFile = path.resolve(flags['pid-file'] || siblings.pidFile);
  const webLog = path.resolve(flags['web-log'] || siblings.webLog);
  const webErr = path.resolve(flags['web-err'] || siblings.webErr);
  const remoteLog = path.resolve(
    flags['remote-log'] || path.join(dshHome, 'logs', 'ds-harness-remote', `${profile}.log`),
  );

  const explicitPid = flags.pid ? Number.parseInt(String(flags.pid), 10) : undefined;
  const livePid = explicitPid || discoverLiveWebPid(port, pidFile);
  const dshBin = discoverDshBin(flags['dsh-bin'], livePid);
  const cwd = path.resolve(flags.cwd || discoverProcessCwd(livePid) || process.cwd());

  const sessionId = flags['session-id'] || process.env.DSH_SESSION_ID;
  const sessionFile = flags['session-file']
    ? path.resolve(flags['session-file'])
    : findSessionFileById(dshHome, sessionId);

  const requireRemote =
    flags['require-remote'] === true
      ? true
      : flags['no-require-remote'] === true
        ? false
        : hasPairedRemoteCredentials(dshHome, profileDir);

  return {
    dshHome,
    profile,
    profileDir,
    host,
    port,
    stateDir,
    pidFile,
    webLog,
    webErr,
    remoteLog,
    livePid,
    dshBin,
    cwd,
    sessionId,
    sessionFile,
    requireRemote,
    agyBin: flags['agy-bin'] || siblings.agyBin,
  };
}

function listThirdPartyBundleNames(profileDir, extraNames = []) {
  const names = new Set(extraNames.filter(Boolean));
  const pkgPath = path.join(profileDir, 'package.json');
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      for (const b of pkg?.dsh?.profile?.bundles ?? []) {
        if (typeof b === 'string' && !b.startsWith('@deepseek-ai/')) {
          names.add(b);
        }
      }
      for (const dep of Object.keys(pkg?.dependencies ?? {})) {
        if (!dep.startsWith('@deepseek-ai/')) {
          names.add(dep);
        }
      }
    } catch {
      // ignore
    }
  }
  return [...names];
}

/**
 * Create a self-contained snapshot of `<profileDir>` configuration and non-core plugin bundles.
 * Supports `--plugin-source <pkgName>=<dirPath>` to seed a snapshot from an explicit known-good directory.
 */
export function createSnapshot(ctx, opts = {}) {
  if (!fs.existsSync(ctx.profileDir)) {
    throw new Error(`Profile directory does not exist: ${ctx.profileDir}`);
  }
  const id =
    opts.snapshotId ||
    `snap-${new Date().toISOString().replace(/[:.]/g, '-')}-${crypto.randomBytes(3).toString('hex')}`;
  const snapDir = path.join(ctx.stateDir, 'snapshots', id);
  const filesDir = path.join(snapDir, 'profile-files');
  const modulesDir = path.join(snapDir, 'node_modules');
  fs.mkdirSync(filesDir, { recursive: true });
  fs.mkdirSync(modulesDir, { recursive: true });

  const savedFiles = [];
  for (const fname of PROFILE_CONFIG_FILES) {
    const src = path.join(ctx.profileDir, fname);
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, path.join(filesDir, fname));
      savedFiles.push(fname);
    }
  }

  const explicitSources = opts.pluginSources ?? {};
  const bundleNames = listThirdPartyBundleNames(ctx.profileDir, [
    ...(opts.extraPlugins ?? []),
    ...Object.keys(explicitSources),
  ]);
  const savedModules = [];
  for (const pkgName of bundleNames) {
    const customSrc = explicitSources[pkgName];
    const srcDir = customSrc
      ? path.resolve(customSrc)
      : path.join(ctx.profileDir, 'node_modules', pkgName);
    if (!fs.existsSync(srcDir)) continue;
    const dstDir = path.join(modulesDir, pkgName);
    fs.mkdirSync(path.dirname(dstDir), { recursive: true });
    fs.cpSync(srcDir, dstDir, { recursive: true, dereference: true });
    savedModules.push(pkgName);
  }

  const manifest = {
    snapshotId: id,
    createdAt: nowIso(),
    profile: ctx.profile,
    profileDir: ctx.profileDir,
    livePidAtSnapshot: ctx.livePid ?? null,
    savedFiles,
    savedModules,
    label: opts.label ?? null,
  };
  fs.writeFileSync(path.join(snapDir, 'manifest.json'), JSON.stringify(manifest, null, 2));
  fs.mkdirSync(ctx.stateDir, { recursive: true });
  fs.writeFileSync(path.join(ctx.stateDir, 'latest-snapshot.json'), JSON.stringify(manifest, null, 2));
  return { ...manifest, snapshotDir: snapDir };
}

/**
 * Atomically restore a previously captured snapshot back into `<profileDir>`.
 */
export function restoreSnapshot(ctx, snapshotId) {
  const snapDir = path.join(ctx.stateDir, 'snapshots', snapshotId);
  const manifestPath = path.join(snapDir, 'manifest.json');
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`Snapshot not found: ${snapshotId} (${manifestPath})`);
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const filesDir = path.join(snapDir, 'profile-files');
  const modulesDir = path.join(snapDir, 'node_modules');

  for (const fname of PROFILE_CONFIG_FILES) {
    const backed = path.join(filesDir, fname);
    const target = path.join(ctx.profileDir, fname);
    if (fs.existsSync(backed)) {
      fs.copyFileSync(backed, target);
    } else if (fname === 'cordis.patch.yml' && fs.existsSync(target)) {
      fs.rmSync(target, { force: true });
    }
  }

  for (const pkgName of manifest.savedModules ?? []) {
    const backedMod = path.join(modulesDir, pkgName);
    const targetMod = path.join(ctx.profileDir, 'node_modules', pkgName);
    if (!fs.existsSync(backedMod)) continue;
    fs.rmSync(targetMod, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(targetMod), { recursive: true });
    fs.cpSync(backedMod, targetMod, { recursive: true });
  }

  return manifest;
}

function readTailFromOffset(filePath, byteOffset) {
  if (!filePath || !fs.existsSync(filePath)) return '';
  const stat = fs.statSync(filePath);
  if (stat.size <= byteOffset) return '';
  const fd = fs.openSync(filePath, 'r');
  try {
    const len = Math.min(stat.size - byteOffset, 512 * 1024);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, byteOffset);
    return buf.toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

function extractBootstrapUrl(logChunk, expectedPort) {
  const lines = logChunk.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const match = /dsh web:\s*(https?:\/\/\S+)/.exec(lines[i]);
    if (match?.[1]) {
      if (!expectedPort || match[1].includes(`:${expectedPort}`)) {
        return match[1].trim();
      }
    }
  }
  return undefined;
}

function checkRemoteLogChunk(combinedChunk) {
  if (
    combinedChunk.includes('Host authorization failed') ||
    combinedChunk.includes('ACCOUNT_AUTH_REQUIRED')
  ) {
    return { ok: false, fatal: true, reason: 'ds-harness-remote reported authorization failure' };
  }
  if (
    combinedChunk.includes('server control connection online') ||
    combinedChunk.includes('authenticated peer channel ready') ||
    combinedChunk.includes('[ds-harness-remote] host rpc ok')
  ) {
    return { ok: true, fatal: false };
  }
  return { ok: false, fatal: false };
}

/**
 * Monitor a freshly spawned `dsh web` instance until HTTP (`303 -> Cookie -> 200`)
 * AND (when required) `ds-harness-remote` control connection are verified healthy.
 */
export async function verifyWebInstanceHealth(opts) {
  const {
    pid,
    isProcessDead,
    port,
    webLog,
    webErr,
    webOffset = 0,
    errOffset = 0,
    remoteLog,
    remoteOffset = 0,
    requireRemote = false,
    timeoutMs = 35_000,
  } = opts;

  const deadline = Date.now() + timeoutMs;
  let httpOk = false;
  let remoteOk = !requireRemote;
  let bootstrapUrl;
  let lastHttpReason = 'Waiting for "dsh web: http://..." startup banner';

  while (Date.now() < deadline) {
    if (isProcessDead?.() || !isPidAlive(pid)) {
      const errTail = readTailFromOffset(webErr, errOffset).slice(-2000);
      const outTail = readTailFromOffset(webLog, webOffset).slice(-2000);
      return {
        ok: false,
        httpOk,
        remoteOk,
        reason: `dsh web (pid=${pid}) exited prematurely during startup`,
        diagnostics: `${errTail}\n${outTail}`.trim(),
      };
    }

    const webChunk = readTailFromOffset(webLog, webOffset);
    if (!httpOk) {
      bootstrapUrl = extractBootstrapUrl(webChunk, port) ?? bootstrapUrl;
      if (bootstrapUrl) {
        try {
          const res = await verifyDshHttpBootstrap(bootstrapUrl, 2_500);
          if (res.ok) {
            httpOk = true;
          } else {
            lastHttpReason = res.reason || `HTTP status ${res.statusCode}`;
          }
        } catch (err) {
          lastHttpReason = err instanceof Error ? err.message : String(err);
        }
      }
    }

    if (!remoteOk) {
      const remoteChunk = readTailFromOffset(remoteLog, remoteOffset);
      const remoteCheck = checkRemoteLogChunk(`${webChunk}\n${remoteChunk}`);
      if (remoteCheck.fatal) {
        return {
          ok: false,
          httpOk,
          remoteOk: false,
          reason: remoteCheck.reason,
          diagnostics: `${webChunk}\n${remoteChunk}`.slice(-2000).trim(),
        };
      }
      if (remoteCheck.ok) {
        remoteOk = true;
      }
    }

    if (httpOk && remoteOk) {
      return {
        ok: true,
        httpOk: true,
        remoteOk: true,
        bootstrapUrl,
      };
    }

    await sleep(350);
  }

  const errTail = readTailFromOffset(webErr, errOffset).slice(-2000);
  const outTail = readTailFromOffset(webLog, webOffset).slice(-2000);
  return {
    ok: false,
    httpOk,
    remoteOk,
    reason: !httpOk
      ? `HTTP health check timed out (${lastHttpReason})`
      : 'ds-harness-remote did not come online before timeout',
    diagnostics: `${errTail}\n${outTail}`.trim(),
  };
}

export function buildDshWebArgs(profile, host, port) {
  const prefix = !profile || profile === 'web' ? ['web'] : ['--profile', profile];
  return [...prefix, '--host', host, '--port', String(port), '--no-open'];
}

/**
 * Run an isolated zero-downtime canary boot on a random loopback port using a temporary
 * `DSH_HOME` (never touches the live `dsh web` PID or active `ds-harness-remote` session).
 */
export async function runCanaryPreflight(ctx, opts = {}) {
  const timeoutMs = (opts.timeoutSec ?? 30) * 1_000;
  const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-safe-preflight-'));
  const tempProfileDir = path.join(tempHome, 'profiles', ctx.profile);
  fs.mkdirSync(tempProfileDir, { recursive: true });

  for (const fname of PROFILE_CONFIG_FILES) {
    const src = path.join(ctx.profileDir, fname);
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, path.join(tempProfileDir, fname));
    }
  }
  const realNodeModules = path.join(ctx.profileDir, 'node_modules');
  if (fs.existsSync(realNodeModules)) {
    fs.symlinkSync(realNodeModules, path.join(tempProfileDir, 'node_modules'), 'dir');
  }

  const canaryPort = await allocateFreeLoopbackPort(ctx.host);
  const canaryLog = path.join(tempHome, 'canary-web.log');
  const canaryErr = path.join(tempHome, 'canary-web.err');
  fs.writeFileSync(canaryLog, '');
  fs.writeFileSync(canaryErr, '');

  const outFd = fs.openSync(canaryLog, 'a');
  const errFd = fs.openSync(canaryErr, 'a');
  const env = buildCleanDshEnv(process.env, {
    DSH_HOME: tempHome,
    ...(ctx.agyBin ? { AGY_BIN: ctx.agyBin } : {}),
  });

  const startedAt = Date.now();
  let child;
  try {
    child = spawn(
      ctx.dshBin,
      buildDshWebArgs(ctx.profile, ctx.host, canaryPort),
      {
        cwd: ctx.cwd,
        env,
        stdio: ['ignore', outFd, errFd],
      },
    );
    const health = await verifyWebInstanceHealth({
      pid: child.pid,
      isProcessDead: () => child.exitCode !== null || child.signalCode !== null,
      port: canaryPort,
      webLog: canaryLog,
      webErr: canaryErr,
      requireRemote: false, // Canary deliberately omits paired Remote credentials to avoid kicking live host
      timeoutMs,
    });
    const receipt = {
      ok: health.ok,
      checkedAt: nowIso(),
      durationMs: Date.now() - startedAt,
      profile: ctx.profile,
      canaryPort,
      reason: health.reason ?? null,
      diagnostics: health.diagnostics ?? null,
    };
    fs.mkdirSync(ctx.stateDir, { recursive: true });
    fs.writeFileSync(path.join(ctx.stateDir, 'last-preflight.json'), JSON.stringify(receipt, null, 2));
    return receipt;
  } finally {
    fs.closeSync(outFd);
    fs.closeSync(errFd);
    if (child?.pid) {
      await stopPidGracefully(child.pid, 4_000);
    }
    fs.rmSync(tempHome, { recursive: true, force: true });
  }
}

function spawnDetachedDshWeb(ctx) {
  fs.mkdirSync(path.dirname(ctx.webLog), { recursive: true });
  fs.mkdirSync(path.dirname(ctx.webErr), { recursive: true });
  fs.mkdirSync(path.dirname(ctx.pidFile), { recursive: true });

  fs.appendFileSync(ctx.webLog, `\n--- dsh-safe-restart launch ${nowIso()} ---\n`);
  if (!fs.existsSync(ctx.webErr)) fs.writeFileSync(ctx.webErr, '');

  const webOffset = fs.statSync(ctx.webLog).size;
  const errOffset = fs.statSync(ctx.webErr).size;
  const remoteOffset = fs.existsSync(ctx.remoteLog) ? fs.statSync(ctx.remoteLog).size : 0;

  const outFd = fs.openSync(ctx.webLog, 'a');
  const errFd = fs.openSync(ctx.webErr, 'a');
  const env = buildCleanDshEnv(process.env, {
    DSH_HOME: ctx.dshHome,
    ...(ctx.agyBin ? { AGY_BIN: ctx.agyBin } : {}),
  });

  const child = spawn(
    ctx.dshBin,
    buildDshWebArgs(ctx.profile, ctx.host, ctx.port),
    {
      cwd: ctx.cwd,
      env,
      detached: true,
      stdio: ['ignore', outFd, errFd],
    },
  );
  child.unref();
  fs.closeSync(outFd);
  fs.closeSync(errFd);
  fs.writeFileSync(ctx.pidFile, `${child.pid}\n`);

  return {
    pid: child.pid,
    webOffset,
    errOffset,
    remoteOffset,
  };
}

async function runInternalWatchdog(specFile) {
  const spec = JSON.parse(fs.readFileSync(specFile, 'utf8'));
  const { ctx, snapshotId, turnTimeoutMs, verifyTimeoutMs, settleMs } = spec;
  const watchdogLog = path.join(ctx.stateDir, 'watchdog.log');
  const statusFile = path.join(ctx.stateDir, 'last-switch.json');

  const log = (msg) => {
    fs.appendFileSync(watchdogLog, `[${nowIso()}] ${msg}\n`);
  };
  const writeStatus = (patch) => {
    const prev = fs.existsSync(statusFile)
      ? JSON.parse(fs.readFileSync(statusFile, 'utf8'))
      : {};
    fs.writeFileSync(statusFile, JSON.stringify({ ...prev, ...patch, updatedAt: nowIso() }, null, 2));
  };

  log(
    `Watchdog started (watchdogPid=${process.pid}, oldPid=${ctx.livePid ?? 'none'}, snapshotId=${snapshotId ?? 'none'}, requireRemote=${ctx.requireRemote}).`,
  );
  writeStatus({
    status: 'waiting_for_turn_end',
    watchdogPid: process.pid,
    oldPid: ctx.livePid ?? null,
    snapshotId: snapshotId ?? null,
  });

  const turnRes = await waitForTurnQuiescence(ctx.sessionFile, {
    timeoutMs: turnTimeoutMs,
    settleMs,
  });
  if (!turnRes.settled) {
    const msg = `Aborted safely without touching live PID ${ctx.livePid}: timed out after ${turnTimeoutMs}ms waiting for Turn ${turnRes.waitedForTurn} turn/end`;
    log(msg);
    writeStatus({ status: 'aborted_turn_timeout', reason: msg });
    return;
  }

  log(`Session quiescent (waitedForTurn=${turnRes.waitedForTurn ?? 'idle'}). Stopping old PID ${ctx.livePid ?? 'none'}...`);
  writeStatus({ status: 'switching' });
  if (ctx.livePid) {
    await stopPidGracefully(ctx.livePid, 8_000);
  }
  const lingeringPortPid = discoverLiveWebPid(ctx.port, undefined);
  if (lingeringPortPid) {
    log(`Stopping lingering listener PID ${lingeringPortPid} on port ${ctx.port}...`);
    await stopPidGracefully(lingeringPortPid, 4_000);
  }

  const launched = spawnDetachedDshWeb(ctx);
  log(`Launched candidate dsh web (pid=${launched.pid}) on ${ctx.host}:${ctx.port}. Verifying health...`);
  writeStatus({ status: 'verifying', candidatePid: launched.pid });

  const health = await verifyWebInstanceHealth({
    pid: launched.pid,
    port: ctx.port,
    webLog: ctx.webLog,
    webErr: ctx.webErr,
    webOffset: launched.webOffset,
    errOffset: launched.errOffset,
    remoteLog: ctx.remoteLog,
    remoteOffset: launched.remoteOffset,
    requireRemote: ctx.requireRemote,
    timeoutMs: verifyTimeoutMs,
  });

  if (health.ok) {
    log(`SUCCESS: Candidate dsh web (pid=${launched.pid}) passed HTTP + Remote health checks!`);
    writeStatus({
      status: 'succeeded',
      activePid: launched.pid,
      httpOk: true,
      remoteOk: health.remoteOk,
      reason: null,
      diagnostics: null,
    });
    return;
  }

  log(`Candidate dsh web (pid=${launched.pid}) FAILED health gate: ${health.reason}. Initiating rollback...`);
  await stopPidGracefully(launched.pid, 6_000);

  if (!snapshotId) {
    writeStatus({
      status: 'failed_no_snapshot',
      reason: health.reason,
      diagnostics: health.diagnostics ?? null,
    });
    return;
  }

  try {
    restoreSnapshot(ctx, snapshotId);
    log(`Restored snapshot ${snapshotId}. Launching rollback dsh web instance...`);
  } catch (err) {
    const restoreErr = err instanceof Error ? err.message : String(err);
    log(`CRITICAL: Failed to restore snapshot ${snapshotId}: ${restoreErr}`);
    writeStatus({
      status: 'rollback_failed',
      reason: `${health.reason}; snapshot restore error: ${restoreErr}`,
      diagnostics: health.diagnostics ?? null,
    });
    return;
  }

  const rbLaunched = spawnDetachedDshWeb(ctx);
  const rbHealth = await verifyWebInstanceHealth({
    pid: rbLaunched.pid,
    port: ctx.port,
    webLog: ctx.webLog,
    webErr: ctx.webErr,
    webOffset: rbLaunched.webOffset,
    errOffset: rbLaunched.errOffset,
    remoteLog: ctx.remoteLog,
    remoteOffset: rbLaunched.remoteOffset,
    requireRemote: ctx.requireRemote,
    timeoutMs: verifyTimeoutMs,
  });

  log(
    `Rollback instance (pid=${rbLaunched.pid}) health=${rbHealth.ok} (httpOk=${rbHealth.httpOk}, remoteOk=${rbHealth.remoteOk}).`,
  );
  writeStatus({
    status: 'rolled_back',
    failedCandidatePid: launched.pid,
    activePid: rbLaunched.pid,
    rollbackHealthy: rbHealth.ok,
    reason: health.reason,
    diagnostics: health.diagnostics ?? null,
  });
}

function parseCliArgs(argv) {
  const positional = [];
  const flags = {};
  const multi = { plugin: [], 'plugin-source': [] };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) {
      positional.push(arg);
      continue;
    }
    const key = arg.slice(2);
    if (
      key === 'require-remote' ||
      key === 'no-require-remote' ||
      key === 'skip-preflight-check' ||
      key === 'restart'
    ) {
      flags[key] = true;
      continue;
    }
    const val = argv[++i];
    if (key === 'plugin' || key === 'plugin-source') {
      multi[key].push(val);
    } else {
      flags[key] = val;
    }
  }
  return { command: positional[0] || 'status', positional: positional.slice(1), flags, multi };
}

async function main() {
  const { command, flags, multi } = parseCliArgs(process.argv.slice(2));

  if (command === '_internal-watchdog') {
    await runInternalWatchdog(flags.spec);
    return;
  }

  const ctx = resolveRuntimeContext(flags);

  if (command === 'status') {
    const latestSnapPath = path.join(ctx.stateDir, 'latest-snapshot.json');
    const preflightPath = path.join(ctx.stateDir, 'last-preflight.json');
    const switchPath = path.join(ctx.stateDir, 'last-switch.json');
    const out = {
      livePid: ctx.livePid ?? null,
      livePidAlive: ctx.livePid ? isPidAlive(ctx.livePid) : false,
      host: ctx.host,
      port: ctx.port,
      dshHome: ctx.dshHome,
      profile: ctx.profile,
      dshBin: ctx.dshBin,
      cwd: ctx.cwd,
      sessionFile: ctx.sessionFile ?? null,
      requireRemote: ctx.requireRemote,
      latestSnapshot: fs.existsSync(latestSnapPath)
        ? JSON.parse(fs.readFileSync(latestSnapPath, 'utf8'))
        : null,
      lastPreflight: fs.existsSync(preflightPath)
        ? JSON.parse(fs.readFileSync(preflightPath, 'utf8'))
        : null,
      lastSwitch: fs.existsSync(switchPath)
        ? JSON.parse(fs.readFileSync(switchPath, 'utf8'))
        : null,
    };
    console.log(JSON.stringify(out, null, 2));
    return;
  }

  if (command === 'snapshot') {
    const pluginSources = {};
    for (const pair of multi['plugin-source']) {
      const eq = pair.indexOf('=');
      if (eq > 0) {
        pluginSources[pair.slice(0, eq)] = pair.slice(eq + 1);
      }
    }
    const snap = createSnapshot(ctx, {
      snapshotId: flags['snapshot-id'],
      label: flags.label,
      extraPlugins: multi.plugin,
      pluginSources,
    });
    console.log(JSON.stringify(snap, null, 2));
    return;
  }

  if (command === 'preflight') {
    const timeoutSec = flags['timeout-sec'] ? Number.parseFloat(flags['timeout-sec']) : 30;
    const res = await runCanaryPreflight(ctx, { timeoutSec });
    console.log(JSON.stringify(res, null, 2));
    if (!res.ok) {
      process.exitCode = 1;
    }
    return;
  }

  if (command === 'schedule-switch') {
    let snapshotId = flags['snapshot-id'];
    if (!snapshotId) {
      const latestSnapPath = path.join(ctx.stateDir, 'latest-snapshot.json');
      if (fs.existsSync(latestSnapPath)) {
        snapshotId = JSON.parse(fs.readFileSync(latestSnapPath, 'utf8')).snapshotId;
      }
    }
    if (!snapshotId) {
      throw new Error(
        'Refusing to schedule switch without a rollback snapshot. Run `snapshot` BEFORE modifying plugins/configs (or pass `--snapshot-id`).',
      );
    }

    if (!flags['skip-preflight-check']) {
      const preflightPath = path.join(ctx.stateDir, 'last-preflight.json');
      if (!fs.existsSync(preflightPath)) {
        throw new Error(
          'Refusing to schedule switch before running `preflight`. Run `preflight` first to verify the candidate configuration without downtime.',
        );
      }
      const pre = JSON.parse(fs.readFileSync(preflightPath, 'utf8'));
      if (!pre.ok) {
        throw new Error(`Refusing to schedule switch: last preflight failed (${pre.reason}).`);
      }
    }

    fs.mkdirSync(ctx.stateDir, { recursive: true });
    const specFile = path.join(ctx.stateDir, `switch-spec-${Date.now()}.json`);
    const turnTimeoutMs = (flags['turn-timeout-sec'] ? Number.parseFloat(flags['turn-timeout-sec']) : 300) * 1_000;
    const verifyTimeoutMs = (flags['verify-timeout-sec'] ? Number.parseFloat(flags['verify-timeout-sec']) : 35) * 1_000;
    const settleMs = flags['settle-ms'] ? Number.parseInt(flags['settle-ms'], 10) : 1_500;

    fs.writeFileSync(
      specFile,
      JSON.stringify({ ctx, snapshotId, turnTimeoutMs, verifyTimeoutMs, settleMs }, null, 2),
    );

    const watchdogEnv = buildCleanDshEnv(process.env, {
      DSH_HOME: ctx.dshHome,
      ...(ctx.agyBin ? { AGY_BIN: ctx.agyBin } : {}),
    });
    const watchdog = spawn(
      process.execPath,
      [__filename, '_internal-watchdog', '--spec', specFile],
      {
        cwd: ctx.cwd,
        env: watchdogEnv,
        detached: true,
        stdio: 'ignore',
      },
    );
    watchdog.unref();

    const armed = {
      ok: true,
      scheduledAt: nowIso(),
      watchdogPid: watchdog.pid,
      targetOldPid: ctx.livePid ?? null,
      snapshotId,
      sessionFile: ctx.sessionFile ?? null,
      requireRemote: ctx.requireRemote,
      watchdogLog: path.join(ctx.stateDir, 'watchdog.log'),
      statusFile: path.join(ctx.stateDir, 'last-switch.json'),
    };
    fs.writeFileSync(
      path.join(ctx.stateDir, 'last-switch.json'),
      JSON.stringify({ status: 'scheduled', ...armed }, null, 2),
    );
    console.log(JSON.stringify(armed, null, 2));
    return;
  }

  if (command === 'rollback') {
    let snapshotId = flags['snapshot-id'];
    if (!snapshotId) {
      const latestSnapPath = path.join(ctx.stateDir, 'latest-snapshot.json');
      if (fs.existsSync(latestSnapPath)) {
        snapshotId = JSON.parse(fs.readFileSync(latestSnapPath, 'utf8')).snapshotId;
      }
    }
    if (!snapshotId) {
      throw new Error('No snapshot ID specified and no latest-snapshot.json found.');
    }
    const restored = restoreSnapshot(ctx, snapshotId);
    let restarted = null;
    if (flags.restart) {
      if (ctx.livePid) await stopPidGracefully(ctx.livePid, 8_000);
      const launched = spawnDetachedDshWeb(ctx);
      const health = await verifyWebInstanceHealth({
        pid: launched.pid,
        port: ctx.port,
        webLog: ctx.webLog,
        webErr: ctx.webErr,
        webOffset: launched.webOffset,
        errOffset: launched.errOffset,
        remoteLog: ctx.remoteLog,
        remoteOffset: launched.remoteOffset,
        requireRemote: ctx.requireRemote,
        timeoutMs: 35_000,
      });
      restarted = { pid: launched.pid, ...health };
    }
    console.log(JSON.stringify({ ok: true, restored, restarted }, null, 2));
    return;
  }

  throw new Error(
    `Unknown subcommand "${command}". Expected one of: status, snapshot, preflight, schedule-switch, rollback.`,
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
