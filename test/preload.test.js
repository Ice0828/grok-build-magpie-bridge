import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ensurePreloadScript, PRELOAD_FILENAME } from '../lib/preload.js';

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-preload-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('ensurePreloadScript writes idempotently', (t) => {
  const root = makeTempDir(t);
  const file = ensurePreloadScript(root);
  assert.equal(path.basename(file), PRELOAD_FILENAME);
  const first = fs.readFileSync(file, 'utf8');
  assert.ok(first.includes('magpie.cursorBridge.agentProxyPatched'));
  const secondPath = ensurePreloadScript(root);
  assert.equal(secondPath, file);
  assert.equal(fs.readFileSync(file, 'utf8'), first);
});

test('preload leaves non-Cursor scripts untouched', (t) => {
  const dir = makeTempDir(t);
  const preload = ensurePreloadScript(dir);
  const userScript = path.join(dir, 'user-app.cjs');
  fs.writeFileSync(userScript, `
    const https = require('node:https');
    const a = new https.Agent({ keepAlive: true });
    console.log(JSON.stringify({ hasProxyEnv: Boolean(a.options && a.options.proxyEnv) }));
  `);
  const res = spawnSync(process.execPath, [userScript], {
    encoding: 'utf8',
    env: {
      ...process.env,
      HTTPS_PROXY: 'http://127.0.0.1:52407',
      NODE_USE_ENV_PROXY: '1',
      NODE_OPTIONS: `--require=${preload}`
    }
  });
  assert.equal(res.status, 0, res.stderr);
  assert.deepEqual(JSON.parse(res.stdout.trim()), { hasProxyEnv: false });
});

test('preload injects proxyEnv for daemon.cjs with loopback HTTPS_PROXY', (t) => {
  const dir = makeTempDir(t);
  const preload = ensurePreloadScript(dir);
  const daemonScript = path.join(dir, 'daemon.cjs');
  fs.writeFileSync(daemonScript, `
    const http = require('node:http');
    const https = require('node:https');
    class SubAgent extends https.Agent {}
    const a1 = new https.Agent({ keepAlive: true });
    const a2 = new http.Agent();
    const a3 = new SubAgent({ keepAlive: false });
    const explicit = { CUSTOM: '1' };
    const a4 = new https.Agent({ proxyEnv: explicit });
    console.log(JSON.stringify({
      a1: Boolean(a1.options && a1.options.proxyEnv && a1.options.proxyEnv.HTTPS_PROXY),
      a2: Boolean(a2.options && a2.options.proxyEnv && a2.options.proxyEnv.HTTPS_PROXY),
      a3: Boolean(a3.options && a3.options.proxyEnv && a3.options.proxyEnv.HTTPS_PROXY),
      a3Instance: a3 instanceof https.Agent,
      a4Preserved: a4.options.proxyEnv === explicit
    }));
  `);
  const res = spawnSync(process.execPath, [daemonScript], {
    encoding: 'utf8',
    env: {
      ...process.env,
      HTTPS_PROXY: 'http://127.0.0.1:52407',
      NODE_USE_ENV_PROXY: '1',
      NODE_OPTIONS: `--require=${preload}`
    }
  });
  assert.equal(res.status, 0, res.stderr);
  assert.deepEqual(JSON.parse(res.stdout.trim()), {
    a1: true,
    a2: true,
    a3: true,
    a3Instance: true,
    a4Preserved: true
  });
});

test('preload refuses non-loopback HTTPS_PROXY even when forced', (t) => {
  const dir = makeTempDir(t);
  const preload = ensurePreloadScript(dir);
  const daemonScript = path.join(dir, 'daemon.cjs');
  fs.writeFileSync(daemonScript, `
    const https = require('node:https');
    const a = new https.Agent({ keepAlive: true });
    console.log(JSON.stringify({ hasProxyEnv: Boolean(a.options && a.options.proxyEnv) }));
  `);
  const res = spawnSync(process.execPath, [daemonScript], {
    encoding: 'utf8',
    env: {
      ...process.env,
      HTTPS_PROXY: 'http://remote.example.com:8080',
      NODE_USE_ENV_PROXY: '1',
      CURSOR_BRIDGE_FORCE_PRELOAD: '1',
      NODE_OPTIONS: `--require=${preload}`
    }
  });
  assert.equal(res.status, 0, res.stderr);
  assert.deepEqual(JSON.parse(res.stdout.trim()), { hasProxyEnv: false });
});
