// Which folders are ours, and deleting only those.
//
// The stack's root can be set with an environment variable, so every folder
// this tool writes into or deletes could be somebody else's. The rule is the
// same for all four (`stack`, `conf`, `run`, `data`):
//
//   - A folder is OURS when it holds the marker file this tool wrote in it.
//     A folder NAMED like the marker does not count.
//   - A folder that is missing or empty may be claimed: the marker goes in
//     first, before anything else.
//   - A folder that holds files and no marker is left alone, by install and
//     by remove alike.
//
// And a removal deletes the marker LAST. Cut off part-way, or stopped by a
// file something still has open, the folder still says it is ours and the
// next run finishes the job. The first version deleted `stack` in one go,
// manifest included, and a locked program left behind then belonged to
// nobody (review, 2026-12-04).
import { lstatSync, statSync } from 'node:fs';
import { mkdir, readdir, rm, rmdir, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { rmWithRetry } from '../fsutil.mjs';
import { markerOf } from './layout.mjs';

const MARKER_TEXT = 'AgentPress made this folder (stack install). `stack remove` deletes it.\n';

/**
 * Is `dir` a link to another folder (a junction or a symbolic link)?
 *
 * A link is never ours, whatever is behind it. `run` made a junction to the
 * user's sites folder would otherwise be claimed while empty, get a marker
 * written THROUGH the link, and `stack remove` would then delete the sites
 * one by one as "the contents of run" (third review, 2026-12-04).
 */
export function isLink(dir) {
  try {
    return lstatSync(dir).isSymbolicLink();
  } catch {
    return false;
  }
}

/** True only for a real folder holding a marker that is a FILE. Anything this cannot look at is "not ours". */
export function isOurs(layout, dir) {
  if (isLink(dir)) return false;
  try {
    return statSync(markerOf(layout, dir)).isFile();
  } catch {
    return false;
  }
}

/** The names in a folder, or null when the folder is not there. Any other failure throws: "could not look" is not "empty". */
export async function namesIn(dir) {
  try {
    return await readdir(dir);
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

/** Of these folders, the ones that are in the way: a link, or a folder that holds something and is not ours. Empty means nothing is. */
export async function foreignAmong(layout, dirs) {
  const found = [];
  for (const dir of dirs) {
    if (isLink(dir)) {
      found.push(dir);
      continue;
    }
    if (isOurs(layout, dir)) continue;
    const names = await namesIn(dir);
    if (names && names.length) found.push(dir);
  }
  return found;
}

/** Make the folder ours, or throw when it already holds somebody's files. Safe to call again. */
export async function claimFolder(layout, dir) {
  if (isLink(dir)) {
    throw new Error(`${dir} is a link to another folder, and this tool only works in folders of its own. It was left alone.\n  Remove the link, or point AGENTPRESS_STACK_ROOT at another folder.`);
  }
  if (isOurs(layout, dir)) return;
  const names = await namesIn(dir);
  if (names && names.length) {
    throw new Error(
      `${dir} already holds files, and nothing says this tool put them there (no ${basename(markerOf(layout, dir))} file). It was left alone.\n` +
        '  Move that folder away, or point AGENTPRESS_STACK_ROOT at another folder.',
    );
  }
  await mkdir(dir, { recursive: true });
  await writeFile(markerOf(layout, dir), MARKER_TEXT, 'utf8');
}

/**
 * Delete a folder of ours: everything in it, then the marker, then the
 * folder. Returns `{ ok, left }`, where `left` names what would not go.
 * Never called on a folder that is not ours: the caller has asked.
 */
export async function removeOwned(layout, dir) {
  if (!isOurs(layout, dir)) return { ok: false, left: [dir] }; // the caller asked already; this is the last look before deleting
  const marker = basename(markerOf(layout, dir));
  const names = await namesIn(dir);
  if (names === null) return { ok: true, left: [] };
  const left = [];
  for (const name of names) {
    if (name === marker) continue;
    const target = join(dir, name);
    await rmWithRetry(target).catch(() => {});
    if ((await namesIn(dir).catch(() => [name]))?.includes(name)) left.push(target);
  }
  if (left.length) return { ok: false, left };
  await rm(join(dir, marker), { force: true });
  await rmdir(dir).catch(() => {});
  return (await namesIn(dir).catch(() => [])) === null ? { ok: true, left: [] } : { ok: false, left: [dir] };
}
