// stack/trust.mjs. Nothing here ADDS to or DELETES from a Windows store:
// that shows a box only a person can answer, and CI would hang on it. The
// adding and removing were proven by hand (spike S2, see the file's header).
// Reading the store is safe, and one test does it for real.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { rootCertificates } from 'node:tls';
import { join } from 'node:path';
import { authorityConf } from '../src/stack/config.mjs';
import { AUTHORITY_NAME, addArgs, deleteArgs, deleteCommand, listScript, parseList, thumbprintOf, trustState, trustedAuthorities, whyNot, LIST_DONE, constraintProblem } from '../src/stack/trust.mjs';

const ROOT = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');

test('trust: the name it searches the store for is the one every authority is made with', () => {
  assert.ok(authorityConf('.test').includes(`CN = ${AUTHORITY_NAME} (`));
  assert.ok(listScript().includes(`'*${AUTHORITY_NAME}*'`));
  // Read through .NET, never the Cert: drive, which this PC's
  // `powershell -NoProfile` did not have.
  assert.ok(!listScript().includes('Cert:'));
  assert.ok(listScript().includes("X509Store('Root','CurrentUser')"));
});

test('trust: parseList keeps only thumbprint lines, and upper-cases them', () => {
  const out = [
    'WARNING: something PowerShell said',
    '0f076908bdcb0a1a16d436ac7370d5377f564b0e|O=AgentPress, CN=AgentPress local authority (test sites on this PC)',
    '',
    'ABCDEF|too short',
    'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA|CN=AgentPress local authority (dev sites on this PC)',
    LIST_DONE,
  ].join('\r\n');
  assert.deepEqual(parseList(out), [
    { thumbprint: '0F076908BDCB0A1A16D436AC7370D5377F564B0E', subject: 'O=AgentPress, CN=AgentPress local authority (test sites on this PC)' },
    { thumbprint: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', subject: 'CN=AgentPress local authority (dev sites on this PC)' },
  ]);
});

test('trust: a read that did not finish is not an empty store', () => {
  // Codex review, 2026-12-11: a failed Open() exited 0 with nothing printed,
  // and `stack untrust` would have said "Removed".
  assert.equal(parseList(''), null);
  assert.equal(parseList('0F076908BDCB0A1A16D436AC7370D5377F564B0E|CN=AgentPress local authority (x)'), null);
  assert.deepEqual(parseList(`${LIST_DONE}\r\n`), []);
  assert.ok(listScript().startsWith("$ErrorActionPreference = 'Stop'; "));
  assert.ok(listScript().endsWith(`'${LIST_DONE}'`));
});

test('trust: only an authority limited to exactly the suffix, critically, is trusted', () => {
  // The text is what openssl 3 printed for an authority made from
  // authorityConf('.test') (2026-12-11).
  const good = 'X509v3 Basic Constraints: critical\n    CA:TRUE, pathlen:0\nX509v3 Name Constraints: critical\n    Permitted:\n      DNS:test\n';
  assert.equal(constraintProblem(good, '.test'), null);
  assert.equal(constraintProblem(good.replace(/\n/g, '\r\n'), '.test'), null);
  assert.match(constraintProblem('X509v3 Basic Constraints: critical\n    CA:TRUE\n', '.test'), /no name limit/);
  assert.match(constraintProblem('No extensions in certificate\n', '.test'), /no name limit/);
  assert.match(constraintProblem(good.replace('Name Constraints: critical', 'Name Constraints: '), '.test'), /not marked critical/);
  assert.match(constraintProblem(good.replace('DNS:test', 'DNS:com'), '.test'), /not exactly \.test/);
  assert.match(constraintProblem(good.replace('DNS:test', 'DNS:test\n      DNS:com'), '.test'), /not exactly/);
  assert.match(constraintProblem(good, '.dev'), /not exactly \.dev/);
  // An Excluded section after the one permitted name is fine.
  assert.equal(constraintProblem(good + '    Excluded:\n      IP:0.0.0.0/0.0.0.0\n', '.test'), null);
});

test('trust: certutil works on the CURRENT USER Root store, never the machine one', () => {
  assert.deepEqual(addArgs('C:\\x y\\authority.crt'), ['-user', '-addstore', 'Root', 'C:\\x y\\authority.crt']);
  assert.deepEqual(deleteArgs('ABC'), ['-user', '-delstore', 'Root', 'ABC']);
  assert.equal(deleteCommand('ABC'), 'certutil -user -delstore Root ABC');
});

test('trust: with no authority file there is no thumbprint and nothing is trusted', async () => {
  const layout = { sslDir: join(ROOT, 'test', 'no-such-folder', 'ssl') };
  const s = await trustState(layout);
  if (!s.ok) return; // no PowerShell to read the store with: the parse tests above stand
  assert.equal(s.thumbprint, null);
  assert.equal(s.trusted, false);
});

test('trust: the store can be read for real (read-only)', async () => {
  const res = await trustedAuthorities();
  // Every Windows runner has PowerShell and a user store, so on Windows a
  // failed read is a broken script, not a missing tool (Codex review).
  if (process.platform === 'win32') assert.ok(res.ok, res.reason);
  if (!res.ok) return;
  assert.ok(Array.isArray(res.list));
  for (const c of res.list) assert.match(c.thumbprint, /^[0-9A-F]{40}$/);
});

test('trust: the thumbprint is what Windows calls it (SHA-1 of the DER, upper case, no colons), and junk is not one', () => {
  // Any certificate will do: Node ships a list of them.
  const pem = rootCertificates[0];
  const der = Buffer.from(pem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, ''), 'base64');
  assert.equal(thumbprintOf(pem), createHash('sha1').update(der).digest('hex').toUpperCase());
  assert.equal(thumbprintOf('not a certificate'), null);
});

test('trust: a box nobody answered is not reported as a No', () => {
  assert.match(whyNot({ code: null, stdout: '', stderr: '\n(timed out after 300000 ms)' }), /nobody answered/);
  assert.match(whyNot({ code: 1223, stdout: 'CertUtil: The operation was canceled by the user.', stderr: '' }), /No was clicked.*canceled by the user$/);
});
