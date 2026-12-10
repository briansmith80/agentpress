// Our own stack: Apache, PHP and MariaDB that this tool downloads and runs
// itself, so a site needs no Laragon.
//
// This file is the whole public face of src/stack/. Everything takes a
// layout (layout.mjs) and returns a result object: nothing here prints,
// exits or reads ENV, so the commands, `doctor` and the tests all drive the
// same code. Each function says what it found, never what it assumed.
//
// Three rules from the plan run through all of it:
//
//   START REFUSES A HELD PORT, ours or anyone's. The 2026-12-04 test stack
//   was left running by a stop script with a typo, a second start "worked"
//   because the ports already answered, and nobody noticed. And "never spawn
//   a competing Apache" (CLAUDE.md) still holds: the only Apache started
//   here is our own, on a port nothing else has.
//
//   STOP ONLY TOUCHES WHAT RUNS FROM OUR FOLDER. Not a number from a pid
//   file, which Windows hands to another program once ours is gone. See
//   processesUnder in proc.mjs.
//
//   A QUESTION THAT FAILED IS NOT AN EMPTY ANSWER. When Windows cannot be
//   asked which programs are running, start and stop say so and do nothing.
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { link, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { sleep, tcpProbe } from '../win.mjs';
import { STACK_PINS } from './pins.mjs';
import { httpdConf } from './config.mjs';
import { dirSize, foreignFolders, installPrograms, pendingParts, readManifest, stackInstalled } from './install.mjs';
import { databaseInitialised, ensureDatabase, startDatabase, stopDatabase } from './db.mjs';
import { authoritySuffix, certificateHostnames, certPaths, ensureCertificate, keepCertificate } from './cert.mjs';
import { claimFolder, foreignAmong, isOurs, namesIn, removeOwned } from './owned.mjs';
import { killPids, launch, listenersOn, processesUnder, run, signalEvent } from './proc.mjs';

export { stackLayout } from './layout.mjs';
export { stackInstalled, readManifest } from './install.mjs';
export { readRootPassword } from './db.mjs';
export { certPaths, certificateHostnames } from './cert.mjs';

const APACHE_NAMES = new Set(['httpd.exe', 'php-cgi.exe']);
const DB_NAMES = new Set(['mariadbd.exe']);

/**
 * What of ours is running: `{ apache: [...], database: [...] }`, or null when
 * Windows could not be asked. Only the three long-lived programs count. A
 * php.exe running WP-CLI or a database client also runs from our folder, and
 * a stop must not kill another command's work mid-flight.
 */
export async function runningParts(layout) {
  const procs = await processesUnder(layout.stackDir);
  if (procs === null) return null;
  const named = (set) => procs.filter((p) => set.has(String(p.name).toLowerCase()));
  return { apache: named(APACHE_NAMES), database: named(DB_NAMES) };
}

async function tail(file, lines = 8) {
  try {
    return (await readFile(file, 'utf8')).trim().split(/\r?\n/).slice(-lines).join('\n    ');
  } catch {
    return '(no log was written)';
  }
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM'; // it is there, we just may not signal it
  }
}

/** Put `tmp` at `file` only if nothing is there: 'ok', 'taken', or an Error. */
async function placeLock(tmp, file, text) {
  try {
    // A hard link fails when the name is taken, and the file it makes is
    // whole from the first moment it exists.
    await link(tmp, file);
    return 'ok';
  } catch (err) {
    if (err.code === 'EEXIST') return 'taken';
  }
  // No hard links on this disk (FAT, some network folders). Create-if-absent
  // is the next best: the file exists a moment before its text does.
  try {
    await writeFile(file, text, { flag: 'wx' });
    return 'ok';
  } catch (err) {
    return err.code === 'EEXIST' ? 'taken' : err;
  }
}

/**
 * One stack command at a time. Without this, two terminals are enough: an
 * install that fails rolls back by stopping "the stack it started", which is
 * the other terminal's start, and two installs unpack into the same
 * `.download` folder (review, 2026-12-04).
 *
 * The lock is a file in the root. The rules, each one a hole in the version
 * before it (second review, same day):
 *
 *   - It is made whole (placeLock), so it is never read half-written.
 *   - A lock whose process is ALIVE is never taken, however old. An age
 *     limit robs a slow download. The price is a process number Windows has
 *     handed to another program: the message names the file to delete.
 *   - A file there that this tool did not write is left alone and reported.
 *     The root can be anybody's folder.
 *   - A lock whose process has ended is removed only by the command that
 *     holds a second file, the gate, and only after reading the lock AGAIN
 *     inside it. Two commands can both see the dead lock; without the gate
 *     the second removes the lock the first has just made, and with a
 *     rename-and-put-back (the version before this one) a third could slip
 *     into the gap. A gate over 30 seconds old was left by a command killed
 *     in the few milliseconds it is held, and is cleared.
 *   - It is released only by the command that holds it (the token).
 *
 * No root folder yet means there is nothing to contend over, and only
 * `install` makes one: `stack stop` on a PC that never had the stack must
 * not leave a folder behind.
 */
async function withLock(layout, what, fn, { create = false } = {}) {
  if (!existsSync(layout.root)) {
    if (!create) return fn();
    await mkdir(layout.root, { recursive: true });
  }
  const file = layout.lockFile;
  const token = randomBytes(12).toString('hex');
  const mine = JSON.stringify({ pid: process.pid, what, at: Date.now(), token });
  const tmp = `${file}.${token}`;
  try {
    await writeFile(tmp, mine, 'utf8');
    for (let attempt = 0; ; attempt++) {
      const placed = await placeLock(tmp, file, mine);
      if (placed === 'ok') break;
      if (placed !== 'taken') return { ok: false, reason: `Could not make ${file}: ${placed.message}` };
      const text = await readFile(file, 'utf8').catch(() => null);
      if (text === null) {
        if (attempt < 3) continue; // gone again between the two looks: go round
        return { ok: false, busy: true, reason: `${file} is there and cannot be read. If no stack command is running, delete it.` };
      }
      let holder = null;
      try {
        holder = JSON.parse(text);
      } catch {
        /* not ours: holder stays null */
      }
      if (!holder || !Number.isInteger(holder.pid) || typeof holder.token !== 'string') {
        return { ok: false, busy: true, reason: `${file} is there and is not a lock this tool wrote, so it was left alone. If no stack command is running, delete it.` };
      }
      if (pidAlive(holder.pid) || attempt >= 20) {
        return {
          ok: false,
          busy: true,
          reason: `Another stack command is running (${holder.what}, process ${holder.pid}). Wait for it to finish. If none is, delete ${file}.`,
        };
      }
      const gate = `${file}.takeover`;
      if ((await placeLock(tmp, gate, mine)) !== 'ok') {
        const age = Date.now() - (await stat(gate).then((st) => st.mtimeMs, () => Date.now()));
        if (age > 30000) await rm(gate, { force: true }).catch(() => {});
        await sleep(150);
        continue; // another command is taking it over: go round and find its lock
      }
      try {
        if ((await readFile(file, 'utf8').catch(() => null)) === text) await rm(file, { force: true });
      } finally {
        await rm(gate, { force: true }).catch(() => {});
      }
    }
  } catch (err) {
    return { ok: false, reason: `Could not make ${file}: ${err.message}` };
  } finally {
    await rm(tmp, { force: true }).catch(() => {});
  }
  try {
    return await fn();
  } finally {
    if ((await readFile(file, 'utf8').catch(() => null)) === mine) await rm(file, { force: true }).catch(() => {});
  }
}

const LOG_LIMIT = 10 * 1024 * 1024;

/**
 * Nothing rotates these logs, and a PHP notice on every request fills one
 * quickly. At start (the only time nothing has them open) a log over 10 MB
 * is dropped. It is a development stack: the last run's errors are what
 * anyone reads, and a file that only grows breaks the space rule.
 */
async function trimLogs(layout) {
  for (const file of [layout.apacheErrorLog, layout.mariadbErrorLog]) {
    const size = await stat(file).then((s) => s.size, () => 0);
    if (size > LOG_LIMIT) await rm(file, { force: true }).catch(() => {});
  }
}

/** Rewrite httpd.conf and make the folders Apache will not make for itself (it stops on a missing FcgidIPCDir). */
export async function writeConfig(layout) {
  // Ours first (owned.mjs): this throws on a `conf` or `run` that holds
  // somebody else's files, before a line is written into it.
  await claimFolder(layout, layout.confDir);
  await claimFolder(layout, layout.runDir);
  for (const dir of [layout.vhostDir, layout.sslDir, layout.tmpDir, layout.fcgidDir]) {
    await mkdir(dir, { recursive: true });
  }
  const text = httpdConf(layout);
  const current = await readFile(layout.httpdConf, 'utf8').catch(() => null);
  if (current !== text) await writeFile(layout.httpdConf, text, 'utf8');
  return { changed: current !== text };
}

/**
 * Every httpd.exe call goes through here, for the working directory: the
 * FastCGI wrapper in httpd.conf is a path relative to the Apache folder (see
 * httpdConf for why it cannot be absolute), and Apache checks that the file
 * exists whenever it reads the config, `-t` included.
 *
 * There is no `httpd -k restart` or `-k shutdown` here, and that is not an
 * oversight. On Windows those only work for an Apache installed as a
 * service ("AH00436: No installed service named Apache2.4", seen
 * 2026-12-04), and installing a service needs an administrator. A running
 * Apache is told to stop or restart through the two named events it
 * listens on instead: see signalEvent in proc.mjs.
 */
function httpd(layout, args, timeoutMs) {
  return run(layout.httpdExe, args, { cwd: layout.apacheDir, timeoutMs });
}

/** `httpd -t`: does Apache accept the config, vhost folder and certificates included? A config it rejects must never reach a restart. */
export async function checkConfig(layout) {
  const res = await httpd(layout, ['-t', '-f', layout.httpdConf], 30000);
  const text = `${res.stdout}\n${res.stderr}`.trim();
  return { ok: res.code === 0 && /Syntax OK/i.test(text), output: text };
}

/** Who holds a port, in words for a message. */
export async function describeHolder(port) {
  const who = await listenersOn(port);
  if (!who || !who.length) return 'another program';
  return who.map((w) => (w.name ? `${w.name}${w.path ? ` (${w.path})` : ''}` : `process ${w.pid}`)).join(', ');
}

/**
 * Install or update the programs, then make the database folder, its root
 * password and the certificate. Stops a running stack first (Windows will
 * not replace the folder of a running program) and says it did.
 */
async function doInstall(layout, { pins = STACK_PINS, suffix = '.test', log = () => {}, onBytes, fetchImpl } = {}) {
  // Asked before anything is stopped. A root pointed at a folder that holds
  // somebody else's Apache under stack\apache would otherwise have that
  // Apache stopped for "an update", then be refused, and stay down.
  try {
    const foreign = await foreignFolders(layout);
    if (foreign.length) {
      return { ok: false, reason: `${foreign.join(', ')} already ${foreign.length === 1 ? 'holds' : 'hold'} files, and nothing says this tool put them there (no .agentpress-stack file). Nothing was changed.\n  Move them away, or point AGENTPRESS_STACK_ROOT at an empty folder.` };
    }
  } catch (err) {
    return { ok: false, reason: err.message };
  }
  const parts = await runningParts(layout);
  if (parts === null) return { ok: false, reason: 'Could not ask Windows which programs are running, so nothing was installed.' };
  let stopped = false;
  // Windows will not replace the folder of a running program, so a part that
  // is behind means a stop. Nothing behind means nothing is stopped: running
  // `install` twice must not take every site down to tell you it was done.
  const pending = await pendingParts(layout, { pins });
  if (pending.length && (parts.apache.length || parts.database.length)) {
    log('stopping the running stack first');
    const s = await doStop(layout);
    if (!s.ok) return { ok: false, reason: `The stack is running and would not stop: ${s.reason}` };
    stopped = true;
  }
  let result;
  try {
    const programs = await installPrograms(layout, { pins, log, onBytes, fetchImpl });
    await writeConfig(layout);
    const db = await ensureDatabase(layout, { log });
    const cert = await keepCertificate(layout, suffix);
    const check = await checkConfig(layout);
    result = check.ok
      ? { ok: true, ...programs, databaseCreated: db.created, certificateCreated: cert.changed }
      : {
          ok: false,
          // Nothing was due for download and Apache still will not load: a
          // program file is missing or damaged (a module, say, after a
          // restore from a backup), and install only replaces a part whose
          // main programs are gone. Say the way out.
          reason: `Apache does not accept its config:\n    ${check.output}${programs.installed.length ? '' : '\n  If a program file is missing or damaged, `stack remove` and then `stack install` put the programs back. Your databases are kept.'}`,
        };
    // A certificate renewed here while Apache kept running (nothing had to
    // be stopped) is not being served yet.
    if (result.ok && !stopped) {
      const served = await servePendingCertificate(layout);
      if (!served.ok) result = { ok: false, reason: `The certificate was renewed, and Apache did not pick it up: ${served.reason}` };
    }
  } catch (err) {
    result = { ok: false, reason: err.message };
  }
  // What this stopped, it starts again, whether the install worked or not: a
  // part is swapped in whole or not at all, so after a failure the previous
  // version is still there to run. Leaving every site down because an update
  // could not be downloaded would be a worse result than no update.
  if (stopped) {
    log('starting the stack again');
    const again = await doStart(layout, { log });
    return { ...result, stopped, restarted: again.ok, restartProblem: again.ok ? undefined : again.reason };
  }
  return { ...result, stopped };
}

/**
 * Start what is not running. Already fully up is a success that changes
 * nothing (`already: true`), and it is decided by OUR processes being
 * there, never by a port answering.
 */
async function doStart(layout, { log = () => {} } = {}) {
  if (!isOurs(layout, layout.stackDir) || !(await stackInstalled(layout))) return { ok: false, reason: 'The stack is not installed here.' };
  const parts = await runningParts(layout);
  if (parts === null) return { ok: false, reason: 'Could not ask Windows which programs are running, so nothing was started.' };
  const needDb = parts.database.length === 0;
  const needApache = parts.apache.filter((p) => p.name.toLowerCase() === 'httpd.exe').length === 0;
  if (!needDb && !needApache) return { ok: true, already: true };

  // Every port is checked before anything is started, so a clash on the last
  // one does not leave the first two up.
  const wanted = [];
  if (needDb) wanted.push(['MariaDB', layout.ports.mysql]);
  if (needApache) wanted.push(['Apache', layout.ports.http], ['Apache (https)', layout.ports.https]);
  const held = [];
  for (const [what, port] of wanted) {
    if (await tcpProbe(port)) held.push(`${what} needs port ${port}, and ${await describeHolder(port)} has it`);
  }
  if (held.length) return { ok: false, portsHeld: true, reason: `${held.join('.\n  ')}.` };

  let startedDb = false;
  try {
    await writeConfig(layout);
    await trimLogs(layout);
    // The wildcard vhost names the certificate file, and Apache will not
    // start at all when a file it names is missing or does not match its
    // key. Cheap when there is nothing to do.
    await keepCertificate(layout, (await authoritySuffix(layout)) ?? '.test');
    if (needApache) {
      const check = await checkConfig(layout);
      if (!check.ok) return { ok: false, reason: `Apache does not accept its config, so nothing was started:\n    ${check.output}` };
    }
    if (needDb) {
      await ensureDatabase(layout, { log });
      log('starting MariaDB');
      const db = await startDatabase(layout);
      if (!db.ok) {
        await stopDatabase(layout);
        return { ok: false, reason: db.reason };
      }
      startedDb = true;
    }
    if (needApache) {
      // A worker left over from an Apache that died keeps its FastCGI pipe
      // and its php.ini as they were. Start from none.
      // Read again, now: the list from the top of this function is up to a
      // minute and a half old by here (the database start sits in between),
      // and Windows hands a finished program's number to the next one that
      // starts.
      const stale = await runningParts(layout);
      if (stale) await killPids(stale.apache.filter((p) => p.name.toLowerCase() === 'php-cgi.exe').map((p) => p.pid));
      log('starting Apache');
      const pid = await launch(layout.httpdExe, ['-f', layout.httpdConf], { cwd: layout.apacheDir });
      let up = false;
      const until = Date.now() + 30000;
      while (pid && Date.now() < until) {
        if ((await tcpProbe(layout.ports.http)) && (await tcpProbe(layout.ports.https))) {
          up = true;
          break;
        }
        await sleep(300);
      }
      // The port answering proves SOMETHING listens. That it is ours is what
      // closes the hole the first test fell in.
      const now = up ? await runningParts(layout) : null;
      if (!up || !now || !now.apache.some((p) => p.name.toLowerCase() === 'httpd.exe')) {
        const reason = `Apache did not come up on 127.0.0.1:${layout.ports.http} and :${layout.ports.https}.\n    ${await tail(layout.apacheErrorLog)}`;
        await stopApache(layout);
        if (startedDb) await stopDatabase(layout);
        return { ok: false, reason };
      }
      // An Apache that has just started has read the certificate on disk.
      await rm(certPaths(layout).reloadPending, { force: true }).catch(() => {});
    }
    return { ok: true, already: false, started: { database: needDb, apache: needApache } };
  } catch (err) {
    if (startedDb) await stopDatabase(layout).catch(() => {});
    return { ok: false, reason: err.message };
  }
}

/**
 * The httpd.exe that started the other one. Apache on Windows is a parent
 * that only watches and a child that serves, and it is the parent that
 * listens for the shutdown and restart signals.
 */
function apacheParent(procs) {
  const httpds = procs.filter((p) => p.name.toLowerCase() === 'httpd.exe');
  const pids = new Set(httpds.map((p) => p.pid));
  return httpds.find((p) => !pids.has(p.parent)) ?? null;
}

async function apacheGone(layout, timeoutMs) {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const parts = await runningParts(layout);
    if (parts !== null && parts.apache.length === 0) return true;
    if (Date.now() > until) return false;
    await sleep(400);
  }
}

/**
 * Stop Apache and its PHP workers. On Windows Apache is two httpd.exe (a
 * parent and the child that serves) plus one php-cgi.exe per busy worker.
 * It is asked to shut down first, so a request in flight can finish; what
 * is still there afterwards is ended by pid, and those pids were just read
 * from "programs running out of our folder", not from a file.
 */
async function stopApache(layout) {
  const parts = await runningParts(layout);
  if (parts === null) return { ok: false, reason: 'Could not ask Windows which programs are running.' };
  if (parts.apache.length === 0) return { ok: true, wasRunning: false };
  let clean = false;
  const parent = apacheParent(parts.apache);
  if (parent && (await signalEvent(`ap${parent.pid}_shutdown`))) {
    // Timed on 2026-12-04: Apache's own threads are done two seconds after
    // the signal, and then it sits for eight more waiting on its idle PHP
    // workers before ending them itself ("FastCGI process still did not
    // exit, terminating forcefully"). So the workers are ended here once
    // Apache has had its two seconds, and it exits at once: a stop takes
    // four seconds instead of twelve, and no request is cut that Apache
    // would not have cut anyway.
    await sleep(2500);
    const mid = await runningParts(layout);
    if (mid) await killPids(mid.apache.filter((p) => p.name.toLowerCase() === 'php-cgi.exe').map((p) => p.pid));
    clean = await apacheGone(layout, 8000);
  }
  if (!clean) {
    const left = await runningParts(layout);
    if (left && left.apache.length) await killPids(left.apache.map((p) => p.pid));
  }
  const gone = clean || (await apacheGone(layout, 8000));
  // Apache removes its pid file on a clean exit only, and refuses nothing
  // about a stale one: it just logs that the last run ended badly.
  if (gone) await rm(layout.apachePidFile, { force: true }).catch(() => {});
  return { ok: gone, wasRunning: true, clean, reason: gone ? undefined : 'Apache would not stop.' };
}

/**
 * Stop everything of ours. `ok` means no httpd.exe, php-cgi.exe or
 * mariadbd.exe is left running out of our folder, which was looked at, not
 * assumed. Not running in the first place is a success.
 */
async function doStop(layout) {
  // "Programs running from <root>\stack" are only ours to stop when that
  // folder is. Without this, `stack stop` with the root pointed at somebody
  // else's folder ends their httpd.exe because of where it lives.
  if (!isOurs(layout, layout.stackDir)) {
    const none = { ok: true, wasRunning: false };
    // Not "it was not running" when something is: that would be a lie the
    // user finds out about when the ports turn out to be taken.
    const there = await runningParts(layout);
    if (there && (there.apache.length || there.database.length)) {
      const reason = `Programs are running from ${layout.stackDir}, and that folder has no .agentpress-stack file, so this tool cannot tell that they are its own. They were not stopped.`;
      return { ok: false, apache: none, database: none, reason };
    }
    return { ok: true, wasRunning: false, apache: none, database: none };
  }
  const apache = await stopApache(layout);
  const database = await stopDatabase(layout);
  if (!apache.ok || !database.ok) {
    return { ok: false, apache, database, reason: [apache.reason, database.reason].filter(Boolean).join(' ') };
  }
  return { ok: true, wasRunning: Boolean(apache.wasRunning || database.wasRunning), apache, database };
}

/**
 * Tell a running Apache to read its config and certificate again without
 * dropping the sites: a graceful restart, which our Apache does in about a
 * second. Checked first, because Apache given a config it rejects on a
 * restart simply exits, and then every site is down.
 */
async function doReload(layout) {
  const parts = await runningParts(layout);
  if (parts === null) return { ok: false, reason: 'Could not ask Windows which programs are running.' };
  if (!parts.apache.some((p) => p.name.toLowerCase() === 'httpd.exe')) return { ok: true, running: false };
  await writeConfig(layout);
  const check = await checkConfig(layout);
  if (!check.ok) return { ok: false, reason: `Apache does not accept its config, so it was left running on the old one:\n    ${check.output}` };
  const parent = apacheParent(parts.apache);
  const before = new Set(parts.apache.map((p) => p.pid));
  if (parent && (await signalEvent(`ap${parent.pid}_restart`))) {
    // A restart keeps the parent and replaces the child that serves. A NEW
    // httpd.exe is the proof that the config was read again: the ports stay
    // open across it, so "the port answers" would be true of a restart that
    // never happened.
    const until = Date.now() + 20000;
    while (Date.now() < until) {
      await sleep(300);
      const now = await runningParts(layout);
      const fresh = now && now.apache.some((p) => p.name.toLowerCase() === 'httpd.exe' && !before.has(p.pid));
      if (fresh && (await tcpProbe(layout.ports.http)) && (await tcpProbe(layout.ports.https))) return { ok: true, running: true, graceful: true };
    }
  }
  // The signal did not land or Apache did not come back from it. Stop and
  // start is slower (every site is away for about two seconds) and certain.
  const stop = await stopApache(layout);
  if (!stop.ok) return { ok: false, reason: stop.reason };
  const start = await doStart(layout);
  return start.ok ? { ok: true, running: true, graceful: false } : { ok: false, reason: start.reason };
}

/** Is the folder there? Only "no such folder" is a no: one that cannot be looked at is there, and saying otherwise would report it removed. */
function folderThere(dir) {
  return stat(dir).then(
    () => true,
    (err) => err.code !== 'ENOENT',
  );
}

/**
 * Have a running Apache read a certificate that was changed on disk and is
 * not being served yet (the `reload-pending` file in the ssl folder says
 * so). With Apache stopped there is nothing to do: its next start reads the
 * file, and clears the mark.
 */
async function servePendingCertificate(layout) {
  if (!existsSync(certPaths(layout).reloadPending)) return { ok: true, running: false, reloaded: false };
  const reload = await doReload(layout);
  if (!reload.ok) return reload;
  await rm(certPaths(layout).reloadPending, { force: true }).catch(() => {});
  return { ok: true, running: Boolean(reload.running), reloaded: Boolean(reload.running) };
}

/** Everything `status` and `doctor` show: what is installed, what is behind the pins, what runs, which ports answer, and the space used. */
export async function stackStatus(layout, { pins = STACK_PINS, sizes = true } = {}) {
  const manifest = await readManifest(layout);
  const installed = await stackInstalled(layout);
  const parts = await runningParts(layout);
  const versions = {};
  const behind = [];
  for (const part of ['php', 'mariadb', 'apache', 'fcgid']) {
    versions[part] = manifest?.parts?.[part]?.version ?? null;
    if (installed && manifest.parts[part]?.sha256 !== pins[part].sha256) behind.push({ part, have: versions[part], want: pins[part].version });
  }
  return {
    root: layout.root,
    installed,
    versions,
    behind,
    running:
      parts === null
        ? null
        : { apache: parts.apache.some((p) => p.name.toLowerCase() === 'httpd.exe'), database: parts.database.length > 0 },
    ports: {
      http: { port: layout.ports.http, answering: await tcpProbe(layout.ports.http, '127.0.0.1', 500) },
      https: { port: layout.ports.https, answering: await tcpProbe(layout.ports.https, '127.0.0.1', 500) },
      mysql: { port: layout.ports.mysql, answering: await tcpProbe(layout.ports.mysql, '127.0.0.1', 500) },
    },
    databaseInitialised: databaseInitialised(layout),
    // Is there anything to remove? Asked of the folders, not of the byte
    // counts below: a folder that cannot be read counts 0 bytes and is
    // still there.
    // "There" means there AND ours: a folder this tool did not make is not
    // something it has, or will remove. Those are listed under `foreign`.
    exists: {
      programs: [layout.stackDir, layout.confDir, layout.runDir].some((d) => isOurs(layout, d)),
      data: isOurs(layout, layout.dataDir),
    },
    foreign: await foreignAmong(layout, [layout.stackDir, layout.confDir, layout.runDir, layout.dataDir]).catch(() => []),
    // `doctor` passes sizes: false. It shows none of these, and counting
    // walks every database folder (review, 2026-12-09).
    bytes: sizes
      ? {
          programs: await dirSize(layout.stackDir),
          config: (await dirSize(layout.confDir)) + (await dirSize(layout.runDir)),
          data: await dirSize(layout.dataDir),
        }
      : null,
  };
}

/**
 * Remove the programs, the config and the run folder, and say how much
 * space came back. The databases stay unless `data: true` is passed, and
 * the caller asks that as its own question: they are the one thing here
 * that cannot be downloaded again.
 *
 * Each folder is asked on its own whether this tool made it (owned.mjs),
 * and one that holds files and is not ours stops the whole removal before
 * anything is deleted. The root can be set with an environment variable,
 * and "delete <root>\conf" must not be something a typo can point at
 * another folder.
 */
async function doRemove(layout, { data = false } = {}) {
  try {
    // `stack` last: the programs are what a cut-off run most needs to still
    // recognise as ours, and removeOwned keeps each folder's marker until
    // everything else in it is gone.
    const all = [layout.runDir, layout.confDir, layout.stackDir];
    const foreign = await foreignAmong(layout, [...all, ...(data ? [layout.dataDir] : [])]);
    if (foreign.length) {
      return {
        ok: false,
        reason: `${foreign.join(', ')}: not ${foreign.length === 1 ? 'a folder' : 'folders'} this tool made (no .agentpress-stack or .agentpress-data file in ${foreign.length === 1 ? 'it' : 'them'}, or a link to another folder). Nothing was removed.`,
      };
    }
    // Only folders with our marker. An EMPTY folder with none is not ours
    // either: with the root pointed at a project, that is the project's own
    // empty `conf`, and deleting it is deleting somebody's folder.
    const programDirs = all.filter((dir) => isOurs(layout, dir));
    const dataOurs = isOurs(layout, layout.dataDir);
    const dataThere = await folderThere(layout.dataDir);
    const targets = [...(data && dataOurs ? [layout.dataDir] : []), ...programDirs];
    if (!targets.length) return { ok: true, freed: 0, nothing: true, dataKept: dataThere };

    const stop = await doStop(layout);
    if (!stop.ok) return { ok: false, reason: `The stack is running and would not stop: ${stop.reason}` };

    let freed = 0;
    for (const dir of targets) freed += await dirSize(dir);
    for (const dir of targets) {
      const gone = await removeOwned(layout, dir);
      // Stop at the first thing that will not go: what is left keeps its
      // marker, so the next run can finish.
      if (!gone.ok) return { ok: false, freed, reason: `Could not delete: ${gone.left.join(', ')}. Something still has a file open there. Run this again once it is closed.` };
    }
    const dataKept = await folderThere(layout.dataDir);
    return { ok: true, freed, dataKept, dataBytes: dataKept ? await dirSize(layout.dataDir) : 0 };
  } catch (err) {
    return { ok: false, reason: err.message };
  }
}

// The public commands. Each takes the lock, so the functions above can call
// one another (an install stops and starts, a reload falls back to a start)
// without asking for a lock they already hold.

/**
 * Install or update the programs, then make the database folder, its root
 * password and the certificate. Stops a running stack first when a program
 * has to be replaced, says it did, and starts it again.
 */
export function installStack(layout, opts) {
  return withLock(layout, 'install', () => doInstall(layout, opts), { create: true });
}

/** Start what is not running. Refuses a port another program has. */
export function startStack(layout, opts) {
  return withLock(layout, 'start', () => doStart(layout, opts));
}

/** Stop everything of ours. Not running in the first place is a success. */
export function stopStack(layout) {
  return withLock(layout, 'stop', () => doStop(layout));
}

/** Make a running Apache read its config and certificate again. */
export function reloadApache(layout) {
  return withLock(layout, 'reload', () => doReload(layout));
}

/** Remove the programs and config, and with `data: true` the databases. */
export function removeStack(layout, opts) {
  return withLock(layout, 'remove', () => doRemove(layout, opts));
}

/**
 * Put site names on the served certificate, or take them off, and have a
 * running Apache pick the new one up. `add` and `drop` are lists of
 * hostnames; every name already there stays unless it is dropped.
 *
 * This is the only way a site's name reaches the certificate. Browsers do
 * not accept `*.test` (a wildcard one step under a top-level name), so a
 * site that is not listed by name gets a certificate warning however well
 * the wildcard vhost serves it. The first version had the issuer and never
 * called it from a scaffold (review, 2026-12-04).
 *
 * Returns `{ ok, changed, serving }`. Never throws: the caller is in the
 * middle of making or removing a site, and a certificate that could not be
 * changed is a line in its summary, not a reason to stop.
 */
export function changeCertificateNames(layout, { add = [], drop = [] } = {}) {
  return withLock(layout, 'certificate', async () => {
    try {
      if (!(await stackInstalled(layout))) return { ok: false, changed: false, reason: 'The stack is not installed here.' };
      const lower = (list) => list.map((h) => String(h).trim().toLowerCase()).filter(Boolean);
      const gone = new Set(lower(drop));
      const names = [...new Set([...(await certificateHostnames(layout)), ...lower(add)])].filter((n) => !gone.has(n));
      const res = await ensureCertificate(layout, (await authoritySuffix(layout)) ?? '.test', names);
      // Whether THIS call changed the file is not the question. A change by
      // an earlier call whose reload failed is still not being served.
      const served = await servePendingCertificate(layout);
      if (!served.ok) return { ok: false, changed: res.changed, names: res.names, reason: served.reason };
      return { ok: true, changed: res.changed, names: res.names, serving: served.running };
    } catch (err) {
      return { ok: false, changed: false, reason: err.message };
    }
  });
}
