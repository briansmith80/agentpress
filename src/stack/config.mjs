// The config files our stack runs on, as plain text built from a layout.
//
// Pure on purpose: no file is read or written here, so every rule below can
// be pinned by a unit test that runs on a bare CI runner with no Apache, PHP
// or MariaDB. files.mjs writes what these return.
//
// The Apache config is OURS, start to finish. It does not start from the
// httpd.conf in the download, because that file changes between releases and
// a default we never read is a default we cannot vouch for. Each line here
// was either proven by a run (the plan's appendix, 2026-12-04) or copied from
// what Laragon's own working config does for the same job.
import { win32 } from 'node:path';
import { fwd } from './layout.mjs';

// What a WordPress site and its plugins' .htaccess files can ask for.
// access_compat is here for the OLD spellings (`Order deny,allow`, `Deny from
// all`) that plugins still ship in their own folders: without the module that
// directive is a 500 for the whole folder, not a refusal. vhost_alias is what
// the wildcard conf in ../wildcard.mjs maps site folders with; that conf
// loads it itself only when it is missing, so naming it here is harmless.
export const APACHE_MODULES = Object.freeze([
  ['access_compat_module', 'mod_access_compat.so'],
  ['alias_module', 'mod_alias.so'],
  ['auth_basic_module', 'mod_auth_basic.so'],
  ['authn_core_module', 'mod_authn_core.so'],
  ['authn_file_module', 'mod_authn_file.so'],
  ['authz_core_module', 'mod_authz_core.so'],
  ['authz_host_module', 'mod_authz_host.so'],
  ['authz_user_module', 'mod_authz_user.so'],
  ['deflate_module', 'mod_deflate.so'],
  ['dir_module', 'mod_dir.so'],
  ['env_module', 'mod_env.so'],
  ['expires_module', 'mod_expires.so'],
  ['filter_module', 'mod_filter.so'],
  ['headers_module', 'mod_headers.so'],
  ['log_config_module', 'mod_log_config.so'],
  ['mime_module', 'mod_mime.so'],
  ['negotiation_module', 'mod_negotiation.so'],
  ['rewrite_module', 'mod_rewrite.so'],
  ['setenvif_module', 'mod_setenvif.so'],
  ['socache_shmcb_module', 'mod_socache_shmcb.so'],
  ['ssl_module', 'mod_ssl.so'],
  ['version_module', 'mod_version.so'],
  ['vhost_alias_module', 'mod_vhost_alias.so'],
  ['fcgid_module', 'mod_fcgid.so'],
]);

/**
 * httpd.conf for a layout.
 *
 * `windowsDir` is the machine's Windows folder. PHP run through FastCGI gets
 * ONLY the environment written here, not the user's: without SystemRoot a
 * Windows program cannot open a network socket, so every outbound request
 * from WordPress would fail. Laragon's fcgid.conf passes the same set.
 */
export function httpdConf(layout, { windowsDir = process.env.SystemRoot || 'C:\\Windows' } = {}) {
  const apache = fwd(layout.apacheDir);
  const php = fwd(layout.phpDir);
  const run = fwd(layout.runDir);
  const win = fwd(windowsDir).replace(/\/+$/, '');
  const drive = /^[A-Za-z]:/.test(win) ? win.slice(0, 2) : 'C:';
  // RELATIVE, and it has to be. mod_fcgid cuts this value at the first space
  // before it looks for the file, quotes or not, so an absolute path under a
  // Windows account named "John Smith" is refused at start ("Wrapper
  // C:/Users/John cannot be accessed", seen 2026-12-04 with the stack in a
  // folder with a space). A path relative to the folder Apache is started in
  // has no account name in it. That is why every httpd.exe call in
  // index.mjs runs with the Apache folder as its working directory.
  const wrapper = fwd(win32.relative(layout.apacheDir, layout.phpCgiExe));
  if (/\s/.test(wrapper)) throw new Error(`the FastCGI wrapper path cannot contain a space: ${wrapper}`);
  const modules = APACHE_MODULES.map(([name, file]) => `LoadModule ${name} modules/${file}`).join('\n');
  return `# Written by create-agentpress for its own stack. Rewritten on every start:
# edit it and the change is gone. Site rules belong in the site's .htaccess,
# and extra vhosts in ${fwd(layout.vhostDir)}.
ServerRoot "${apache}"
ServerName localhost

# Loopback only. Nothing on the network can reach this server, Windows shows
# no firewall prompt, and the agent-route guard's "a request from 127.0.0.1"
# keeps meaning what it says.
Listen 127.0.0.1:${layout.ports.http}
Listen 127.0.0.1:${layout.ports.https} https

PidFile "${run}/httpd.pid"
ErrorLog "${run}/apache-error.log"
LogLevel warn
AcceptFilter http none
AcceptFilter https none
EnableSendfile Off
EnableMMAP Off
Timeout 300

${modules}

TypesConfig conf/mime.types
DirectoryIndex index.php index.html

<Directory />
    AllowOverride None
    Require all denied
</Directory>
<Files ".ht*">
    Require all denied
</Files>

# PHP runs outside Apache, as FastCGI. A php-cgi.exe started this way gets
# only the environment listed here.
FcgidInitialEnv PATH "${php};${win}/system32;${win};${win}/System32/Wbem"
FcgidInitialEnv SystemRoot "${win}"
FcgidInitialEnv SystemDrive "${drive}"
FcgidInitialEnv windir "${win}"
FcgidInitialEnv TEMP "${run}/tmp"
FcgidInitialEnv TMP "${run}/tmp"
FcgidInitialEnv PHPRC "${php}"
FcgidInitialEnv PHP_FCGI_MAX_REQUESTS 1000
FcgidMaxRequestsPerProcess 1000
FcgidIOTimeout 300
FcgidConnectTimeout 16
FcgidMaxRequestLen 268435456
FcgidIPCDir "${run}/fcgid"
FcgidProcessTableFile "${run}/fcgid_shm"
# Not optional. Without it PHP never sees the Authorization header, and an
# application password answers 401 unless the site's own .htaccess happens to
# carry WordPress's rewrite for it (seen 2026-12-04, with and without).
FcgidPassHeader Authorization
<Files ~ "\\.php$">
    Options +ExecCGI
    AddHandler fcgid-script .php
    FcgidWrapper "${wrapper}" .php
</Files>

SSLRandomSeed startup builtin
SSLRandomSeed connect builtin
SSLSessionCache "shmcb:${run}/ssl_scache(512000)"
SSLProtocol -all +TLSv1.2 +TLSv1.3

IncludeOptional "${fwd(layout.vhostDir)}/*.conf"
`;
}

// Switched on in php.ini. Every one of these is checked with `php -m` after
// install, because a line that fails to match fails silently: `exif` did
// exactly that in the first test (its line carries a trailing comment).
export const PHP_EXTENSIONS = Object.freeze(['curl', 'exif', 'fileinfo', 'gd', 'intl', 'mbstring', 'mysqli', 'openssl', 'pdo_mysql', 'sodium', 'zip']);

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Set `key = value` on the first line that sets or comments it out; add it under [PHP] when there is none. */
function setIni(lines, key, value) {
  const re = new RegExp(`^\\s*;?\\s*${escapeRe(key)}\\s*=`);
  const at = lines.findIndex((l) => re.test(l));
  const line = `${key} = ${value}`;
  if (at >= 0) {
    lines[at] = line;
    return;
  }
  const php = lines.findIndex((l) => /^\s*\[PHP\]\s*$/i.test(l));
  lines.splice(php >= 0 ? php + 1 : 0, 0, line);
}

/**
 * php.ini, made from the `php.ini-development` that ships in the download.
 *
 * Returns `{ text, missing }`. `missing` names every extension whose line was
 * not found: the caller must fail on it, not carry on with a PHP that looks
 * installed and cannot open a database.
 *
 * The line being matched looks like `;extension=exif      ; Must be after
 * mbstring as it depends on it`, so the pattern ends at a word boundary and
 * keeps whatever follows.
 */
export function phpIni(developmentIni, layout) {
  const eol = developmentIni.includes('\r\n') ? '\r\n' : '\n';
  const lines = developmentIni.split(/\r?\n/);
  const missing = [];
  for (const ext of PHP_EXTENSIONS) {
    const re = new RegExp(`^\\s*;?\\s*extension\\s*=\\s*${escapeRe(ext)}(?![\\w.-])(.*)$`);
    const at = lines.findIndex((l) => re.test(l));
    if (at < 0) {
      missing.push(ext);
      continue;
    }
    lines[at] = `extension=${ext}${lines[at].match(re)[1]}`;
  }
  const tmp = fwd(layout.tmpDir);
  setIni(lines, 'extension_dir', `"${fwd(layout.phpDir)}/ext"`);
  setIni(lines, 'memory_limit', '512M');
  // Left at PHP's defaults (2M a file, 8M a request) any media upload or
  // plugin zip over 2 MB failed on our stack, where Laragon's PHP took it.
  // post_max_size must be above upload_max_filesize (the file rides inside
  // the request with the form's other fields), and both stay under
  // FcgidMaxRequestLen in httpd.conf (256 MB), or Apache refuses the body
  // before PHP sees it.
  setIni(lines, 'upload_max_filesize', '128M');
  setIni(lines, 'post_max_size', '160M');
  // PHP's temp files stay under our one root: uploads in flight, sessions,
  // and anything a plugin asks sys_get_temp_dir() for. Otherwise they land in
  // C:\Windows\Temp, which this tool can never find again to clean up.
  setIni(lines, 'sys_temp_dir', `"${tmp}"`);
  setIni(lines, 'upload_tmp_dir', `"${tmp}"`);
  setIni(lines, 'session.save_path', `"${tmp}"`);
  return { text: lines.join(eol), missing };
}

const HOSTNAME_RE = /^(\*\.)?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;
const SUFFIX_RE = /^(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;

/** A hostname suffix like `.test`. It is written into an OpenSSL config file, so anything else is refused, not escaped. */
export function assertSuffix(suffix) {
  if (!SUFFIX_RE.test(String(suffix))) throw new Error(`not a hostname suffix this tool will put in a certificate: "${suffix}"`);
  return String(suffix);
}

/**
 * The OpenSSL config for our local certificate authority.
 *
 * `nameConstraints` is the point of writing this by hand. The authority's
 * private key sits in a file the user's programs can read, and once the
 * authority is trusted, whoever holds that key can sign a certificate the
 * browser accepts. With the constraint, and it marked critical, a
 * certificate from this authority is only valid for names under the local
 * suffix: a stolen key can impersonate `something.test`, never a bank.
 *
 * The constraint is written `DNS:test`, without the leading dot: that is the
 * form RFC 5280 defines for DNS names (the name itself and anything under
 * it), and the one every verifier agrees on.
 */
export function authorityConf(suffix) {
  const base = assertSuffix(suffix).slice(1);
  return `[req]
distinguished_name = dn
prompt = no
x509_extensions = v3_ca

[dn]
CN = AgentPress local authority (${base} sites on this PC)
O = AgentPress

[v3_ca]
basicConstraints = critical,CA:TRUE,pathlen:0
keyUsage = critical,keyCertSign,cRLSign
subjectKeyIdentifier = hash
nameConstraints = critical,permitted;DNS:${base}
`;
}

/**
 * The OpenSSL config for the one certificate Apache serves.
 *
 * Every site is listed BY NAME. `*.test` is listed too, for curl, Node and
 * PHP, but a browser ignores a wildcard directly under a top-level name
 * (`*.test` is the same shape as `*.com`; see sanCoversHostname in
 * ../wildcard.mjs), so a site that is not named here shows a certificate
 * error in Chrome however healthy the connection is.
 */
export function leafConf(suffix, hostnames) {
  const sfx = assertSuffix(suffix);
  const names = [`*${sfx}`];
  for (const raw of hostnames) {
    const h = String(raw).toLowerCase();
    if (!HOSTNAME_RE.test(h) || h.includes('*')) throw new Error(`not a hostname this tool will put in a certificate: "${raw}"`);
    // A name outside the suffix would be signed and then refused by every
    // verifier, because of the authority's constraint. Say so here instead.
    if (!h.endsWith(sfx)) throw new Error(`"${raw}" is not under ${sfx}, so the local authority cannot vouch for it`);
    if (!names.includes(h)) names.push(h);
  }
  return {
    names,
    text: `[req]
distinguished_name = dn
prompt = no

[dn]
CN = AgentPress local sites
O = AgentPress

[v3_leaf]
basicConstraints = critical,CA:FALSE
keyUsage = critical,digitalSignature,keyEncipherment
extendedKeyUsage = serverAuth
authorityKeyIdentifier = keyid
subjectAltName = ${names.map((n) => `DNS:${n}`).join(',')}
`,
  };
}
