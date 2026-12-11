// Phase 3: setup picks the environment, --env= picks it for one command, and
// a site stays on the environment that made it.
//
// Pure functions, plus two child processes with USERPROFILE pointed at a
// scratch folder, so no test reads or writes the real ~/.agentpress. CI has
// no Laragon, no stack and no PHP, and none of this needs them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, utimes, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { applyEnvFlag, envFlagValue } from '../src/env/flag.mjs';
import { chooseEnvironment } from '../src/env/index.mjs';
import { siteEnvironment, siteEnvironmentProblem } from '../src/env/site.mjs';
import { setupEnvironmentStep } from '../src/env/setup-choice.mjs';
import { destroyTargetProblems } from '../src/destroy.mjs';
import { parseArgs, refuseInvocation } from '../src/engine.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

/** A child Node with its home folder in scratch, and no environment switch inherited from the shell running the tests. */
function runNode(args, home, extraEnv = {}) {
  const env = { ...process.env, USERPROFILE: home, HOME: home, AGENTPRESS_NO_BANNER: '1', NO_COLOR: '1', ...extraEnv };
  delete env.AGENTPRESS_ENV;
  delete env.AGENTPRESS_ENV_FLAG;
  return spawnSync(process.execPath, args, { cwd: ROOT, env, encoding: 'utf8' });
}

test('--env=: the last one counts, a bare --env is not a value', () => {
  assert.equal(envFlagValue(['list']), null);
  assert.equal(envFlagValue(['--env']), null);
  assert.equal(envFlagValue(['--env=laragon', 'list', '--env=own']), 'own');
  const env = { AGENTPRESS_ENV: 'laragon' };
  applyEnvFlag(['--env=own'], env);
  assert.deepEqual(env, { AGENTPRESS_ENV: 'own', AGENTPRESS_ENV_FLAG: '1' }, 'the flag wins over the variable');
  const untouched = { AGENTPRESS_ENV: 'laragon' };
  applyEnvFlag(['list'], untouched);
  assert.deepEqual(untouched, { AGENTPRESS_ENV: 'laragon' });
});

test('chooseEnvironment names --env as the source when the flag set it', () => {
  assert.equal(chooseEnvironment({ AGENTPRESS_ENV: 'own', AGENTPRESS_ENV_FLAG: '1' }, { environment: 'laragon' }).source, '--env');
  assert.equal(chooseEnvironment({ AGENTPRESS_ENV: 'own' }, {}).source, 'AGENTPRESS_ENV');
  assert.match(chooseEnvironment({ AGENTPRESS_ENV: 'lar', AGENTPRESS_ENV_FLAG: '1' }, {}).problem, /^--env is "lar"/);
});

test('--env needs a value attached with =, and a near miss is refused, not ignored', () => {
  const refusal = (argv) => refuseInvocation(parseArgs(argv));
  assert.match(refusal(['list', '--env', 'own']), /--env needs its value attached with =/);
  assert.match(refusal(['list', '--env=']), /--env= needs a name/);
  assert.match(refusal(['list', '--en=own']), /did you mean --env\?/);
  assert.equal(refusal(['list', '--env=own']), null);
});

test('regression: the near-miss refusal for --premium still reads as one sentence', () => {
  const text = refuseInvocation(parseArgs(['mysite', '--premim=none']));
  assert.match(text, /not neutral: it\n {2}installs EVERY premium plugin on this machine when run with --yes\./);
});

test('index.js reads --env= before the environment is fixed', () => {
  // If the flag were only parsed in create(), ENV would already be Laragon
  // and a bad name would never be seen.
  const home = join(tmpdir(), `ap-env-${process.pid}-a`);
  const r = runNode(['index.js', '--env=bogus', 'list'], home);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /--env is "bogus", which is not an environment/);
});

test('a site with no SITE_ENV is a Laragon site; the other environment is refused', () => {
  assert.equal(siteEnvironment({}), 'laragon');
  assert.equal(siteEnvironment({ SITE_ENV: ' OWN ' }), 'own');
  assert.equal(siteEnvironmentProblem({}, 'laragon'), null);
  assert.equal(siteEnvironmentProblem({ SITE_ENV: 'own' }, 'own'), null);
  const wrong = siteEnvironmentProblem({ SITE_ENV: 'own' }, 'laragon');
  assert.match(wrong, /made on the AgentPress stack, and this command is set to Laragon/);
  assert.match(wrong, /--env=own\.$/);
  assert.match(siteEnvironmentProblem({}, 'own'), /made on Laragon.*\n.*\n.*--env=laragon/);
  assert.match(siteEnvironmentProblem({ SITE_ENV: 'docker' }, 'laragon'), /"docker", which is not one this tool knows/);
  assert.match(siteEnvironmentProblem({ SITE_ENV: 'toString' }, 'laragon'), /not one this tool knows/, 'an Object.prototype name is not an environment');
});

test('a lost or blank SITE_ENV does not quietly become Laragon when the registry knows better', () => {
  // Review, 2026-12-10: a .env restored from a copy without the line.
  assert.match(siteEnvironmentProblem({}, 'laragon', 'own'), /made on the AgentPress stack/);
  assert.equal(siteEnvironmentProblem({}, 'own', 'own'), null);
  assert.match(siteEnvironmentProblem({ SITE_ENV: '' }, 'laragon'), /empty SITE_ENV line/);
  assert.match(siteEnvironmentProblem({ SITE_ENV: 'laragon' }, 'laragon', 'own'), /says SITE_ENV=laragon, and this tool's list of sites says own/);
  assert.equal(siteEnvironmentProblem({}, 'laragon', null), null, 'no record anywhere: an old Laragon site');
});

test('destroy refuses a site made on the other environment, on one line', async () => {
  // Both databases answer on 127.0.0.1:3306, so DB_HOST passes and only the
  // environment can tell the servers apart.
  // A path only: destroyTargetProblems reads the folder's NAME, nothing on disk.
  const dir = join(tmpdir(), 'ap-env-unused', 'shop');
  const env = { DB_HOST: '127.0.0.1', DB_NAME: 'shop', SITE_HOST: 'shop.test', SITE_ENV: 'own' };
  assert.deepEqual(destroyTargetProblems({ projectDir: dir, env, currentEnv: 'own' }), []);
  const problems = destroyTargetProblems({ projectDir: dir, env, currentEnv: 'laragon' });
  assert.equal(problems.length, 1);
  assert.doesNotMatch(problems[0], /\n/);
  assert.match(problems[0], /--env=own/);
});

test('setup: what it does about the environment, for every case', () => {
  const step = (source, name, configEnvironment, laragonInstalled, ownInstalled) =>
    setupEnvironmentStep({ choice: { name, source }, configEnvironment, laragonInstalled, ownInstalled });
  // Nothing chosen yet.
  assert.deepEqual(step('default', 'laragon', undefined, true, false), { kind: 'go' }, 'Laragon only: as before, nothing saved');
  assert.deepEqual(step('default', 'laragon', undefined, false, true), { kind: 'save', name: 'own' });
  assert.deepEqual(step('default', 'laragon', undefined, true, true), { kind: 'ask' });
  assert.deepEqual(step('default', 'laragon', undefined, false, false), { kind: 'install' });
  // Chosen already: never asked again.
  assert.deepEqual(step('config.json', 'own', 'own', true, true), { kind: 'go' });
  // A variable is for one shell, and is not saved.
  assert.deepEqual(step('AGENTPRESS_ENV', 'own', undefined, true, true), { kind: 'go' });
  // --env on setup is choosing, so it is saved, once.
  assert.deepEqual(step('--env', 'own', 'laragon', true, true), { kind: 'save', name: 'own' });
  assert.deepEqual(step('--env', 'own', 'own', true, true), { kind: 'go' });
  // Our stack chosen and not there: offered again, never just "run stack
  // install" (a first install that failed half way had saved "own").
  assert.deepEqual(step('"environment" in config.json', 'own', 'own', false, false), { kind: 'install' });
  assert.deepEqual(step('--env', 'own', undefined, true, false), { kind: 'install' });
  assert.deepEqual(step('AGENTPRESS_ENV', 'own', undefined, true, false), { kind: 'install' });
  assert.deepEqual(step('--env', 'laragon', 'own', true, false), { kind: 'save', name: 'laragon' });
});

test('destroy uses the registry when the .env lost its SITE_ENV line', () => {
  const dir = join(tmpdir(), 'ap-env-unused', 'shop');
  const env = { DB_HOST: '127.0.0.1', DB_NAME: 'shop', SITE_HOST: 'shop.test' };
  assert.equal(destroyTargetProblems({ projectDir: dir, env, registeredEnvironment: 'own', currentEnv: 'laragon' }).length, 1);
  assert.deepEqual(destroyTargetProblems({ projectDir: dir, env, registeredEnvironment: 'own', currentEnv: 'own' }), []);
});

test('the stack command is not handed the global --env flag, and the child run drops the switch in any letter case', async () => {
  const engine = (await readFile(new URL('../src/engine.js', import.meta.url), 'utf8')).replace(/\r\n/g, '\n');
  assert.match(engine, /flags: Object\.keys\(args\.flags\)\.filter\(\(f\) => f !== 'env'\)/);
  assert.match(engine, /!\/\^agentpress_env\(_flag\)\?\$\/i\.test\(k\)/);
});

test('updateConfig keeps every other key, and never writes over a file it could not read', async () => {
  const home = await mkdtemp(join(tmpdir(), 'ap-env-home-'));
  try {
    const dir = join(home, '.agentpress');
    await mkdir(dir, { recursive: true });
    const file = join(dir, 'config.json');
    const script = "import('./src/config.mjs').then((m) => m.updateConfig({ environment: 'own' })).then(() => console.log('saved'), (e) => { console.log(e.message); process.exitCode = 1; })";

    // Notepad's byte-order mark: kept keys, one new key.
    await writeFile(file, `﻿${JSON.stringify({ licenses: { oxygen: 'KEY' }, premiumPluginsRepo: 'me/zips' })}`, 'utf8');
    let r = runNode(['--input-type=module', '-e', script], home);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { licenses: { oxygen: 'KEY' }, premiumPluginsRepo: 'me/zips', environment: 'own' });

    // Broken: refused, and the file is byte for byte what it was.
    const broken = '{ "licenses": { "oxygen": "KEY" }, ';
    await writeFile(file, broken, 'utf8');
    r = runNode(['--input-type=module', '-e', script], home);
    assert.equal(r.status, 1);
    assert.match(r.stdout, /not valid JSON, so nothing was saved/);
    assert.equal(await readFile(file, 'utf8'), broken);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('a save made from an old read does not undo a change made since (Codex phase 3 review #6)', async () => {
  const home = await mkdtemp(join(tmpdir(), 'ap-env-home-'));
  try {
    const dir = join(home, '.agentpress');
    await mkdir(dir, { recursive: true });
    const file = join(dir, 'config.json');
    await writeFile(file, JSON.stringify({ licenses: { oxygen: 'OLD' }, premiumPlugins: ['oxygen'] }), 'utf8');
    // One setup reads, then waits at the licence prompt; meanwhile another
    // saves an environment; then the first saves its answer.
    const script = [
      "const m = await import('./src/config.mjs');",
      'const seen = await m.loadConfig();',
      "await m.updateConfig({ environment: 'own', sitesRoot: 'D:\\\\Sites' });",
      "const saved = await m.updateConfig((now) => { now.licenses = { ...(now.licenses || {}), oxygen: 'NEW' }; delete now.premiumPlugins; return now; });",
      "console.log(JSON.stringify({ seen: seen.environment ?? null, saved }));",
    ].join('\n');
    const r = runNode(['--input-type=module', '-e', script], home);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(JSON.parse(r.stdout).seen, null);
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { licenses: { oxygen: 'NEW' }, environment: 'own', sitesRoot: 'D:\\Sites' });
    // Written through a temporary file that does not stay behind.
    assert.deepEqual((await readdir(dir)).sort(), ['config.json']);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('two saves at once both land, and nothing is left beside the file', async () => {
  const home = await mkdtemp(join(tmpdir(), 'ap-env-home-'));
  try {
    const dir = join(home, '.agentpress');
    await mkdir(dir, { recursive: true });
    const file = join(dir, 'config.json');
    await writeFile(file, JSON.stringify({ licenses: { oxygen: 'KEY' } }), 'utf8');
    // A temporary file from a save killed long ago, holding a key.
    const stale = join(dir, 'config.json.abc123.tmp');
    await writeFile(stale, '{"licenses":{"oxygen":"OLD"}}', 'utf8');
    const old = new Date(Date.now() - 2 * 3600000);
    await utimes(stale, old, old);
    const script = [
      "const m = await import('./src/config.mjs');",
      "await Promise.all([m.updateConfig({ environment: 'own' }), m.updateConfig({ premiumPluginsRepo: 'me/zips' }), m.updateConfig((now) => ({ ...now, sitesRoot: 'D:\\\\Sites' }))]);",
    ].join('\n');
    const r = runNode(['--input-type=module', '-e', script], home);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { licenses: { oxygen: 'KEY' }, environment: 'own', premiumPluginsRepo: 'me/zips', sitesRoot: 'D:\\Sites' });
    assert.deepEqual((await readdir(dir)).sort(), ['config.json']);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('setup saves its licence answer through updateConfig, never a copy read before the prompt', async () => {
  const engine = await readFile(new URL('../src/engine.js', import.meta.url), 'utf8');
  assert.doesNotMatch(engine, /saveConfig\(/);
  assert.match(engine, /const saved = await updateConfig\(\(now\) =>/);
});
