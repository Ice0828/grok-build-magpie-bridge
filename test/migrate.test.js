import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {paths, migrateLegacyLayout} from '../lib/install.js';

const isLinux = process.platform === 'linux';

function scratch(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-migrate-'));
  t.after(() => fs.rmSync(home, {recursive: true, force: true}));
  return home;
}

// stopJob() only needs to be told what it ran; a real systemctl would touch the
// machine running the tests.
function recorder() {
  const calls = [];
  const exec = (command, args = []) => {
    calls.push([command, ...args].join(' '));
    return {status: 0, stdout: '', stderr: ''};
  };
  return {calls, exec};
}

test('paths use the renamed directories and keep the legacy ones for migration', () => {
  const p = paths('/home/example');
  assert.equal(p.root, '/home/example/.config/grok-build-magpie-bridge');
  assert.equal(p.target, '/home/example/.local/share/grok-build-magpie-bridge');
  assert.equal(p.label, 'local.magpie.grok-build-bridge');
  assert.equal(p.legacy.root, '/home/example/.config/magpie-cursor-bridge');
  assert.equal(p.legacy.target, '/home/example/.local/share/magpie-cursor-bridge');
  assert.equal(p.legacy.label, 'local.magpie.cursor-bridge');
});

test('migrateLegacyLayout moves a pre-rename install onto the new names', async (t) => {
  const home = scratch(t);
  const p = paths(home);

  fs.mkdirSync(path.join(p.legacy.root, 'data/ca'), {recursive: true});
  fs.writeFileSync(path.join(p.legacy.root, 'data/ca/ca.crt'), 'ca');
  fs.writeFileSync(path.join(p.legacy.root, 'settings-journal.json'), '{"http.proxy":"old"}');
  fs.writeFileSync(path.join(p.legacy.root, 'connection.json'), '{"enabled":true}');
  fs.mkdirSync(path.join(p.legacy.target, 'releases/0.4.0-AAAAAA'), {recursive: true});
  fs.writeFileSync(path.join(p.legacy.target, 'releases/0.4.0-AAAAAA/bridge.js'), 'x');

  let wants = null;
  if (isLinux) {
    fs.mkdirSync(path.dirname(p.legacy.systemdUnit), {recursive: true});
    fs.writeFileSync(p.legacy.systemdUnit, '[Service]\n');
    wants = path.join(home, '.config/systemd/user/default.target.wants', `${p.legacy.label}.service`);
    fs.mkdirSync(path.dirname(wants), {recursive: true});
    fs.writeFileSync(wants, '');
  }

  const {calls, exec} = recorder();
  const result = await migrateLegacyLayout(p, {domain: 'user/1000', exec});

  // The CA and the journals are what a user cannot recreate.
  assert.equal(fs.readFileSync(path.join(p.root, 'data/ca/ca.crt'), 'utf8'), 'ca');
  assert.equal(fs.readFileSync(path.join(p.root, 'settings-journal.json'), 'utf8'), '{"http.proxy":"old"}');
  assert.equal(fs.readFileSync(path.join(p.root, 'connection.json'), 'utf8'), '{"enabled":true}');
  assert.ok(fs.existsSync(path.join(p.target, 'releases/0.4.0-AAAAAA/bridge.js')));
  assert.equal(fs.existsSync(p.legacy.root), false);
  assert.equal(fs.existsSync(p.legacy.target), false);
  assert.equal(result.moved.length, 2);

  if (isLinux) {
    assert.equal(fs.existsSync(p.legacy.systemdUnit), false);
    assert.equal(fs.existsSync(wants), false);
    assert.ok(calls.includes(`systemctl --user stop ${p.legacy.label}`));
    assert.ok(calls.includes(`systemctl --user disable ${p.legacy.label}`));
    assert.ok(calls.includes('systemctl --user daemon-reload'));
  }

  // A second run must not find anything to do.
  const again = await migrateLegacyLayout(p, {domain: 'user/1000', exec});
  assert.deepEqual(again, {moved: [], merged: [], stopped: false});
});

test('both trees present: missing state is copied, newer state is never overwritten', async (t) => {
  const home = scratch(t);
  const p = paths(home);

  fs.mkdirSync(path.join(p.legacy.root, 'data/ca'), {recursive: true});
  fs.writeFileSync(path.join(p.legacy.root, 'data/ca/ca.crt'), 'old');
  fs.writeFileSync(path.join(p.legacy.root, 'wired.flag'), '1');
  fs.mkdirSync(path.join(p.root, 'data/ca'), {recursive: true});
  fs.writeFileSync(path.join(p.root, 'data/ca/ca.crt'), 'new');

  const {exec} = recorder();
  const result = await migrateLegacyLayout(p, {domain: 'user/1000', exec});

  assert.equal(fs.readFileSync(path.join(p.root, 'data/ca/ca.crt'), 'utf8'), 'new');
  assert.equal(fs.readFileSync(path.join(p.root, 'wired.flag'), 'utf8'), '1');
  assert.deepEqual(result.merged, ['wired.flag']);
  assert.ok(fs.existsSync(p.legacy.root), 'the old tree is left for the user to remove');
});
