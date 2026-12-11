// The "own" environment: the Apache, PHP and MariaDB this tool downloads and
// runs itself (src/stack/), for a machine with no Laragon, or with a Laragon
// its licence no longer covers (free for non-commercial use only, read on
// laragon.org 2026-12-04).
//
// Same shape as laragonEnvironment() in ./laragon.mjs, property for property,
// so the rest of the tool cannot tell which one it was handed. Where the two
// differ in kind, the difference is said here once:
//
//   - Laragon is a program someone else starts. Ours is started by this tool
//     (`stack start`), so "is the manager running" means "are OUR Apache and
//     OUR MariaDB running", judged by which folder they run from. A Laragon
//     answering on port 80 while this environment is chosen is NOT ready.
//   - Laragon writes a vhost per folder. Ours has no such writer and needs
//     none: the wildcard vhost (../wildcard.mjs) is the only way a site is
//     served, so `reloadVhosts` is a graceful restart of our own Apache.
//   - Laragon's certificate signs itself. Ours is signed by a local
//     authority, so the file a client must trust (`caCert`) is not the file
//     Apache serves (`sslCert`).
//   - Root has a random password, kept in a file under the data folder
//     (`storedRootPassword`). Laragon's root is empty unless the user set one.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { mysqlPortFromEnv, stackLayout } from '../stack/layout.mjs';
import { certPaths } from '../stack/cert.mjs';
import { databaseDaemons, readRootPassword } from '../stack/db.mjs';
import { listenPortsOf } from '../stack/proc.mjs';
import { stackInstalledSync } from '../stack/install.mjs';
import { changeCertificateNames, reloadApache, runningParts } from '../stack/index.mjs';

export function ownEnvironment({ sitesRoot }) {
  // The same variable ../mysql.mjs reads for its port, which this module
  // cannot import (mysql.mjs imports ENV). Read strictly here: a value that
  // is set and is not a port THROWS, where mysql.mjs quietly uses 3306, the
  // port of a Laragon MySQL on the same PC. env/index.mjs turns the throw
  // into a refusal.
  const layout = stackLayout({ ports: { mysql: mysqlPortFromEnv() } });

  /** Is the program listening on `port` OUR MariaDB? False when it is not, or when Windows could not be asked. */
  async function ourDatabaseOn(port) {
    const ours = await databaseDaemons(layout);
    if (!ours || !ours.length) return false;
    const ports = await listenPortsOf(ours.map((p) => p.pid));
    return Boolean(ports && ports.includes(Number(port)));
  }

  const certs = certPaths(layout);

  return {
    name: 'own',
    label: 'AgentPress stack',
    root: layout.root,
    exe: layout.httpdExe,
    /** The stack's own paths and ports, for the `stack` command and `doctor`. Laragon has none. */
    layout,
    sitesRoot,
    apacheVhostDir: layout.vhostDir,
    sslCert: certs.crt,
    sslKey: certs.key,
    caCert: certs.authorityCrt,
    /** Inside the stack folder, so `stack remove` takes the WP-CLI phar with the rest and it is fetched again on the next install. */
    toolsBin: join(layout.stackDir, 'tools'),
    /** Quick app is a feature of Laragon's own menu. */
    quickAppConf: null,
    /** Laragon ships a tar.exe with its Git. We have only Windows' own, which the caller tries first anyway. */
    bundledTar: null,
    phpBase: layout.phpDir,
    mysqlBase: layout.mariadbDir,
    /** True: there is one MariaDB here and its client is the one to use, whatever other database server is running on this PC. */
    clientFromDisk: true,

    installed() {
      // Sync on purpose, like Laragon's: callers use it in an expression.
      // The same rule `stack start` uses: the manifest must say every part
      // finished. The manifest FILE is written before the first download,
      // so its being there says nothing.
      return stackInstalledSync(layout);
    },

    async managerRunning() {
      const parts = await runningParts(layout);
      if (parts === null) return false;
      if (!parts.apache.some((p) => String(p.name).toLowerCase() === 'httpd.exe')) return false;
      // Running is not enough: it has to be on the port this command will
      // use. A stack started under another AGENTPRESS_MYSQL_PORT is up and
      // is NOT where the tool is about to connect, and what is there may be
      // a Laragon MySQL with an empty root password. The first version said
      // "ready", and the site's database would have been made in Laragon's
      // server (review, 2026-12-04).
      return ourDatabaseOn(layout.ports.mysql);
    },

    /**
     * The ports OUR MariaDB listens on, when it runs but not on the port this
     * command uses; null otherwise. managerRunning() says "not running" in
     * that case, and the advice was `stack start`, which found both parts up,
     * said "already running" and left MariaDB where it was: setup then said
     * the same again, for ever (Codex wording review #3, 2026-12-09).
     */
    async databaseElsewhere() {
      const ours = await databaseDaemons(layout);
      if (!ours || !ours.length) return null;
      const ports = await listenPortsOf(ours.map((p) => p.pid));
      if (!ports || !ports.length || ports.includes(Number(layout.ports.mysql))) return null;
      return { ports, want: Number(layout.ports.mysql) };
    },

    /** Fire and forget, like Laragon's: the caller polls for the effect. A failure is printed, never thrown into a caller that is not awaiting. */
    reloadVhosts() {
      reloadApache(layout).then(
        (res) => {
          if (!res.ok) console.log(`  (Apache was not restarted: ${res.reason})`);
        },
        (err) => console.log(`  (Apache was not restarted: ${err.message})`),
      );
    },

    /**
     * True: the web server is ours, so this tool restarts it and never asks
     * the user to. The first real scaffold on our stack (operator,
     * 2026-12-04) asked for "a full Stop All → Start All in Laragon" with
     * Laragon stopped, and went on only after a `stack stop` and a
     * `stack start` typed by hand in a second terminal.
     */
    restartsItself: true,

    /** See laragonEnvironment(). Ours is started by this tool, never from another window. */
    startAdvice(cli) {
      return `run \`${cli} stack start\``;
    },

    /**
     * Have the running Apache read its config again, and WAIT for it: a new
     * file in the vhost folder (the wildcard vhost) is served once this
     * returns ok. `{ ok, reason }`, never throws. Not ok as well when Apache
     * is not running: there is nothing to apply the config to, and the
     * caller is about to rely on it being served.
     */
    async applyVhosts() {
      const res = await reloadApache(layout).catch((err) => ({ ok: false, reason: err.message }));
      if (!res.ok) return { ok: false, reason: res.reason };
      if (!res.running) return { ok: false, reason: 'Our Apache is not running.' };
      return { ok: true };
    },

    /** One PHP for every site, and it is the one beside the php-cgi.exe that httpd.conf names: both come from the same layout. */
    async findPhpExe() {
      if (existsSync(layout.phpExe)) return layout.phpExe;
      throw new Error(`No php.exe at ${layout.phpExe}. The stack is not installed: run \`stack install\`.`);
    },

    async findMysqlClientOnDisk() {
      if (existsSync(layout.mariadbClientExe)) return layout.mariadbClientExe;
      throw new Error(`No mariadb.exe at ${layout.mariadbClientExe}. The stack is not installed: run \`stack install\`.`);
    },

    /**
     * The root password, for a login on `port`, and ONLY when the server
     * listening there is our own. Asked about any other port, or with
     * another program on that one, the answer is null: our root password is
     * not something to try on someone else's database server.
     *
     * Null as well when there is none or it could not be read: the caller
     * then tries its other candidates and, when none logs in, says so.
     */
    async storedRootPassword({ port = layout.ports.mysql } = {}) {
      if (!(await ourDatabaseOn(port))) return null;
      return readRootPassword(layout).catch(() => null);
    },

    /**
     * Put a new site's name on the certificate and have Apache pick it up,
     * so its https is valid in a browser from the first minute. Laragon
     * cannot do this without a restart of its own; we can, in about two
     * seconds. `{ ok, changed, reason }`, never throws.
     */
    coverHostname(hostname) {
      return changeCertificateNames(layout, { add: [hostname] });
    },

    /** The other direction, for `destroy`: a certificate that names sites that are gone only grows. */
    uncoverHostname(hostname) {
      return changeCertificateNames(layout, { drop: [hostname] });
    },
  };
}
