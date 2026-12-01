import fs from 'node:fs';
import path from 'node:path';
import { atomic } from './settings.js';

export const PRELOAD_FILENAME = 'daemon-proxy-preload.cjs';

/**
 * Generates the CommonJS preload script injected into Cursor / grok-agents via NODE_OPTIONS.
 *
 * Node v24's built-in NODE_USE_ENV_PROXY=1 only applies to globalAgent; custom
 * `new http.Agent(...)` / `new https.Agent(...)` instances (such as grok-agents'
 * `createHttp1Transport`) bypass HTTPS_PROXY unless `proxyEnv` is explicitly passed.
 * This preload patches http/https Agent constructors only for Cursor/Grok agent-host
 * processes when a loopback HTTPS_PROXY is active.
 */
export function preloadScriptText() {
  return `'use strict';
// Managed by grok-build-magpie-bridge. Do not edit manually.
try {
  if (process.env.NODE_USE_ENV_PROXY === '1') {
    const proxy = process.env.HTTPS_PROXY || process.env.https_proxy || '';
    const isLoopback = /^http:\\/\\/(127\\.0\\.0\\.1|localhost|\\[::1\\]):\\d+\\/?$/i.test(proxy);
    const entry = String(process.argv[1] || '');
    const isCursorAgentHost =
      process.env.CURSOR_BRIDGE_FORCE_PRELOAD === '1' ||
      /(?:^|[\\\\/])(?:cursor-agent-host|agent-host-daemon|molten)(?:[\\\\/]|$)|(?:^|[\\\\/])(?:daemon|agent-harness)\\.cjs$/i.test(entry);

    if (isLoopback && isCursorAgentHost) {
      const sym = Symbol.for('magpie.cursorBridge.agentProxyPatched');
      const patchModule = (mod) => {
        if (!mod || typeof mod.Agent !== 'function' || Object.hasOwn(mod.Agent, sym)) return;
        const OrigAgent = mod.Agent;
        const withProxyEnv = (args) => {
          const opts = args[0];
          if (opts == null) return [{ proxyEnv: process.env }, ...args.slice(1)];
          if (typeof opts === 'object' && !Object.prototype.hasOwnProperty.call(opts, 'proxyEnv')) {
            return [{ ...opts, proxyEnv: process.env }, ...args.slice(1)];
          }
          return args;
        };
        const PatchedAgent = new Proxy(OrigAgent, {
          construct(target, args, newTarget) {
            return Reflect.construct(target, withProxyEnv(args), newTarget);
          },
          apply(target, _thisArg, args) {
            return Reflect.construct(target, withProxyEnv(args), target);
          }
        });
        PatchedAgent[sym] = true;
        mod.Agent = PatchedAgent;
      };
      patchModule(require('node:http'));
      patchModule(require('node:https'));
      if (process.env.CURSOR_BRIDGE_DEBUG === '1') {
        process.stderr.write('[grok-build-bridge-preload] patched http/https Agent for ' + entry + ' -> ' + proxy + '\\n');
      }
    }
  }
} catch {
  // Never crash the host process if preload inspection fails.
}
`;
}

export function ensurePreloadScript(root) {
  const file = path.join(root, PRELOAD_FILENAME);
  const content = preloadScriptText();
  try {
    if (fs.existsSync(file) && fs.readFileSync(file, 'utf8') === content) {
      return file;
    }
  } catch {}
  atomic(file, content);
  try { fs.chmodSync(file, 0o644); } catch {}
  return file;
}
