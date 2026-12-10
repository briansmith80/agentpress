// The environment: the local web server stack a site runs on.
//
// This is the one seam between "scaffold a WordPress site" and "whose Apache,
// MySQL and PHP is it". Until this existed Laragon was named in 16 files, so
// nothing else could host a site. Every other module asks ENV for a path or
// a binary and never builds one from a folder layout itself.
//
// There are two environments. `laragon` (./laragon.mjs) is the default and is
// what every machine had before this existed. `own` (./own.mjs) is the stack
// this tool installs and runs itself. The choice is made HERE and nowhere
// else, in this order:
//
//   1. --env=laragon|own             for one command (index.js makes it
//                                    AGENTPRESS_ENV before this loads)
//      AGENTPRESS_ENV=laragon|own    the same, for a shell or a test
//   2. "environment" in ~/.agentpress/config.json, which `setup` writes
//   3. laragon
//
// Resolved once, at import, like the path constants it replaces: `doctor` and
// the tests force a missing install with AGENTPRESS_LARAGON_ROOT=C:/nope in
// the environment of a fresh process, and that keeps working unchanged. The
// config file is therefore read synchronously.
//
// Nothing here quietly becomes Laragon. The tool would then scaffold into a
// different web server than the one asked for, with every message looking
// normal. Three things are a PROBLEM instead, recorded in ENV_CHOICE, and
// create() refuses to run anything until it is fixed:
//
//   - a name that is not one of the two
//   - a config.json that is there and cannot be read or parsed, when the
//     choice depends on it. A file that is MISSING means Laragon; a file
//     that is broken may have said "own" (review, 2026-12-04)
//   - a sites folder for our own stack that could not safely go into an
//     Apache config, or that `stack remove` would delete
import { readFileSync, realpathSync } from 'node:fs';
import { win32 } from 'node:path';
import { CONFIG_PATH } from '../paths.mjs';
import { laragonEnvironment } from './laragon.mjs';
import { ownEnvironment } from './own.mjs';

export const ENVIRONMENT_NAMES = Object.freeze(['laragon', 'own']);

/** `{ config, error }`. A missing file is an empty config with no error; a file that is there and unusable is an error, in words. */
function readConfigSync() {
  let text;
  try {
    text = readFileSync(CONFIG_PATH, 'utf8');
  } catch (err) {
    return { config: {}, error: err.code === 'ENOENT' ? null : `could not be read (${err.code || err.message})` };
  }
  try {
    // Notepad saves UTF-8 with a byte-order mark, which JSON.parse refuses.
    const parsed = JSON.parse(text.replace(/^\uFEFF/, ''));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return { config: parsed, error: null };
    return { config: {}, error: 'does not hold a JSON object' };
  } catch {
    return { config: {}, error: 'is not valid JSON' };
  }
}

/**
 * Pure, so the order above is pinned by a test: `(env, config, configError)`
 * in, `{ name, source, problem }` out. `configError` is what was wrong with
 * config.json, or null.
 */
export function chooseEnvironment(env, config, configError = null) {
  const set = (value) => value !== undefined && value !== null && String(value).trim() !== '';
  const fromEnv = set(env.AGENTPRESS_ENV);
  if (!fromEnv && configError) {
    return {
      name: 'laragon',
      source: 'config.json',
      problem:
        `${CONFIG_PATH} ${configError}, so this tool cannot tell which environment was chosen.\n` +
        `  Fix or delete that file, or add --env= with one of: ${ENVIRONMENT_NAMES.join(', ')}.`,
    };
  }
  const envSource = env.AGENTPRESS_ENV_FLAG === '1' ? '--env' : 'AGENTPRESS_ENV';
  const asked = fromEnv ? [env.AGENTPRESS_ENV, envSource] : set(config.environment) ? [config.environment, '"environment" in config.json'] : null;
  if (!asked) return { name: 'laragon', source: 'default', problem: null };
  const name = String(asked[0]).trim().toLowerCase();
  if (ENVIRONMENT_NAMES.includes(name)) return { name, source: asked[1], problem: null };
  return {
    name: 'laragon',
    source: asked[1],
    problem: `${asked[1]} is "${asked[0]}", which is not an environment. Use one of: ${ENVIRONMENT_NAMES.join(', ')}.`,
  };
}

/**
 * Where site folders live when there is no Laragon www folder to put them
 * in. `setup` asks once and stores it; C:\Sites is what it suggests, and what
 * is used until it has been asked.
 */
export function ownSitesRoot(env, config) {
  const value = env.AGENTPRESS_SITES_ROOT ?? config.sitesRoot;
  return String(value && String(value).trim() ? value : 'C:\\Sites').replace(/[\\/]+$/, '');
}

/**
 * What is wrong with a sites folder for our own stack, in words, or null.
 *
 * The folder is written into the wildcard vhost as
 * `VirtualDocumentRoot "<folder>/%1/public"`. A double quote ends that
 * string and a line break starts a new Apache directive, and both can come
 * from an environment variable or a hand-edited config.json. A `%` is read
 * by VirtualDocumentRoot as the start of a placeholder.
 *
 * And it must not be the stack's own folder or inside it: sites are the
 * user's work, and `stack remove` deletes `stack`, `conf` and `run` under
 * that root, and `data` with --data.
 */
export function sitesRootProblem(sitesRoot, stackRoot) {
  const shown = JSON.stringify(sitesRoot);
  if (/["\r\n%]/.test(sitesRoot)) return `The sites folder ${shown} has a double quote, a percent sign or a line break in it, which cannot go into an Apache config.`;
  if (!/^[A-Za-z]:[\\/]/.test(sitesRoot)) return `The sites folder ${shown} must be a full path with a drive letter.`;
  // One trailing separator each, added after any that resolve() left: a
  // drive root comes back as `D:\`, and adding a second one made the prefix
  // `D:\\`, which nothing starts with.
  const withSep = (p) => `${win32.resolve(p).toLowerCase().replace(/\\+$/, '')}\\`;
  const sites = withSep(sitesRoot);
  const stack = withSep(stackRoot);
  if (sites.startsWith(stack)) {
    return `The sites folder ${shown} is inside this tool's own stack folder (${stackRoot}), which \`stack remove\` deletes. Choose a folder outside it.`;
  }
  return null;
}

const { config, error: configError } = readConfigSync();

function resolve() {
  const choice = chooseEnvironment(process.env, config, configError);
  if (choice.name !== 'own') return { choice, env: laragonEnvironment() };
  const sitesRoot = ownSitesRoot(process.env, config);
  let env;
  try {
    env = ownEnvironment({ sitesRoot });
  } catch (err) {
    // A stack root that is not a full path, or a port that is not a port
    // (stackLayout refuses both). Thrown from here it would be a stack trace
    // on every command, `--help` included. ENV has to be SOMETHING for the
    // modules that read it at import; create() refuses before any is used.
    return { choice: { ...choice, problem: `AGENTPRESS_STACK_ROOT or AGENTPRESS_MYSQL_PORT is not usable: ${err.message}` }, env: laragonEnvironment() };
  }
  let problem = choice.problem;
  // The choice came from AGENTPRESS_ENV, so it is not in doubt. Where the
  // sites go is still config.json's to say, unless a variable says it.
  if (!problem && configError && !String(process.env.AGENTPRESS_SITES_ROOT ?? '').trim()) {
    problem = `${CONFIG_PATH} ${configError}, so this tool cannot tell where your sites are kept.\n  Fix or delete that file, or set AGENTPRESS_SITES_ROOT.`;
  }
  problem ??= sitesRootProblem(sitesRoot, env.root);
  // And again with the folders as Windows resolves them. A junction can sit
  // outside the stack's folder and POINT into it, which the spelling of the
  // path cannot show. A folder that does not exist yet has nothing to
  // resolve and stays as written.
  const real = (p) => {
    try {
      return realpathSync.native(p);
    } catch {
      return p;
    }
  };
  problem ??= sitesRootProblem(real(sitesRoot), real(env.root));
  return { choice: { ...choice, problem }, env };
}

const resolved = resolve();

export const ENV_CHOICE = Object.freeze(resolved.choice);

export const ENV = resolved.env;
