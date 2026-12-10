// MariaDB for our own stack: make the data folder, give root a password,
// start, stop.
//
// The root password never appears on a command line. `-p<password>` lands in
// the process list and in anything that logs a command (the rule at the top
// of ../mysql.mjs, which the 2026-12-04 test broke by using
// `mariadb-install-db --password=`). Here it travels two ways only: as
// MYSQL_PWD in the environment of the one client process that logs in, and
// inside SQL written to that client's stdin when the password is SET.
//
// Setting it needs a running server, and a server on a TCP port during
// install would collide with a Laragon MySQL on the same port. So the first
// start has NO network at all: `--skip-networking` plus a named pipe with a
// random name. The password is set through the pipe, the server is shut down
// through the pipe, and the first time root is reachable over TCP it already
// has its password.
//
// Nothing here deletes a folder this run did not make, and nothing here
// talks to a database server it has not shown to be ours. Both were holes in
// the first version (review, 2026-12-04): a failed first run removed
// `data\mariadb` whatever had been in it, and a stop sent its shutdown, with
// the root password, to whatever answered on the port in the layout.
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { sleep, tcpProbe } from '../win.mjs';
import { killPids, launch, listenPortsOf, processesUnder, run } from './proc.mjs';
import { claimFolder, isOurs, namesIn } from './owned.mjs';

const DAEMON = 'mariadbd.exe';

/** Letters and digits only, so it needs no escaping inside SQL quotes or an .env line. 40 characters of base 62 is about 238 bits. */
function generateRootPassword() {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let out = '';
  while (out.length < 40) {
    for (const b of randomBytes(64)) {
      // 248 is the largest multiple of 62 a byte can hold: bytes above it
      // are thrown away so every character is equally likely.
      if (b < 248 && out.length < 40) out += alphabet[b % 62];
    }
  }
  return out;
}

/** What a password must look like before this tool writes it INTO SQL. One it generated always does; one a person put back in the file may not. */
const SQL_SAFE_PASSWORD = /^[A-Za-z0-9]{1,128}$/;

/**
 * The stored root password, or null when there is no file. Trimmed: a file
 * edited by hand gains a line break.
 *
 * A file that is there and cannot be read THROWS. Null means "none was ever
 * written", and the caller acts on that by writing a new one: a failed read
 * taken for that would replace the only copy of a password in use.
 */
export async function readRootPassword(layout) {
  let text;
  try {
    text = await readFile(layout.rootPasswordFile, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw new Error(`Could not read the database root password in ${layout.rootPasswordFile}: ${err.message}`);
  }
  return text.trim() || null;
}

/** `--no-defaults` first: a my.ini in C:\Windows or beside another MySQL can carry a [client] section, and this client must use only what it is given here. */
function client(layout, target, args, { password = '', input } = {}) {
  return run(layout.mariadbClientExe, ['--no-defaults', ...target, '--user=root', '-N', '-B', ...args], {
    env: { ...process.env, MYSQL_PWD: password },
    input,
    timeoutMs: 30000,
  });
}

function admin(layout, target, args, { password = '' } = {}) {
  return run(layout.mariadbAdminExe, ['--no-defaults', ...target, '--user=root', ...args], {
    env: { ...process.env, MYSQL_PWD: password },
    timeoutMs: 60000,
  });
}

const tcp = (port) => ['--protocol=TCP', '--host=127.0.0.1', `--port=${port}`];
const pipe = (name) => ['--protocol=PIPE', `--socket=${name}`];

async function daemons(layout) {
  const procs = await processesUnder(layout.mariadbDir);
  return procs === null ? null : procs.filter((p) => String(p.name).toLowerCase() === DAEMON);
}

async function waitGone(layout, timeoutMs) {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const d = await daemons(layout);
    if (d !== null && d.length === 0) return true;
    if (Date.now() > until) return false;
    await sleep(500);
  }
}

async function logTail(file, lines = 8) {
  try {
    return (await readFile(file, 'utf8')).trim().split(/\r?\n/).slice(-lines).join('\n    ');
  } catch {
    return '(no log was written)';
  }
}

export function databaseInitialised(layout) {
  return existsSync(join(layout.mariadbData, 'mysql'));
}

/** Did this tool make the data folder? Asked before anything in it is written or deleted. */
export function dataFolderOurs(layout) {
  return isOurs(layout, layout.dataDir);
}

/**
 * Make the data folder and give root its password. Does nothing when both
 * are already there.
 *
 * The order is what makes a cut-off run finish on the next one:
 *
 *   1. the marker that says the data folder is ours
 *   2. the password FILE
 *   3. the database folder
 *   4. the password set in the database, and a marker that it took
 *
 * Stopped after 2, there is a password and nothing to use it on. Stopped
 * after 3, the next run finds a file whose password does not work yet, sees
 * that the empty one still does, and finishes. The first version wrote the
 * file after step 3, so a run cut off between them left databases with no
 * password written down, and every later run refused to touch them.
 */
export async function ensureDatabase(layout, { log = () => {} } = {}) {
  // The root can be set with an environment variable, and it can point at a
  // folder that already has a `data` folder of its own. Throws on one that
  // holds files and is not ours (owned.mjs).
  await claimFolder(layout, layout.dataDir);

  const initialised = databaseInitialised(layout);
  let password = await readRootPassword(layout);
  if (initialised && !password) {
    throw new Error(
      `There are databases in ${layout.mariadbData} but no root password in ${layout.rootPasswordFile}.\n` +
        '  This tool will not guess at them or replace them. Put the password back in that file (one line), or move the folder away to start empty.',
    );
  }
  if (!password) {
    password = generateRootPassword();
    await writeFile(layout.rootPasswordFile, `${password}\n`, { encoding: 'utf8', mode: 0o600 });
  }

  if (!initialised) {
    const before = await namesIn(layout.mariadbData);
    if (before && before.length) {
      throw new Error(
        `${layout.mariadbData} holds files but no database this tool can use (an earlier run may have been cut off). Nothing was deleted.\n` +
          '  Delete or move that folder and run this again.',
      );
    }
    log('creating the database folder');
    const res = await run(layout.mariadbInstallDbExe, [`--datadir=${layout.mariadbData}`, `--port=${layout.ports.mysql}`], { timeoutMs: 300000 });
    if (res.code !== 0 || !databaseInitialised(layout)) {
      // Safe to remove: it was missing or empty a moment ago (checked just
      // above), so everything in it is from this run. A half-made folder
      // left behind would stop every later run at that same check.
      await rm(layout.mariadbData, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
      throw new Error(`Could not create the database folder (exit ${res.code}): ${(res.stderr || res.stdout).trim().split(/\r?\n/).slice(-3).join(' | ')}`);
    }
  }

  // Already set? Only a fresh folder, or one cut off mid-setup, needs the
  // pipe start below. A marker file says the password took.
  const marker = join(layout.mariadbData, '.agentpress-root-set');
  if (existsSync(marker)) return { created: !initialised };

  const running = await daemons(layout);
  if (running === null) throw new Error('Could not ask Windows which programs are running, so the database was not started.');
  if (running.length) throw new Error('MariaDB is already running from this folder before its root password was set. Stop it and run this again.');

  log('setting the database root password');
  await mkdir(layout.runDir, { recursive: true });
  const pipeName = `agentpress-init-${randomBytes(8).toString('hex')}`;
  const initLog = join(layout.runDir, 'mariadb-init.log');
  await rm(initLog, { force: true });
  const pid = await launch(layout.mariadbdExe, [
    `--defaults-file=${layout.mariadbIni}`,
    '--skip-networking',
    '--enable-named-pipe',
    `--socket=${pipeName}`,
    `--log-error=${initLog}`,
  ]);
  if (!pid) throw new Error(`Could not start ${layout.mariadbdExe}.`);

  let failure = null;
  try {
    // Which password is in force tells us where a cut-off run stopped.
    let inForce = null;
    const until = Date.now() + 90000;
    while (inForce === null && Date.now() < until) {
      for (const candidate of ['', password]) {
        const r = await client(layout, pipe(pipeName), ['-e', 'SELECT 1;'], { password: candidate });
        if (r.code === 0) {
          inForce = candidate;
          break;
        }
      }
      if (inForce === null) await sleep(500);
    }
    if (inForce === null) throw new Error(`MariaDB did not come up for its first start.\n    ${await logTail(initLog)}`);

    // Every root account is given the password on EVERY pass through here,
    // whichever password let us in. Each ALTER USER takes effect on its own.
    // A run cut off after the first one left `root@localhost` protected and
    // `root@127.0.0.1` open; the next run logged in over the pipe (which is
    // localhost) with the saved password, took that for "already done", and
    // wrote the marker with a root account still open to anything on this PC
    // (review, 2026-12-04).
    //
    // This is the one place the password is written into SQL. A password a
    // person put back in the file (a message above tells them to) can hold
    // a quote, which would end the string and run the rest as SQL.
    if (!SQL_SAFE_PASSWORD.test(password)) {
      throw new Error(
        `The password in ${layout.rootPasswordFile} has characters other than letters and digits, and this database is not fully set up yet.\n` +
          '  This tool will not write that into SQL. Delete the file to have a new password made, and run this again.',
      );
    }
    // Two plain columns. Batch output (-B) separates columns with a real tab
    // and ESCAPES a tab inside a value, so a CONCAT with CHAR(9) comes back
    // as the two characters backslash-t and splits into nothing (seen on
    // the first run: four root accounts, read as none).
    const who = await client(layout, pipe(pipeName), ['-e', "SELECT User, Host FROM mysql.user WHERE User = 'root';"], { password: inForce });
    if (who.code !== 0) throw new Error(`Could not list the root accounts: ${who.stderr.trim()}`);
    // A fresh folder has four: localhost, 127.0.0.1, ::1 and this PC's own
    // name. A host that is not plain enough to write into SQL stops the job:
    // skipping it would leave a root account open and call the database
    // protected.
    const accounts = who.stdout
      .split(/\r?\n/)
      .filter((l) => l.trim())
      .map((l) => l.split('\t'));
    const odd = accounts.filter(([u, h]) => u !== 'root' || !h || !/^[A-Za-z0-9._:%-]+$/.test(h));
    if (odd.length) throw new Error(`MariaDB listed a root account this tool will not write into SQL: ${JSON.stringify(odd)}`);
    if (!accounts.length) throw new Error('MariaDB reported no root account to protect.');
    const sql = `${accounts.map(([, h]) => `ALTER USER 'root'@'${h}' IDENTIFIED BY '${password}';`).join('\n')}\nFLUSH PRIVILEGES;\n`;
    const set = await client(layout, pipe(pipeName), [], { password: inForce, input: sql });
    // A syntax error quotes the SQL near it, and that SQL is the password.
    if (set.code !== 0) throw new Error(`Could not set the root password: ${set.stderr.trim().split(password).join('(the password)')}`);

    // Proof, not assumption, and three separate facts:
    //   1. the new password logs in
    //   2. the empty one is REFUSED. "Did not log in" is not that: a client
    //      that could not start or timed out also exits non-zero.
    //   3. NO root account is left without a password. Facts 1 and 2 are
    //      about the one account the pipe uses; this asks the table.
    const ok = await client(layout, pipe(pipeName), ['-e', 'SELECT 1;'], { password });
    if (ok.code !== 0) throw new Error('The root password was set but does not log in.');
    const open = await client(layout, pipe(pipeName), ['-e', 'SELECT 1;'], { password: '' });
    if (open.code === 0) throw new Error('The root password was set but did not take: the database still opens without it.');
    if (open.code === null || !/ERROR 1045|ERROR 1698|Access denied for user/i.test(open.stderr)) {
      throw new Error(`Could not prove that the database now refuses root without a password: the check itself failed (${open.stderr.trim().split(/\r?\n/)[0] || `exit ${open.code}`}).`);
    }
    const bare = await client(layout, pipe(pipeName), ['-e', "SELECT COUNT(*) FROM mysql.user WHERE User = 'root' AND authentication_string = '';"], { password });
    if (bare.code !== 0 || bare.stdout.trim() !== '0') {
      throw new Error(`A root account is still without a password (${bare.code === 0 ? `${bare.stdout.trim()} of them` : bare.stderr.trim().split(/\r?\n/)[0]}), so the database was not marked as set up.`);
    }
    await writeFile(marker, 'The root password in ../mariadb-root.txt is in force.\n', 'utf8');
  } catch (err) {
    failure = err;
  }

  // Whatever happened above, this server does not stay up: it may still have
  // an open root. The pipe has a random name only this run knows, so trying
  // the empty password on it reaches nobody else's server.
  await admin(layout, pipe(pipeName), ['shutdown'], { password });
  if (!(await waitGone(layout, 15000))) await admin(layout, pipe(pipeName), ['shutdown'], { password: '' });
  if (!(await waitGone(layout, 30000))) {
    const left = await daemons(layout);
    if (left && left.length) await killPids(left.map((p) => p.pid));
    // Still there means the data folder is held by a server with no network,
    // and the real start that follows would fail in a way that says nothing.
    if (!(await waitGone(layout, 10000))) {
      failure ??= new Error('The MariaDB that was started to set the root password would not stop, so nothing else was started. Restart Windows or end mariadbd.exe by hand, then run this again.');
    }
  }
  await rm(initLog, { force: true }).catch(() => {});
  if (failure) throw failure;
  return { created: !initialised };
}

/**
 * Start MariaDB on the layout's port, loopback only, and wait until root can
 * log in with the stored password. The caller has already checked the port
 * is free and that no MariaDB of ours is running.
 */
export async function startDatabase(layout) {
  let password;
  try {
    password = await readRootPassword(layout);
  } catch (err) {
    return { ok: false, reason: err.message };
  }
  if (!password) return { ok: false, reason: `No root password in ${layout.rootPasswordFile}.` };
  await mkdir(layout.runDir, { recursive: true });
  const pid = await launch(layout.mariadbdExe, [
    `--defaults-file=${layout.mariadbIni}`,
    `--port=${layout.ports.mysql}`,
    '--bind-address=127.0.0.1',
    `--log-error=${layout.mariadbErrorLog}`,
    // The default (2) writes two lines for every connection that closes
    // without logging in, and "is the port up?" is exactly that: every
    // `status`, `doctor` and start would add to a log nothing trims.
    '--log-warnings=1',
  ]);
  if (!pid) return { ok: false, reason: `Could not start ${layout.mariadbdExe}.` };
  const until = Date.now() + 90000;
  while (Date.now() < until) {
    const alive = await daemons(layout);
    if (alive !== null && alive.length === 0) break; // it started and died: the log says why
    // The password is only sent once OUR server is the one listening there.
    // The port was free when the caller looked, and another program can take
    // it in the seconds before ours binds.
    if (alive && (await tcpProbe(layout.ports.mysql))) {
      const ports = await listenPortsOf(alive.map((p) => p.pid));
      if (ports && ports.includes(layout.ports.mysql)) {
        const r = await client(layout, tcp(layout.ports.mysql), ['-e', 'SELECT 1;'], { password });
        if (r.code === 0) return { ok: true, pid };
      }
    }
    await sleep(500);
  }
  return { ok: false, reason: `MariaDB did not answer on 127.0.0.1:${layout.ports.mysql}.\n    ${await logTail(layout.mariadbErrorLog)}` };
}

/**
 * Where OUR database listens, read from the command line it was started
 * with: `{ port }`, or null when that cannot be told.
 *
 * Not the port in the layout, which is only what THIS command was told: a
 * stack started under another AGENTPRESS_MYSQL_PORT is not on it, and what
 * is there may be someone else's MySQL. And not "the first port the process
 * listens on" either: a MySQL has two (the second is its X protocol port,
 * and it came first when this was tried on Laragon's). We start ours with
 * `--port=N --bind-address=127.0.0.1`, so that is what is looked for, and a
 * process started any other way is not asked anything.
 */
export function ownListener(procs) {
  for (const p of procs) {
    const cmd = String(p.cmd ?? '');
    const port = Number((cmd.match(/--port=(\d+)(?=\s|"|$)/) || [])[1]);
    if (Number.isInteger(port) && port > 0 && /--bind-address=127\.0\.0\.1(?=\s|"|$)/.test(cmd) && !/--skip-networking/.test(cmd)) return { port };
  }
  return null;
}

/**
 * Ask MariaDB to shut down, which lets it finish writing. Only when it
 * cannot be asked, or does not go, is it killed, and the result says so and
 * why: a killed database recovers on its next start, but that is not a
 * clean stop and the user should hear which one happened.
 *
 * The request, and the root password with it, goes only to the port OUR
 * process was started on (ownListener above). The first version sent both
 * to the port in the layout, whoever was there.
 */
export async function stopDatabase(layout) {
  const before = await daemons(layout);
  if (before === null) return { ok: false, reason: 'Could not ask Windows which programs are running.' };
  if (before.length === 0) return { ok: true, wasRunning: false };
  let why = null;
  let password = null;
  try {
    password = await readRootPassword(layout);
    if (!password) why = `there is no root password in ${layout.rootPasswordFile}`;
  } catch (err) {
    why = err.message;
  }
  const where = ownListener(before);
  if (!where) why ??= 'Windows did not show which port it was started on';
  if (password && where) {
    await admin(layout, tcp(where.port), ['shutdown'], { password });
    if (await waitGone(layout, 45000)) return { ok: true, wasRunning: true, clean: true };
    why = 'it did not answer the shutdown request';
  }
  const left = await daemons(layout);
  if (left && left.length) await killPids(left.map((p) => p.pid));
  const gone = await waitGone(layout, 10000);
  return { ok: gone, wasRunning: true, clean: false, why, reason: gone ? undefined : 'MariaDB would not stop.' };
}

export { daemons as databaseDaemons };
