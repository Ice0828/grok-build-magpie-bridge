import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { collectDiagnostics, formatDoctorReport } from '../lib/doctor.js';
import { ensurePreloadScript } from '../lib/preload.js';
import { LAUNCHER_NAME } from '../lib/desktop.js';

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-doctor-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('collectDiagnostics and formatDoctorReport report healthy bridge state', async (t) => {
  const base = makeTempDir(t);
  const root = path.join(base, 'root');
  const target = path.join(base, 'target');
  const source = path.join(base, 'source');
  const settingsPath = path.join(base, 'settings.json');
  const cursorPkg = path.join(base, 'cursor-pkg.json');

  fs.mkdirSync(path.join(root, 'data/ca'), { recursive: true });
  fs.mkdirSync(path.join(target, 'bin'), { recursive: true });
  fs.mkdirSync(source, { recursive: true });

  fs.writeFileSync(path.join(source, 'package.json'), JSON.stringify({ name: 'grok-build-magpie-bridge', version: '0.3.2' }));
  fs.writeFileSync(path.join(root, 'status.json'), JSON.stringify({ state: 'connected', proxy: 'http://127.0.0.1:52407', backend: 'http://127.0.0.1:40000' }));
  fs.writeFileSync(path.join(root, 'data/ca/ca.crt'), 'CA');
  ensurePreloadScript(root);
  fs.writeFileSync(path.join(target, 'bin', LAUNCHER_NAME), '#!/bin/sh\n');
  fs.writeFileSync(settingsPath, JSON.stringify({ 'http.proxy': 'http://127.0.0.1:52407', 'cursor.general.disableHttp2': true }));
  fs.writeFileSync(cursorPkg, JSON.stringify({ name: 'cursor', version: '3.32.24' }));

  const p = { home: base, root, target, applicationsDir: path.join(base, 'apps') };
  const diag = await collectDiagnostics({
    p,
    source,
    settingsPath,
    cursorPkgPaths: [cursorPkg],
    tcpProbe: async (port) => port === 52407
  });

  assert.equal(diag.plugin.name, 'grok-build-magpie-bridge');
  assert.equal(diag.cursor.version, '3.32.24');
  assert.equal(diag.bridge.portReachable, true);
  assert.equal(diag.ca.exists, true);
  assert.equal(diag.injection.preloadExists, true);

  const report = formatDoctorReport(diag);
  assert.ok(report.includes('grok-build-magpie-bridge v0.3.2'));
  assert.ok(report.includes('cursor 3.32.24'));
  assert.ok(report.includes('port=listening'));
});
