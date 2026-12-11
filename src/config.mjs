// ~/.agentpress/config.json — the per-user, per-machine preferences
// store. Schema (all keys optional):
//   premiumPluginsRepo: "owner/repo"     private GitHub repo of licensed zips
//   premiumPlugins:     ["oxygen", ...]  which premium plugins scaffolds
//                                        auto-install; ABSENT = all, [] = none
//   licenses:           { oxygen: key }  license keys applied after install
// Treat the file as private — it holds license keys.
import { randomBytes } from 'node:crypto';
import { basename, join } from 'node:path';
import { mkdir, open, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { renameWithRetry } from './fsutil.mjs';
import { CONFIG_PATH, AGENTPRESS_HOME } from './paths.mjs';

export async function loadConfig() {
  try {
    // Notepad saves UTF-8 with a byte-order mark, which JSON.parse refuses;
    // env/index.mjs strips it too, so the two readers agree on one file.
    const parsed = JSON.parse((await readFile(CONFIG_PATH, 'utf8')).replace(/^\uFEFF/, ''));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * Write the whole file, through a temporary file swapped in by rename: a
 * write cut off half way (a closed terminal, a full disk) leaves the old
 * file whole, not half a file that loadConfig reads as {} and the next save
 * turns into a file with no licence keys (Codex phase 3 review #6).
 */
export async function saveConfig(config) {
  await mkdir(AGENTPRESS_HOME, { recursive: true });
  await removeStaleTemps();
  // Random, not the pid: two saves in one process shared a name (Codex).
  const tmp = `${CONFIG_PATH}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    await writeFile(tmp, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
    await renameWithRetry(tmp, CONFIG_PATH);
  } finally {
    await rm(tmp, { force: true }).catch(() => {});
  }
}

/** A save killed between its write and its rename never reaches `finally`, and its temporary file holds the licence keys. Any left over an hour is removed. */
async function removeStaleTemps() {
  const prefix = `${basename(CONFIG_PATH)}.`;
  const names = await readdir(AGENTPRESS_HOME).catch(() => []);
  for (const name of names) {
    if (!name.startsWith(prefix) || !/\.[0-9a-f]+\.tmp$/.test(name)) continue;
    const file = join(AGENTPRESS_HOME, name);
    const info = await stat(file).catch(() => null);
    if (info && Date.now() - info.mtimeMs > 3600000) await rm(file, { force: true }).catch(() => {});
  }
}

const LOCK_PATH = `${CONFIG_PATH}.lock`;

/**
 * One writer at a time, across processes, for the read-change-write in
 * updateConfig: two setups that read before either renamed made the second
 * rename put back what the first had changed (Codex, 2026-12-11). A lock
 * file made with 'wx'; one older than 30 seconds is a dead writer's and is
 * taken over. Waits up to 10 seconds, then refuses rather than write blind.
 */
async function withConfigLock(fn) {
  await mkdir(AGENTPRESS_HOME, { recursive: true });
  const until = Date.now() + 10000;
  let handle = null;
  while (!handle) {
    try {
      handle = await open(LOCK_PATH, 'wx');
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      const info = await stat(LOCK_PATH).catch(() => null);
      if (info && Date.now() - info.mtimeMs > 30000) {
        await rm(LOCK_PATH, { force: true }).catch(() => {});
        continue;
      }
      if (Date.now() > until) throw new Error(`${CONFIG_PATH} is being saved by another AgentPress command, so nothing was saved. If none is running, delete ${LOCK_PATH}.`);
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  try {
    return await fn();
  } finally {
    await handle.close().catch(() => {});
    await rm(LOCK_PATH, { force: true }).catch(() => {});
  }
}

/**
 * Change some keys and keep the rest. NOT loadConfig + saveConfig: loadConfig
 * answers {} for a file it cannot parse, and saving that back would delete
 * the licence keys and the premium repo while writing one new key. Here a
 * file that is there and unreadable THROWS, and nothing is written.
 *
 * `patch` is an object of keys to set, or a function given the file as it
 * is NOW and returning the new whole object. Read at the moment of writing,
 * never earlier: `setup` used to load the file, wait at the licence prompt,
 * and save that old copy, so a second `setup` that chose an environment in
 * the meantime was silently undone (Codex phase 3 review #6). The read and
 * the write happen under one lock (withConfigLock).
 */
export function updateConfig(patch) {
  return withConfigLock(() => applyPatch(patch));
}

async function applyPatch(patch) {
  let text = null;
  try {
    text = await readFile(CONFIG_PATH, 'utf8');
  } catch (err) {
    if (err.code !== 'ENOENT') throw new Error(`${CONFIG_PATH} could not be read (${err.code || err.message}), so nothing was saved.`);
  }
  let config = {};
  if (text !== null) {
    try {
      config = JSON.parse(text.replace(/^\uFEFF/, ''));
    } catch {
      throw new Error(`${CONFIG_PATH} is not valid JSON, so nothing was saved. Fix or delete it, then run this again.`);
    }
    if (!config || typeof config !== 'object' || Array.isArray(config)) {
      throw new Error(`${CONFIG_PATH} does not hold a JSON object, so nothing was saved.`);
    }
  }
  const next = typeof patch === 'function' ? patch({ ...config }) : { ...config, ...patch };
  await saveConfig(next);
  return next;
}
