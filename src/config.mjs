// ~/.agentpress/config.json — the per-user, per-machine preferences
// store. Schema (all keys optional):
//   premiumPluginsRepo: "owner/repo"     private GitHub repo of licensed zips
//   premiumPlugins:     ["oxygen", ...]  which premium plugins scaffolds
//                                        auto-install; ABSENT = all, [] = none
//   licenses:           { oxygen: key }  license keys applied after install
// Treat the file as private — it holds license keys.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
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

export async function saveConfig(config) {
  await mkdir(AGENTPRESS_HOME, { recursive: true });
  await writeFile(CONFIG_PATH, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
}

/**
 * Change some keys and keep the rest. NOT loadConfig + saveConfig: loadConfig
 * answers {} for a file it cannot parse, and saving that back would delete
 * the licence keys and the premium repo while writing one new key. Here a
 * file that is there and unreadable THROWS, and nothing is written.
 */
export async function updateConfig(patch) {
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
  const next = { ...config, ...patch };
  await saveConfig(next);
  return next;
}
