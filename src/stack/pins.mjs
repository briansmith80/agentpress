// What our own stack downloads: exact versions, addresses and SHA-256 digests.
//
// PINNED, for the same reason WP-CLI is pinned in wp.mjs: these are programs
// that get executed on every request afterwards, so "whatever the site serves
// today" is trust-on-first-use. Nothing here is looked up at run time, and a
// download whose digest does not match is not unpacked. Bump a version, its
// address and its digest together, never one alone, and re-run the live stack
// test before shipping the bump.
//
// How each digest was checked on 2026-12-04, because they are not equal:
//   - php:     matches the sha256 in downloads.php.net's own releases.json.
//   - mariadb: matches the sha256sum the MariaDB download API reports.
//   - apache:  matches the SHA256 in the checksum file Apache Lounge serves
//              beside the zip (`<zip>.txt`). Two downloads, 40 minutes apart,
//              gave the same digest.
//   - fcgid:   Apache Lounge serves NO checksum file for modules (the address
//              answers with its home page). The digest below is of the file
//              as downloaded that day and has nothing published to be checked
//              against. It still guards against the file changing later.
//
// `urls` is tried in order. The second address is where each project moves a
// file once a newer release is out; NEITHER fallback has been fetched yet, so
// treat them as a guess until a bump proves one.
//
// PHP is the non-thread-safe build on purpose: it runs as FastCGI through
// mod_fcgid, which is what Laragon does and the only road to a different PHP
// per site later. Proven on 2026-12-04 (PHP_SAPI read `cgi-fcgi`). The
// compiler tags must stay compatible: Apache Lounge's VS18 build loaded the
// VS18 fcgid module and ran the vs17 PHP with the Visual C++ runtime 14.51
// installed. A machine without that runtime was not tested.

export const STACK_PINS = Object.freeze({
  php: Object.freeze({
    version: '8.4.28',
    file: 'php-8.4.28-nts-Win32-vs17-x64.zip',
    urls: Object.freeze([
      'https://downloads.php.net/~windows/releases/php-8.4.28-nts-Win32-vs17-x64.zip',
      'https://downloads.php.net/~windows/releases/archives/php-8.4.28-nts-Win32-vs17-x64.zip',
    ]),
    sha256: 'c1f9280588b7b6ad7b518969022f0b0175f106fab9d0639ad0e4ce7cd47ac1ed',
  }),
  mariadb: Object.freeze({
    version: '11.8.10',
    file: 'mariadb-11.8.10-winx64.zip',
    urls: Object.freeze([
      'https://downloads.mariadb.org/rest-api/mariadb/11.8.10/mariadb-11.8.10-winx64.zip',
      'https://archive.mariadb.org/mariadb-11.8.10/winx64-packages/mariadb-11.8.10-winx64.zip',
    ]),
    sha256: '05d04b46763ea3dc9111bfc82dc061e0a158c682a73d31ba34b13f2653c88d17',
  }),
  apache: Object.freeze({
    version: '2.4.71',
    file: 'httpd-2.4.71-261112-Win64-VS18.zip',
    urls: Object.freeze(['https://www.apachelounge.com/download/VS18/binaries/httpd-2.4.71-261112-Win64-VS18.zip']),
    sha256: '44961a929dff16b767b3adbcea55760a942a00239b2891dc55806be34029e1fc',
  }),
  fcgid: Object.freeze({
    version: '2.3.10',
    file: 'mod_fcgid-2.3.10-win64-VS18.zip',
    urls: Object.freeze(['https://www.apachelounge.com/download/VS18/modules/mod_fcgid-2.3.10-win64-VS18.zip']),
    sha256: 'a92808ef3069366c8fcc939f5449f119ed4f0e37eda5575d1fe265e6937ab88a',
  }),
});
