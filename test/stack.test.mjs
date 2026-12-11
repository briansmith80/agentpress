// Our own stack (src/stack/) and the choice between environments, as far as
// they can be pinned with no Apache, PHP, MariaDB or network: the config
// text, the layout, the pins, and the refusals.
//
// What this file cannot see is the stack actually running, which is where
// every real finding came from on 2026-12-04 (a wrapper path cut at a space,
// `httpd -k` needing a service, a root-account list read as empty). Each of
// those now has a case here pinning the fix, and the live run on side ports
// stays the test that counts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

import { stackLayout, DEFAULT_PORTS, markerOf, mysqlPortFromEnv } from '../src/stack/layout.mjs';
import { claimFolder, isOurs, removeOwned } from '../src/stack/owned.mjs';
import { APACHE_MODULES, PHP_EXTENSIONS, authorityConf, httpdConf, leafConf, phpIni } from '../src/stack/config.mjs';
import { STACK_PINS } from '../src/stack/pins.mjs';
import { foreignFolders, installPrograms, pendingParts, readManifest, stackInstalled, stackInstalledSync } from '../src/stack/install.mjs';
import { changeCertificateNames, removeStack, stopStack } from '../src/stack/index.mjs';
import { dataFolderOurs, ensureDatabase, ownListener, readRootPassword } from '../src/stack/db.mjs';
import { certPaths, certificateHostnames, ensureAuthority } from '../src/stack/cert.mjs';
import { signalEvent } from '../src/stack/proc.mjs';
import { chooseEnvironment, ownSitesRoot, sitesRootProblem } from '../src/env/index.mjs';
import { laragonEnvironment } from '../src/env/laragon.mjs';
import { ownEnvironment } from '../src/env/own.mjs';
import { STACK_SUBCOMMANDS, formatBytes, stackCommand } from '../src/stack-command.mjs';

async function withTempDir(run) {
  const dir = await mkdtemp(join(tmpdir(), 'agentpress-stack-'));
  try {
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

const PROGRAMS = ['httpdExe', 'opensslExe', 'phpExe', 'phpCgiExe', 'mariadbdExe', 'mariadbClientExe', 'mariadbAdminExe', 'mariadbInstallDbExe'];

/** Empty files where the programs would be, so "is it on disk" can be asked without a download. */
async function fakePrograms(layout) {
  for (const key of PROGRAMS) {
    await mkdir(dirname(layout[key]), { recursive: true });
    await writeFile(layout[key], '');
  }
}

const SPACED = stackLayout({ root: 'C:\\Users\\John Smith\\AppData\\Local\\agentpress' });

test('layout: everything the stack makes is under its one root', () => {
  const l = stackLayout({ root: 'D:\\ap' });
  for (const [key, value] of Object.entries(l)) {
    if (typeof value !== 'string') continue;
    assert.ok(value === 'D:\\ap' || value.startsWith('D:\\ap\\'), `${key} = ${value} is outside the root`);
  }
  assert.deepEqual({ ...l.ports }, { ...DEFAULT_PORTS });
});

test('layout: the databases and the root password sit outside the folder `remove` deletes', () => {
  const l = stackLayout({ root: 'D:\\ap' });
  for (const kept of [l.mariadbData, l.rootPasswordFile]) {
    for (const removed of [l.stackDir, l.confDir, l.runDir]) {
      assert.ok(!kept.startsWith(`${removed}\\`), `${kept} would go with ${removed}`);
    }
  }
});

test('layout: a port that is not a port, or a root that would break out of a quoted path, is refused', () => {
  assert.throws(() => stackLayout({ root: 'D:\\ap', ports: { http: 0 } }), /port/);
  assert.throws(() => stackLayout({ root: 'D:\\ap', ports: { mysql: '3306; --x' } }), /port/);
  assert.throws(() => stackLayout({ root: 'D:\\a"p' }), /double quote/);
  assert.throws(() => stackLayout({ root: 'D:\\ap\nListen 0.0.0.0:80' }), /line break/);
});

test('httpd.conf: Apache listens on loopback only, on the layout ports', () => {
  const conf = httpdConf(stackLayout({ root: 'D:\\ap', ports: { http: 8081, https: 8444 } }));
  const listens = conf.split('\n').filter((l) => /^Listen\s/.test(l));
  assert.deepEqual(listens, ['Listen 127.0.0.1:8081', 'Listen 127.0.0.1:8444 https']);
});

test('httpd.conf: the Authorization header is passed to PHP (without it an application password answers 401)', () => {
  assert.match(httpdConf(SPACED), /^FcgidPassHeader Authorization$/m);
});

test('regression: the FastCGI wrapper path has no space, even when the Windows account name does', () => {
  // mod_fcgid cuts the value at the first space, quoted or not. With the
  // stack under "C:\Users\John Smith" an absolute path made Apache refuse to
  // start: "Wrapper C:/Users/John cannot be accessed".
  const line = httpdConf(SPACED).split('\n').find((l) => /^\s*FcgidWrapper\s/.test(l));
  const value = line.match(/FcgidWrapper\s+"([^"]+)"\s+\.php/)[1];
  assert.equal(value, '../php/php-cgi.exe');
  assert.doesNotMatch(value, /\s/);
});

test('httpd.conf: every other path is quoted, so a space in the account name cannot split a directive', () => {
  for (const line of httpdConf(SPACED).split('\n')) {
    if (!line.includes('John Smith')) continue;
    if (line.trim().startsWith('#')) continue;
    assert.match(line, /"[^"]*John Smith[^"]*"/, `unquoted path in: ${line}`);
  }
});

test('httpd.conf: the filesystem is denied by default and the vhost folder is included last', () => {
  const conf = httpdConf(SPACED);
  assert.match(conf, /<Directory \/>\s+AllowOverride None\s+Require all denied\s+<\/Directory>/);
  const lines = conf.trim().split('\n');
  assert.match(lines[lines.length - 1], /^IncludeOptional ".*\/conf\/sites-enabled\/\*\.conf"$/);
});

test('httpd.conf: PHP is handed SystemRoot (a Windows program without it cannot open a socket)', () => {
  const conf = httpdConf(SPACED, { windowsDir: 'C:\\Windows' });
  assert.match(conf, /^FcgidInitialEnv SystemRoot "C:\/Windows"$/m);
  assert.match(conf, /^FcgidInitialEnv TEMP ".*\/run\/tmp"$/m);
});

test('httpd.conf: the module list carries what a plugin .htaccess can ask for, each once', () => {
  const names = APACHE_MODULES.map(([n]) => n);
  assert.equal(new Set(names).size, names.length);
  for (const needed of ['rewrite_module', 'access_compat_module', 'headers_module', 'ssl_module', 'fcgid_module', 'vhost_alias_module']) {
    assert.ok(names.includes(needed), `${needed} is not loaded`);
  }
});

const DEV_INI = [
  '[PHP]',
  'memory_limit = 128M',
  'post_max_size = 8M',
  'upload_max_filesize = 2M',
  ';extension_dir = "ext"',
  ';sys_temp_dir = "/tmp"',
  ';upload_tmp_dir =',
  ';extension=curl',
  ';extension=fileinfo',
  ';extension=gd',
  ';extension=intl',
  ';extension=mbstring',
  ';extension=exif      ; Must be after mbstring as it depends on it',
  ';extension=mysqli',
  ';extension=openssl',
  ';extension=pdo_mysql',
  ';extension=pdo_pgsql',
  ';extension=sodium',
  ';extension=zip',
  '[Session]',
  ';session.save_path = "/tmp"',
  '',
].join('\r\n');

test('php.ini: every extension is switched on, and the file keeps its line endings', () => {
  const { text, missing } = phpIni(DEV_INI, SPACED);
  assert.deepEqual(missing, []);
  for (const ext of PHP_EXTENSIONS) assert.match(text, new RegExp(`^extension=${ext}\\b`, 'm'), `${ext} is not on`);
  assert.match(text, /^;extension=pdo_pgsql\r$/m, 'an extension nobody asked for was switched on');
  assert.equal(text.split('\r\n').length, DEV_INI.split('\r\n').length);
});

test('regression: exif is switched on although its line carries a trailing comment', () => {
  // The first test's pattern expected the line to end after the name, missed
  // this one, and PHP came up without exif with nothing said.
  const { text } = phpIni(DEV_INI, SPACED);
  assert.match(text, /^extension=exif      ; Must be after mbstring as it depends on it\r$/m);
});

test('php.ini: an extension with no line is REPORTED, never skipped in silence', () => {
  const { missing } = phpIni(DEV_INI.replace(';extension=mysqli\r\n', ''), SPACED);
  assert.deepEqual(missing, ['mysqli']);
});

test("php.ini: PHP's temp files stay under the stack's root, and paths with a space are quoted", () => {
  const { text } = phpIni(DEV_INI, SPACED);
  const tmp = '"C:/Users/John Smith/AppData/Local/agentpress/run/tmp"';
  for (const key of ['sys_temp_dir', 'upload_tmp_dir', 'session.save_path']) {
    assert.ok(text.includes(`${key} = ${tmp}`), `${key} is not set to the run folder`);
  }
  assert.ok(text.includes('extension_dir = "C:/Users/John Smith/AppData/Local/agentpress/stack/php/ext"'));
  assert.match(text, /^memory_limit = 512M\r$/m);
});

test("php.ini: uploads over 2 MB are taken, and the limits fit inside each other and under fcgid's", () => {
  // Found 2026-12-09: our php.ini left PHP's 2M / 8M defaults, so a media
  // upload or plugin zip over 2 MB failed on our stack and not on Laragon.
  const { text } = phpIni(DEV_INI, SPACED);
  const mb = (key) => Number(text.match(new RegExp(`^${key} = (\\d+)M\r$`, 'm'))?.[1]);
  const upload = mb('upload_max_filesize');
  const post = mb('post_max_size');
  assert.ok(upload >= 64, `upload_max_filesize is ${upload}M`);
  assert.ok(post > upload, `post_max_size ${post}M is not above upload_max_filesize ${upload}M`);
  const fcgid = Number(httpdConf(SPACED).match(/^FcgidMaxRequestLen (\d+)$/m)[1]);
  assert.ok(post * 1024 * 1024 < fcgid, 'post_max_size is over FcgidMaxRequestLen');
  assert.equal(text.match(/^upload_max_filesize =/gm).length, 1);
});

test('certificate authority: limited to names under the local suffix, and the limit is critical', () => {
  const conf = authorityConf('.test');
  assert.match(conf, /^nameConstraints = critical,permitted;DNS:test$/m);
  assert.match(conf, /^basicConstraints = critical,CA:TRUE,pathlen:0$/m);
  assert.match(authorityConf('.dev.local'), /permitted;DNS:dev\.local$/m);
});

test('certificate: a suffix or hostname that could add a line to the OpenSSL config is refused', () => {
  for (const bad of ['test', '.te st', '.test\nsubjectAltName=DNS:bank.example', '.', '', '.TEST', '.test,DNS:evil.example']) {
    assert.throws(() => authorityConf(bad), /not a hostname suffix/, JSON.stringify(bad));
  }
  for (const bad of ['a.test\nkeyUsage=keyCertSign', 'a b.test', '*.x.test', 'a.test,DNS:bank.example', '-a.test']) {
    assert.throws(() => leafConf('.test', [bad]), /not a hostname/, JSON.stringify(bad));
  }
});

test('certificate: every site is named, with the wildcard first, and a name outside the suffix is refused', () => {
  const { names, text } = leafConf('.test', ['One.test', 'two.test', 'one.test']);
  assert.deepEqual(names, ['*.test', 'one.test', 'two.test']);
  assert.match(text, /^subjectAltName = DNS:\*\.test,DNS:one\.test,DNS:two\.test$/m);
  assert.match(text, /^basicConstraints = critical,CA:FALSE$/m);
  assert.throws(() => leafConf('.test', ['bank.example.com']), /not under \.test/);
  assert.throws(() => leafConf('.test', ['nottest']), /not a hostname/);
});

test('pins: each download has a version, an https address on its own project and a full SHA-256', () => {
  const hosts = { php: ['downloads.php.net'], mariadb: ['downloads.mariadb.org', 'archive.mariadb.org'], apache: ['www.apachelounge.com'], fcgid: ['www.apachelounge.com'] };
  assert.deepEqual(Object.keys(STACK_PINS).sort(), ['apache', 'fcgid', 'mariadb', 'php']);
  for (const [part, pin] of Object.entries(STACK_PINS)) {
    assert.match(pin.sha256, /^[0-9a-f]{64}$/, `${part} digest`);
    assert.ok(pin.file.includes(pin.version), `${part}: the file name does not carry the version, so one was bumped without the other`);
    assert.ok(pin.urls.length >= 1);
    for (const url of pin.urls) {
      const u = new URL(url);
      assert.equal(u.protocol, 'https:');
      assert.ok(hosts[part].includes(u.hostname), `${part}: ${u.hostname}`);
      assert.ok(url.endsWith(`/${pin.file}`), `${part}: the address does not end in the pinned file name`);
    }
  }
  // Non-thread-safe on purpose: it runs as FastCGI. The thread-safe build
  // has a different file name and would load, then crash under mod_fcgid.
  assert.match(STACK_PINS.php.file, /-nts-/);
});

test('install: a download whose digest does not match is deleted and nothing of it is unpacked', async () => {
  await withTempDir(async (root) => {
    const layout = stackLayout({ root });
    let asked = 0;
    const fetchImpl = async () => {
      asked += 1;
      return new Response('not the file that was pinned');
    };
    await assert.rejects(() => installPrograms(layout, { fetchImpl }), /failed its SHA-256 check/);
    // One address only: a wrong file is a finding to stop on, not a glitch to
    // route around by trying the next mirror.
    assert.equal(asked, 1);
    assert.equal(existsSync(layout.phpDir), false);
    assert.equal(existsSync(layout.downloadDir), false, 'the archive folder was left behind');
    assert.equal(await stackInstalled(layout), false);
    // The manifest is there and says "not finished", which is what lets
    // `remove` clean up an install cut off in its first minute.
    assert.equal((await readManifest(layout)).complete, false);
    assert.deepEqual(await pendingParts(layout), ['php', 'mariadb', 'apache', 'fcgid']);
  });
});

test('install: an address that fails falls through to the next, and all failing names every one tried', async () => {
  await withTempDir(async (root) => {
    const layout = stackLayout({ root });
    const tried = [];
    const fetchImpl = async (url) => {
      tried.push(url);
      return new Response('gone', { status: 404 });
    };
    await assert.rejects(() => installPrograms(layout, { fetchImpl }), (err) => {
      for (const url of STACK_PINS.php.urls) assert.ok(err.message.includes(url), `${url} is not named`);
      return /Could not download/.test(err.message);
    });
    assert.deepEqual(tried, [...STACK_PINS.php.urls]);
    assert.deepEqual((await readdir(layout.stackDir)).sort(), ['.agentpress-stack', 'installed.json']);
  });
});

test('installed: a manifest alone is not an installed stack (the programs must be on disk)', async () => {
  await withTempDir(async (root) => {
    const layout = stackLayout({ root });
    await mkdir(layout.stackDir, { recursive: true });
    await writeFile(layout.manifest, JSON.stringify({ complete: true, parts: {} }));
    assert.equal(await stackInstalled(layout), false);
  });
});

test('remove: a folder that holds files and no marker of ours is left alone, files and all', async () => {
  await withTempDir(async (root) => {
    const layout = stackLayout({ root });
    await mkdir(layout.stackDir, { recursive: true });
    const theirs = join(layout.stackDir, 'someone-elses-file.txt');
    await writeFile(theirs, 'keep me');
    const res = await removeStack(layout);
    assert.equal(res.ok, false);
    assert.match(res.reason, /\.agentpress-stack/);
    assert.equal(await readFile(theirs, 'utf8'), 'keep me');
  });
});

test('remove: --data does not delete a `data` folder that holds no database of ours', async () => {
  await withTempDir(async (root) => {
    const layout = stackLayout({ root });
    await mkdir(layout.dataDir, { recursive: true });
    const theirs = join(layout.dataDir, 'thesis.docx');
    await writeFile(theirs, 'keep me');
    const res = await removeStack(layout, { data: true });
    assert.equal(res.ok, false);
    assert.equal(await readFile(theirs, 'utf8'), 'keep me');
  });
});

test('remove: nothing there is a success that says so, and databases are reported as kept', async () => {
  await withTempDir(async (root) => {
    assert.deepEqual(await removeStack(stackLayout({ root })), { ok: true, freed: 0, nothing: true, dataKept: false });
  });
});

test('signalEvent only ever sets an Apache shutdown or restart event', async () => {
  // The name goes into a PowerShell string. Anything else returns false
  // before PowerShell is started at all.
  for (const bad of ["ap1_restart'; Remove-Item C:\\x; '", 'Global\\ap12_restart', 'ap_restart', 'ap12_reload', '', 'ap12_restart ']) {
    assert.equal(await signalEvent(bad), false, JSON.stringify(bad));
  }
});

test('environment choice: the env var wins over config, config over the default, and the default is Laragon', () => {
  assert.deepEqual(chooseEnvironment({}, {}), { name: 'laragon', source: 'default', problem: null });
  assert.equal(chooseEnvironment({}, { environment: 'own' }).name, 'own');
  assert.equal(chooseEnvironment({ AGENTPRESS_ENV: 'laragon' }, { environment: 'own' }).name, 'laragon');
  assert.equal(chooseEnvironment({ AGENTPRESS_ENV: ' OWN ' }, {}).name, 'own');
  // An empty variable is "not set", not "an environment called nothing".
  assert.equal(chooseEnvironment({ AGENTPRESS_ENV: '' }, { environment: 'own' }).name, 'own');
});

test('environment choice: a name that is not one is a PROBLEM, never a quiet fall back to Laragon', () => {
  const c = chooseEnvironment({ AGENTPRESS_ENV: 'herd' }, {});
  assert.match(c.problem, /AGENTPRESS_ENV is "herd"/);
  assert.match(c.problem, /laragon, own/);
  assert.match(chooseEnvironment({}, { environment: 'docker' }).problem, /config\.json/);
});

test('sites root for our own stack: env var, then config, then C:\\Sites, with no trailing slash', () => {
  assert.equal(ownSitesRoot({}, {}), 'C:\\Sites');
  assert.equal(ownSitesRoot({}, { sitesRoot: 'D:\\Work\\Sites\\' }), 'D:\\Work\\Sites');
  assert.equal(ownSitesRoot({ AGENTPRESS_SITES_ROOT: 'E:/s/' }, { sitesRoot: 'D:\\x' }), 'E:/s');
  assert.equal(ownSitesRoot({ AGENTPRESS_SITES_ROOT: '  ' }, {}), 'C:\\Sites');
});

test('who restarts Apache: our stack does it itself, Laragon is the user\'s to restart', async () => {
  // The first real scaffold on our stack asked for "Stop All → Start All in
  // Laragon" with Laragon stopped. The scaffold now asks the environment.
  const before = { laragon: process.env.AGENTPRESS_LARAGON_ROOT, stack: process.env.AGENTPRESS_STACK_ROOT };
  await withTempDir(async (root) => {
    process.env.AGENTPRESS_LARAGON_ROOT = 'C:\\laragon';
    process.env.AGENTPRESS_STACK_ROOT = root;
    try {
      const laragon = laragonEnvironment();
      const own = ownEnvironment({ sitesRoot: 'C:\\Sites' });
      assert.equal(laragon.restartsItself, false);
      assert.equal(own.restartsItself, true);
      // Laragon never says yes: a yes would skip the question the user needs.
      const asked = await laragon.applyVhosts();
      assert.equal(asked.ok, false);
      assert.match(asked.reason, /Stop All/);
      // Ours with nothing running is NOT ok. "Nothing to restart" read as
      // done would send the scaffold on to a vhost that nothing serves.
      const idle = await own.applyVhosts();
      assert.equal(idle.ok, false);
      assert.match(idle.reason, /not running|Windows/);
    } finally {
      for (const [key, name] of [['laragon', 'AGENTPRESS_LARAGON_ROOT'], ['stack', 'AGENTPRESS_STACK_ROOT']]) {
        if (before[key] === undefined) delete process.env[name];
        else process.env[name] = before[key];
      }
    }
  });
});

test('the scaffold on our stack: no Laragon question, and no restart before the user has said yes', async () => {
  // The test above passes with the scaffold's own block deleted, which would
  // bring the Laragon question back (review, 2026-12-04). A scaffold cannot
  // run here (hosts file, ports 80 and 443), so the order is pinned on the
  // source, like the menu's parity tests.
  // Line ends made the same first: CI checks the repo out with CRLF, and one
  // of the pins below runs across a line break.
  const engine = (await readFile(new URL('../src/engine.js', import.meta.url), 'utf8')).replace(/\r\n/g, '\n');
  const at = (text, from = 0) => {
    const i = engine.indexOf(text, from);
    assert.notEqual(i, -1, `src/engine.js no longer has: ${text}`);
    return i;
  };
  const due = at('const wildcardDue = !instant && ENV.restartsItself;\n  if (wildcardDue) instant = true;');
  const offer = at('instant = await offerInstantMode(prompts);', due); // only reached when `instant` is still false
  const confirm = at('if (!yes && !(await confirmScaffold(name, hostname, prompts))) return;', offer);
  const enable = at('if (wildcardDue) {', confirm);
  const lock = at('const release = await acquireScaffoldLock();', enable);
  assert.ok(due < offer && offer < confirm && confirm < enable && enable < lock);
  assert.ok(engine.slice(enable, lock).includes('await enableWildcardOurselves()'));
  // The https fallback is a restart in Laragon's window too.
  at("if (scheme === 'http' && !ENV.restartsItself && !yes && process.stdin.isTTY");
  // And a stale wildcard file is rewritten, not trusted for being there.
  const fn = engine.slice(at('async function enableWildcardOurselves() {'), at('function ownStackNotReady(state) {'));
  assert.ok(!fn.includes('wildcardConfInstalled()'), 'enableWildcardOurselves skips the installer when a file is already there');
  assert.ok(fn.indexOf('await installWildcardConf();') < fn.indexOf('await ENV.applyVhosts();'));
});

test('the two environments have the same shape, property for property', () => {
  // The rest of the tool is written against ENV without knowing which one it
  // holds. A property on one and not the other is `undefined` on a path
  // nobody tested.
  const before = process.env.AGENTPRESS_LARAGON_ROOT;
  process.env.AGENTPRESS_LARAGON_ROOT = 'C:\\laragon';
  try {
    const laragon = laragonEnvironment();
    const own = ownEnvironment({ sitesRoot: 'C:\\Sites' });
    assert.deepEqual(Object.keys(own).sort(), Object.keys(laragon).sort());
    for (const key of Object.keys(laragon)) {
      const kind = (v) => (v === null ? 'null' : typeof v);
      if (laragon[key] === null || own[key] === null) continue; // each has things the other lacks, and says so with null
      assert.equal(kind(own[key]), kind(laragon[key]), `${key} is a ${kind(own[key])} on ours and a ${kind(laragon[key])} on Laragon`);
    }
    assert.equal(laragon.name, 'laragon');
    assert.equal(own.name, 'own');
  } finally {
    if (before === undefined) delete process.env.AGENTPRESS_LARAGON_ROOT;
    else process.env.AGENTPRESS_LARAGON_ROOT = before;
  }
});

test("our own stack's sites are never inside the folder `stack remove` deletes", () => {
  const own = ownEnvironment({ sitesRoot: 'C:\\Sites' });
  assert.ok(!own.sitesRoot.toLowerCase().startsWith(own.root.toLowerCase()));
  // The WP-CLI phar is a download: it goes with the programs.
  assert.ok(own.toolsBin.startsWith(`${own.layout.stackDir}\\`));
  // What Node is told to trust is the authority, not the certificate Apache serves.
  assert.notEqual(own.caCert, own.sslCert);
});

test('stack command: the sub-commands, and sizes read the way a person says them', () => {
  assert.deepEqual([...STACK_SUBCOMMANDS], ['install', 'update', 'start', 'stop', 'status', 'trust', 'untrust', 'remove']);
  assert.equal(formatBytes(0), '0 MB');
  assert.equal(formatBytes(1), '1 MB');
  assert.equal(formatBytes(365 * 1024 * 1024), '365 MB');
  assert.equal(formatBytes(1.5 * 1024 ** 3), '1.5 GB');
});

// What the second-opinion review of 2026-12-04 found. Each case below is a
// hole that was open in the first version, and none of them showed on the
// live run: they are about a folder that is not ours, a read that failed, or
// two commands at once, and the live run had none of those.

test('layout: a root that is not a full path is refused (a relative one makes a running stack read as stopped)', () => {
  for (const bad of ['ap', '.\\ap', '..\\ap', '\\ap', 'C:ap', '']) {
    assert.throws(() => stackLayout({ root: bad }), /full path with a drive letter/, JSON.stringify(bad));
  }
  // Forward slashes, `..` and a trailing separator all come out as the one
  // spelling Windows reports for a running program.
  assert.equal(stackLayout({ root: 'D:/tools/x/../ap/' }).root, 'D:\\tools\\ap');
  assert.equal(stackLayout({ root: 'D:/tools/ap' }).mariadbdExe, 'D:\\tools\\ap\\stack\\mariadb\\bin\\mariadbd.exe');
});

test('install: a first install does not adopt a folder that already holds files', async () => {
  // The manifest is the only thing `remove` asks before deleting stack, conf
  // and run. Written into somebody else's folder by an install that then
  // failed, it would have made their files ours to delete.
  for (const which of ['stackDir', 'confDir', 'runDir']) {
    await withTempDir(async (root) => {
      const layout = stackLayout({ root });
      await mkdir(layout[which], { recursive: true });
      const theirs = join(layout[which], 'someone-elses-file.txt');
      await writeFile(theirs, 'keep me');
      let asked = 0;
      const fetchImpl = async () => {
        asked += 1;
        return new Response('x');
      };
      await assert.rejects(() => installPrograms(layout, { fetchImpl }), /already hold/);
      assert.equal(asked, 0, 'it downloaded before it looked');
      assert.equal(existsSync(layout.manifest), false, `a manifest was written although ${which} was not ours`);
      assert.equal(await readFile(theirs, 'utf8'), 'keep me');
      assert.deepEqual(await foreignFolders(layout), [layout[which]]);
      const res = await removeStack(layout);
      assert.equal(res.ok, false);
      assert.equal(await readFile(theirs, 'utf8'), 'keep me');
    });
  }
});

test('ownership is asked of each folder: empty ones and marked ones are ours to use, a manifest alone proves nothing', async () => {
  await withTempDir(async (root) => {
    const layout = stackLayout({ root });
    assert.deepEqual(await foreignFolders(layout), []);
    await mkdir(layout.confDir, { recursive: true });
    await mkdir(layout.stackDir, { recursive: true });
    assert.deepEqual(await foreignFolders(layout), []);
    // The first fix took a manifest in `stack` as proof for `conf` and `run`
    // too. A stack folder copied into a root that already had a `conf` made
    // that `conf` ours to delete.
    await writeFile(layout.manifest, JSON.stringify({ complete: true, parts: {} }));
    await writeFile(join(layout.confDir, 'httpd.conf'), 'theirs');
    assert.deepEqual(await foreignFolders(layout), [layout.stackDir, layout.confDir]);
    const res = await removeStack(layout);
    assert.equal(res.ok, false);
    assert.equal(await readFile(join(layout.confDir, 'httpd.conf'), 'utf8'), 'theirs');
    assert.equal(existsSync(layout.manifest), true);
    // A FOLDER named like the marker is not the marker.
    await mkdir(markerOf(layout, layout.confDir));
    assert.equal(isOurs(layout, layout.confDir), false);
  });
  await withTempDir(async (root) => {
    const layout = stackLayout({ root });
    await claimFolder(layout, layout.confDir);
    await writeFile(join(layout.confDir, 'httpd.conf'), 'ours');
    assert.equal(isOurs(layout, layout.confDir), true);
    assert.deepEqual(await foreignFolders(layout), []);
    await claimFolder(layout, layout.confDir); // again is fine
    // The data folder has its own marker name.
    assert.notEqual(markerOf(layout, layout.dataDir), join(layout.dataDir, '.agentpress-stack'));
    assert.equal(markerOf(layout, layout.dataDir), layout.dataMarker);
  });
});

test('installed: a manifest that says "not finished" is not installed, for the command and for the environment alike', async () => {
  await withTempDir(async (root) => {
    const layout = stackLayout({ root });
    await fakePrograms(layout);
    const before = process.env.AGENTPRESS_STACK_ROOT;
    process.env.AGENTPRESS_STACK_ROOT = root;
    try {
      const own = ownEnvironment({ sitesRoot: 'C:\\Sites' });
      // The manifest FILE is written before the first download. The first
      // version of installed() took the file being there for the answer.
      await writeFile(layout.manifest, JSON.stringify({ complete: false, parts: {} }));
      assert.equal(stackInstalledSync(layout), false);
      assert.equal(own.installed(), false);
      await writeFile(layout.manifest, '{ not json');
      assert.equal(own.installed(), false);
      await writeFile(layout.manifest, JSON.stringify({ complete: true, parts: {} }));
      assert.equal(await stackInstalled(layout), true);
      assert.equal(own.installed(), true);
    } finally {
      if (before === undefined) delete process.env.AGENTPRESS_STACK_ROOT;
      else process.env.AGENTPRESS_STACK_ROOT = before;
    }
  });
});

test('database: a data folder this tool did not make is refused before anything is written or run', async () => {
  await withTempDir(async (root) => {
    const layout = stackLayout({ root });
    await mkdir(layout.dataDir, { recursive: true });
    const theirs = join(layout.dataDir, 'thesis.docx');
    await writeFile(theirs, 'keep me');
    await assert.rejects(() => ensureDatabase(layout), /nothing says this tool put them there/);
    assert.deepEqual(await readdir(layout.dataDir), ['thesis.docx']);
    assert.equal(dataFolderOurs(layout), false);
  });
});

test('database: a half-made database folder is reported and NOT deleted, and the password is written down first', async () => {
  await withTempDir(async (root) => {
    const layout = stackLayout({ root });
    await mkdir(layout.mariadbData, { recursive: true });
    await writeFile(layout.dataMarker, 'ours');
    const half = join(layout.mariadbData, 'ibdata1');
    await writeFile(half, 'half');
    // No MariaDB is installed in this folder. The refusal has to come before
    // the installer is run at all, or the failure path would remove the
    // folder: the first version did, whatever had been in it.
    await assert.rejects(() => ensureDatabase(layout), /Nothing was deleted/);
    assert.equal(await readFile(half, 'utf8'), 'half');
    // The password file exists BEFORE the database folder is made. A run cut
    // off between the two used to leave databases with no password written
    // down, and every later run refused them.
    const pw = await readRootPassword(layout);
    assert.match(pw, /^[A-Za-z0-9]{40}$/);
    // And a second run keeps that password.
    await assert.rejects(() => ensureDatabase(layout), /Nothing was deleted/);
    assert.equal(await readRootPassword(layout), pw);
  });
});

test('database: a password file that cannot be read is an error, never "there is none"', async () => {
  await withTempDir(async (root) => {
    const layout = stackLayout({ root });
    assert.equal(await readRootPassword(layout), null);
    // A folder where the file should be: reading it fails, and not with
    // "no such file". Null here would have a new password written over the
    // only copy of one in use.
    await mkdir(layout.rootPasswordFile, { recursive: true });
    await assert.rejects(() => readRootPassword(layout), /Could not read the database root password/);
  });
});

test('remove: --data needs the marker this tool wrote, not just a folder that looks like a database', async () => {
  await withTempDir(async (root) => {
    const layout = stackLayout({ root });
    // Another program's data folder can have a mariadb\mysql folder in it.
    // That was the first version's whole proof.
    await mkdir(join(layout.mariadbData, 'mysql'), { recursive: true });
    const theirs = join(layout.mariadbData, 'mysql', 'user.MAD');
    await writeFile(theirs, 'keep me');
    const refused = await removeStack(layout, { data: true });
    assert.equal(refused.ok, false);
    assert.match(refused.reason, /\.agentpress-data/);
    assert.equal(await readFile(theirs, 'utf8'), 'keep me');
    // With the marker it is ours, and it goes.
    await writeFile(layout.dataMarker, 'ours');
    const removed = await removeStack(layout, { data: true });
    assert.equal(removed.ok, true);
    assert.equal(existsSync(layout.dataDir), false);
  });
});

test('one stack command at a time: a held lock refuses, a dead one is taken over, and none is left behind', async () => {
  await withTempDir(async (root) => {
    const layout = stackLayout({ root });
    const lock = layout.lockFile;
    const held = JSON.stringify({ pid: process.pid, what: 'install', at: 0, token: 'someone-else' });
    await writeFile(lock, held);
    const busy = await removeStack(layout);
    assert.equal(busy.ok, false);
    assert.equal(busy.busy, true);
    assert.match(busy.reason, /install, process \d+/);
    // Never taken from a live process, however old it says it is (at: 0),
    // and not removed on the way out by a command that did not hold it.
    assert.equal(await readFile(lock, 'utf8'), held);
    // A process that has ended: its lock is a command that was killed.
    const dead = spawnSync(process.execPath, ['-e', '']).pid;
    await writeFile(lock, JSON.stringify({ pid: dead, what: 'start', at: Date.now(), token: 'gone' }));
    assert.deepEqual(await removeStack(layout), { ok: true, freed: 0, nothing: true, dataKept: false });
    assert.deepEqual(await readdir(root), [], 'a lock or one of its helper files was left behind');
    // A file there that this tool did not write is somebody's file.
    await writeFile(lock, 'not a lock of ours');
    const foreign = await removeStack(layout);
    assert.equal(foreign.ok, false);
    assert.match(foreign.reason, /not a lock this tool wrote/);
    assert.equal(await readFile(lock, 'utf8'), 'not a lock of ours');
  });
  // No root folder: nothing to contend over, and `stop` must not create one.
  const nowhere = join(tmpdir(), `agentpress-stack-none-${process.pid}`);
  assert.equal((await removeStack(stackLayout({ root: nowhere }))).ok, true);
  assert.equal(existsSync(nowhere), false);
});

test('certificate: no certificate yet is an empty list, and one that cannot be read is an error', async () => {
  await withTempDir(async (root) => {
    const layout = stackLayout({ root });
    assert.deepEqual(await certificateHostnames(layout), []);
    await mkdir(layout.sslDir, { recursive: true });
    await writeFile(certPaths(layout).crt, 'not a certificate');
    // The caller reissues with the list this returns. An empty list here
    // would take every site's name off the certificate without a word.
    await assert.rejects(() => certificateHostnames(layout), /site names on it are not known/);
    // And the names command reports it instead of throwing into a scaffold.
    const res = await changeCertificateNames(layout, { add: ['shop.test'] });
    assert.equal(res.ok, false);
    assert.equal(res.changed, false);
  });
});

test('environment choice: a config.json that is there and broken is a PROBLEM, unless the variable already decides', () => {
  const broken = chooseEnvironment({}, {}, 'is not valid JSON');
  assert.equal(broken.name, 'laragon');
  assert.match(broken.problem, /is not valid JSON/);
  assert.match(broken.problem, /--env=/);
  // The variable is an answer in itself: the file is not needed for it.
  assert.equal(chooseEnvironment({ AGENTPRESS_ENV: 'own' }, {}, 'is not valid JSON').problem, null);
  // A missing file is not an error and means Laragon, as it always did.
  assert.deepEqual(chooseEnvironment({}, {}, null), { name: 'laragon', source: 'default', problem: null });
});

test('sites folder for our own stack: nothing that breaks an Apache config, and never inside what `stack remove` deletes', () => {
  const stack = 'C:\\Users\\x\\AppData\\Local\\agentpress';
  assert.equal(sitesRootProblem('C:\\Sites', stack), null);
  assert.equal(sitesRootProblem('D:/Work/Sites', stack), null);
  // A neighbour whose name only STARTS like the stack folder is outside it.
  assert.equal(sitesRootProblem('C:\\Users\\x\\AppData\\Local\\agentpress-sites', stack), null);
  assert.match(sitesRootProblem('C:\\Sites"\nListen 0.0.0.0:80\n#', stack), /double quote/);
  assert.match(sitesRootProblem('C:\\Sites\nx', stack), /line break/);
  assert.match(sitesRootProblem('C:\\100%\\Sites', stack), /percent sign/);
  assert.match(sitesRootProblem('Sites', stack), /full path/);
  for (const inside of [stack, `${stack}\\conf\\sites`, 'c:/users/X/appdata/local/AGENTPRESS/data/s', `${stack}\\stack\\..\\run`]) {
    assert.match(sitesRootProblem(inside, stack), /stack remove/, inside);
  }
});

test('stack command: a folder name after the sub-command is refused, not thrown away', async () => {
  await withTempDir(async (root) => {
    const layout = stackLayout({ root });
    await mkdir(layout.stackDir, { recursive: true });
    await writeFile(layout.manifest, JSON.stringify({ complete: false, parts: {} }));
    const beforeRoot = process.env.AGENTPRESS_STACK_ROOT;
    const beforeLog = console.log;
    const said = [];
    process.env.AGENTPRESS_STACK_ROOT = root;
    console.log = (line) => said.push(String(line));
    try {
      // `stack remove D:\old-stack --yes` used to remove the DEFAULT stack.
      await stackCommand('remove', { yes: true, extra: ['D:\\old-stack'] });
      assert.equal(process.exitCode, 1);
    } finally {
      console.log = beforeLog;
      process.exitCode = undefined;
      if (beforeRoot === undefined) delete process.env.AGENTPRESS_STACK_ROOT;
      else process.env.AGENTPRESS_STACK_ROOT = beforeRoot;
    }
    assert.match(said.join('\n'), /takes nothing after it, and got: D:\\old-stack/);
    assert.equal(existsSync(layout.manifest), true, 'it removed the stack anyway');
  });
});

// The second review, the same day, of the fixes above. Same kind of hole:
// nothing a run on a healthy stack shows.

test('stack command: a flag it does not act on is refused, so --dry-run cannot delete for real', async () => {
  await withTempDir(async (root) => {
    const layout = stackLayout({ root });
    await claimFolder(layout, layout.dataDir);
    const precious = join(layout.dataDir, 'mariadb-root.txt');
    await writeFile(precious, 'pw');
    const beforeRoot = process.env.AGENTPRESS_STACK_ROOT;
    const beforeLog = console.log;
    const said = [];
    process.env.AGENTPRESS_STACK_ROOT = root;
    console.log = (line) => said.push(String(line));
    try {
      // --dry-run is a flag the tool knows (for `push`), so the parser lets it
      // through. The stack command took --data and --yes and deleted.
      await stackCommand('remove', { yes: true, data: true, flags: ['data', 'dry-run'] });
      assert.equal(process.exitCode, 1);
      process.exitCode = undefined;
      await stackCommand('stop', { data: true, flags: ['data'] });
      assert.equal(process.exitCode, 1);
    } finally {
      console.log = beforeLog;
      process.exitCode = undefined;
      if (beforeRoot === undefined) delete process.env.AGENTPRESS_STACK_ROOT;
      else process.env.AGENTPRESS_STACK_ROOT = beforeRoot;
    }
    assert.match(said.join('\n'), /does not take --dry-run, so nothing was done/);
    assert.match(said.join('\n'), /--data only goes with/);
    assert.equal(await readFile(precious, 'utf8'), 'pw');
  });
});

test('update: a download that fails leaves the stack marked finished, so what was running can be started again', async () => {
  await withTempDir(async (root) => {
    const layout = stackLayout({ root });
    await claimFolder(layout, layout.stackDir);
    await fakePrograms(layout);
    const parts = {};
    for (const part of ['php', 'mariadb', 'apache', 'fcgid']) parts[part] = { version: STACK_PINS[part].version, file: STACK_PINS[part].file, sha256: STACK_PINS[part].sha256 };
    parts.php.sha256 = '0'.repeat(64); // an older PHP is installed
    await writeFile(layout.manifest, JSON.stringify({ complete: true, parts }));
    assert.equal(await stackInstalled(layout), true);
    assert.deepEqual((await pendingParts(layout)).slice(0, 1), ['php']);
    const fetchImpl = async () => new Response('gone', { status: 503 });
    await assert.rejects(() => installPrograms(layout, { fetchImpl }), /Could not download/);
    // Nothing on disk changed. The first version had already written
    // "not finished", the restart after the failed update was refused, and
    // every site stayed down.
    assert.equal((await readManifest(layout)).complete, true);
    assert.equal(await stackInstalled(layout), true);
    assert.equal(existsSync(`${layout.manifest}.new`), false);
  });
});

test('repair: a program that has gone missing makes its part due again, for install as for "is it installed"', async () => {
  await withTempDir(async (root) => {
    const layout = stackLayout({ root });
    await claimFolder(layout, layout.stackDir);
    await fakePrograms(layout);
    await mkdir(join(layout.apacheDir, 'modules'), { recursive: true });
    await writeFile(join(layout.apacheDir, 'modules', 'mod_fcgid.so'), '');
    const parts = {};
    for (const part of ['php', 'mariadb', 'apache', 'fcgid']) parts[part] = { version: STACK_PINS[part].version, file: STACK_PINS[part].file, sha256: STACK_PINS[part].sha256 };
    await writeFile(layout.manifest, JSON.stringify({ complete: true, parts }));
    assert.deepEqual(await pendingParts(layout), []);
    // php.exe is still there. The first version looked only at that, so
    // install said "already here" while start said "not installed".
    await rm(layout.phpCgiExe);
    assert.equal(await stackInstalled(layout), false);
    assert.deepEqual(await pendingParts(layout), ['php']);
    await writeFile(layout.phpCgiExe, '');
    await rm(layout.mariadbClientExe);
    assert.deepEqual(await pendingParts(layout), ['mariadb']);
  });
});

test('remove: a folder that will not go keeps its marker, so the next run can finish', async () => {
  await withTempDir(async (root) => {
    const layout = stackLayout({ root });
    await claimFolder(layout, layout.stackDir);
    const held = join(layout.stackDir, 'apache');
    await mkdir(held, { recursive: true });
    await writeFile(join(layout.stackDir, 'installed.json'), '{}');
    // Windows will not delete the folder a running program was started in.
    // Wait for the child to SAY it is up, not for 'spawn'. Windows opens the
    // working folder from inside the new process as it starts, a moment
    // after 'spawn' fires here. With the whole suite running, the delete got
    // in first about one run in three and the folder simply went (seen
    // 2026-12-04, only in the full no-PHP run, never with this file alone).
    const child = spawn(process.execPath, ['-e', 'process.stdout.write("up"); setTimeout(() => {}, 60000)'], { cwd: held, stdio: ['ignore', 'pipe', 'ignore'] });
    await new Promise((resolve, reject) => {
      child.stdout.once('data', resolve);
      child.once('error', reject);
      child.once('exit', () => reject(new Error('the helper process ended before it started')));
    });
    try {
      const stuck = await removeOwned(layout, layout.stackDir);
      assert.equal(stuck.ok, false);
      assert.deepEqual(stuck.left, [held]);
      // The first version deleted the manifest, which was its proof of
      // ownership, before it found the folder it could not delete.
      assert.equal(isOurs(layout, layout.stackDir), true);
      assert.equal(existsSync(join(layout.stackDir, 'installed.json')), false);
    } finally {
      child.kill();
      await new Promise((resolve) => child.once('exit', resolve));
    }
    assert.deepEqual(await removeOwned(layout, layout.stackDir), { ok: true, left: [] });
    assert.equal(existsSync(layout.stackDir), false);
  });
});

test('stop: programs in a `stack` folder that is not ours are not ours to stop', async () => {
  await withTempDir(async (root) => {
    const layout = stackLayout({ root });
    await mkdir(join(layout.apacheDir, 'bin'), { recursive: true });
    await writeFile(layout.httpdExe, 'somebody else');
    const res = await stopStack(layout);
    assert.equal(res.ok, true);
    assert.equal(res.wasRunning, false);
  });
});

test('stop: the shutdown goes to the port OUR database was started on, read from its command line', () => {
  const ours = '"C:\\ap\\stack\\mariadb\\bin\\mariadbd.exe" --defaults-file=C:\\ap\\data\\mariadb\\my.ini --port=3307 --bind-address=127.0.0.1 --log-error=x';
  assert.deepEqual(ownListener([{ pid: 1, cmd: ours }]), { port: 3307 });
  // Not started the way this tool starts it: nothing is sent anywhere.
  assert.equal(ownListener([{ pid: 1, cmd: ours.replace('--bind-address=127.0.0.1', '--bind-address=0.0.0.0') }]), null);
  assert.equal(ownListener([{ pid: 1, cmd: ours.replace('--port=3307', '') }]), null);
  // The first start, which has no network at all.
  assert.equal(ownListener([{ pid: 1, cmd: `${ours} --skip-networking` }]), null);
  // Windows would not show the command line.
  assert.equal(ownListener([{ pid: 1, cmd: null }]), null);
  assert.equal(ownListener([]), null);
});

test('layout: the root is not a whole drive, and a database port that is set and is not a port is an error', () => {
  assert.throws(() => stackLayout({ root: 'D:\\' }), /whole drive/);
  assert.throws(() => stackLayout({ root: 'D:/x/..' }), /whole drive/);
  assert.equal(mysqlPortFromEnv({}), 3306);
  assert.equal(mysqlPortFromEnv({ AGENTPRESS_MYSQL_PORT: ' 3307 ' }), 3307);
  assert.equal(mysqlPortFromEnv({ AGENTPRESS_MYSQL_PORT: '' }), 3306);
  // `Number(x) || 3306` made each of these 3306: the port of a Laragon MySQL.
  for (const bad of ['0', 'abc', '99999', '3306;', '-1']) {
    assert.throws(() => mysqlPortFromEnv({ AGENTPRESS_MYSQL_PORT: bad }), /port must be 1 to 65535/, bad);
  }
});

test('sites folder: a stack at the top of a drive still counts everything under it as inside', () => {
  // One separator too many made the prefix `D:\\`, which nothing starts with.
  assert.match(sitesRootProblem('D:\\conf\\sites', 'D:\\'), /stack remove/);
  assert.equal(sitesRootProblem('E:\\Sites', 'D:\\'), null);
});

test('certificate authority: one that has lost its key is NOT replaced, and a key with no certificate is started again', async () => {
  await withTempDir(async (root) => {
    const layout = stackLayout({ root });
    const p = certPaths(layout);
    await mkdir(layout.sslDir, { recursive: true });
    await writeFile(p.authorityCrt, 'the certificate Windows was told to trust');
    // The first version made a new authority here without a word, and every
    // site's padlock became a warning.
    await assert.rejects(() => ensureAuthority(layout, '.test'), /lost its key/);
    assert.equal(await readFile(p.authorityCrt, 'utf8'), 'the certificate Windows was told to trust');
    // Both there and not a pair: refused too.
    await writeFile(p.authorityKey, 'not its key');
    await assert.rejects(() => ensureAuthority(layout, '.test'), /do not belong together/);
    assert.equal(await readFile(p.authorityCrt, 'utf8'), 'the certificate Windows was told to trust');
  });
  await withTempDir(async (root) => {
    const layout = stackLayout({ root });
    const p = certPaths(layout);
    await mkdir(layout.sslDir, { recursive: true });
    await writeFile(p.authorityKey, 'left by a first run that was cut off');
    // No openssl in this folder, so making the new one fails. What matters
    // is that it TRIED: the orphan key was not taken for an authority.
    await assert.rejects(() => ensureAuthority(layout, '.test'), /Could not make the local certificate authority/);
    assert.equal(existsSync(p.authorityKey), false);
  });
});

// The third review, of the second round of fixes.

test('a link to another folder is never ours: not claimed, not removed, and what it points at is untouched', async () => {
  await withTempDir(async (root) => {
    const layout = stackLayout({ root: join(root, 'ap') });
    const sites = join(root, 'Sites');
    await mkdir(join(sites, 'shop'), { recursive: true });
    await writeFile(join(sites, 'shop', 'index.php'), 'the user\'s work');
    await mkdir(layout.root, { recursive: true });
    // `run` is a junction to the sites folder. Claimed while empty, it got a
    // marker written through the link, and `stack remove` then deleted the
    // sites one by one as "the contents of run".
    await symlink(sites, layout.runDir, 'junction');
    await assert.rejects(() => claimFolder(layout, layout.runDir), /is a link to another folder/);
    await writeFile(join(sites, '.agentpress-stack'), 'planted');
    assert.equal(isOurs(layout, layout.runDir), false);
    assert.deepEqual(await removeOwned(layout, layout.runDir), { ok: false, left: [layout.runDir] });
    const res = await removeStack(layout);
    assert.equal(res.ok, false);
    assert.match(res.reason, /link to another folder/);
    assert.equal(await readFile(join(sites, 'shop', 'index.php'), 'utf8'), 'the user\'s work');
    await rm(layout.runDir, { recursive: false, force: true }).catch(() => {});
  });
});

test('remove: an empty folder with no marker is somebody\'s empty folder, and stays', async () => {
  await withTempDir(async (root) => {
    const layout = stackLayout({ root });
    await mkdir(layout.confDir, { recursive: true });
    await mkdir(layout.dataDir, { recursive: true });
    assert.deepEqual(await removeStack(layout, { data: true }), { ok: true, freed: 0, nothing: true, dataKept: true });
    assert.equal(existsSync(layout.confDir), true);
    assert.equal(existsSync(layout.dataDir), true);
  });
});

test('update: a new folder that cannot be swapped in leaves the old programs startable', async () => {
  await withTempDir(async (root) => {
    const layout = stackLayout({ root: join(root, 'ap') });
    await claimFolder(layout, layout.stackDir);
    await fakePrograms(layout);
    await mkdir(join(layout.apacheDir, 'modules'), { recursive: true });
    await writeFile(join(layout.apacheDir, 'modules', 'mod_fcgid.so'), '');
    // A real zip with a real digest, so the download and the unpack succeed
    // and the failure is the swap itself.
    const src = join(root, 'new-php');
    await mkdir(src, { recursive: true });
    await writeFile(join(src, 'php.exe'), 'new');
    const zip = join(root, 'tiny.zip');
    const made = spawnSync(join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe'), ['-a', '-cf', zip, '-C', src, 'php.exe']);
    assert.equal(made.status, 0, String(made.stderr));
    const bytes = await readFile(zip);
    const pins = { ...STACK_PINS, php: { version: '9.9.9', file: 'tiny.zip', urls: ['https://downloads.example.invalid/tiny.zip'], sha256: createHash('sha256').update(bytes).digest('hex') } };
    const parts = {};
    for (const part of ['php', 'mariadb', 'apache', 'fcgid']) parts[part] = { version: STACK_PINS[part].version, file: STACK_PINS[part].file, sha256: STACK_PINS[part].sha256 };
    await writeFile(layout.manifest, JSON.stringify({ complete: true, parts }));
    assert.deepEqual(await pendingParts(layout, { pins }), ['php']);
    // Windows will not rename a folder a running program was started in:
    // the same refusal a leftover php-cgi.exe or an open log gives.
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { cwd: layout.phpDir, stdio: 'ignore' });
    await new Promise((resolve) => child.once('spawn', resolve));
    try {
      await assert.rejects(
        () => installPrograms(layout, { pins, fetchImpl: async () => new Response(bytes) }),
        (err) => {
          // It has to be the SWAP that failed. A download or unpack that
          // failed would pass every check below without testing anything.
          assert.match(String(err.code), /^(EPERM|EBUSY|EACCES|ENOTEMPTY)$/, err.message);
          assert.match(err.message, /rename/);
          return true;
        },
      );
    } finally {
      child.kill();
      await new Promise((resolve) => child.once('exit', resolve));
    }
    // The old PHP is where it was and nothing says "unfinished". The version
    // before this marked it just BEFORE the swap, so the restart that
    // follows a failed update was refused and every site stayed down.
    assert.equal(await readFile(layout.phpExe, 'utf8'), '');
    assert.equal((await readManifest(layout)).complete, true);
    assert.equal(await stackInstalled(layout), true);
    assert.equal(existsSync(`${layout.phpDir}.new`), false, 'the half-installed folder was left behind');
    assert.equal(existsSync(layout.downloadDir), false);
  });
});

test('lock: a takeover gate left by a killed command does not block the next one for good', async () => {
  await withTempDir(async (root) => {
    const layout = stackLayout({ root });
    const dead = spawnSync(process.execPath, ['-e', '']).pid;
    await writeFile(layout.lockFile, JSON.stringify({ pid: dead, what: 'install', at: 0, token: 'gone' }));
    const gate = `${layout.lockFile}.takeover`;
    await writeFile(gate, 'left behind');
    const old = new Date(Date.now() - 120000);
    await utimes(gate, old, old);
    assert.deepEqual(await removeStack(layout), { ok: true, freed: 0, nothing: true, dataKept: false });
    assert.deepEqual(await readdir(root), []);
  });
});
