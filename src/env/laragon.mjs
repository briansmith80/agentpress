// The Laragon environment: where Laragon keeps things, and how to find the
// PHP and MySQL it is really running.
//
// Everything here was MOVED from paths.mjs, wp.mjs and mysql.mjs, not
// rewritten, so that the rest of the tool asks "the environment" instead of
// naming Laragon. The comments travelled with the code: each one records
// something that was seen on a real machine.
//
// LARAGON_ROOT resolution order (first hit wins):
//   1. AGENTPRESS_LARAGON_ROOT env var (legacy KATALYST_LARAGON_ROOT honored)
//   2. C:\laragon when laragon.exe exists there — the default install; fast
//      path, costs one existsSync
//   3. the running laragon.exe process's own directory — covers D:\laragon
//      installs at the cost of one synchronous PowerShell query, paid only
//      when the default location is empty
//   4. C:\laragon regardless — so doctor/preflight can REPORT it missing
//      instead of this module throwing at import time
import { dirname, join } from 'node:path';
import { existsSync } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import { spawn, spawnSync } from 'node:child_process';
import { PS_EXE } from '../paths.mjs';
import { processRunning } from '../win.mjs';
import { compareVersionsDesc } from '../versions.mjs';

function resolveLaragonRoot() {
  const override = process.env.AGENTPRESS_LARAGON_ROOT ?? process.env.KATALYST_LARAGON_ROOT;
  if (override) return override.replace(/[\\/]+$/, '');
  if (existsSync('C:\\laragon\\laragon.exe')) return 'C:\\laragon';
  const probe = spawnSync(
    PS_EXE,
    [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-Command',
      "(Get-CimInstance Win32_Process -Filter \"Name='laragon.exe'\" | Select-Object -First 1 -ExpandProperty ExecutablePath)",
    ],
    { encoding: 'utf8', timeout: 15000 },
  );
  const exe = (probe.stdout || '').trim();
  if (exe) return dirname(exe);
  return 'C:\\laragon';
}

async function exists(p) {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

// Laragon offers MariaDB as a drop-in under bin\mysql\; MariaDB 11+ runs as
// mariadbd.exe with mariadb.exe as the client (the mysql.exe shim is
// deprecated upstream). mysql.mjs keeps its own copy of this list for the
// running-server lookup, which is not Laragon's business.
const CLIENT_EXE_NAMES = ['mysql.exe', 'mariadb.exe'];

export function laragonEnvironment() {
  const root = resolveLaragonRoot();
  const phpBase = join(root, 'bin', 'php');
  const mysqlBase = join(root, 'bin', 'mysql');
  const fcgidConf = join(root, 'etc', 'apache2', 'fcgid.conf');
  const exe = join(root, 'laragon.exe');

  return {
    name: 'laragon',
    label: 'Laragon',
    root,
    exe,
    /** Where site folders live. A site is a folder directly inside this. */
    sitesRoot: join(root, 'www'),
    apacheVhostDir: join(root, 'etc', 'apache2', 'sites-enabled'),
    sslCert: join(root, 'etc', 'ssl', 'laragon.crt'),
    sslKey: join(root, 'etc', 'ssl', 'laragon.key'),
    /** The file a client must trust to accept sslCert. Laragon's certificate signs itself, so it is the same file. */
    caCert: join(root, 'etc', 'ssl', 'laragon.crt'),
    /** Only our own stack has a layout (see ./own.mjs). */
    layout: null,
    /** False: the client is taken from the folder of whichever MySQL is actually running (see resolveMysqlClientExe). Several versions can be installed and only one is up. */
    clientFromDisk: false,
    /** Empty, on PATH when Laragon's "Add to Path" was applied, no elevation needed: the WP-CLI phar and wp.bat go here. */
    toolsBin: join(root, 'usr', 'bin'),
    quickAppConf: join(root, 'usr', 'sites.conf'),
    bundledTar: join(root, 'bin', 'git', 'usr', 'bin', 'tar.exe'),
    phpBase,
    mysqlBase,

    /** Is the program that starts and stops Apache and MySQL here at all? */
    installed() {
      return existsSync(exe);
    },

    /** Is it running? For Laragon that is its own app, not Apache: Apache can be up without it and down with it. */
    managerRunning() {
      return processRunning('laragon');
    },

    /** See ownEnvironment(). Laragon's MySQL port is Laragon's business: always null. */
    async databaseElsewhere() {
      return null;
    },

    /**
     * False: Laragon's Apache is Laragon's to restart, from its own window.
     * This tool never does it (see "Never spawn a competing Apache"), so
     * where a restart is needed the user is asked for a Stop All → Start All.
     */
    restartsItself: false,

    /**
     * How the user starts Apache and the database, as words to put after
     * "To fix:" or a dash. `cli` is the command that runs this tool, which
     * only our own stack's advice needs.
     */
    startAdvice(_cli) {
      return 'click Start All in Laragon';
    },

    /**
     * Have the running Apache read its config again and wait for it. Laragon
     * has no way to do that which can be trusted (`reload` returns before
     * anything has happened, and has left Apache on a stale config), so this
     * says no and the caller asks the user for the restart.
     */
    async applyVhosts() {
      return { ok: false, reason: 'Laragon restarts its own Apache: Stop All → Start All in its window.' };
    },

    /**
     * `laragon.exe reload`, so Laragon writes a vhost for a new folder in www.
     *
     * Fire-and-forget by design (see the header of ../laragon.mjs, point 1) —
     * spawn detached and return immediately. Do NOT await exit; the caller
     * must poll for effects. The 'error' listener matters: without it, a
     * missing/invalid laragon.exe (wrong LARAGON_ROOT) emits an unhandled
     * 'error' event that kills the whole Node process OUTSIDE any try/catch,
     * leaking the scaffold lock. Preflight gates on laragonInstalled, so this
     * firing means something raced us — log and let the poll time out with
     * its own advice.
     */
    reloadVhosts() {
      let child;
      try {
        child = spawn(exe, ['reload'], { detached: true, stdio: 'ignore', shell: false });
      } catch (err) {
        console.log(`  (could not launch ${exe}: ${err.message})`);
        return;
      }
      child.on('error', (err) => {
        console.log(`  (could not launch ${exe}: ${err.message})`);
      });
      child.unref();
    },

    /**
     * Resolve the exact php.exe Apache actually serves PHP with (read from
     * fcgid.conf's FcgidWrapper), not whatever "php" happens to resolve to on
     * PATH — those two can and do differ (verified: PATH = 8.4.14, mod_php.conf
     * (unused) = 8.3.16, Laragon Terminal PATH = 8.3.16, fcgid.conf = 8.4.14).
     */
    async findPhpExe() {
      try {
        const conf = await readFile(fcgidConf, 'utf8');
        const m = conf.match(/FcgidWrapper\s+"([^"]+)\/php-cgi\.exe"/i);
        if (m) {
          const exe = join(m[1].replace(/\//g, '\\'), 'php.exe');
          if (await exists(exe)) return exe;
        }
      } catch {
        // fall through to directory scan
      }
      const dirs = (await readdir(phpBase)).sort(compareVersionsDesc);
      for (const d of dirs) {
        const exe = join(phpBase, d, 'php.exe');
        if (await exists(exe)) return exe;
      }
      throw new Error(`No php.exe found under ${phpBase}`);
    },

    /**
     * A root password this environment keeps on disk. Laragon keeps none:
     * its root is empty unless the user set one, and then only they know it.
     */
    async storedRootPassword(_where) {
      return null;
    },

    /**
     * Put a site's name on the HTTPS certificate now. Laragon cannot: it
     * writes site names into its certificate only when IT restarts, which is
     * why the scaffold offers a Stop All → Start All instead. So this does
     * nothing and says so (`changed: false`), and the caller's existing
     * check of what the certificate covers decides the rest.
     */
    async coverHostname() {
      return { ok: true, changed: false };
    },

    /** Laragon drops a gone site's name itself on its next restart. */
    async uncoverHostname() {
      return { ok: true, changed: false };
    },

    /**
     * The database client when no server is running to point at one (or its
     * folder has no client): the highest-version client on disk, under
     * bin\mysql\<version>\bin.
     */
    async findMysqlClientOnDisk() {
      let dirs;
      try {
        dirs = (await readdir(mysqlBase)).sort(compareVersionsDesc);
      } catch {
        throw new Error(`No MySQL installation found under ${mysqlBase}`);
      }
      for (const d of dirs) {
        for (const name of CLIENT_EXE_NAMES) {
          const exe = join(mysqlBase, d, 'bin', name);
          if (await exists(exe)) return exe;
        }
      }
      throw new Error(`No mysql.exe/mariadb.exe found under ${mysqlBase}`);
    },
  };
}
