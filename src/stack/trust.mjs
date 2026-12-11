// Making Windows trust the stack's own certificate authority, and taking
// that back. Until it is trusted, every https site on our stack opens with a
// browser warning (cert.mjs makes the authority; this file only deals with
// the Windows store).
//
// Where it goes: the CURRENT USER's "Trusted Root Certification Authorities"
// store. No administrator prompt, and nobody else on the PC is affected. In
// exchange Windows shows its own Yes/No box ("You are about to install a
// certificate from a certification authority…"), which a program cannot
// answer. That is the point of it, and why the command refuses to run with
// nobody at the keyboard.
//
// What trusting it risks: the authority's key is a file the user's programs
// can read. The authority carries a CRITICAL name constraint (config.mjs), so
// whoever takes that key can vouch for `something.test` and nothing else.
//
// Spike S2, this PC, 2026-12-11, side ports beside a running Laragon: after
// `certutil -user -addstore Root`, Edge and Chrome (headless, fresh profiles)
// loaded https://s2test.test:8444/ with no error, and a name the certificate
// does not carry (other.test) was still refused. Schannel (Git's curl)
// accepted it with --ssl-no-revoke; without it curl fails on revocation,
// because a local authority publishes no revocation list. Browsers do not
// make that check for a root the user added.
//
// Rules:
// - The store is READ through .NET's X509Store, never the `Cert:` drive:
//   on this PC `powershell -NoProfile` had no `Cert:` drive at all
//   ("A drive with the name 'Cert' does not exist").
// - Success is the thumbprint being in the store when read AGAIN afterwards,
//   never certutil's exit code or text (CLAUDE.md: assumed success caused
//   this project's two worst silent failures).
// - Matching is by thumbprint. The name is only used to find OTHER AgentPress
//   authorities left from an earlier install, so they can be named and
//   removed on purpose.
import { X509Certificate } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { psCapture } from '../win.mjs';
import { authoritySuffix, certPaths } from './cert.mjs';
import { run } from './proc.mjs';

/** What every authority this tool makes has in its name (config.mjs, authorityConf). */
export const AUTHORITY_NAME = 'AgentPress local authority';

/** A Windows Yes/No box waits for a person. Five minutes, then it is taken as no answer. */
const PROMPT_TIMEOUT_MS = 5 * 60 * 1000;

function certutilExe() {
  // A full path: a bare name is looked up in the current directory first.
  return join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'certutil.exe');
}

/** The SHA-1 thumbprint Windows shows and stores under, upper case, no colons. Null for text that is not a certificate. */
export function thumbprintOf(pem) {
  try {
    return new X509Certificate(pem).fingerprint.replace(/:/g, '').toUpperCase();
  } catch {
    return null;
  }
}

/** The authority's thumbprint, null when there is no authority file, and a throw when there is one that cannot be read. */
export async function authorityThumbprint(layout) {
  let pem;
  try {
    pem = await readFile(certPaths(layout).authorityCrt);
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw new Error(`Could not read ${certPaths(layout).authorityCrt}: ${err.message}`);
  }
  const thumb = thumbprintOf(pem);
  if (!thumb) throw new Error(`${certPaths(layout).authorityCrt} is not a certificate this tool can read.`);
  return thumb;
}

/** The line listScript ends with when the whole read worked. */
export const LIST_DONE = 'AGENTPRESS-STORE-READ-OK';

/**
 * The PowerShell that lists the user's trusted roots carrying our name, one
 * `THUMBPRINT|subject` per line, then LIST_DONE.
 *
 * $ErrorActionPreference = 'Stop' plus the closing line: without them a
 * failed Open() is a non-terminating error, Close() then succeeds, and the
 * process exits 0 with nothing printed, which reads as "no AgentPress
 * authority is trusted" (Codex review, 2026-12-11, reproduced with a bad open
 * flag). `stack untrust` would then have said "Removed" about a root that
 * was still there. Only a run that reaches the last line counts as a read.
 */
export function listScript() {
  // The name is a constant with no quote in it, so it is written straight
  // into the single-quoted string.
  return (
    "$ErrorActionPreference = 'Stop'; " +
    "$s = New-Object System.Security.Cryptography.X509Certificates.X509Store('Root','CurrentUser'); " +
    "$s.Open('ReadOnly'); " +
    `try { foreach ($c in $s.Certificates) { if ($c.Subject -like '*${AUTHORITY_NAME}*') { $c.Thumbprint + '|' + $c.Subject } } } ` +
    'finally { $s.Close() }; ' +
    `'${LIST_DONE}'`
  );
}

/** Parse listScript's output: the list, or null when the read did not finish. Exported for the tests. */
export function parseList(stdout) {
  const lines = String(stdout)
    .split(/\r?\n/)
    .map((l) => l.trim());
  if (!lines.includes(LIST_DONE)) return null;
  return lines.filter((l) => /^[0-9A-Fa-f]{40}\|/.test(l)).map((l) => ({ thumbprint: l.slice(0, 40).toUpperCase(), subject: l.slice(41) }));
}

/**
 * Every AgentPress authority in the current user's trusted roots.
 * Returns `{ ok: true, list }`, or `{ ok: false, reason }` when the store
 * could not be read. A failed read is never an empty list: "not trusted"
 * would send the user to click Yes for something that is already there, and
 * "nothing to remove" would leave it there.
 */
export async function trustedAuthorities() {
  const res = await psCapture(listScript());
  const list = res.code === 0 ? parseList(res.stdout) : null;
  if (!list) return { ok: false, reason: `Windows' certificate store could not be read: ${(res.stderr || res.stdout).trim().split(/\r?\n/)[0] || `exit ${res.code}`}` };
  return { ok: true, list };
}

/**
 * Where trust stands for the authority in this layout.
 * `{ ok, thumbprint, trusted, others }`. `others` are AgentPress authorities
 * in the store that are not this one. They are NOT assumed to be stale: a
 * second stack folder (AGENTPRESS_STACK_ROOT) on the same Windows account
 * has its own authority, still in use (Codex review, 2026-12-11). They are
 * named, never removed by this tool.
 */
export async function trustState(layout) {
  let thumbprint;
  try {
    thumbprint = await authorityThumbprint(layout);
  } catch (err) {
    return { ok: false, reason: err.message };
  }
  const store = await trustedAuthorities();
  if (!store.ok) return { ok: false, thumbprint, reason: store.reason };
  return {
    ok: true,
    thumbprint,
    trusted: Boolean(thumbprint) && store.list.some((c) => c.thumbprint === thumbprint),
    others: store.list.filter((c) => c.thumbprint !== thumbprint),
  };
}

/**
 * Why `openssl x509 -ext basicConstraints,nameConstraints` text does NOT show
 * an authority limited to the suffix, or null when it does. The command tells
 * the user "it only vouches for .test names", so that is checked on the file
 * about to be trusted, not assumed from how this tool makes it: the file sits
 * where the user's programs can write it. Exported for the tests.
 */
export function constraintProblem(text, suffix) {
  const base = String(suffix).replace(/^\./, '').toLowerCase();
  const lines = String(text).split(/\r?\n/);
  const at = lines.findIndex((l) => /^\s*X509v3 Name Constraints:/.test(l));
  if (at < 0) return 'it has no name limit, so it could vouch for any website';
  if (!/critical/.test(lines[at])) return 'its name limit is not marked critical';
  const body = [];
  for (const l of lines.slice(at + 1)) {
    if (/^\s*X509v3 /.test(l) || !l.trim()) break;
    body.push(l.trim());
  }
  const p = body.indexOf('Permitted:');
  if (p < 0) return 'its name limit permits nothing in particular';
  const permitted = [];
  for (const l of body.slice(p + 1)) {
    if (/:$/.test(l)) break; // the next section (Excluded:)
    permitted.push(l.toLowerCase());
  }
  if (permitted.length !== 1 || permitted[0] !== `dns:${base}`) return `its name limit is not exactly .${base} (${permitted.join(', ') || 'empty'})`;
  return null;
}

async function checkConstraint(layout) {
  const res = await run(layout.opensslExe, ['x509', '-in', certPaths(layout).authorityCrt, '-noout', '-ext', 'basicConstraints,nameConstraints'], {
    env: { ...process.env, OPENSSL_CONF: layout.opensslCnf },
    timeoutMs: 30000,
  });
  if (res.code !== 0) return `its limits could not be read (openssl exit ${res.code})`;
  const suffix = (await authoritySuffix(layout)) ?? '.test';
  return constraintProblem(res.stdout, suffix);
}

/** The certutil arguments, kept apart so a test can pin them without touching the store. */
export function addArgs(crtPath) {
  return ['-user', '-addstore', 'Root', crtPath];
}
export function deleteArgs(thumbprint) {
  return ['-user', '-delstore', 'Root', thumbprint];
}

/** The command a person can paste to take one out by hand. */
export function deleteCommand(thumbprint) {
  return `certutil -user -delstore Root ${thumbprint}`;
}

/**
 * Why certutil did not do it, in words. Only called once the store, read
 * again, says it did not happen. A box nobody answered is told apart from a
 * No: seen 2026-12-11, the box sat behind other windows for the whole five
 * minutes and the first wording said "No was clicked".
 */
export function whyNot(res) {
  if (res && res.code === null && /timed out/.test(res.stderr || '')) {
    return `nobody answered the Windows box within ${PROMPT_TIMEOUT_MS / 60000} minutes. It may have opened behind another window`;
  }
  const line = (res?.stderr || res?.stdout || '').trim().split(/\r?\n/).filter(Boolean).slice(-1)[0];
  // certutil ends its own sentence; the caller adds the full stop.
  return `No was clicked, or Windows said: ${line ? line.replace(/\.+$/, '') : `exit ${res?.code}`}`;
}

/**
 * Ask Windows to trust this layout's authority. Windows shows its box; the
 * answer is read back from the store BY THE THUMBPRINT read before the box,
 * not by reading the file again: the file could change while the box is up.
 * Returns `{ ok, already?, thumbprint, reason? }`.
 */
export async function trustAuthority(layout) {
  const before = await trustState(layout);
  if (!before.ok) return { ok: false, reason: before.reason };
  const { thumbprint } = before;
  if (!thumbprint) return { ok: false, reason: 'There is no certificate authority yet. `stack install` makes it.' };
  if (before.trusted) return { ok: true, already: true, thumbprint };
  const problem = await checkConstraint(layout);
  if (problem) {
    return { ok: false, thumbprint, reason: `${certPaths(layout).authorityCrt} was not trusted: ${problem}. This tool never makes one like that, so the file was changed by something else.` };
  }
  // If the file were swapped between the check and the box, Windows would
  // add a DIFFERENT certificate. Success is this thumbprint in the store,
  // and anything else of ours that appeared during the box is named.
  const res = await run(certutilExe(), addArgs(certPaths(layout).authorityCrt), { timeoutMs: PROMPT_TIMEOUT_MS });
  const store = await trustedAuthorities();
  if (!store.ok) return { ok: false, thumbprint, reason: store.reason };
  const had = new Set(before.others.map((c) => c.thumbprint));
  const stranger = store.list.filter((c) => c.thumbprint !== thumbprint && !had.has(c.thumbprint));
  if (stranger.length) {
    return {
      ok: false,
      thumbprint,
      reason: `${certPaths(layout).authorityCrt} changed while Windows was asking, and Windows now trusts a certificate that was not checked. Remove it:\n${stranger.map((c) => `  ${deleteCommand(c.thumbprint)}`).join('\n')}`,
    };
  }
  if (store.list.some((c) => c.thumbprint === thumbprint)) return { ok: true, thumbprint };
  return { ok: false, thumbprint, reason: `Windows did not add it: ${whyNot(res)}.` };
}

/**
 * Take authorities out of the store, by thumbprint. Windows asks once per
 * certificate. Returns `{ ok, removed, left, reason? }`, read back from the
 * store, with the reason for each one left.
 */
export async function untrust(thumbprints) {
  const want = [...new Set(thumbprints.map((t) => String(t).toUpperCase()))].filter((t) => /^[0-9A-F]{40}$/.test(t));
  const results = new Map();
  for (const t of want) results.set(t, await run(certutilExe(), deleteArgs(t), { timeoutMs: PROMPT_TIMEOUT_MS }));
  const store = await trustedAuthorities();
  if (!store.ok) return { ok: false, removed: [], left: want, reason: store.reason };
  const left = want.filter((t) => store.list.some((c) => c.thumbprint === t));
  return {
    ok: left.length === 0,
    removed: want.filter((t) => !left.includes(t)),
    left,
    reason: left.length ? left.map((t) => `Windows did not remove ${want.length === 1 ? 'it' : t}: ${whyNot(results.get(t))}.`).join('\n  ') : undefined,
  };
}
