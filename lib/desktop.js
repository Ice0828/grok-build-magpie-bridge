import fs from 'node:fs';
import path from 'node:path';
import { atomic } from './settings.js';
import { PRELOAD_FILENAME } from './preload.js';

export const LAUNCHER_NAME = 'cursor-launch';
export const DESKTOP_MARKER = '# managed-by: grok-build-magpie-bridge';
// Entries written before the rename still carry the old marker; treating them
// as user files would restore a bridge launcher on uninstall.
export const LEGACY_DESKTOP_MARKER = '# managed-by: magpie-cursor-bridge';
export const DESKTOP_FILES = ['cursor.desktop', 'cursor-url-handler.desktop'];
export const DEFAULT_SYSTEM_APPS_DIR = '/usr/share/applications';

export function isManagedDesktop(content) {
  return content.includes(DESKTOP_MARKER) || content.includes(LEGACY_DESKTOP_MARKER);
}

// An older release's launcher is not a fallback target: exec'ing it would run
// a bridge wrapper as if it were Cursor.
function isBridgeLauncher(value, launcherPath) {
  if (typeof value !== 'string') return false;
  if (value === launcherPath) return true;
  return /(?:^|[\\/])bin[\\/]cursor-launch(?:\.vbs)?$/.test(value);
}

/**
 * Splits a .desktop Exec= value into { executable, rest } preserving trailing arguments.
 */
function splitExecCommand(execValue) {
  const trimmed = execValue.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('"')) {
    const endQuote = trimmed.indexOf('"', 1);
    if (endQuote === -1) return null;
    return {
      executable: trimmed.slice(1, endQuote),
      rest: trimmed.slice(endQuote + 1).trimStart()
    };
  }
  const spaceIdx = trimmed.search(/\s/);
  if (spaceIdx === -1) return { executable: trimmed, rest: '' };
  return {
    executable: trimmed.slice(0, spaceIdx),
    rest: trimmed.slice(spaceIdx + 1).trimStart()
  };
}

/**
 * Rewrites Exec= lines in a .desktop file to invoke `launcherPath` while preserving arguments.
 * Returns { content, originalExec }.
 */
export function rewriteDesktopEntry(content, launcherPath) {
  const quotedLauncher = launcherPath.includes(' ') ? `"${launcherPath}"` : launcherPath;
  let originalExec = null;
  const lines = content.split(/\r?\n/);
  const updated = lines.map(line => {
    if (!/^Exec=/.test(line)) return line;
    const raw = line.slice(5);
    const parsed = splitExecCommand(raw);
    if (!parsed) return line;
    if (!originalExec && parsed.executable !== launcherPath) {
      originalExec = parsed.executable;
    }
    return parsed.rest ? `Exec=${quotedLauncher} ${parsed.rest}` : `Exec=${quotedLauncher}`;
  });
  const marked = updated.filter(line => line !== LEGACY_DESKTOP_MARKER);
  if (!marked.includes(DESKTOP_MARKER)) {
    marked.push(DESKTOP_MARKER);
  }
  return {
    content: marked.join('\n').replace(/\n*$/, '\n'),
    originalExec
  };
}

/**
 * Generates the POSIX /bin/sh wrapper script that injects bridge proxy/CA/preload env
 * into Cursor (and its child grok-agents daemon) only when the bridge is connected.
 */
export function cursorLauncherText(p, defaultExec = '/usr/share/cursor/cursor') {
  const esc = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
  return `#!/bin/sh
# Managed by grok-build-magpie-bridge. Launches Cursor with bridge proxy/CA/preload when connected.
set -eu

BRIDGE_ROOT="\${CURSOR_BRIDGE_ROOT:-${p.root}}"
DEFAULT_CURSOR=${esc(defaultExec || '/usr/share/cursor/cursor')}
SELF_PATH=${esc(path.join(p.target, 'bin', LAUNCHER_NAME))}

resolve_cursor() {
  if [ -n "$DEFAULT_CURSOR" ] && [ "$DEFAULT_CURSOR" != "$SELF_PATH" ] && [ -x "$DEFAULT_CURSOR" ]; then
    printf '%s\\n' "$DEFAULT_CURSOR"
    return 0
  fi
  for candidate in /usr/share/cursor/cursor /usr/bin/cursor /opt/cursor/cursor /usr/local/bin/cursor; do
    if [ "$candidate" != "$SELF_PATH" ] && [ -x "$candidate" ]; then
      printf '%s\\n' "$candidate"
      return 0
    fi
  done
  echo "cursor-launch: could not locate Cursor executable" >&2
  return 1
}

CURSOR_BIN="$(resolve_cursor)"
STATUS_FILE="$BRIDGE_ROOT/status.json"
CA_FILE="$BRIDGE_ROOT/data/ca/ca.crt"
PRELOAD_FILE="$BRIDGE_ROOT/${PRELOAD_FILENAME}"

if [ -r "$STATUS_FILE" ]; then
  STATE="$(sed -n 's/.*"state":[[:space:]]*"\\([^"]*\\)".*/\\1/p' "$STATUS_FILE" | head -n 1)"
  PROXY="$(sed -n 's/.*"proxy":[[:space:]]*"\\([^"]*\\)".*/\\1/p' "$STATUS_FILE" | head -n 1)"
  if [ "$STATE" = "connected" ]; then
    case "$PROXY" in
      http://127.0.0.1:*|http://localhost:*)
        export HTTPS_PROXY="$PROXY"
        export HTTP_PROXY="$PROXY"
        export NODE_USE_ENV_PROXY=1
        case ",\${NO_PROXY:-}," in
          *,127.0.0.1,*) ;;
          *) export NO_PROXY="\${NO_PROXY:+\$NO_PROXY,}127.0.0.1,localhost,::1" ;;
        esac
        if [ -r "$CA_FILE" ]; then
          export NODE_EXTRA_CA_CERTS="$CA_FILE"
        fi
        if [ -r "$PRELOAD_FILE" ]; then
          case " \${NODE_OPTIONS:-} " in
            *"$PRELOAD_FILE"*) ;;
            *)
              case "$PRELOAD_FILE" in
                *" "*) export NODE_OPTIONS="\${NODE_OPTIONS:+\$NODE_OPTIONS }--require=\\"$PRELOAD_FILE\\"" ;;
                *) export NODE_OPTIONS="\${NODE_OPTIONS:+\$NODE_OPTIONS }--require=$PRELOAD_FILE" ;;
              esac
              ;;
          esac
        fi
        ;;
    esac
  fi
fi

exec "$CURSOR_BIN" "$@"
`;
}

export function macosAppLauncherText(p) {
  const esc = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
  return `#!/bin/sh
# Managed by grok-build-magpie-bridge. Experimental macOS launcher for Grok Build / Cursor.
set -eu

BRIDGE_ROOT="\${CURSOR_BRIDGE_ROOT:-${p.root}}"
STATUS_FILE="$BRIDGE_ROOT/status.json"
CA_FILE="$BRIDGE_ROOT/data/ca/ca.crt"
PRELOAD_FILE="$BRIDGE_ROOT/${PRELOAD_FILENAME}"

CURSOR_BIN=""
for candidate in \\
  "/Applications/Grok Build.app/Contents/MacOS/Grok Build" \\
  "/Applications/Grok Build.app/Contents/MacOS/Cursor" \\
  "/Applications/Cursor.app/Contents/MacOS/Cursor"; do
  if [ -x "$candidate" ]; then
    CURSOR_BIN="$candidate"
    break
  fi
done
if [ -z "$CURSOR_BIN" ]; then
  echo "Grok Build / Cursor app not found in /Applications" >&2
  exit 1
fi

if [ -r "$STATUS_FILE" ]; then
  STATE="$(sed -n 's/.*"state":[[:space:]]*"\\([^"]*\\)".*/\\1/p' "$STATUS_FILE" | head -n 1)"
  PROXY="$(sed -n 's/.*"proxy":[[:space:]]*"\\([^"]*\\)".*/\\1/p' "$STATUS_FILE" | head -n 1)"
  if [ "$STATE" = "connected" ]; then
    case "$PROXY" in
      http://127.0.0.1:*|http://localhost:*)
        export HTTPS_PROXY="$PROXY"
        export HTTP_PROXY="$PROXY"
        export NODE_USE_ENV_PROXY=1
        case ",\${NO_PROXY:-}," in
          *,127.0.0.1,*) ;;
          *) export NO_PROXY="\${NO_PROXY:+\$NO_PROXY,}127.0.0.1,localhost,::1" ;;
        esac
        if [ -r "$CA_FILE" ]; then
          export NODE_EXTRA_CA_CERTS="$CA_FILE"
        fi
        if [ -r "$PRELOAD_FILE" ]; then
          case " \${NODE_OPTIONS:-} " in
            *"$PRELOAD_FILE"*) ;;
            *)
              case "$PRELOAD_FILE" in
                *" "*) export NODE_OPTIONS="\${NODE_OPTIONS:+\$NODE_OPTIONS }--require=\\"$PRELOAD_FILE\\"" ;;
                *) export NODE_OPTIONS="\${NODE_OPTIONS:+\$NODE_OPTIONS }--require=$PRELOAD_FILE" ;;
              esac
              ;;
          esac
        fi
        ;;
    esac
  fi
fi

exec "$CURSOR_BIN" "$@"
`;
}

export function macosAppPlistText() {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleExecutable</key>
  <string>launch</string>
  <key>CFBundleIdentifier</key>
  <string>local.magpie.grok-build-bridge.launcher</string>
  <key>CFBundleName</key>
  <string>Grok Build (Magpie Bridge)</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleVersion</key>
  <string>1.0</string>
</dict>
</plist>
`;
}

export function windowsLauncherVbsText(p) {
  const esc = (s) => String(s).replace(/"/g, '""');
  return `' Managed by grok-build-magpie-bridge. Experimental Windows launcher for Grok Build / Cursor.
Option Explicit
Dim fso, shell, procEnv, bridgeRoot, localAppData, cursorExe, candidates, c
Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")
Set procEnv = shell.Environment("PROCESS")

bridgeRoot = procEnv("CURSOR_BRIDGE_ROOT")
If bridgeRoot = "" Then bridgeRoot = "${esc(p.root)}"
localAppData = shell.ExpandEnvironmentStrings("%LOCALAPPDATA%")

cursorExe = ""
candidates = Array( _
  localAppData & "\\Programs\\cursor\\Cursor.exe", _
  localAppData & "\\Programs\\Grok Build\\Grok Build.exe", _
  localAppData & "\\Programs\\Grok Build\\Cursor.exe" _
)
For Each c In candidates
  If fso.FileExists(c) Then
    cursorExe = c
    Exit For
  End If
Next

If cursorExe = "" Then
  WScript.Echo "Cursor / Grok Build executable not found under %LOCALAPPDATA%\\Programs"
  WScript.Quit 1
End If

Dim statusFile, caFile, preloadFile
statusFile = bridgeRoot & "\\status.json"
caFile = bridgeRoot & "\\data\\ca\\ca.crt"
preloadFile = bridgeRoot & "\\${PRELOAD_FILENAME}"

If fso.FileExists(statusFile) Then
  Dim txt, reState, reProxy, mState, mProxy, stateVal, proxyVal
  txt = fso.OpenTextFile(statusFile, 1).ReadAll
  Set reState = New RegExp
  reState.Pattern = """state""\\s*:\\s*""([^""]+)"""
  Set mState = reState.Execute(txt)
  Set reProxy = New RegExp
  reProxy.Pattern = """proxy""\\s*:\\s*""([^""]+)"""
  Set mProxy = reProxy.Execute(txt)
  If mState.Count > 0 And mProxy.Count > 0 Then
    stateVal = mState(0).SubMatches(0)
    proxyVal = mProxy(0).SubMatches(0)
    If stateVal = "connected" And (Left(proxyVal, 17) = "http://127.0.0.1:" Or Left(proxyVal, 17) = "http://localhost:") Then
      procEnv("HTTPS_PROXY") = proxyVal
      procEnv("HTTP_PROXY") = proxyVal
      procEnv("NO_PROXY") = "127.0.0.1,localhost,::1"
      procEnv("NODE_USE_ENV_PROXY") = "1"
      If fso.FileExists(caFile) Then procEnv("NODE_EXTRA_CA_CERTS") = caFile
      If fso.FileExists(preloadFile) Then
        Dim curOpts
        curOpts = procEnv("NODE_OPTIONS")
        If InStr(curOpts, preloadFile) = 0 Then
          If curOpts <> "" Then curOpts = curOpts & " "
          procEnv("NODE_OPTIONS") = curOpts & "--require=""" & preloadFile & """"
        End If
      End If
    End If
  End If
End If

Dim args, i
args = ""
For i = 0 To WScript.Arguments.Count - 1
  args = args & " """ & WScript.Arguments(i) & """"
Next
shell.Run """" & cursorExe & """" & args, 1, False
`;
}

export function installDesktopIntegration(p, { systemAppsDir = DEFAULT_SYSTEM_APPS_DIR, exec = null, platform = process.platform } = {}) {
  if (platform === 'darwin') {
    const appDir = path.join(p.home, 'Applications', 'Grok Build (Magpie Bridge).app');
    const macosDir = path.join(appDir, 'Contents', 'MacOS');
    const launchFile = path.join(macosDir, 'launch');
    const plistFile = path.join(appDir, 'Contents', 'Info.plist');
    atomic(launchFile, macosAppLauncherText(p));
    fs.chmodSync(launchFile, 0o755);
    atomic(plistFile, macosAppPlistText());
    return { launcherPath: launchFile, installed: [appDir] };
  }
  if (platform === 'win32') {
    const launcherPath = path.join(p.target, 'bin', 'cursor-launch.vbs');
    atomic(launcherPath, windowsLauncherVbsText(p));
    return { launcherPath, installed: [launcherPath] };
  }
  if (platform !== 'linux') return { installed: [] };
  const binDir = path.join(p.target, 'bin');
  const launcherPath = path.join(binDir, LAUNCHER_NAME);
  const appsDir = p.applicationsDir || path.join(p.home, '.local/share/applications');
  const journalFile = path.join(p.root, 'desktop-journal.json');

  let existingJournal = {};
  try {
    if (fs.existsSync(journalFile)) {
      existingJournal = JSON.parse(fs.readFileSync(journalFile, 'utf8'));
    }
  } catch {}

  let detectedExec = null;
  const installed = [];
  const journalEntries = { ...(existingJournal.entries || {}) };

  fs.mkdirSync(appsDir, { recursive: true, mode: 0o755 });

  for (const name of DESKTOP_FILES) {
    const sysFile = path.join(systemAppsDir, name);
    if (!fs.existsSync(sysFile)) continue;
    const sysContent = fs.readFileSync(sysFile, 'utf8');
    const { content: rewritten, originalExec } = rewriteDesktopEntry(sysContent, launcherPath);
    if (!detectedExec && originalExec && !isBridgeLauncher(originalExec, launcherPath)) detectedExec = originalExec;

    const userFile = path.join(appsDir, name);
    if (!journalEntries[name]) {
      if (fs.existsSync(userFile)) {
        const prev = fs.readFileSync(userFile, 'utf8');
        if (!isManagedDesktop(prev)) {
          journalEntries[name] = { existed: true, content: prev };
        } else {
          journalEntries[name] = { existed: false };
        }
      } else {
        journalEntries[name] = { existed: false };
      }
    }
    atomic(userFile, rewritten);
    try { fs.chmodSync(userFile, 0o644); } catch {}
    installed.push(userFile);
  }

  atomic(launcherPath, cursorLauncherText(p, detectedExec || '/usr/share/cursor/cursor'));
  fs.chmodSync(launcherPath, 0o755);

  if (Object.keys(journalEntries).length > 0) {
    atomic(journalFile, JSON.stringify({ applicationsDir: appsDir, entries: journalEntries }, null, 2));
  }

  if (exec && installed.length > 0) {
    try { exec('update-desktop-database', [appsDir], { optional: true }); } catch {}
  }

  return { launcherPath, installed };
}

export function uninstallDesktopIntegration(p, { exec = null, platform = process.platform } = {}) {
  if (platform === 'darwin') {
    const appDir = path.join(p.home, 'Applications', 'Grok Build (Magpie Bridge).app');
    try { fs.rmSync(appDir, { recursive: true, force: true }); } catch {}
    const preloadPath = path.join(p.root, PRELOAD_FILENAME);
    try { if (fs.existsSync(preloadPath)) fs.unlinkSync(preloadPath); } catch {}
    return;
  }
  if (platform === 'win32') {
    const launcherPath = path.join(p.target, 'bin', 'cursor-launch.vbs');
    try { if (fs.existsSync(launcherPath)) fs.unlinkSync(launcherPath); } catch {}
    const preloadPath = path.join(p.root, PRELOAD_FILENAME);
    try { if (fs.existsSync(preloadPath)) fs.unlinkSync(preloadPath); } catch {}
    return;
  }
  if (platform !== 'linux') return;
  const appsDir = p.applicationsDir || path.join(p.home, '.local/share/applications');
  const journalFile = path.join(p.root, 'desktop-journal.json');

  let journal = null;
  try {
    if (fs.existsSync(journalFile)) {
      journal = JSON.parse(fs.readFileSync(journalFile, 'utf8'));
    }
  } catch {}

  const targetAppsDir = journal?.applicationsDir || appsDir;
  if (journal?.entries) {
    for (const [name, entry] of Object.entries(journal.entries)) {
      const userFile = path.join(targetAppsDir, name);
      try {
        if (entry.existed && typeof entry.content === 'string') {
          atomic(userFile, entry.content);
        } else if (fs.existsSync(userFile)) {
          fs.unlinkSync(userFile);
        }
      } catch {}
    }
    try { fs.unlinkSync(journalFile); } catch {}
  } else {
    for (const name of DESKTOP_FILES) {
      const userFile = path.join(targetAppsDir, name);
      try {
        if (fs.existsSync(userFile) && isManagedDesktop(fs.readFileSync(userFile, 'utf8'))) {
          fs.unlinkSync(userFile);
        }
      } catch {}
    }
  }

  const launcherPath = path.join(p.target, 'bin', LAUNCHER_NAME);
  try { if (fs.existsSync(launcherPath)) fs.unlinkSync(launcherPath); } catch {}

  const preloadPath = path.join(p.root, PRELOAD_FILENAME);
  try { if (fs.existsSync(preloadPath)) fs.unlinkSync(preloadPath); } catch {}

  if (exec && fs.existsSync(targetAppsDir)) {
    try { exec('update-desktop-database', [targetAppsDir], { optional: true }); } catch {}
  }
}
