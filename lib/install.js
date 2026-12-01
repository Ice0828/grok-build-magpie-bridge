import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {createRequire} from 'node:module';
import {atomic,restoreProxy} from './settings.js';
import {processStartTime} from './lock.js';
import {ensurePreloadScript} from './preload.js';
import {installDesktopIntegration} from './desktop.js';
import {LABEL,LEGACY_LABEL,ROOT_DIR,DATA_DIR,LEGACY_ROOT_DIR,LEGACY_DATA_DIR,binaryName} from './paths.js';

export const label=LABEL;
export const payload=['agent.js','bridge.js','install.js','setup.sh','package.json','npm-shrinkwrap.json','lib','bin','icon.svg','icon.png','README.md','LICENSE','THIRD_PARTY_NOTICES.md'];
export function run(command,args,options={}) {
  // windowsHide: the installer is started hidden, so a child console window
  // would otherwise flash on screen for every command it runs.
  const result=spawnSync(command,args,{encoding:'utf8',windowsHide:true,...options});
  if(result.status!==0&&!options.optional) throw new Error(`${path.basename(command)} failed: ${(result.stderr||result.stdout||result.error?.message||'').slice(0,1000)}`);
  return result;
}
export function paths(home) {
  const isWin = process.platform === 'win32';
  const isLinux = process.platform === 'linux';
  // Startup belongs to the profile that owns `home`. Reading APPDATA
  // unconditionally meant a test running with a temp `home` wrote the real
  // Startup entry, and the vbs then pointed at a temp release that was deleted
  // when the test finished. Every later login started nothing, silently.
  const appData = isRealProfile(home)
    ? (process.env.APPDATA || path.join(home, 'AppData/Roaming'))
    : path.join(home, 'AppData/Roaming');
  const startupDir = path.join(appData, 'Microsoft/Windows/Start Menu/Programs/Startup');
  return {
    home,
    label,
    root: path.join(home, '.config', ROOT_DIR),
    target: path.join(home, '.local/share', DATA_DIR),
    plist: isLinux ? null : path.join(home, 'Library/LaunchAgents', label + '.plist'),
    systemdUnit: isLinux ? path.join(home, '.config/systemd/user', `${label}.service`) : null,
    applicationsDir: isLinux ? path.join(home, '.local/share/applications') : null,
    startupScript: isWin ? path.join(startupDir, `${label}.vbs`) : null,
    // The pre-rename layout, migrated by migrateLegacyLayout() before staging.
    legacy: {
      label: LEGACY_LABEL,
      root: path.join(home, '.config', LEGACY_ROOT_DIR),
      target: path.join(home, '.local/share', LEGACY_DATA_DIR),
      plist: isLinux ? null : path.join(home, 'Library/LaunchAgents', LEGACY_LABEL + '.plist'),
      systemdUnit: isLinux ? path.join(home, '.config/systemd/user', `${LEGACY_LABEL}.service`) : null,
      startupScript: isWin ? path.join(startupDir, `${LEGACY_LABEL}.vbs`) : null
    }
  };
}
// True only for the profile this process runs in; a caller may pass any home.
function isRealProfile(home) {
  return path.resolve(home) === path.resolve(os.homedir());
}
function dependencyDirectory(source) {
  const require=createRequire(path.resolve(source,'package.json'));
  const manifest=require.resolve('jsonc-parser/package.json');
  if(JSON.parse(fs.readFileSync(manifest,'utf8')).version!=='3.3.1') throw new Error('jsonc-parser 依赖版本不一致，请重新安装插件');
  return path.dirname(manifest);
}
export function verifyPackage(source,exec=run) {
  dependencyDirectory(source);
  for(const name of payload) fs.accessSync(path.join(source,name),fs.constants.R_OK);
  const manifest=JSON.parse(fs.readFileSync(path.join(source,'package.json'),'utf8'));
  if(!/^\d+\.\d+\.\d+$/.test(manifest.version)) throw new Error('无效的发布版本');
  const isWin = process.platform === 'win32';
  const binName = path.join('bin', binaryName());
  const engine = path.join(source, binName);
  if (!fs.existsSync(engine)) throw new Error(`缺少桥接程序: ${binName}`);
  const actual = createHash('sha256').update(fs.readFileSync(engine)).digest('hex');
  const checksums = JSON.parse(fs.readFileSync(path.join(source,'integrity.json'),'utf8'));
  const isLinux = process.platform === 'linux';
  const platformKey = isWin ? `engine_win32_${process.arch}`
    : isLinux ? `engine_linux_${process.arch}`
    : `engine_darwin_${process.arch}`;
  const expected = checksums[platformKey] || checksums.engine;
  if(expected && expected!==actual) throw new Error('桥接程序校验失败，请重新下载完整安装包');
  // The engine's version is compiled into the native binary, so a JavaScript
  // release cannot change it. integrity.json pins the engine build the package
  // was verified against; only a missing pin still implies a matching release.
  const engineVersion = checksums.engine_version || checksums.version;
  const reported = exec(engine,['--version']).stdout.trim();
  if(engineVersion && reported !== engineVersion) {
    throw new Error(`后台程序版本与安装包不符：期望 ${engineVersion}，实际 ${reported}`);
  }
  return manifest;
}
export function initializeCertificate(engine,p,exec=run,{trust=true}={}) {
  const inspect=()=>{
    const output=exec(engine,['--init-ca'],{env:{...process.env,CURSOR_BYOK_DATA_DIR:path.join(p.root,'data')}});
    return {state:JSON.parse(output.stdout),raw:output.stdout};
  };
  const {state}=inspect();
  const cert=path.join(p.root,'data/ca/ca.crt');
  if (process.platform === 'win32') {
    // The bundled engine answers with its own verdict, so trust is never
    // inferred from a certutil listing. It reads the local machine store: our
    // per-user import leaves it reporting "untrusted", and the bridge then
    // refuses to start even though setup looked successful.
    if (state.ca === 'ready') return state;
    if (!trust) throw new Error('本机证书尚未受信任，请运行初始化并完成证书授权');
    console.log('正在将本地桥接根证书导入受信任根证书库（需要确认管理员提示）...');
    exec('powershell', ['-NoProfile', '-Command', `Start-Process certutil -ArgumentList '-addstore -f Root "${cert}"' -Verb RunAs -Wait`], {optional:true});
    if (inspect().state.ca !== 'ready') {
      throw new Error('证书导入未完成或被取消；请重新运行初始化并在弹窗中选择“是”');
    }
    return inspect().state;
  } else if (process.platform === 'linux') {
    // Cursor on Linux is an Electron app; inject the CA via argv.json,
    // which Cursor reads on startup to pass extra flags to the renderer.
    // No root is required; the file lives in the user's own config directory.
    // Use p.home so test isolation (a temp home) does not touch the real profile.
    const cursorArgvFile = path.join(p.home, '.config/Cursor/argv.json');
    let argv = {};
    try { argv = JSON.parse(fs.readFileSync(cursorArgvFile, 'utf8')); } catch {}
    argv['certificate-authority'] = cert;
    try { atomic(cursorArgvFile, JSON.stringify(argv, null, 2) + '\n'); } catch {}
    if (state.ca !== 'ready') return state;
    return state;
  } else {
    const verify=()=>exec('/usr/bin/security',['verify-cert','-c',cert,'-p','ssl'],{optional:true}).status===0;
    if(!verify()) {
      if(!trust) throw new Error('本机证书尚未受信任，请在终端运行初始化并完成 macOS 授权');
      console.log('正在信任本机生成的桥接证书；macOS 可能要求确认或密码。私钥只保存在本机。');
      exec('/usr/bin/security',['add-trusted-cert','-r','trustRoot','-p','ssl','-k',path.join(p.home,'Library/Keychains/login.keychain-db'),cert],{stdio:'inherit'});
      if(!verify()) throw new Error('证书信任未完成；后台服务尚未安装，可完成授权后重试');
    }
  }
  return state;
}
export function plistText(p,runtime,release) {
  const esc=s=>s.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
  const args=[runtime,path.join(release,'bridge.js'),'supervise'].map(s=>`<string>${esc(s)}</string>`).join('');
  return `<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0"><dict><key>Label</key><string>${p.label || label}</string><key>ProgramArguments</key><array>${args}</array><key>RunAtLoad</key><true/><key>KeepAlive</key><true/><key>ThrottleInterval</key><integer>5</integer><key>ExitTimeOut</key><integer>20</integer><key>Umask</key><integer>63</integer><key>StandardOutPath</key><string>${esc(path.join(p.root,'supervisor.log'))}</string><key>StandardErrorPath</key><string>${esc(path.join(p.root,'supervisor-error.log'))}</string></dict></plist>`;
}
// Generate a systemd user service unit for Linux. The bridge runs as an
// unprivileged user service managed by `systemctl --user`.
export function systemdUnitText(p, runtime, release) {
  const bridge = path.join(release, 'bridge.js');
  return [
    '[Unit]',
    'Description=Cursor Magpie Bridge',
    'After=network.target',
    '',
    '[Service]',
    `ExecStart=${runtime} ${bridge} supervise`,
    'Restart=on-failure',
    'RestartSec=5',
    'UMask=0077',
    `StandardOutput=append:${path.join(p.root, 'supervisor.log')}`,
    `StandardError=append:${path.join(p.root, 'supervisor-error.log')}`,
    'Environment=CURSOR_BRIDGE_ROOT=' + p.root,
    'Environment=CURSOR_BRIDGE_NO_WATCHDOG=1',
    '',
    '[Install]',
    'WantedBy=default.target',
    ''
  ].join('\n');
}
export async function stopJob(p,domain,exec=run) {
  // A migrating install stops the pre-rename unit, so the caller can override
  // the label instead of only ever addressing the current one.
  const unit = p.label || label;
  if (process.platform === 'win32') {
    // Prefer the recorded owner: the pid file can hold a stale number that
    // Windows has since handed to another process, and /T would then kill an
    // unrelated tree. Only a supervisor that still answers as the recorded
    // owner is terminated.
    // The watchdog holds its own lock and outlives the supervisor it guards, so
    // stopping only the supervisor left the previous release's watchdog running
    // for hours, watching a directory that had already been replaced.
    for (const lock of ['watchdog.lock', 'supervisor.lock']) {
      try {
        const owner = JSON.parse(fs.readFileSync(path.join(p.root, lock, 'owner.json'), 'utf8'));
        const pid = Number(owner.pid);
        if (pid > 0 && processStartTime(pid) === owner.start) {
          exec('taskkill', ['/F', '/PID', String(pid)], {optional:true});
        }
      } catch {}
      try { fs.rmSync(path.join(p.root, lock), {recursive:true, force:true}); } catch {}
    }
    if (p.startupScript && fs.existsSync(p.startupScript)) {
      try { fs.unlinkSync(p.startupScript); } catch {}
    }
    return;
  }
  if (process.platform === 'linux') {
    exec('systemctl', ['--user', 'stop', unit], {optional:true});
    exec('systemctl', ['--user', 'disable', unit], {optional:true});
    // Stop watchdog separately; it holds its own lock and outlives the supervisor.
    try {
      const owner = JSON.parse(fs.readFileSync(path.join(p.root, 'watchdog.lock', 'owner.json'), 'utf8'));
      const pid = Number(owner.pid);
      if (pid > 0) { try { process.kill(pid, 'SIGTERM'); } catch {} }
    } catch {}
    try { fs.rmSync(path.join(p.root,'watchdog.lock'),{recursive:true,force:true}); } catch {}
    // Wait for the supervisor to exit before returning to the caller.
    for(let attempt=0;attempt<40;attempt++) {
      let alive=false;
      try {const owner=JSON.parse(fs.readFileSync(path.join(p.root,'supervisor.lock','owner.json'),'utf8'));const pid=Number(owner.pid);if(pid>0){process.kill(pid,0);alive=true;}} catch {}
      if(!alive) return;
      await new Promise(r=>setTimeout(r,500));
    }
    return;
  }
  exec('/bin/launchctl',['bootout',`${domain}/${unit}`],{optional:true});
  // The watchdog is a separate detached process with its own lock, so booting
  // the job out does not stop it.
  try {
    const owner = JSON.parse(fs.readFileSync(path.join(p.root, 'watchdog.lock', 'owner.json'), 'utf8'));
    const pid = Number(owner.pid);
    if (pid > 0) { try { process.kill(pid, 'SIGTERM'); } catch {} }
  } catch {}
  try { fs.rmSync(path.join(p.root,'watchdog.lock'),{recursive:true,force:true}); } catch {}
  for(let attempt=0;attempt<40;attempt++) {
    const registered=exec('/bin/launchctl',['print',`${domain}/${unit}`],{optional:true}).status===0;
    let alive=false;
    try {const pid=Number(fs.readFileSync(path.join(p.root,'supervisor.lock/pid'),'utf8'));if(pid>0){process.kill(pid,0);alive=true;}} catch {}
    if(!registered&&!alive) return;
    await new Promise(r=>setTimeout(r,500));
  }
  throw new Error('旧桥接尚未停止，请稍后重试安装');
}
export async function bootstrap(p,domain,exec=run) {
  for(let attempt=0;attempt<5;attempt++) {
    if(exec('/bin/launchctl',['bootstrap',domain,p.plist],{optional:true}).status===0) return;
    if(attempt<4) await new Promise(r=>setTimeout(r,1000));
  }
  throw new Error('macOS 未能启动后台桥接');
}
// Stage a complete immutable copy before stopping the working service. Never overwrite a running executable.
export function stage(source,p,version,runtime) {
  fs.mkdirSync(path.join(p.target,'releases'),{recursive:true,mode:0o700});
  const release=fs.mkdtempSync(path.join(p.target,'releases',version+'-'));
  const isWin = process.platform === 'win32';
  try {
    for(const name of [...payload,'integrity.json']) {
      const srcPath = path.join(source, name);
      if (fs.existsSync(srcPath)) {
        fs.cpSync(srcPath, path.join(release, name), {recursive:true, dereference:true});
      }
    }
    fs.cpSync(dependencyDirectory(source), path.join(release,'node_modules/jsonc-parser'), {recursive:true, dereference:true});
    const binName = path.join('bin', binaryName());
    if (!isWin && fs.existsSync(path.join(release, binName))) fs.chmodSync(path.join(release, binName), 0o755);
    const runtimeName = isWin ? 'bin/runtime.exe' : 'bin/runtime';
    fs.copyFileSync(runtime, path.join(release, runtimeName));
    if (!isWin) fs.chmodSync(path.join(release, runtimeName), 0o755);
    return release;
  } catch(e) {fs.rmSync(release,{recursive:true,force:true});throw e;}
}
export async function activate(p,release,domain,exec=run) {
  const isWin = process.platform === 'win32';
  const unit = p.label || label;
  await stopJob(p,domain,exec);
  restoreProxy(path.join(p.root,'settings-journal.json'));
  if (isWin) {
    ensurePreloadScript(p.root);
    installDesktopIntegration(p, { exec });
    const runtime = path.join(release, 'bin', 'runtime.exe');
    const bridgeScript = path.join(release, 'bridge.js');
    const vbsContent = [
      'Set WshShell = CreateObject("WScript.Shell")',
      `WshShell.Run """${runtime}"" ""${bridgeScript}"" supervise", 0, False`,
      ''
    ].join('\r\n');
    atomic(p.startupScript, vbsContent);
    // A startup entry that does not name this release means the next login
    // starts the previous build; saying so now beats discovering it later.
    const written = fs.existsSync(p.startupScript) ? fs.readFileSync(p.startupScript, 'utf8') : '';
    if (!written.includes(release)) throw new Error(`启动项未指向本次发布：${p.startupScript}`);
    exec('wscript.exe', [p.startupScript]);
    console.log('Windows 后台桥接服务已启动并在后台持续运行。');
  } else if (process.platform === 'linux') {
    // Register and start the bridge as a systemd user service. The unit file
    // is written atomically so a partial write never leaves a broken service.
    ensurePreloadScript(p.root);
    installDesktopIntegration(p, { exec });
    fs.mkdirSync(path.dirname(p.systemdUnit), {recursive:true, mode:0o700});
    const runtime = path.join(release, 'bin', 'runtime');
    const previous = fs.existsSync(p.systemdUnit) ? fs.readFileSync(p.systemdUnit, 'utf8') : null;
    atomic(p.systemdUnit, systemdUnitText(p, runtime, release));
    try {
      exec('systemctl', ['--user', 'daemon-reload']);
      exec('systemctl', ['--user', 'enable', '--now', unit]);
    } catch (error) {
      await stopJob(p, domain, exec);
      if (previous !== null) {
        atomic(p.systemdUnit, previous);
        exec('systemctl', ['--user', 'daemon-reload'], {optional:true});
        exec('systemctl', ['--user', 'enable', '--now', unit], {optional:true});
      } else {
        try { fs.unlinkSync(p.systemdUnit); } catch {}
      }
      throw error;
    }
    console.log('Linux 后台桥接服务已通过 systemd --user 启动并设置自启。');
    return;
  } else {
    ensurePreloadScript(p.root);
    installDesktopIntegration(p, { exec });
    const previous=fs.existsSync(p.plist)?fs.readFileSync(p.plist,'utf8'):null;
    atomic(p.plist,plistText(p,path.join(release,'bin/runtime'),release));
    try {await bootstrap(p,domain,exec);} catch(error) {
      await stopJob(p,domain,exec);
      if(previous!==null) {atomic(p.plist,previous);await bootstrap(p,domain,exec);}
      else fs.unlinkSync(p.plist);
      throw error;
    }
  }
}

export const LEGACY_PACKAGE_NAMES = [
  'magpie-agent-cursor-bridge-linux',
  'magpie-agent-cursor-bridge'
];

/**
 * Drops one dependency entry from a Magpie plugins manifest. Deleting the
 * installed directory alone is not enough: Magpie installs from these
 * dependencies, so `magpie plugin update` would put the old package back and
 * the duplicate agent would return on the next update.
 */
function removePluginDependency(manifestPath, name) {
  let data;
  try { data = JSON.parse(fs.readFileSync(manifestPath, 'utf8')); } catch { return false; }
  if (!data.dependencies || !Object.prototype.hasOwnProperty.call(data.dependencies, name)) return false;
  delete data.dependencies[name];
  try { atomic(manifestPath, JSON.stringify(data, null, 2) + '\n'); } catch { return false; }
  return true;
}

/**
 * Removes legacy plugin registrations left behind before the package rename so
 * Magpie does not load duplicate cursor-bridge agents.
 */
export function migrateLegacyPlugin(p, manifest, { magpie = null, exec = run, configHome = null } = {}) {
  const resolvedConfigHome = configHome || process.env.XDG_CONFIG_HOME || path.join(p.home, '.config');
  const pluginRoots = [
    path.join(resolvedConfigHome, 'magpie/plugins/node_modules'),
    path.join(p.home, 'Desktop/data/plugins/node_modules')
  ];
  const pluginManifests = [
    path.join(resolvedConfigHome, 'magpie/plugins/package.json'),
    path.join(p.home, 'Desktop/data/plugins/package.json')
  ];
  const migrated = [];
  for (const oldName of LEGACY_PACKAGE_NAMES) {
    if (oldName === manifest.name) continue;
    let found = false;
    for (const root of pluginRoots) {
      const legacyPath = path.join(root, oldName);
      try {
        const stat = fs.lstatSync(legacyPath);
        if (stat) {
          found = true;
          if (magpie) {
            try { exec(magpie, ['plugin', 'rm', oldName], { optional: true }); } catch {}
          }
          try { fs.rmSync(legacyPath, { recursive: true, force: true }); } catch {}
        }
      } catch {}
    }
    for (const manifestPath of pluginManifests) {
      if (removePluginDependency(manifestPath, oldName)) found = true;
    }
    if (found) migrated.push(oldName);
  }
  return migrated;
}

// State a user cannot recreate: the CA the bridge signs with, the journals that
// restore settings.json and the desktop entries, and the Magpie connection.
const LEGACY_STATE_FILES = [
  'connection.json',
  'settings-journal.json',
  'desktop-journal.json',
  'wired.flag',
  'effective.json',
  'autostart.log'
];

function exists(value) {
  return Boolean(value) && fs.existsSync(value);
}

// rename keeps permissions and is atomic inside one file system. The copy is a
// fallback for a home whose config and data directories sit on different mounts.
function moveIfAbsent(from, to) {
  if (!exists(from) || exists(to)) return false;
  if (path.resolve(from) === path.resolve(to)) return false;
  fs.mkdirSync(path.dirname(to), { recursive: true, mode: 0o700 });
  try {
    fs.renameSync(from, to);
    return true;
  } catch (error) {
    if (error.code !== 'EXDEV') throw error;
    fs.cpSync(from, to, { recursive: true, dereference: true });
    return true;
  }
}

// Both trees can exist when a setup failed after creating the new root. Copy
// only what the new tree is missing; never overwrite newer state, never delete.
function mergeMissing(fromDir, toDir) {
  const merged = [];
  for (const name of [...LEGACY_STATE_FILES, 'data']) {
    const from = path.join(fromDir, name);
    const to = path.join(toDir, name);
    if (!exists(from) || exists(to)) continue;
    try {
      fs.mkdirSync(path.dirname(to), { recursive: true, mode: 0o700 });
      fs.cpSync(from, to, { recursive: true, dereference: true });
      merged.push(name);
    } catch {}
  }
  return merged;
}

/**
 * Moves an install created before the 0.4.1 rename onto the current names:
 * stop and remove the old unit, then move the config root and the release root.
 * Idempotent; it never deletes state a user would have to recreate.
 */
export async function migrateLegacyLayout(p, { domain = '', exec = run, platform = process.platform } = {}) {
  const legacy = p.legacy;
  const result = { moved: [], merged: [], stopped: false };
  if (!legacy) return result;
  const present = exists(legacy.root) || exists(legacy.target)
    || exists(legacy.systemdUnit) || exists(legacy.plist) || exists(legacy.startupScript);
  if (!present) return result;

  // Nothing may keep running from a tree that is about to move: the unit's
  // ExecStart and the supervisor lock both point inside it.
  const legacyP = {
    ...p,
    label: legacy.label,
    root: legacy.root,
    target: legacy.target,
    startupScript: legacy.startupScript,
    systemdUnit: legacy.systemdUnit,
    plist: legacy.plist
  };
  if (platform === 'win32' || exists(legacy.systemdUnit) || exists(legacy.plist)) {
    await stopJob(legacyP, domain, exec);
    result.stopped = true;
  }
  if (platform === 'linux') {
    if (exists(legacy.systemdUnit)) {
      try { fs.unlinkSync(legacy.systemdUnit); } catch {}
      try { fs.unlinkSync(path.join(p.home, '.config/systemd/user/default.target.wants', `${legacy.label}.service`)); } catch {}
      exec('systemctl', ['--user', 'daemon-reload'], { optional: true });
    }
  } else if (exists(legacy.plist)) {
    try { fs.unlinkSync(legacy.plist); } catch {}
  }

  if (moveIfAbsent(legacy.root, p.root)) result.moved.push(legacy.root);
  else if (exists(legacy.root) && exists(p.root)) result.merged.push(...mergeMissing(legacy.root, p.root));

  if (moveIfAbsent(legacy.target, p.target)) result.moved.push(legacy.target);
  else if (exists(legacy.target) && exists(p.target)) result.merged.push(...mergeMissing(legacy.target, p.target));

  return result;
}

/**
 * Prune historical staged releases to free disk space, retaining only the active release.
 */
export function pruneReleases(p, keepRelease) {
  try {
    const releasesDir = path.join(p.target, 'releases');
    if (!fs.existsSync(releasesDir)) return;
    const entries = fs.readdirSync(releasesDir);
    const keepBase = path.basename(keepRelease || '');
    for (const entry of entries) {
      if (entry && entry !== keepBase) {
        try {
          fs.rmSync(path.join(releasesDir, entry), { recursive: true, force: true });
        } catch {}
      }
    }
  } catch {}
}
