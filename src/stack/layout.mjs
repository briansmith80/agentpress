// Where our own stack keeps everything, and which ports it listens on.
//
// ONE root, on purpose (operator's requirement, 2026-12-04: no orphaned
// files, no wasted space). Everything the stack downloads or creates is
// under it, so "what did this tool leave on my disk" has one answer:
//
//   <root>\stack   the programs (Apache, PHP, MariaDB). `remove` deletes it.
//   <root>\conf    config this tool writes, the vhost folder, certificates.
//   <root>\run     logs, Apache's pid file, FastCGI sockets, PHP's temp files.
//   <root>\data    the databases and the root password. Never deleted by
//                  default: it is the only part that cannot be downloaded
//                  again.
//
// The default root is %LOCALAPPDATA%\agentpress, which already holds the
// scaffold staging folder (STAGING_DIR in paths.mjs). Not the home folder.
//
// Every function in src/stack/ takes a layout instead of reading a global.
// That is what lets a test run a second copy in a scratch folder on side
// ports beside a live Laragon, which is how all of this was proven, and it is
// the clean edge the plan asks for: nothing in here imports ENV.
import { homedir } from 'node:os';
import { join, win32 } from 'node:path';

export const DEFAULT_PORTS = Object.freeze({ http: 80, https: 443, mysql: 3306 });

function validPort(value, name) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error(`stack layout: ${name} port must be 1 to 65535, got "${value}"`);
  return n;
}

/**
 * `root` and `ports` are for tests and for AGENTPRESS_STACK_ROOT. The ports
 * end up inside config files and on command lines, so they are checked here
 * once instead of at every use.
 */
export function stackLayout({ root, ports } = {}) {
  const given = String(
    root ?? process.env.AGENTPRESS_STACK_ROOT ?? join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'agentpress'),
  );
  // A double quote would end a quoted path inside httpd.conf, php.ini and
  // my.ini. Windows does not allow one in a path, so this only ever fires on
  // a hand-set AGENTPRESS_STACK_ROOT, and then it is better said than written.
  if (/["\r\n]/.test(given)) throw new Error('stack layout: the root folder cannot contain a double quote or a line break');
  // A full path with a drive letter, nothing else. "Which programs run from
  // our folder" (processesUnder) compares against the full path Windows
  // reports, so a relative root matches nothing: a running stack would read
  // as stopped, and a second one would be started on top of it. A relative
  // root is also a different folder from every directory the command is run
  // in. `\folder` counts as relative here: it has no drive of its own.
  if (!/^[A-Za-z]:[\\/]/.test(given)) {
    throw new Error(`stack layout: the root folder must be a full path with a drive letter, got "${given}"`);
  }
  // resolve() turns forward slashes and `..` into the one spelling Windows
  // itself reports, and drops a trailing separator.
  const base = win32.resolve(given);
  // Not a whole drive. The four folders would sit at the top of it beside
  // everything else there, and "is this folder inside the stack's root" would
  // be true of the entire disk.
  if (/^[A-Za-z]:\\?$/.test(base)) throw new Error(`stack layout: the root folder cannot be a whole drive, got "${given}"`);
  const merged = { ...DEFAULT_PORTS, ...(ports ?? {}) };
  const stackDir = join(base, 'stack');
  const confDir = join(base, 'conf');
  const runDir = join(base, 'run');
  const dataDir = join(base, 'data');
  const apacheDir = join(stackDir, 'apache');
  const phpDir = join(stackDir, 'php');
  const mariadbDir = join(stackDir, 'mariadb');
  return Object.freeze({
    root: base,
    ports: Object.freeze({
      http: validPort(merged.http, 'http'),
      https: validPort(merged.https, 'https'),
      mysql: validPort(merged.mysql, 'mysql'),
    }),

    /** One stack command at a time: see withLock in index.mjs. A name nobody else would give a file, because a lock found here is acted on. */
    lockFile: join(base, 'agentpress-stack.lock'),

    stackDir,
    /** Written last by install, read first by everything else: no manifest means no usable stack, and `remove` refuses a folder without one. */
    manifest: join(stackDir, 'installed.json'),
    downloadDir: join(stackDir, '.download'),
    apacheDir,
    httpdExe: join(apacheDir, 'bin', 'httpd.exe'),
    opensslExe: join(apacheDir, 'bin', 'openssl.exe'),
    opensslCnf: join(apacheDir, 'conf', 'openssl.cnf'),
    phpDir,
    phpExe: join(phpDir, 'php.exe'),
    phpCgiExe: join(phpDir, 'php-cgi.exe'),
    phpIni: join(phpDir, 'php.ini'),
    mariadbDir,
    mariadbBin: join(mariadbDir, 'bin'),
    mariadbdExe: join(mariadbDir, 'bin', 'mariadbd.exe'),
    mariadbClientExe: join(mariadbDir, 'bin', 'mariadb.exe'),
    mariadbAdminExe: join(mariadbDir, 'bin', 'mariadb-admin.exe'),
    mariadbInstallDbExe: join(mariadbDir, 'bin', 'mariadb-install-db.exe'),

    confDir,
    httpdConf: join(confDir, 'httpd.conf'),
    vhostDir: join(confDir, 'sites-enabled'),
    sslDir: join(confDir, 'ssl'),

    runDir,
    tmpDir: join(runDir, 'tmp'),
    fcgidDir: join(runDir, 'fcgid'),
    apachePidFile: join(runDir, 'httpd.pid'),
    apacheErrorLog: join(runDir, 'apache-error.log'),
    mariadbErrorLog: join(runDir, 'mariadb.log'),

    dataDir,
    /** Written before anything else goes into the data folder. It is what says "this tool made this folder", which `remove --data` and the first install both ask before they touch it. */
    dataMarker: join(dataDir, '.agentpress-data'),
    mariadbData: join(dataDir, 'mariadb'),
    mariadbIni: join(dataDir, 'mariadb', 'my.ini'),
    /** Beside the databases, not beside the programs: `remove` keeps the data, and data whose root password is gone is data nobody can open. */
    rootPasswordFile: join(dataDir, 'mariadb-root.txt'),
  });
}

/**
 * The file that says "this tool made this folder", one per folder that
 * `remove` deletes. The data folder has its own name for it, so the two
 * cannot be mistaken for each other in a listing.
 *
 * Ownership is asked of each folder on its own. The first version asked one
 * manifest in `stack` and took its answer for `conf` and `run` as well, so a
 * stack folder copied into a root that already had a `conf` made that `conf`
 * ours to delete (review, 2026-12-04).
 */
export function markerOf(layout, dir) {
  return dir === layout.dataDir ? layout.dataMarker : join(dir, '.agentpress-stack');
}

/**
 * The database port from AGENTPRESS_MYSQL_PORT, checked. Unset means 3306.
 *
 * `Number(x) || 3306` (what ../mysql.mjs does, and has always done for
 * Laragon) turns a typo into 3306 without a word. For our own stack that is
 * the port of a Laragon MySQL on the same PC, so here a value that is set
 * and is not a port is an error.
 */
export function mysqlPortFromEnv(env = process.env) {
  const raw = env.AGENTPRESS_MYSQL_PORT ?? env.KATALYST_MYSQL_PORT;
  if (raw === undefined || String(raw).trim() === '') return DEFAULT_PORTS.mysql;
  return validPort(String(raw).trim(), 'AGENTPRESS_MYSQL_PORT: the mysql');
}

/** Config files take forward slashes on Windows; a backslash before a quote or an `n` is an escape in some of them. */
export function fwd(path) {
  return String(path).replace(/\\/g, '/');
}
