import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';
import {createRequire} from 'node:module';
import {createHash} from 'node:crypto';
import {paths,verifyPackage,initializeCertificate,stage,activate,plistText,systemdUnitText,label,migrateLegacyPlugin} from '../lib/install.js';

const isWin = process.platform === 'win32';
const isLinux = process.platform === 'linux';
const source=fileURLToPath(new URL('..',import.meta.url));
// Read from the manifest instead of repeating the number: a release bump used to
// break these tests, so nobody bumped it and installed machines never upgraded.
const version=JSON.parse(fs.readFileSync(path.join(source,'package.json'),'utf8')).version;
const binName = isWin ? 'bin/grok-build-magpie-bridge.exe' : 'bin/grok-build-magpie-bridge';
const engine=path.join(source,binName);
// The engine is a build artifact: a fresh clone (and CI checkout) carries only
// bin/.gitkeep, so cases that execute or hash it can only run where
// scripts/build-native.sh has produced the binary. The release workflow builds
// the engine and runs the full suite; a plain `npm test` on a clone stays green
// instead of failing on a missing 45 MB artifact.
const engineTest=fs.existsSync(engine)?test:test.skip;
const temp=t=>{
  const base=workingTemp();
  const p=fs.mkdtempSync(path.join(base,'bridge-install-test-'));
  t.after(()=>fs.rmSync(p,{recursive:true,force:true}));
  return p;
};
// Some sandboxes allow no writes to the OS temp directory; the native engine
// then fails opening its data directory, which says nothing about the plugin.
// The check runs the engine itself, because a directory can be writable by Node
// and still be refused a certificate store.
let fallbackBase=null;
process.on('exit',()=>{try{if(fallbackBase) fs.rmSync(fallbackBase,{recursive:true,force:true});}catch{}});
const engineUsable=dir=>{
  try {
    const probe=path.join(dir,`.bridge-ca-${process.pid}`);
    const result=spawnSync(engine,['--init-ca'],{encoding:'utf8',env:{...process.env,CURSOR_BYOK_DATA_DIR:probe}});
    fs.rmSync(probe,{recursive:true,force:true});
    return result.status===0;
  } catch { return false; }
};
const workingTemp=()=>{
  if(engineUsable(path.join(os.tmpdir(),`.bridge-check-${process.pid}`))) return os.tmpdir();
  // A sandboxed profile can refuse both the OS temp dir and its parent; the
  // workspace itself is the only fully writable tree left.
  if(!fallbackBase) fallbackBase=fs.mkdtempSync(path.join(source,'.bridge-tmp-'));
  return fallbackBase;
};
export const TEST_SCRATCH='.bridge-tmp-';
const hash=file=>createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const init=root=>spawnSync(engine,['--init-ca'],{encoding:'utf8',env:{...process.env,CURSOR_BYOK_DATA_DIR:root}});

engineTest('fresh machines generate distinct CAs without a BYOK install, database or trust changes',t=>{
 const root=temp(t),one=path.join(root,'one'),two=path.join(root,'two');
 assert.equal(init(one).status,0);assert.equal(init(two).status,0);
 assert.equal(JSON.parse(init(one).stdout).ca,'untrusted');
 assert.notEqual(hash(path.join(one,'ca/ca.key')),hash(path.join(two,'ca/ca.key')));
 if (!isWin) {
   assert.equal(fs.statSync(path.join(one,'ca/ca.key')).mode&0o777,0o600);
   assert.equal(fs.statSync(path.join(one,'ca')).mode&0o777,0o700);
 }
 const before=hash(path.join(one,'ca/ca.key'));assert.equal(init(one).status,0);assert.equal(hash(path.join(one,'ca/ca.key')),before);
 assert.deepEqual(fs.readdirSync(one),['ca']);
 fs.unlinkSync(path.join(one,'ca/ca.crt'));assert.notEqual(init(one).status,0);assert.equal(hash(path.join(one,'ca/ca.key')),before);
});

engineTest('package and native engine have the same pinned version and digest',()=>{assert.equal(verifyPackage(source).version,version);});

engineTest('a JavaScript release verifies against its pinned engine build, not its own number',t=>{
  // The native engine's version is compiled in, so a JS-only release ships an
  // engine that still reports 0.2.1. integrity.json pins both.
  const manifest=JSON.parse(fs.readFileSync(path.join(source,'package.json'),'utf8'));
  const checksums=JSON.parse(fs.readFileSync(path.join(source,'integrity.json'),'utf8'));
  assert.notEqual(checksums.engine_version,manifest.version,'fixture should differ, or this proves nothing');
  assert.equal(verifyPackage(source).version,manifest.version);
  // A different engine build is still rejected: the pin is not a free pass.
  assert.throws(()=>verifyPackage(source,()=>({status:0,stdout:'9.9.9'})),/后台程序版本与安装包不符/);
});

engineTest('an integrity file without engine_version still pins the engine to the release',t=>{
  const dir=temp(t),plugin=path.join(dir,'plugin');
  fs.mkdirSync(plugin,{recursive:true});
  for(const name of fs.readdirSync(source)) {
    if(['node_modules','.git'].includes(name) || name.startsWith(TEST_SCRATCH)) continue;
    fs.cpSync(path.join(source,name),path.join(plugin,name),{recursive:true});
  }
  fs.cpSync(path.dirname(createRequire(import.meta.url).resolve('jsonc-parser/package.json')),path.join(plugin,'node_modules/jsonc-parser'),{recursive:true});
  const checksums=JSON.parse(fs.readFileSync(path.join(plugin,'integrity.json'),'utf8'));
  delete checksums.engine_version;
  fs.writeFileSync(path.join(plugin,'integrity.json'),JSON.stringify(checksums));
  // Without the explicit pin the older rule applies: versions must match.
  assert.throws(()=>verifyPackage(plugin),/后台程序版本与安装包不符/);
});

test('certificate trust follows the engine verdict and refuses failed authorization',t=>{
 const p=paths(temp(t)),calls=[];let trusted=false;
 if (isWin) {
   // The engine answers with its own CA verdict, so the trust check is never a
   // certutil listing that could match an older root with the same name.
   const exec=(cmd,args,options)=>{
     calls.push({cmd,args,options});
     if(args[0]==='--init-ca') return {status:0,stdout:JSON.stringify({ca:trusted?'ready':'untrusted'})};
     if(cmd==='powershell') {trusted=true;return {status:0,stdout:''};}
     return {status:0,stdout:''};
   };
   initializeCertificate(engine,p,exec);
   assert.equal(calls.filter(c=>c.cmd==='powershell').length,1);
   calls.length=0;initializeCertificate(engine,p,exec);assert.equal(calls.some(c=>c.cmd==='powershell'),false);
   trusted=false;assert.throws(()=>initializeCertificate(engine,p,exec,{trust:false}),/尚未受信任/);
   // An existing per-user import is not enough: the engine still says untrusted.
   const refused=(cmd,args)=>args[0]==='--init-ca'?{status:0,stdout:'{"ca":"untrusted"}'}:{status:0};
   assert.throws(()=>initializeCertificate(engine,p,refused),/证书导入未完成或被取消/);
 } else if (isLinux) {
   // On Linux the CA is injected via Cursor's argv.json; no system trust store is touched.
   const exec=(cmd,args,options)=>{calls.push({cmd,args,options});if(args[0]==='--init-ca')return {status:0,stdout:'{"ca":"untrusted"}'};return {status:0};};
   // Create the Cursor config dir so atomic() can write argv.json.
   fs.mkdirSync(path.join(p.home,'.config/Cursor'),{recursive:true});
   initializeCertificate(engine,p,exec);
   // No security/certutil calls; the CA is written to argv.json instead.
   assert.equal(calls.some(c=>c.args[0]==='add-trusted-cert'||c.cmd==='powershell'),false);
   const argvFile=path.join(p.home,'.config/Cursor/argv.json');
   assert.ok(fs.existsSync(argvFile),'argv.json was written');
   const argv=JSON.parse(fs.readFileSync(argvFile,'utf8'));
   assert.ok(argv['certificate-authority'],'certificate-authority injected into argv.json');
 } else {
   const exec=(cmd,args,options)=>{calls.push({cmd,args,options});if(args[0]==='--init-ca')return {status:0,stdout:'{"ca":"untrusted"}'};if(args[0]==='add-trusted-cert'){trusted=true;return {status:0};}return {status:trusted?0:1};};
   initializeCertificate(engine,p,exec);
   assert.equal(calls.filter(c=>c.args[0]==='add-trusted-cert').length,1);
   assert.deepEqual(calls.at(-1).args.slice(-2),['-p','ssl']);
   calls.length=0;initializeCertificate(engine,p,exec);assert.equal(calls.some(c=>c.args[0]==='add-trusted-cert'),false);
   trusted=false;assert.throws(()=>initializeCertificate(engine,p,exec,{trust:false}),/尚未受信任/);
   assert.throws(()=>initializeCertificate(engine,p,(cmd,args)=>args[0]==='--init-ca'?{stdout:'{}'}:{status:1}),/信任未完成/);
 }
});

test('service plist escapes paths and uses an installed runtime, independent of nvm and Magpie cache',t=>{
 const p=paths(temp(t));const xml=plistText(p,'/tmp/A & B/runtime','/tmp/A < B/release');
 assert.match(xml,/A &amp; B/);assert.match(xml,/A &lt; B/);assert.doesNotMatch(xml,/nvm|\.cache/);
});

test('a scratch home never writes the Startup entry of the real profile',t=>{
 if (!isWin) return;
 // paths() used to read APPDATA unconditionally, so a test with a temp home
 // overwrote the real Startup script with a path into %TEMP%. The temp tree was
 // deleted when the test finished, so every later login started nothing at all.
 const scratch=paths(temp(t));
 const real=path.join(process.env.APPDATA,'Microsoft/Windows/Start Menu/Programs/Startup',`${label}.vbs`);
 assert.notEqual(scratch.startupScript,real);
 assert.ok(scratch.startupScript.startsWith(scratch.home),'the entry stays inside the scratch home');
 const own=paths(os.homedir());
 assert.match(own.startupScript,/Start Menu[\\/]Programs[\\/]Startup/,'the real profile keeps the real entry');
});

engineTest('complete staging never overwrites an existing running release',t=>{
 const p=paths(temp(t));const fakeRuntime=path.join(p.home,'runtime');fs.writeFileSync(fakeRuntime,'test');
 const one=stage(source,p,version,fakeRuntime),two=stage(source,p,version,fakeRuntime);
 assert.notEqual(one,two);assert.equal(hash(path.join(one,binName)),hash(engine));
 assert.ok(fs.existsSync(path.join(two,'node_modules/jsonc-parser/package.json')));
 const runtimeFile = path.join(two, isWin ? 'bin/runtime.exe' : 'bin/runtime');
 assert.ok(fs.existsSync(runtimeFile));
 if (!isWin) assert.equal(fs.statSync(runtimeFile).mode&0o777,0o755);
});

test('failed activation restores previous launch configuration and restarts previous release',{timeout:15000},async t=>{
 if (isWin) {
   const p=paths(temp(t));
   // Never touch the real Startup folder from a test; Windows can lock it mid-run.
   p.startupScript=path.join(p.home,'AppData/Roaming/Microsoft/Windows/Start Menu/Programs/Startup',`${label}.vbs`);
   const release=stage(source,p,version,process.execPath);
   let ran=false;
   const exec=(cmd,args)=>{if(cmd==='wscript.exe') ran=true; return {status:0};};
   await activate(p,release,'',exec);
   assert.ok(fs.existsSync(p.startupScript));
   assert.equal(ran,true);
 } else if (isLinux) {
   const p=paths(temp(t));fs.mkdirSync(path.dirname(p.systemdUnit),{recursive:true});fs.writeFileSync(p.systemdUnit,'previous');
   const exec=(cmd,args)=>{
     if (args && args.includes('--now')) throw new Error('systemctl failed');
     return {status:0};
   };
   await assert.rejects(activate(p,'/new/release','',exec),/systemctl failed/);
   assert.equal(fs.readFileSync(p.systemdUnit,'utf8'),'previous');
 } else {
   const p=paths(temp(t));fs.mkdirSync(path.dirname(p.plist),{recursive:true});fs.writeFileSync(p.plist,'previous');
   let bootstraps=0;const exec=(cmd,args)=>{if(args[0]==='bootstrap'){bootstraps++;return {status:bootstraps<=5?1:0};}return {status:1};};
   await assert.rejects(activate(p,'/new/release','gui/999',exec),/未能启动/);
   assert.equal(fs.readFileSync(p.plist,'utf8'),'previous');assert.equal(bootstraps,6);
 }
});

engineTest('GitHub installation supports a dependency hoisted by Magpie Bun',t=>{
 const home=temp(t),parent=path.join(home,'node_modules'),plugin=path.join(parent,'magpie-agent-cursor-bridge');
 fs.mkdirSync(plugin,{recursive:true});
 for(const name of fs.readdirSync(source)) {
   // Skip the plugin's own dependencies and the scratch tree a sandboxed run
   // may have created inside the package; copying either recurses into itself.
   if(['node_modules','.git'].includes(name) || name.startsWith(TEST_SCRATCH)) continue;
   fs.cpSync(path.join(source,name),path.join(plugin,name),{recursive:true});
 }
 fs.cpSync(path.dirname(createRequire(import.meta.url).resolve('jsonc-parser/package.json')),path.join(parent,'jsonc-parser'),{recursive:true});
 assert.equal(verifyPackage(plugin).version,version);
 const runtime=path.join(home,'runtime');fs.writeFileSync(runtime,'test');
 const release=stage(plugin,paths(home),version,runtime);
 assert.ok(fs.existsSync(path.join(release,'node_modules/jsonc-parser/package.json')));
});

test('migrateLegacyPlugin removes old plugin names before new registration', t => {
 const home = temp(t);
 const configHome = path.join(home, '.config');
 const legacyDir = path.join(configHome, 'magpie/plugins/node_modules/magpie-agent-cursor-bridge-linux');
 const currentDir = path.join(configHome, 'magpie/plugins/node_modules/grok-build-magpie-bridge');
 const pluginsManifest = path.join(configHome, 'magpie/plugins/package.json');
 fs.mkdirSync(legacyDir, { recursive: true });
 fs.mkdirSync(currentDir, { recursive: true });
 fs.writeFileSync(pluginsManifest, JSON.stringify({
   name: 'magpie-plugins',
   dependencies: {
     'magpie-agent-cursor-bridge-linux': 'github:Ice0828/magpie-agent-cursor-bridge-linux',
     'grok-build-magpie-bridge': 'github:Ice0828/grok-build-magpie-bridge'
   }
 }, null, 2) + '\n');
 const calls = [];
 const exec = (cmd, args) => { calls.push([cmd, args]); return { status: 0 }; };
 const migrated = migrateLegacyPlugin(
   { home },
   { name: 'grok-build-magpie-bridge' },
   { magpie: '/usr/bin/magpie', exec, configHome }
 );
 assert.deepEqual(migrated, ['magpie-agent-cursor-bridge-linux']);
 assert.equal(fs.existsSync(legacyDir), false);
 assert.equal(fs.existsSync(currentDir), true);
 const deps = JSON.parse(fs.readFileSync(pluginsManifest, 'utf8')).dependencies;
 assert.equal('magpie-agent-cursor-bridge-linux' in deps, false);
 assert.equal(deps['grok-build-magpie-bridge'], 'github:Ice0828/grok-build-magpie-bridge');
 assert.deepEqual(calls, [['/usr/bin/magpie', ['plugin', 'rm', 'magpie-agent-cursor-bridge-linux']]]);
});

test('migrateLegacyPlugin prunes the dependency even without a magpie binary', t => {
 const home = temp(t);
 const configHome = path.join(home, '.config');
 const pluginsDir = path.join(configHome, 'magpie/plugins');
 const pluginsManifest = path.join(pluginsDir, 'package.json');
 fs.mkdirSync(pluginsDir, { recursive: true });
 fs.writeFileSync(pluginsManifest, JSON.stringify({
   name: 'magpie-plugins',
   dependencies: {'magpie-agent-cursor-bridge': 'github:Ice0828/magpie-agent-cursor-bridge'}
 }, null, 2) + '\n');
 const migrated = migrateLegacyPlugin({ home }, { name: 'grok-build-magpie-bridge' }, { configHome });
 assert.deepEqual(migrated, ['magpie-agent-cursor-bridge']);
 const deps = JSON.parse(fs.readFileSync(pluginsManifest, 'utf8')).dependencies;
 assert.deepEqual(deps, {});
});
