import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

import skillPlugin from '../lib/index.js';
import {
  allocateFreeLoopbackPort,
  buildCleanDshEnv,
  createSnapshot,
  inspectSessionTurnState,
  isPidAlive,
  resolveRuntimeContext,
  restoreSnapshot,
  runCanaryPreflight,
  stopPidGracefully,
  verifyDshHttpBootstrap,
  waitForTurnQuiescence,
} from '../scripts/safe-restart.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_PATH = path.resolve(__dirname, '..', 'scripts', 'safe-restart.mjs');

function writeZstdEvents(filePath, events) {
  const jsonl = events.map((e) => JSON.stringify(e)).join('\n') + '\n';
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, zlib.zstdCompressSync(Buffer.from(jsonl, 'utf8')));
}

function appendZstdFrame(filePath, events) {
  const jsonl = events.map((e) => JSON.stringify(e)).join('\n') + '\n';
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.appendFileSync(filePath, zlib.zstdCompressSync(Buffer.from(jsonl, 'utf8')));
}

function createFakeDshBinary(binPath) {
  const script = `#!${process.execPath}
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

const args = process.argv.slice(2);
if (args.includes('--profile') && args.includes('web') && args.indexOf('web') !== args.indexOf('--profile') + 1) {
  console.error('error: too many arguments. Expected 0 arguments but got 1: web.');
  process.exit(1);
}
const portIdx = args.indexOf('--port');
const port = portIdx >= 0 ? Number(args[portIdx + 1]) : 3080;
const hostIdx = args.indexOf('--host');
const host = hostIdx >= 0 ? args[hostIdx + 1] : '127.0.0.1';
const profIdx = args.indexOf('--profile');
const profile = profIdx >= 0 ? args[profIdx + 1] : 'web';

const dshHome = process.env.DSH_HOME;
const pluginMain = path.join(dshHome, 'profiles', profile, 'node_modules', 'demo-plugin', 'index.json');
const cfg = JSON.parse(fs.readFileSync(pluginMain, 'utf8'));

if (cfg.crashOnBoot) {
  console.error('SyntaxError: Unexpected broken plugin in ' + cfg.version);
  process.exit(1);
}

const token = 'tok_' + cfg.version;
const cookieVal = 'dsh-auth-test=ok_' + cfg.version;

const server = http.createServer((req, res) => {
  const u = new URL(req.url, \`http://\${host}:\${port}\`);
  if (u.searchParams.get('token') === token) {
    res.writeHead(303, {
      Location: './',
      'Set-Cookie': \`\${cookieVal}; Path=/; HttpOnly; SameSite=Strict\`,
    });
    res.end();
    return;
  }
  if ((req.headers.cookie || '').includes(cookieVal)) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(\`<html><script>window.__DSH_BOOT__={version:"\${cfg.version}"}</script></html>\`);
    return;
  }
  res.writeHead(401, { 'Content-Type': 'text/plain' });
  res.end('dsh web authentication required');
});

server.listen(port, host, () => {
  console.log(\`dsh web: http://\${host}:\${port}/?token=\${token}\`);
  const credsFile = path.join(dshHome, 'ds-harness-remote', 'servers', 'srv1', 'host', 'server-credentials.json');
  if (fs.existsSync(credsFile)) {
    const remoteLog = path.join(dshHome, 'logs', 'ds-harness-remote', \`\${profile}.log\`);
    fs.mkdirSync(path.dirname(remoteLog), { recursive: true });
    if (cfg.remoteAuthFail) {
      const line = '[ds-harness-remote] Host authorization failed ACCOUNT_AUTH_REQUIRED\\n';
      fs.appendFileSync(remoteLog, line);
      console.log(line.trim());
    } else if (!cfg.remoteSilentHang) {
      setTimeout(() => {
        const line = '[ds-harness-remote] server control connection online {"mode":"P2P"}\\n';
        fs.appendFileSync(remoteLog, line);
        console.log(line.trim());
      }, 80);
    }
  }
});

process.on('SIGTERM', () => {
  server.close(() => process.exit(0));
});
`;
  fs.writeFileSync(binPath, script, { mode: 0o755 });
}

test('verifyDshHttpBootstrap handles 303 -> Set-Cookie -> 200 handshake and rejects missing cookie', async () => {
  const port = await allocateFreeLoopbackPort();
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, `http://127.0.0.1:${port}`);
    if (u.searchParams.get('token') === 'secret123') {
      res.writeHead(303, {
        Location: './',
        'Set-Cookie': 'dsh-auth-demo=v1.valid; Max-Age=3600; Path=/; HttpOnly; SameSite=Strict',
      });
      res.end();
      return;
    }
    if ((req.headers.cookie || '').includes('dsh-auth-demo=v1.valid')) {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<!doctype html><title>DSH</title>');
      return;
    }
    res.writeHead(401);
    res.end('Unauthorized');
  });
  await new Promise((r) => srv.listen(port, '127.0.0.1', r));
  try {
    const okRes = await verifyDshHttpBootstrap(`http://127.0.0.1:${port}/?token=secret123`);
    assert.equal(okRes.ok, true);
    assert.equal(okRes.statusCode, 200);

    const badRes = await verifyDshHttpBootstrap(`http://127.0.0.1:${port}/`);
    assert.equal(badRes.ok, false);
    assert.equal(badRes.statusCode, 401);
  } finally {
    await new Promise((r) => srv.close(r));
  }
});

test('buildCleanDshEnv strips polluted GIT_CONFIG_*, API keys, proxies, and session vars', () => {
  const env = buildCleanDshEnv(
    {
      HOME: '/Users/demo',
      PATH: '/usr/bin:/bin',
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'broken',
      DSH_SESSION_ID: 'session-123',
      GEMINI_API_KEY: 'leak',
      HTTP_PROXY: 'http://127.0.0.1:7890',
      CODEX_SHELL: '1',
    },
    { DSH_HOME: '/tmp/dsh-home', AGY_BIN: '/opt/agy' },
  );
  assert.equal(env.GIT_CONFIG_COUNT, undefined);
  assert.equal(env.GIT_CONFIG_KEY_0, undefined);
  assert.equal(env.DSH_SESSION_ID, undefined);
  assert.equal(env.GEMINI_API_KEY, undefined);
  assert.equal(env.HTTP_PROXY, undefined);
  assert.equal(env.CODEX_SHELL, undefined);
  assert.equal(env.DSH_HOME, '/tmp/dsh-home');
  assert.equal(env.AGY_BIN, '/opt/agy');
  assert.ok(env.PATH.startsWith(path.dirname(process.execPath)));
});

test('waitForTurnQuiescence reads multi-frame concatenated zstd logs and tolerates a torn trailing frame', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-multiframe-zstd-'));
  const zstdFile = path.join(tmpDir, 'session.v4.jsonl.zstd');
  try {
    // Emulate real DSH persistence: header in frame 1, each event batch appended as a new zstd frame
    appendZstdFrame(zstdFile, [{ type: 'session', version: 4, id: 'session-multi' }]);
    appendZstdFrame(zstdFile, [
      { seq: 1, type: 'turn/start', data: { turn: 1 } },
      { seq: 2, type: 'turn/end', data: { turn: 1 } },
    ]);
    appendZstdFrame(zstdFile, [{ seq: 3, type: 'turn/start', data: { turn: 2 } }]);

    const openState = inspectSessionTurnState(zstdFile);
    assert.equal(openState.eventCount, 4);
    assert.equal(openState.turnOpen, true);
    assert.equal(openState.openTurn, 2);

    // Simulate torn trailing bytes during an in-progress flush; previously committed frames stay readable
    const validBytes = fs.readFileSync(zstdFile);
    fs.writeFileSync(zstdFile, Buffer.concat([validBytes, Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x04])]));
    const tornState = inspectSessionTurnState(zstdFile);
    assert.equal(tornState.turnOpen, true);
    assert.equal(tornState.openTurn, 2);

    // Restore valid prefix and append turn/end as frame 4 after a short delay
    fs.writeFileSync(zstdFile, validBytes);
    setTimeout(() => {
      appendZstdFrame(zstdFile, [{ seq: 4, type: 'turn/end', data: { turn: 2 } }]);
    }, 220);

    const res = await waitForTurnQuiescence(zstdFile, {
      timeoutMs: 3_000,
      pollMs: 70,
      settleMs: 40,
    });
    assert.equal(res.settled, true);
    assert.equal(res.waitedForTurn, 2);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('waitForTurnQuiescence waits for zstd turn/end before resolving', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-turn-test-'));
  const zstdFile = path.join(tmpDir, 'session.v4.jsonl.zstd');
  try {
    writeZstdEvents(zstdFile, [
      { seq: 1, type: 'turn/start', data: { turn: 1 } },
      { seq: 2, type: 'turn/end', data: { turn: 1 } },
      { seq: 3, type: 'turn/start', data: { turn: 2 } },
    ]);
    const initial = inspectSessionTurnState(zstdFile);
    assert.equal(initial.turnOpen, true);
    assert.equal(initial.openTurn, 2);

    setTimeout(() => {
      writeZstdEvents(zstdFile, [
        { seq: 1, type: 'turn/start', data: { turn: 1 } },
        { seq: 2, type: 'turn/end', data: { turn: 1 } },
        { seq: 3, type: 'turn/start', data: { turn: 2 } },
        { seq: 4, type: 'turn/end', data: { turn: 2 } },
      ]);
    }, 250);

    const res = await waitForTurnQuiescence(zstdFile, {
      timeoutMs: 3_000,
      pollMs: 80,
      settleMs: 50,
    });
    assert.equal(res.settled, true);
    assert.equal(res.waitedForTurn, 2);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('preflight blocks broken candidate without touching live PID; schedule-switch waits for turn/end, verifies Remote, and auto-rolls back on Remote failure', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-e2e-restart-'));
  const dshHome = path.join(root, 'dsh-home');
  const profileDir = path.join(dshHome, 'profiles', 'web');
  const pluginDir = path.join(profileDir, 'node_modules', 'demo-plugin');
  const fakeDshBin = path.join(root, 'fake-dsh.mjs');
  const sessionFile = path.join(
    dshHome,
    'sessions',
    '--ws--',
    'session-live-1',
    'session.v4.jsonl.zstd',
  );
  const pidFile = path.join(root, 'dsh-web.pid');
  const webLog = path.join(root, 'dsh-web.log');
  const webErr = path.join(root, 'dsh-web.err');

  createFakeDshBinary(fakeDshBin);
  fs.mkdirSync(pluginDir, { recursive: true });
  fs.writeFileSync(
    path.join(profileDir, 'package.json'),
    JSON.stringify({
      name: 'dsh-profile-web',
      dependencies: { 'ds-harness-remote': '0.6.8', 'demo-plugin': '1.0.0' },
      dsh: { profile: { bundles: ['ds-harness-remote', 'demo-plugin'] } },
    }),
  );
  fs.writeFileSync(path.join(pluginDir, 'index.json'), JSON.stringify({ version: 'v1' }));

  // Create paired Remote credentials so Remote health gate is automatically enforced
  const credsPath = path.join(
    dshHome,
    'ds-harness-remote',
    'servers',
    'srv1',
    'host',
    'server-credentials.json',
  );
  fs.mkdirSync(path.dirname(credsPath), { recursive: true });
  fs.writeFileSync(credsPath, '{"paired":true}');

  const port = await allocateFreeLoopbackPort();
  const outFd = fs.openSync(webLog, 'w');
  const errFd = fs.openSync(webErr, 'w');
  const initialProc = spawn(
    fakeDshBin,
    ['web', '--host', '127.0.0.1', '--port', String(port), '--no-open'],
    {
      cwd: root,
      env: { ...process.env, DSH_HOME: dshHome },
      detached: true,
      stdio: ['ignore', outFd, errFd],
    },
  );
  initialProc.unref();
  fs.closeSync(outFd);
  fs.closeSync(errFd);
  fs.writeFileSync(pidFile, `${initialProc.pid}\n`);

  const baseFlags = {
    'dsh-home': dshHome,
    profile: 'web',
    host: '127.0.0.1',
    port: String(port),
    'dsh-bin': fakeDshBin,
    'pid-file': pidFile,
    'web-log': webLog,
    'web-err': webErr,
    'session-id': 'live-1',
  };

  try {
    // Wait for v1 to boot and print startup banner
    for (let i = 0; i < 30; i++) {
      if (fs.existsSync(webLog) && fs.readFileSync(webLog, 'utf8').includes('dsh web:')) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(
      isPidAlive(initialProc.pid),
      true,
      `v1 died early: err=${fs.readFileSync(webErr, 'utf8')} log=${fs.readFileSync(webLog, 'utf8')}`,
    );

    const ctx1 = resolveRuntimeContext(baseFlags);
    assert.equal(ctx1.requireRemote, true);
    assert.equal(ctx1.livePid, initialProc.pid);

    // 1. Snapshot v1 BEFORE breaking plugin
    const snapV1 = createSnapshot(ctx1, { label: 'v1-good' });
    assert.ok(snapV1.savedModules.includes('demo-plugin'));

    // 2. Stage broken candidate -> preflight MUST fail and leave initialProc.pid untouched!
    fs.writeFileSync(
      path.join(pluginDir, 'index.json'),
      JSON.stringify({ version: 'v2-broken', crashOnBoot: true }),
    );
    const badPre = await runCanaryPreflight(ctx1, { timeoutSec: 5 });
    assert.equal(badPre.ok, false);
    assert.match(badPre.diagnostics || '', /Unexpected broken plugin/);
    assert.equal(
      isPidAlive(initialProc.pid),
      true,
      `Live v1 server must remain untouched (pid=${initialProc.pid}, exitCode=${initialProc.exitCode}, signal=${initialProc.signalCode}, err=${fs.readFileSync(webErr, 'utf8')}, log=${fs.readFileSync(webLog, 'utf8')})`,
    );

    // Revert via restoreSnapshot and stage healthy v2
    restoreSnapshot(ctx1, snapV1.snapshotId);
    fs.writeFileSync(path.join(pluginDir, 'index.json'), JSON.stringify({ version: 'v2-healthy' }));
    const goodPre = await runCanaryPreflight(ctx1, { timeoutSec: 8 });
    assert.equal(goodPre.ok, true, `Expected good preflight, got: ${JSON.stringify(goodPre)}`);
    assert.equal(isPidAlive(initialProc.pid), true, 'Preflight must still not stop live v1');

    // 3. Open Turn 5 in sessionFile, schedule-switch via CLI, verify it waits for turn/end!
    writeZstdEvents(sessionFile, [{ seq: 10, type: 'turn/start', data: { turn: 5 } }]);
    const armedJson = execFileSync(
      process.execPath,
      [
        CLI_PATH,
        'schedule-switch',
        '--dsh-home',
        dshHome,
        '--port',
        String(port),
        '--dsh-bin',
        fakeDshBin,
        '--pid-file',
        pidFile,
        '--web-log',
        webLog,
        '--web-err',
        webErr,
        '--session-id',
        'live-1',
        '--snapshot-id',
        snapV1.snapshotId,
        '--settle-ms',
        '150',
      ],
      { encoding: 'utf8' },
    );
    const armed = JSON.parse(armedJson);
    assert.equal(armed.ok, true);

    // While Turn 5 is still open, v1 PID must still be alive
    await new Promise((r) => setTimeout(r, 350));
    assert.equal(isPidAlive(initialProc.pid), true, 'Watchdog must wait while Turn 5 is open');

    // Close Turn 5 -> watchdog switches to v2 and verifies HTTP + Remote online
    writeZstdEvents(sessionFile, [
      { seq: 10, type: 'turn/start', data: { turn: 5 } },
      { seq: 11, type: 'turn/end', data: { turn: 5 } },
    ]);

    let statusV2;
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 200));
      statusV2 = JSON.parse(fs.readFileSync(armed.statusFile, 'utf8'));
      if (statusV2.status === 'succeeded' || statusV2.status.includes('fail') || statusV2.status === 'rolled_back') {
        break;
      }
    }
    assert.equal(statusV2.status, 'succeeded', `Unexpected switch status: ${JSON.stringify(statusV2)}`);
    assert.equal(isPidAlive(initialProc.pid), false, 'Old v1 PID must be stopped');
    assert.equal(isPidAlive(statusV2.activePid), true, 'New v2 PID must be running');

    // 4. Now snapshot v2, stage v3 whose HTTP passes (canary passes!) but Remote auth FAILS in production -> must auto-rollback to v2!
    const ctx2 = resolveRuntimeContext(baseFlags);
    const snapV2 = createSnapshot(ctx2, { label: 'v2-good' });
    fs.writeFileSync(
      path.join(pluginDir, 'index.json'),
      JSON.stringify({ version: 'v3-bad-remote', remoteAuthFail: true }),
    );
    const preV3 = await runCanaryPreflight(ctx2, { timeoutSec: 8 });
    assert.equal(preV3.ok, true, 'Canary omits Remote creds so HTTP-only preflight passes');

    execFileSync(
      process.execPath,
      [
        CLI_PATH,
        'schedule-switch',
        '--dsh-home',
        dshHome,
        '--port',
        String(port),
        '--dsh-bin',
        fakeDshBin,
        '--pid-file',
        pidFile,
        '--web-log',
        webLog,
        '--web-err',
        webErr,
        '--session-id',
        'live-1',
        '--snapshot-id',
        snapV2.snapshotId,
        '--settle-ms',
        '100',
        '--verify-timeout-sec',
        '5',
      ],
      { encoding: 'utf8' },
    );

    let statusV3;
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 200));
      statusV3 = JSON.parse(fs.readFileSync(armed.statusFile, 'utf8'));
      if (statusV3.status === 'rolled_back' || statusV3.status === 'succeeded') {
        break;
      }
    }
    assert.equal(statusV3.status, 'rolled_back', `Expected auto-rollback on Remote failure, got: ${JSON.stringify(statusV3)}`);
    assert.equal(statusV3.rollbackHealthy, true);
    assert.match(statusV3.reason || '', /authorization failure/);
    assert.equal(isPidAlive(statusV3.activePid), true);
    const restoredCfg = JSON.parse(fs.readFileSync(path.join(pluginDir, 'index.json'), 'utf8'));
    assert.equal(restoredCfg.version, 'v2-healthy', 'Plugin on disk must be rolled back to v2-healthy');
  } finally {
    const curPidFile = fs.existsSync(pidFile)
      ? Number.parseInt(fs.readFileSync(pidFile, 'utf8').trim(), 10)
      : 0;
    if (curPidFile) await stopPidGracefully(curPidFile, 2_000);
    await stopPidGracefully(initialProc.pid, 2_000);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('lib/index.js registers bundled dsh-safe-restart skill provider cleanly', async () => {
  let registered;
  skillPlugin.apply({
    skills: {
      registerProvider(factory) {
        registered = factory({});
      },
    },
  });
  assert.ok(registered);
  const list = await registered.list();
  assert.equal(list.length, 1);
  assert.equal(list[0].name, 'dsh-safe-restart');
  const full = await registered.get(list[0]);
  assert.equal(full.name, 'dsh-safe-restart');
  assert.equal(full.resourceBase.kind, 'directory');
  assert.doesNotMatch(full.content, /^---\n/);
  assert.match(full.content, /Mandatory 4-Step Safe Restart SOP/);
});
