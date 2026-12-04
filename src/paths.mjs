// Shared path constants that do not depend on which local stack serves the
// sites: Windows' own files and this tool's own home folder.
//
// Where Laragon keeps things (its root, www, the vhost folder, the
// certificate) lives in env/laragon.mjs and is reached through ENV in
// env/index.mjs. This module must never import from env/: env/ imports
// PS_EXE from here.
import { homedir } from 'node:os';
import { join } from 'node:path';
import { existsSync, renameSync } from 'node:fs';

// Absolute path, not bare 'powershell.exe' — a PATH mangled by an installer
// or npm script would otherwise break/subvert every OS probe at once.
export const PS_EXE = (() => {
  const sys = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return existsSync(sys) ? sys : 'powershell.exe';
})();

export const HOSTS_PATH = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'drivers', 'etc', 'hosts');

/**
 * The tool was renamed from create-katalyst-laragon to create-agentpress —
 * a machine that ran the old version has its license key, premium plugin
 * zips, registry, and caches under ~/.katalyst-laragon. Move the whole tree
 * once; if the rename fails (open handle), fall back to using the legacy
 * dir in place so nothing is lost.
 */
function resolveHome() {
  const home = join(homedir(), '.agentpress');
  const legacy = join(homedir(), '.katalyst-laragon');
  if (!existsSync(home) && existsSync(legacy)) {
    try {
      renameSync(legacy, home);
    } catch {
      return legacy;
    }
  }
  return home;
}

export const AGENTPRESS_HOME = resolveHome();
export const CONFIG_PATH = join(AGENTPRESS_HOME, 'config.json');
export const WP_CLI_CACHE_DIR = join(AGENTPRESS_HOME, 'cache');
export const BACKUPS_DIR = join(AGENTPRESS_HOME, 'backups');
export const SCAFFOLD_LOCK_PATH = join(AGENTPRESS_HOME, 'scaffold.lock');
export const REGISTRY_PATH = join(AGENTPRESS_HOME, 'environments.json');
export const PREMIUM_PLUGINS_DIR = join(AGENTPRESS_HOME, 'premium-plugins');
export const STAGING_DIR = join(
  process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'),
  'agentpress',
  'staging',
);
