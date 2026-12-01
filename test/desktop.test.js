import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  rewriteDesktopEntry,
  installDesktopIntegration,
  uninstallDesktopIntegration,
  DESKTOP_MARKER,
  LAUNCHER_NAME
} from '../lib/desktop.js';
import { ensurePreloadScript } from '../lib/preload.js';

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-desktop-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('rewriteDesktopEntry replaces Exec= target and preserves args', () => {
  const sample = [
    '[Desktop Entry]',
    'Name=Grok Build',
    'Exec=/usr/share/cursor/cursor %F',
    '',
    '[Desktop Action new-empty-window]',
    'Name=New Empty Window',
    'Exec="/opt/Cursor App/cursor" --new-window %F',
    ''
  ].join('\n');
  const { content, originalExec } = rewriteDesktopEntry(sample, '/home/u/.local/share/grok-build-magpie-bridge/bin/cursor-launch');
  assert.equal(originalExec, '/usr/share/cursor/cursor');
  assert.ok(content.includes('Exec=/home/u/.local/share/grok-build-magpie-bridge/bin/cursor-launch %F'));
  assert.ok(content.includes('Exec=/home/u/.local/share/grok-build-magpie-bridge/bin/cursor-launch --new-window %F'));
  assert.ok(content.includes(DESKTOP_MARKER));
});

test('installDesktopIntegration and uninstallDesktopIntegration preserve prior user desktop files', (t) => {
  if (process.platform !== 'linux') return;
  const base = makeTempDir(t);
  const sysApps = path.join(base, 'sys-apps');
  const userApps = path.join(base, 'user-apps');
  const root = path.join(base, 'root');
  const target = path.join(base, 'target');
  fs.mkdirSync(sysApps, { recursive: true });
  fs.mkdirSync(userApps, { recursive: true });

  fs.writeFileSync(path.join(sysApps, 'cursor.desktop'), '[Desktop Entry]\nName=Grok Build\nExec=/usr/share/cursor/cursor %F\n');
  fs.writeFileSync(path.join(sysApps, 'cursor-url-handler.desktop'), '[Desktop Entry]\nName=Cursor URL\nExec=/usr/share/cursor/cursor --open-url %U\n');

  const customDesktop = '[Desktop Entry]\nName=My Custom Cursor\nExec=/custom/cursor %F\n';
  fs.writeFileSync(path.join(userApps, 'cursor.desktop'), customDesktop);

  const p = { home: base, root, target, applicationsDir: userApps };
  ensurePreloadScript(root);
  const { launcherPath, installed } = installDesktopIntegration(p, { systemAppsDir: sysApps });

  assert.equal(installed.length, 2);
  assert.ok(fs.existsSync(launcherPath));
  assert.equal(fs.statSync(launcherPath).mode & 0o111, 0o111);
  assert.ok(fs.readFileSync(path.join(userApps, 'cursor.desktop'), 'utf8').includes(launcherPath));
  assert.ok(fs.readFileSync(path.join(userApps, 'cursor-url-handler.desktop'), 'utf8').includes(launcherPath));

  uninstallDesktopIntegration(p);
  assert.equal(fs.readFileSync(path.join(userApps, 'cursor.desktop'), 'utf8'), customDesktop);
  assert.equal(fs.existsSync(path.join(userApps, 'cursor-url-handler.desktop')), false);
  assert.equal(fs.existsSync(launcherPath), false);
  assert.equal(fs.existsSync(path.join(root, 'daemon-proxy-preload.cjs')), false);
});

test('cursor-launch injects proxy/CA/preload only when bridge status is connected', (t) => {
  if (process.platform !== 'linux') return;
  const base = makeTempDir(t);
  const sysApps = path.join(base, 'sys-apps');
  const userApps = path.join(base, 'user-apps');
  const root = path.join(base, 'root');
  const target = path.join(base, 'target');
  const mockCursor = path.join(base, 'mock-cursor.sh');
  fs.mkdirSync(sysApps, { recursive: true });
  fs.mkdirSync(path.join(root, 'data/ca'), { recursive: true });

  fs.writeFileSync(mockCursor, `#!/bin/sh
printf 'HTTPS_PROXY=%s\\n' "\${HTTPS_PROXY:-}"
printf 'NODE_USE_ENV_PROXY=%s\\n' "\${NODE_USE_ENV_PROXY:-}"
printf 'NODE_EXTRA_CA_CERTS=%s\\n' "\${NODE_EXTRA_CA_CERTS:-}"
printf 'NODE_OPTIONS=%s\\n' "\${NODE_OPTIONS:-}"
printf 'ARGS=%s\\n' "$*"
`);
  fs.chmodSync(mockCursor, 0o755);
  fs.writeFileSync(path.join(root, 'data/ca/ca.crt'), 'MOCK-CA');
  fs.writeFileSync(path.join(sysApps, 'cursor.desktop'), `[Desktop Entry]\nExec=${mockCursor} %F\n`);

  const p = { home: base, root, target, applicationsDir: userApps };
  const preload = ensurePreloadScript(root);
  installDesktopIntegration(p, { systemAppsDir: sysApps });
  const launcher = path.join(target, 'bin', LAUNCHER_NAME);

  const cleanEnv = { ...process.env, CURSOR_BRIDGE_ROOT: root };
  delete cleanEnv.HTTPS_PROXY;
  delete cleanEnv.HTTP_PROXY;
  delete cleanEnv.NODE_USE_ENV_PROXY;
  delete cleanEnv.NODE_EXTRA_CA_CERTS;
  delete cleanEnv.NODE_OPTIONS;

  // Disconnected: no proxy env injected
  fs.writeFileSync(path.join(root, 'status.json'), JSON.stringify({ state: 'disconnected' }));
  const offRes = spawnSync(launcher, ['--new-window', 'foo.txt'], { encoding: 'utf8', env: cleanEnv });
  assert.equal(offRes.status, 0, offRes.stderr);
  assert.ok(offRes.stdout.includes('HTTPS_PROXY=\n'));
  assert.ok(offRes.stdout.includes('NODE_OPTIONS=\n'));
  assert.ok(offRes.stdout.includes('ARGS=--new-window foo.txt\n'));

  // Connected: proxy + CA + preload injected
  fs.writeFileSync(path.join(root, 'status.json'), JSON.stringify({ state: 'connected', proxy: 'http://127.0.0.1:52407' }));
  const onRes = spawnSync(launcher, ['--new-window'], { encoding: 'utf8', env: cleanEnv });
  assert.equal(onRes.status, 0, onRes.stderr);
  assert.ok(onRes.stdout.includes('HTTPS_PROXY=http://127.0.0.1:52407\n'));
  assert.ok(onRes.stdout.includes('NODE_USE_ENV_PROXY=1\n'));
  assert.ok(onRes.stdout.includes(`NODE_EXTRA_CA_CERTS=${path.join(root, 'data/ca/ca.crt')}\n`));
  assert.ok(onRes.stdout.includes(`NODE_OPTIONS=--require=${preload}\n`));
  assert.ok(onRes.stdout.includes('ARGS=--new-window\n'));
});

test('installDesktopIntegration and uninstallDesktopIntegration support darwin and win32 experimental launchers', (t) => {
  const base = makeTempDir(t);
  const root = path.join(base, 'root');
  const target = path.join(base, 'target');
  const p = { home: base, root, target };

  ensurePreloadScript(root);
  const macRes = installDesktopIntegration(p, { platform: 'darwin' });
  assert.ok(fs.existsSync(macRes.launcherPath));
  assert.ok(fs.readFileSync(macRes.launcherPath, 'utf8').includes('Grok Build.app'));
  uninstallDesktopIntegration(p, { platform: 'darwin' });
  assert.equal(fs.existsSync(path.join(base, 'Applications', 'Grok Build (Magpie Bridge).app')), false);

  ensurePreloadScript(root);
  const winRes = installDesktopIntegration(p, { platform: 'win32' });
  assert.ok(fs.existsSync(winRes.launcherPath));
  assert.ok(fs.readFileSync(winRes.launcherPath, 'utf8').includes('NODE_USE_ENV_PROXY'));
  uninstallDesktopIntegration(p, { platform: 'win32' });
  assert.equal(fs.existsSync(winRes.launcherPath), false);
});

test('a desktop entry written under the pre-rename marker still counts as managed', (t) => {
  const base = makeTempDir(t);
  const sysApps = path.join(base, 'sys-apps');
  const userApps = path.join(base, 'user-apps');
  const root = path.join(base, 'root');
  const target = path.join(base, 'target');
  fs.mkdirSync(sysApps, { recursive: true });
  fs.mkdirSync(userApps, { recursive: true });
  fs.writeFileSync(path.join(sysApps, 'cursor.desktop'), '[Desktop Entry]\nExec=/usr/share/cursor/cursor %F\n');

  const p = { home: base, root, target, applicationsDir: userApps };
  installDesktopIntegration(p, { systemAppsDir: sysApps });
  // Rewrite the entry the way the previous release did: old launcher path, old marker.
  fs.writeFileSync(
    path.join(userApps, 'cursor.desktop'),
    '[Desktop Entry]\nExec=/old/target/bin/cursor-launch %F\n# managed-by: magpie-cursor-bridge\n'
  );

  uninstallDesktopIntegration(p);
  assert.equal(
    fs.existsSync(path.join(userApps, 'cursor.desktop')),
    false,
    'an uninstall must remove the entry, not restore it as if the user had written it'
  );
});

test('a pre-rename launcher is never adopted as the Cursor executable', (t) => {
  const base = makeTempDir(t);
  const sysApps = path.join(base, 'sys-apps');
  const userApps = path.join(base, 'user-apps');
  const root = path.join(base, 'root');
  const target = path.join(base, 'target');
  const staleLauncher = path.join(base, 'old', 'bin', 'cursor-launch');
  fs.mkdirSync(sysApps, { recursive: true });
  fs.mkdirSync(path.dirname(staleLauncher), { recursive: true });
  fs.writeFileSync(staleLauncher, '#!/bin/sh\n');
  fs.chmodSync(staleLauncher, 0o755);
  fs.writeFileSync(path.join(sysApps, 'cursor.desktop'), `[Desktop Entry]\nExec=${staleLauncher} %F\n`);

  const p = { home: base, root, target, applicationsDir: userApps };
  installDesktopIntegration(p, { systemAppsDir: sysApps });
  const launcher = fs.readFileSync(path.join(target, 'bin', LAUNCHER_NAME), 'utf8');
  assert.equal(launcher.includes(`DEFAULT_CURSOR='${staleLauncher}'`), false);
  assert.ok(launcher.includes("DEFAULT_CURSOR='/usr/share/cursor/cursor'"));
});
