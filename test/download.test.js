import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  getPlatformBinaryInfo,
  computeSha256,
  getCandidateUrls,
  fetchReleaseSha256,
  ensureBinary
} from '../lib/download.js';

const source = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const enginePath = path.join(source, process.platform === 'win32' ? 'bin/grok-build-magpie-bridge.exe' : 'bin/grok-build-magpie-bridge');
const engineTest = fs.existsSync(enginePath) ? test : test.skip;

test('getPlatformBinaryInfo reports valid platform and asset structure', () => {
  const info = getPlatformBinaryInfo();
  assert.equal(typeof info.binName, 'string');
  assert.equal(typeof info.assetName, 'string');
  assert.equal(typeof info.platformKey, 'string');
  assert.match(info.assetName, /grok-build-magpie-bridge/);
  if (process.platform === 'linux') {
    assert.match(info.assetName, /linux/);
    assert.equal(info.binName, 'grok-build-magpie-bridge');
  }
});

test('getCandidateUrls includes GitHub release URL and fast mirrors', () => {
  const urls = getCandidateUrls('0.3.1', 'grok-build-magpie-bridge-linux-x64');
  assert.ok(urls.length >= 3);
  assert.ok(urls[0].includes('github.com/Ice0828/grok-build-magpie-bridge/releases/download/v0.3.1'));
  assert.ok(urls.some(u => u.includes('ghfast.top')));
  assert.ok(urls.some(u => u.includes('ghproxy.net')));
});

test('computeSha256 calculates accurate digest for existing files', () => {
  const pkgJson = path.join(source, 'package.json');
  const digest = computeSha256(pkgJson);
  assert.match(digest, /^[a-f0-9]{64}$/);
});

test('fetchReleaseSha256 parses remote SHA256SUMS accurately', async (t) => {
  const origFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = origFetch; });
  globalThis.fetch = async () => new Response(
    'b5a33cbfcb17d3846b432cad52b93714b40ffe0a1063f28c29d0c5bde7be4b21  grok-build-magpie-bridge-linux-x64\n',
    { status: 200 }
  );
  const hash = await fetchReleaseSha256('0.3.1', 'grok-build-magpie-bridge-linux-x64');
  assert.equal(hash, 'b5a33cbfcb17d3846b432cad52b93714b40ffe0a1063f28c29d0c5bde7be4b21');
});

engineTest('ensureBinary reuses existing valid binary without network calls', async () => {
  const logs = [];
  const target = await ensureBinary(source, { log: (msg) => logs.push(msg) });
  assert.ok(fs.existsSync(target));
  // Since binary already exists and matches integrity.json, no download log should appear
  assert.equal(logs.filter(m => m.includes('正在尝试下载')).length, 0);
});
