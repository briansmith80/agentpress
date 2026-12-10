// The HTTPS certificate for our own stack: a local authority, and one
// certificate signed by it that names every site.
//
// Made with the openssl.exe that ships inside the Apache download, so there
// is nothing extra to fetch. config.mjs holds the two OpenSSL configs and
// says why the authority is limited to names under the local suffix.
//
// What this module does NOT do is make Windows trust the authority. That
// step changes the user's certificate store and shows a Windows prompt, so
// it is its own function elsewhere, run with the user watching (spike S2 in
// the plan). Until then curl, Node and PHP can be pointed at authority.crt
// by hand, and a browser shows a warning.
import { createPrivateKey, X509Certificate } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { renameWithRetry } from '../fsutil.mjs';
import { authorityConf, leafConf } from './config.mjs';
import { run } from './proc.mjs';

const AUTHORITY_DAYS = 3650;
// 825 days is the longest a certificate under a hand-trusted authority may
// run before Apple's browsers refuse it. It is reissued whenever a site is
// added anyway, and when it gets within RENEW_DAYS of its end.
const LEAF_DAYS = 825;
const RENEW_DAYS = 30;

export function certPaths(layout) {
  return {
    authorityCrt: join(layout.sslDir, 'authority.crt'),
    authorityKey: join(layout.sslDir, 'authority.key'),
    crt: join(layout.sslDir, 'agentpress.crt'),
    key: join(layout.sslDir, 'agentpress.key'),
    suffixFile: join(layout.sslDir, 'suffix.txt'),
    /**
     * There while the certificate on disk is newer than the one a running
     * Apache holds. Written before the new files are swapped in, removed by
     * whoever sees Apache restart (index.mjs). Without it, a reload that
     * failed was never tried again: the next run found the right names on
     * disk, said "nothing to do", and Apache went on serving the old
     * certificate (review, 2026-12-04).
     */
    reloadPending: join(layout.sslDir, 'reload-pending'),
  };
}

function openssl(layout, args) {
  // OPENSSL_CONF: this build looks for its config at the path it was
  // COMPILED with (a folder on the builder's own disk), and stops when that
  // is missing. Every call here passes -config, but the variable is what
  // keeps the commands that take none from failing on that lookup.
  return run(layout.opensslExe, args, { env: { ...process.env, OPENSSL_CONF: layout.opensslCnf }, timeoutMs: 60000 });
}

function fail(what, res) {
  return new Error(`${what} (openssl exit ${res.code}): ${(res.stderr || res.stdout).trim().split(/\r?\n/).slice(-3).join(' | ')}`);
}

/** A file's contents, or null when the file is not there. Any other failure throws: a certificate that could not be READ is not a certificate with no names on it. */
async function readIfThere(file, encoding) {
  try {
    return await readFile(file, encoding);
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw new Error(`Could not read ${file}: ${err.message}`);
  }
}

function sanNames(pem) {
  try {
    return String(new X509Certificate(pem).subjectAltName || '')
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.startsWith('DNS:'))
      .map((s) => s.slice(4).toLowerCase())
      .sort();
  } catch {
    return null;
  }
}

/**
 * Make the authority when there is none. An existing one is KEPT, always:
 * the user may already have told Windows to trust it, and a new one would
 * turn every site's padlock into a warning until they did it again.
 *
 * One authority vouches for one suffix. Asking for another suffix later is
 * refused here and has to be a deliberate removal, for the same reason.
 */
export async function ensureAuthority(layout, suffix) {
  const p = certPaths(layout);
  await mkdir(layout.sslDir, { recursive: true });
  const hasCrt = existsSync(p.authorityCrt);
  const hasKey = existsSync(p.authorityKey);
  // The certificate without its key cannot sign for a new site. It is NOT
  // replaced here: Windows may have been told to trust it, a new one would
  // turn every site's padlock into a warning, and the first version did
  // exactly that without a word. The user decides, by deleting the file.
  if (hasCrt && !hasKey) {
    throw new Error(
      `The local certificate authority in ${layout.sslDir} has lost its key (authority.key), so it cannot vouch for a new site.\n` +
        '  It was not replaced, because Windows may trust it. Delete authority.crt to have a new one made; Windows then has to be told to trust the new one.',
    );
  }
  if (hasCrt && hasKey) {
    // .catch, not a second argument to .then: a file that is there and is
    // not a certificate makes the PARSE throw, inside the first function,
    // where a second argument does not reach.
    const pair = await Promise.all([readFile(p.authorityCrt), readFile(p.authorityKey)])
      .then(([c, k]) => new X509Certificate(c).checkPrivateKey(createPrivateKey(k)))
      .catch(() => false);
    if (!pair) {
      throw new Error(
        `authority.crt and authority.key in ${layout.sslDir} do not belong together, or cannot be read, so nothing can be signed.\n` +
          '  Delete both to have a new authority made; Windows then has to be told to trust the new one.',
      );
    }
    const made = ((await readIfThere(p.suffixFile, 'utf8')) ?? '').trim();
    if (made && made !== suffix) {
      throw new Error(`The local certificate authority in ${layout.sslDir} was made for ${made} sites, not ${suffix}.`);
    }
    return { created: false, path: p.authorityCrt };
  }
  // A key with no certificate is a first run that was cut off between the
  // two renames below (the key goes in first). No certificate was ever
  // finished, so nothing trusts it and it is safe to start again.
  if (hasKey) await rm(p.authorityKey, { force: true });
  const cnf = join(layout.sslDir, 'authority.cnf');
  await writeFile(cnf, authorityConf(suffix), 'utf8');
  try {
    const res = await openssl(layout, [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-sha256',
      '-days', String(AUTHORITY_DAYS),
      '-config', cnf,
      '-keyout', `${p.authorityKey}.new`,
      '-out', `${p.authorityCrt}.new`,
    ]);
    if (res.code !== 0) throw fail('Could not make the local certificate authority', res);
    // Key first. Cut off between the two, what is left is a key with no
    // certificate, which the check above knows as "never finished" and
    // starts again. The other order would leave a certificate with no key,
    // which is the state that is refused.
    await renameWithRetry(`${p.authorityKey}.new`, p.authorityKey);
    await renameWithRetry(`${p.authorityCrt}.new`, p.authorityCrt);
    await writeFile(p.suffixFile, `${suffix}\n`, 'utf8');
  } finally {
    await rm(cnf, { force: true }).catch(() => {});
    await rm(`${p.authorityKey}.new`, { force: true }).catch(() => {});
    await rm(`${p.authorityCrt}.new`, { force: true }).catch(() => {});
  }
  return { created: true, path: p.authorityCrt };
}

/**
 * Make sure the certificate Apache serves names every host in `hostnames`.
 *
 * Returns `{ changed }`. When it is true the running Apache still holds the
 * old certificate: it reads the file at start and at a graceful restart,
 * never in between, so the caller must restart it. When the names already
 * match and the certificate is not near its end, nothing is touched and no
 * restart is owed.
 *
 * Names are only ever ADDED by a caller passing a longer list; a shorter
 * list makes a shorter certificate. That keeps this function simple and
 * leaves "which sites exist" with the caller, who knows.
 */
export async function ensureCertificate(layout, suffix, hostnames = []) {
  const p = certPaths(layout);
  await ensureAuthority(layout, suffix);
  const want = leafConf(suffix, hostnames);
  const wanted = [...want.names].sort();

  if (existsSync(p.crt) && existsSync(p.key)) {
    const pem = await readFile(p.crt).catch(() => null);
    const have = pem ? sanNames(pem) : null;
    // The pair is swapped in as two renames. Cut off between them, the key on
    // disk belongs to a certificate that is gone, Apache refuses to start on
    // the mismatch, and every site is down. So "nothing to do" also needs
    // the key to be this certificate's.
    const paired = pem ? await readFile(p.key).then((k) => new X509Certificate(pem).checkPrivateKey(createPrivateKey(k))).catch(() => false) : false;
    // And it has to be signed by the authority that is here NOW. Delete the
    // authority's key and a new authority is made on the next run: the old
    // certificate still names the right sites and still matches its own
    // key, and nothing that trusts the new authority accepts it.
    const signed = pem ? await readFile(p.authorityCrt).then((a) => new X509Certificate(pem).verify(new X509Certificate(a).publicKey)).catch(() => false) : false;
    if (paired && signed && have && have.length === wanted.length && have.every((n, i) => n === wanted[i])) {
      const end = new Date(new X509Certificate(pem).validTo).getTime();
      if (end - Date.now() > RENEW_DAYS * 86400000) return { changed: false, names: want.names, ...p };
    }
  }

  const cnf = join(layout.sslDir, 'leaf.cnf');
  const csr = join(layout.sslDir, 'leaf.csr');
  const fresh = `${p.crt}.new`;
  const freshKey = `${p.key}.new`;
  await writeFile(cnf, want.text, 'utf8');
  try {
    // A new key every time. Reusing the old one would save half a second and
    // would mean the file Apache reads could never be rotated.
    const req = await openssl(layout, ['req', '-new', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-config', cnf, '-keyout', freshKey, '-out', csr]);
    if (req.code !== 0) throw fail('Could not make the certificate request', req);
    const sign = await openssl(layout, [
      'x509', '-req', '-sha256',
      '-in', csr,
      '-CA', p.authorityCrt,
      '-CAkey', p.authorityKey,
      '-CAcreateserial',
      '-days', String(LEAF_DAYS),
      '-extfile', cnf,
      '-extensions', 'v3_leaf',
      '-out', fresh,
    ]);
    if (sign.code !== 0) throw fail('Could not sign the certificate', sign);
    const got = sanNames(await readFile(fresh));
    if (!got || got.length !== wanted.length || !got.every((n, i) => n === wanted[i])) {
      throw new Error('The new certificate does not carry the names it was asked for, so the old one was kept.');
    }
    await writeFile(p.reloadPending, 'The certificate here is newer than the one the running Apache holds.\n', 'utf8');
    await renameWithRetry(freshKey, p.key);
    await renameWithRetry(fresh, p.crt);
  } finally {
    // authority.srl is the serial-number file -CAcreateserial leaves behind.
    // Without it the next certificate gets a fresh random serial, which is
    // what we want, and the folder holds only what something reads.
    for (const f of [cnf, csr, fresh, freshKey, join(layout.sslDir, 'authority.srl')]) await rm(f, { force: true }).catch(() => {});
  }
  return { changed: true, names: want.names, ...p };
}

/**
 * The site names the served certificate carries today, without the wildcard.
 * Empty when there is no certificate yet.
 *
 * A certificate that is there and cannot be read or parsed THROWS. The
 * caller reissues with the list this returns, so an empty list from a failed
 * read would quietly take every site's name off the certificate.
 */
export async function certificateHostnames(layout) {
  const { crt } = certPaths(layout);
  const pem = await readIfThere(crt);
  if (pem === null) return [];
  const names = sanNames(pem);
  if (names === null) {
    throw new Error(
      `${crt} is not a certificate this tool can read, so the site names on it are not known and it was not replaced.\n` +
        '  Delete it to have a new one made. Sites created before then lose their name on it until they are added again.',
    );
  }
  return names.filter((n) => !n.startsWith('*.'));
}

/**
 * Make sure there IS a usable certificate, without changing which sites it
 * names: none yet makes one, one near its end is reissued with the same
 * names, a key that does not match is replaced. This is what install and
 * start call. They do not know the list of sites, and calling
 * ensureCertificate with an empty list would quietly drop every site from
 * the certificate (seen 2026-12-04: a second `stack install` did it).
 */
export async function keepCertificate(layout, suffix) {
  return ensureCertificate(layout, suffix, await certificateHostnames(layout));
}

/** The suffix the authority here was made for, or null when there is none yet. */
export async function authoritySuffix(layout) {
  const made = ((await readIfThere(certPaths(layout).suffixFile, 'utf8')) ?? '').trim();
  return made || null;
}
