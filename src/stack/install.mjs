// Download, verify and unpack the stack's programs.
//
// The order of trust: a file is hashed WHILE it is written, compared with the
// pin, and only then unpacked. A file that fails is deleted and nothing of it
// is ever run. See pins.mjs for what each digest was checked against.
//
// The order of space (operator's requirement, 2026-12-04): archives live in
// one folder under the stack root and each is deleted the moment it is
// unpacked; a part is unpacked beside its final place and swapped in, so a
// failed install leaves the previous version working and no half folder
// behind; the old version is removed when the new one is in, never kept
// beside it.
import { createHash } from 'node:crypto';
import { createWriteStream, existsSync, readFileSync } from 'node:fs';
import { copyFile, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { renameWithRetry, rmWithRetry } from '../fsutil.mjs';
import { STACK_PINS } from './pins.mjs';
import { PHP_EXTENSIONS, phpIni } from './config.mjs';
import { run } from './proc.mjs';
import { claimFolder, foreignAmong } from './owned.mjs';

// Windows ships bsdtar as tar.exe since Windows 10 1803, and it reads zip.
// Absolute path: a bare `tar` would find Git's GNU tar first on a developer's
// PATH, and GNU tar cannot unpack a zip.
function tarExe() {
  return join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
}

/** Bytes used by a folder, 0 when it is not there. For `status`, `remove` and the tests that check a clean-up. */
export async function dirSize(dir) {
  let total = 0;
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const e of entries) {
    const p = join(dir, e.name);
    if (e.isDirectory()) total += await dirSize(p);
    else total += await stat(p).then((s) => s.size, () => 0);
  }
  return total;
}

export async function readManifest(layout) {
  try {
    const m = JSON.parse(await readFile(layout.manifest, 'utf8'));
    return m && typeof m === 'object' && m.parts && typeof m.parts === 'object' ? m : null;
  } catch {
    return null;
  }
}

/** Written beside itself and renamed in, so a run cut off mid-write leaves the old manifest, not half of a new one. */
async function writeManifest(layout, manifest) {
  await mkdir(layout.stackDir, { recursive: true });
  const fresh = `${layout.manifest}.new`;
  await writeFile(fresh, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  await renameWithRetry(fresh, layout.manifest);
}

/**
 * Is there a stack here that can be started? The manifest must say every
 * part finished AND the programs must be on disk: a manifest alone would
 * call a folder someone half-deleted "installed".
 */
export async function stackInstalled(layout) {
  return stackInstalledSync(layout);
}

/**
 * The programs each part must have on disk to count as there. One list, read
 * by "is it installed" AND by "does this part need downloading again". The
 * first version had two: installed wanted php-cgi.exe, install only looked
 * for php.exe, so a stack missing the first could be neither started nor
 * repaired (review, 2026-12-04).
 */
const PART_PROOF = {
  php: ['phpExe', 'phpCgiExe'],
  mariadb: ['mariadbdExe', 'mariadbClientExe', 'mariadbAdminExe', 'mariadbInstallDbExe'],
  apache: ['httpdExe', 'opensslExe'],
};

function partOnDisk(layout, part) {
  return PART_PROOF[part].every((key) => existsSync(layout[key]));
}

/** The same answer without a promise, for `installed()` on the environment object, which callers use inside an expression. One rule in one place: the first version of that method had its own copy and left out `complete`. */
export function stackInstalledSync(layout) {
  let m;
  try {
    m = JSON.parse(readFileSync(layout.manifest, 'utf8'));
  } catch {
    return false;
  }
  if (!m || typeof m !== 'object' || !m.parts || typeof m.parts !== 'object' || m.complete !== true) return false;
  return Object.keys(PART_PROOF).every((part) => partOnDisk(layout, part));
}

/**
 * The folders install writes into that hold something and are not ours.
 * Empty means an install may go ahead. See owned.mjs for the rule.
 *
 * Asked BEFORE anything is stopped, downloaded or written. Point
 * AGENTPRESS_STACK_ROOT at somebody else's folder and the first version
 * wrote its manifest there, and `remove` then trusted that manifest.
 */
export function foreignFolders(layout) {
  return foreignAmong(layout, [layout.stackDir, layout.confDir, layout.runDir]);
}

/**
 * Fetch one pinned file into `dest`, hashing as it goes.
 *
 * The digest decides, not the address: MariaDB's download address redirects
 * to whichever mirror is nearest, and that is fine precisely because a
 * mirror cannot change the file without changing the hash. The timer is an
 * idle timer, reset by every chunk: a slow line finishes, a dead one does
 * not hang forever.
 */
async function fetchVerified(pin, dest, { onBytes, fetchImpl = fetch, idleMs = 60000 } = {}) {
  const failures = [];
  for (const url of pin.urls) {
    const ctl = new AbortController();
    let timer = setTimeout(() => ctl.abort(), idleMs);
    const hash = createHash('sha256');
    let bytes = 0;
    try {
      const res = await fetchImpl(url, { signal: ctl.signal, redirect: 'follow' });
      if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
      const total = Number(res.headers.get('content-length')) || 0;
      await pipeline(
        Readable.fromWeb(res.body),
        async function* tap(source) {
          for await (const chunk of source) {
            clearTimeout(timer);
            timer = setTimeout(() => ctl.abort(), idleMs);
            hash.update(chunk);
            bytes += chunk.length;
            onBytes?.(bytes, total);
            yield chunk;
          }
        },
        createWriteStream(dest),
      );
      const actual = hash.digest('hex');
      if (actual !== pin.sha256) {
        // Not tried again from the next address on purpose: a wrong file
        // from the project's own server is a finding to stop on, not a
        // glitch to route around.
        await rm(dest, { force: true });
        throw Object.assign(
          new Error(
            `${pin.file} failed its SHA-256 check, so nothing of it was unpacked.\n` +
              `  from     ${url}\n  expected ${pin.sha256}\n  actual   ${actual}\n` +
              '  The file was changed, replaced or cut short.',
          ),
          { digestMismatch: true },
        );
      }
      return { url, bytes };
    } catch (err) {
      await rm(dest, { force: true }).catch(() => {});
      if (err.digestMismatch) throw err;
      failures.push(`${url}: ${ctl.signal.aborted ? `no data for ${idleMs / 1000} seconds` : err.message}`);
    } finally {
      clearTimeout(timer);
    }
  }
  throw new Error(`Could not download ${pin.file}.\n  ${failures.join('\n  ')}`);
}

async function unpack(archive, dest, extra = []) {
  await rmWithRetry(dest);
  await mkdir(dest, { recursive: true });
  const res = await run(tarExe(), ['-xf', archive, '-C', dest, ...extra]);
  if (res.code !== 0) {
    await rmWithRetry(dest).catch(() => {});
    throw new Error(`Could not unpack ${archive} (tar exit ${res.code}): ${(res.stderr || res.stdout).trim().split(/\r?\n/).slice(-3).join(' | ')}`);
  }
}

/** Put a freshly unpacked folder in place of the current one. The old one goes only once the new one is in. */
async function swapIn(fresh, target) {
  const old = `${target}.old`;
  await rmWithRetry(old);
  if (existsSync(target)) await renameWithRetry(target, old);
  try {
    await renameWithRetry(fresh, target);
  } catch (err) {
    if (existsSync(old) && !existsSync(target)) await renameWithRetry(old, target).catch(() => {});
    throw err;
  }
  await rmWithRetry(old);
}

async function findFile(dir, name) {
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) {
      const hit = await findFile(p, name);
      if (hit) return hit;
    } else if (e.name.toLowerCase() === name) {
      return p;
    }
  }
  return null;
}

// What each archive looks like inside, as seen on 2026-12-04:
//   php      no top folder.
//   mariadb  one top folder, mariadb-<version>-winx64/. The .pdb files are
//            debugger symbols and nothing runs them.
//   apache   Apache24/ plus loose readme files at the top, which
//            --strip-components drops. manual/ is 30 MB of documentation.
//   fcgid    a folder holding mod_fcgid.so, to copy into Apache's modules/.
const UNPACK = {
  php: [],
  mariadb: ['--strip-components=1', '--exclude=*.pdb', '--exclude=*/mariadb-test', '--exclude=*/mysql-test', '--exclude=*/sql-bench'],
  apache: ['--strip-components=1', '--exclude=Apache24/manual'],
};

const PART_DIR = { php: 'phpDir', mariadb: 'mariadbDir', apache: 'apacheDir' };

/**
 * A program that will not start because Windows lacks the Visual C++ runtime
 * exits with 0xC0000135 and prints nothing. Every one of these builds needs
 * that runtime, and installing it needs an administrator, so it is named
 * instead of reported as a number.
 */
function explainExit(res) {
  if (res.code === 3221225781 || res.code === -1073741515) {
    return (
      'Windows could not start it: the Microsoft Visual C++ runtime (2015 to 2022, x64) is missing.\n' +
      '  Install it from https://aka.ms/vs/17/release/vc_redist.x64.exe (needs an administrator), then run this again.'
    );
  }
  return (res.stderr || res.stdout || `exit ${res.code}`).trim().split(/\r?\n/).slice(0, 3).join(' | ');
}

/** Run each program once and read back what it says it is. Proves the unpack, the runtime and the php.ini in one go. */
export async function probeStack(layout) {
  const problems = [];
  const versions = {};
  const httpd = await run(layout.httpdExe, ['-v'], { timeoutMs: 30000 });
  if (httpd.code !== 0) problems.push(`Apache: ${explainExit(httpd)}`);
  else versions.apache = (httpd.stdout.match(/Apache\/([\d.]+)/) || [])[1] ?? null;

  const db = await run(layout.mariadbdExe, ['--version'], { timeoutMs: 30000 });
  if (db.code !== 0) problems.push(`MariaDB: ${explainExit(db)}`);
  else versions.mariadb = (db.stdout.match(/Ver ([\d.]+)-MariaDB/i) || [])[1] ?? null;

  // php.exe reads the php.ini beside it, unless PHPRC says otherwise. It is
  // set to our folder so a variable left in the user's environment by
  // another PHP cannot point this one at that PHP's settings.
  const env = { ...process.env, PHPRC: layout.phpDir };
  const php = await run(layout.phpExe, ['-d', 'display_errors=stderr', '-r', 'echo PHP_VERSION, "\\n", implode(",", get_loaded_extensions());'], { env, timeoutMs: 30000 });
  if (php.code !== 0) {
    problems.push(`PHP: ${explainExit(php)}`);
  } else {
    const [version, loaded = ''] = php.stdout.trim().split(/\r?\n/);
    versions.php = version;
    const have = new Set(loaded.toLowerCase().split(','));
    const absent = PHP_EXTENSIONS.filter((e) => !have.has(e));
    if (absent.length) problems.push(`PHP started without: ${absent.join(', ')}. ${php.stderr.trim().split(/\r?\n/)[0] ?? ''}`.trim());
  }
  return { ok: problems.length === 0, problems, versions };
}

/**
 * Which parts an install would replace: those whose recorded digest is not
 * the pinned one, or whose program is gone from disk. Empty means an install
 * has nothing to download. The caller uses it to decide whether a RUNNING
 * stack has to be stopped first: stopping every site to then find there was
 * nothing to do is exactly what the first run of `stack install` on an
 * installed stack did (2026-12-04).
 */
export async function pendingParts(layout, { pins = STACK_PINS } = {}) {
  const manifest = await readManifest(layout);
  const pending = [];
  for (const part of ['php', 'mariadb', 'apache']) {
    if (manifest?.parts?.[part]?.sha256 !== pins[part].sha256 || !partOnDisk(layout, part)) pending.push(part);
  }
  if (manifest?.parts?.fcgid?.sha256 !== pins.fcgid.sha256 || !existsSync(join(layout.apacheDir, 'modules', 'mod_fcgid.so'))) pending.push('fcgid');
  return pending;
}

/**
 * Install or update the programs to what `pins` names. Safe to run again: a
 * part already at its pinned version is left alone, so an install that was
 * cut off resumes where it stopped.
 *
 * Does not touch databases, config or certificates, and refuses nothing
 * about running processes itself: the caller (index.mjs) stops the stack
 * first, because Windows will not let a running program's folder be renamed.
 *
 * `log(line)` gets one line per step; `onBytes(part, done, total)` is for a
 * progress bar.
 */
export async function installPrograms(layout, { pins = STACK_PINS, log = () => {}, onBytes, fetchImpl } = {}) {
  if (!existsSync(tarExe())) {
    throw new Error(`${tarExe()} is missing. Windows has shipped it since Windows 10 version 1803; this tool unpacks its downloads with it.`);
  }
  const foreign = await foreignFolders(layout);
  if (foreign.length) {
    throw new Error(
      `${foreign.join(', ')} already ${foreign.length === 1 ? 'holds' : 'hold'} files, and nothing says this tool put them there (no .agentpress-stack file). Nothing was changed.\n` +
        '  Move them away, or point AGENTPRESS_STACK_ROOT at an empty folder.',
    );
  }
  // All three now, before anything is put in any of them: php.ini's temp
  // folder goes under `run` further down, and a folder is only claimed
  // while it is still empty.
  for (const dir of [layout.stackDir, layout.confDir, layout.runDir]) await claimFolder(layout, dir);
  const manifest = (await readManifest(layout)) ?? { parts: {} };
  // "Not finished" is written AFTER something on disk has changed, never
  // before. An update whose download fails, or whose new folder cannot be
  // swapped in because a program still has a file open in the old one, has
  // changed nothing: the old programs are all there, and the caller is
  // about to start them again. The first version marked the stack
  // unfinished up front, and the second just before the swap, so in both
  // that restart was refused and a failed update left every site down
  // (reviews, 2026-12-04). Nothing is lost by marking late: a part that is
  // half there fails "are its programs on disk", which is asked as well.
  // A stack that was never finished is written straight away, so `status`
  // can say an install was started here.
  const wasComplete = manifest.complete === true;
  let marked = false;
  const markUnfinished = async () => {
    if (marked) return;
    marked = true;
    manifest.complete = false;
    await writeManifest(layout, manifest);
  };
  if (!wasComplete) await markUnfinished();
  const done = [];

  try {
    for (const part of ['php', 'mariadb', 'apache']) {
      const pin = pins[part];
      const current = manifest.parts[part];
      if (current && current.sha256 === pin.sha256 && partOnDisk(layout, part)) {
        log(`${part} ${pin.version} is already here`);
        continue;
      }
      await mkdir(layout.downloadDir, { recursive: true });
      const archive = join(layout.downloadDir, pin.file);
      log(`downloading ${part} ${pin.version}`);
      await fetchVerified(pin, archive, { fetchImpl, onBytes: onBytes ? (b, t) => onBytes(part, b, t) : undefined });
      log(`unpacking ${part}`);
      const fresh = `${layout[PART_DIR[part]]}.new`;
      await unpack(archive, fresh, UNPACK[part]);
      await rm(archive, { force: true });
      if (part === 'apache') {
        // Swapping Apache takes its modules folder with it, so the FastCGI
        // module has to go back in below even when its own pin did not move.
        delete manifest.parts.fcgid;
      }
      await swapIn(fresh, layout[PART_DIR[part]]);
      await markUnfinished();
      const absent = PART_PROOF[part].filter((key) => !existsSync(layout[key]));
      if (absent.length) {
        throw new Error(`${part} unpacked, but ${absent.map((key) => layout[key]).join(', ')} is not there. The archive is not laid out the way this version expects.`);
      }
      manifest.parts[part] = { version: pin.version, file: pin.file, sha256: pin.sha256 };
      await writeManifest(layout, manifest);
      done.push(part);
    }

    const fcgidTarget = join(layout.apacheDir, 'modules', 'mod_fcgid.so');
    if (!(manifest.parts.fcgid && manifest.parts.fcgid.sha256 === pins.fcgid.sha256 && existsSync(fcgidTarget))) {
      const pin = pins.fcgid;
      await mkdir(layout.downloadDir, { recursive: true });
      const archive = join(layout.downloadDir, pin.file);
      log(`downloading the FastCGI module ${pin.version}`);
      await fetchVerified(pin, archive, { fetchImpl, onBytes: onBytes ? (b, t) => onBytes('fcgid', b, t) : undefined });
      const tmp = join(layout.downloadDir, 'fcgid');
      await unpack(archive, tmp);
      await rm(archive, { force: true });
      const so = await findFile(tmp, 'mod_fcgid.so');
      if (!so) throw new Error(`${pin.file} holds no mod_fcgid.so.`);
      await copyFile(so, fcgidTarget);
      await markUnfinished();
      await rmWithRetry(tmp);
      manifest.parts.fcgid = { version: pin.version, file: pin.file, sha256: pin.sha256 };
      await writeManifest(layout, manifest);
      done.push('fcgid');
    }

    // php.ini is checked on every install, not only a fresh one: it holds
    // absolute paths, and it is ours to keep right. Written only when it
    // differs, so an install with nothing to do changes nothing on disk.
    const dev = await readFile(join(layout.phpDir, 'php.ini-development'), 'utf8');
    const ini = phpIni(dev, layout);
    if (ini.missing.length) {
      throw new Error(`php.ini-development has no line for: ${ini.missing.join(', ')}. This PHP build is not laid out the way this version expects.`);
    }
    if ((await readFile(layout.phpIni, 'utf8').catch(() => null)) !== ini.text) {
      await writeFile(layout.phpIni, ini.text, 'utf8');
      await markUnfinished();
    }
    await mkdir(layout.tmpDir, { recursive: true });

    const probe = await probeStack(layout);
    if (!probe.ok) throw new Error(`The programs are unpacked but did not pass their first run.\n  ${probe.problems.join('\n  ')}`);

    manifest.complete = true;
    manifest.installedAt = new Date().toISOString();
    await writeManifest(layout, manifest);
    return { installed: done, versions: probe.versions };
  } finally {
    // Whatever happened, no archive and no half-unpacked folder stays.
    await rmWithRetry(layout.downloadDir).catch(() => {});
    for (const key of Object.values(PART_DIR)) {
      await rmWithRetry(`${layout[key]}.new`).catch(() => {});
    }
  }
}
