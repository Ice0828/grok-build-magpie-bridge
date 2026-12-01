import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { document } from './settings.js';
import { PRELOAD_FILENAME } from './preload.js';
import { DESKTOP_MARKER, LAUNCHER_NAME } from './desktop.js';

function readJsonSafe(file) {
  try {
    if (!fs.existsSync(file)) return null;
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

export function probeTcp(port, host = '127.0.0.1', timeoutMs = 800) {
  return new Promise((resolve) => {
    if (!(port > 0)) return resolve(false);
    const socket = net.createConnection({ host, port });
    const done = (ok) => {
      try { socket.destroy(); } catch {}
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

function defaultCursorPackagePaths(home) {
  if (process.platform === 'linux') {
    return ['/usr/share/cursor/resources/app/package.json'];
  }
  if (process.platform === 'darwin') {
    return [
      '/Applications/Grok Build.app/Contents/Resources/app/package.json',
      '/Applications/Cursor.app/Contents/Resources/app/package.json'
    ];
  }
  const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData/Local');
  return [
    path.join(localAppData, 'Programs/cursor/resources/app/package.json'),
    path.join(localAppData, 'Programs/Grok Build/resources/app/package.json')
  ];
}

function defaultSettingsPath(home) {
  if (process.env.CURSOR_BRIDGE_SETTINGS) return process.env.CURSOR_BRIDGE_SETTINGS;
  if (process.platform === 'win32') {
    return path.join(process.env.APPDATA || path.join(home, 'AppData/Roaming'), 'Cursor/User/settings.json');
  }
  if (process.platform === 'darwin') {
    return path.join(home, 'Library/Application Support/Cursor/User/settings.json');
  }
  return path.join(home, '.config/Cursor/User/settings.json');
}

function inspectLinuxDaemon(home) {
  const result = { pids: [], envHasProxy: null, envHasPreload: null, lastDaemonError: null };
  try {
    const entries = fs.readdirSync('/proc');
    for (const entry of entries) {
      if (!/^\d+$/.test(entry)) continue;
      try {
        const cmdline = fs.readFileSync(`/proc/${entry}/cmdline`, 'utf8').replace(/\0/g, ' ');
        if (!cmdline.includes('daemon.cjs') && !cmdline.includes('agent-harness.cjs')) continue;
        result.pids.push(Number(entry));
        const envText = fs.readFileSync(`/proc/${entry}/environ`, 'utf8');
        const vars = envText.split('\0');
        result.envHasProxy = vars.some((v) => v.startsWith('HTTPS_PROXY=http://127.0.0.1:') || v.startsWith('HTTPS_PROXY=http://localhost:'));
        result.envHasPreload = vars.some((v) => v.startsWith('NODE_OPTIONS=') && v.includes(PRELOAD_FILENAME));
      } catch {}
    }
  } catch {}

  const daemonLog = path.join(home, '.grok/agent-host-daemon/daemon.log');
  try {
    if (fs.existsSync(daemonLog)) {
      const tail = fs.readFileSync(daemonLog, 'utf8').slice(-8192).split(/\r?\n/).reverse();
      const errLine = tail.find((l) => /ConnectError|not_found|permission_denied|ECONNREFUSED|Error:/i.test(l));
      if (errLine) result.lastDaemonError = errLine.slice(0, 220);
    }
  } catch {}

  return result;
}

export async function collectDiagnostics({
  p,
  source,
  settingsPath = null,
  cursorPkgPaths = null,
  tcpProbe = probeTcp
}) {
  const pkg = readJsonSafe(path.join(source, 'package.json')) || {};
  const status = readJsonSafe(path.join(p.root, 'status.json'));
  const owner = readJsonSafe(path.join(p.root, 'supervisor.lock/owner.json'));
  const caCert = path.join(p.root, 'data/ca/ca.crt');
  const preloadFile = path.join(p.root, PRELOAD_FILENAME);

  let proxyPort = 52407;
  if (status?.proxy) {
    try { proxyPort = Number(new URL(status.proxy).port) || proxyPort; } catch {}
  }
  const portReachable = await tcpProbe(proxyPort);

  let supervisorAlive = false;
  if (owner?.pid > 0) {
    try { process.kill(Number(owner.pid), 0); supervisorAlive = true; } catch {}
  }

  let cursorVersion = null;
  let cursorProduct = null;
  for (const candidate of (cursorPkgPaths || defaultCursorPackagePaths(p.home))) {
    const data = readJsonSafe(candidate);
    if (data?.version) {
      cursorVersion = data.version;
      cursorProduct = data.name || null;
      break;
    }
  }

  const resolvedSettings = settingsPath || defaultSettingsPath(p.home);
  let settingsInfo = { exists: fs.existsSync(resolvedSettings), httpProxy: null, disableHttp2: null };
  if (settingsInfo.exists) {
    try {
      const { data } = document(resolvedSettings);
      settingsInfo.httpProxy = data['http.proxy'] ?? null;
      settingsInfo.disableHttp2 = data['cursor.general.disableHttp2'] ?? null;
    } catch {
      settingsInfo.parseError = true;
    }
  }

  let argvCaMatches = null;
  if (process.platform === 'linux') {
    const argv = readJsonSafe(path.join(p.home, '.config/Cursor/argv.json'));
    argvCaMatches = argv ? argv['certificate-authority'] === caCert : false;
  }

  const appsDir = p.applicationsDir || path.join(p.home, '.local/share/applications');
  const desktopFile = path.join(appsDir, 'cursor.desktop');
  const desktopManaged = process.platform === 'linux'
    ? (fs.existsSync(desktopFile) && fs.readFileSync(desktopFile, 'utf8').includes(DESKTOP_MARKER))
    : null;

  const launcherPath = process.platform === 'linux'
    ? path.join(p.target, 'bin', LAUNCHER_NAME)
    : process.platform === 'darwin'
      ? path.join(p.home, 'Applications', 'Grok Build (Magpie Bridge).app')
      : path.join(p.target, 'bin', 'cursor-launch.vbs');

  const linuxDaemon = process.platform === 'linux' ? inspectLinuxDaemon(p.home) : null;

  return {
    plugin: { name: pkg.name || null, version: pkg.version || null },
    runtime: { platform: process.platform, arch: process.arch, node: process.version },
    cursor: { version: cursorVersion, product: cursorProduct },
    bridge: {
      state: status?.state || 'missing',
      proxy: status?.proxy || null,
      backend: status?.backend || null,
      supervisorAlive,
      portReachable
    },
    ca: { exists: fs.existsSync(caCert), path: caCert, argvCaMatches },
    settings: settingsInfo,
    injection: {
      preloadExists: fs.existsSync(preloadFile),
      launcherExists: fs.existsSync(launcherPath),
      desktopManaged,
      linuxDaemon
    }
  };
}

export function formatDoctorReport(d) {
  const lines = [];
  const tag = (ok, warn = false) => (ok ? '[OK]' : warn ? '[WARN]' : '[FAIL]');
  lines.push(`grok-build-magpie-bridge v${d.plugin.version || '?'} (${d.runtime.platform}/${d.runtime.arch}, Node ${d.runtime.node})`);
  lines.push(`Cursor: ${d.cursor.version ? `${d.cursor.product || 'cursor'} ${d.cursor.version}` : 'not detected'}`);
  lines.push(`${tag(d.bridge.state === 'connected' && d.bridge.portReachable)} Bridge: state=${d.bridge.state}, supervisor=${d.bridge.supervisorAlive ? 'alive' : 'down'}, port=${d.bridge.portReachable ? 'listening' : 'unreachable'}${d.bridge.proxy ? ` (${d.bridge.proxy})` : ''}`);
  lines.push(`${tag(d.ca.exists)} CA cert: ${d.ca.exists ? 'present' : 'missing'}${d.ca.argvCaMatches !== null ? `, argv.json=${d.ca.argvCaMatches ? 'ok' : 'mismatch'}` : ''}`);
  lines.push(`${tag(Boolean(d.settings.httpProxy), true)} Cursor settings.json: http.proxy=${d.settings.httpProxy || 'unset'}, disableHttp2=${d.settings.disableHttp2 ?? 'unset'}`);
  lines.push(`${tag(d.injection.preloadExists && d.injection.launcherExists, true)} Injection: preload=${d.injection.preloadExists ? 'ok' : 'missing'}, launcher=${d.injection.launcherExists ? 'ok' : 'missing'}${d.injection.desktopManaged !== null ? `, desktop=${d.injection.desktopManaged ? 'managed' : 'unmanaged'}` : ''}`);
  if (d.injection.linuxDaemon) {
    const ld = d.injection.linuxDaemon;
    if (ld.pids.length > 0) {
      const ok = Boolean(ld.envHasProxy && ld.envHasPreload);
      lines.push(`${tag(ok, !ok)} grok-agents (PID ${ld.pids.join(',')}): envProxy=${ld.envHasProxy}, envPreload=${ld.envHasPreload}`);
      if (!ok) {
        lines.push('  -> Hint: Restart Grok Build from your app launcher (or stop idle grok-agents) so it picks up the bridge environment.');
      }
    } else {
      lines.push('[OK] grok-agents: not running (will inherit bridge env on next Grok Build launch)');
    }
    if (ld.lastDaemonError) {
      lines.push(`[WARN] Recent daemon.log error: ${ld.lastDaemonError}`);
    }
  }
  return lines.join('\n');
}
