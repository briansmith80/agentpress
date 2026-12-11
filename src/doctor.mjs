// Environment reconnaissance — run before anything else, and re-run after any
// failure. Every fact this prints is one the rest of the tool used to assume
// blindly (which PHP Apache serves with, whether Laragon is even running,
// which of three Node installs is active, ...); doctor makes them explicit.
// Every failure row says what to DO, not just what is wrong, and the run
// ends with a ready-to-scaffold verdict (nonzero exit code when NO) so a
// stranger doesn't have to interpret raw rows.
//
// Colour and the status glyphs come from ./ansi.mjs (zero-dependency), and
// every row carries a status so the glyph column can be scanned without
// reading a word. EDITORS: ANSI escapes count toward String.length, so pad
// the RAW label and colour afterwards — `green(label).padEnd(26)` silently
// loses 9 columns of alignment. `row()` is the only place that does either.
import { readdir, readFile, stat } from 'node:fs/promises';
import { HOSTS_PATH, PREMIUM_PLUGINS_DIR } from './paths.mjs';
import { ENV, ENV_CHOICE } from './env/index.mjs';
import { WP_CLI_PHAR, compareVersionsDesc, phpVersion, resolvePhpExe, runPhpCode, spawnCapture, wpCliPresent } from './wp.mjs';
import { apacheUp, inferHostnameSuffix, laragonRunning, mysqlUp, preflight, sslPortUp } from './laragon.mjs';
import { MYSQL_PORT, resolveMysqlClientExe, resolveRootCredential } from './mysql.mjs';
import { psCapture, resolveOnPath } from './win.mjs';
import { AGENT_LABELS, detectAgents } from './agents.mjs';
import { classifyHtmlToPage, OXYGEN_HTML_TO_PAGE_REL } from './plugins.mjs';
import { readWiredHostnames } from './mcp.mjs';
import { sslCertPresent, wildcardActive, wildcardConfInstalled } from './wildcard.mjs';
import { HTACCESS_AUTH_MARKER } from './wordpress.mjs';
import { bold, dim, envOn, green, mark, red, tint } from './ansi.mjs';
import { join } from 'node:path';
import { existsSync } from 'node:fs';
import { describeHolder, stackStatus } from './stack/index.mjs';
import { databaseDaemons } from './stack/db.mjs';
import { listenPortsOf } from './stack/proc.mjs';
import { trustState } from './stack/trust.mjs';

async function exists(p) {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

async function nodeOnPath() {
  const { stdout } = await psCapture('(Get-Command node -ErrorAction SilentlyContinue).Source');
  return stdout.trim() || null;
}

async function npmGlobalPrefix() {
  const { code, stdout } = await psCapture('npm prefix -g');
  if (code !== 0) return null;
  return stdout.trim() || null;
}

async function defenderRealtime() {
  const { code, stdout } = await psCapture('(Get-MpComputerStatus -ErrorAction Stop).RealTimeProtectionEnabled');
  if (code !== 0) return 'unknown (needs elevation to query, or Defender absent)';
  const v = stdout.trim();
  if (v === 'True') return 'on (first scaffold may be slower while new files are scanned — normal)';
  if (v === 'False') return 'off';
  return 'unknown';
}

/**
 * Counts the hosts lines that a *.test dev setup put there, ours as well as
 * Laragon's. Counting only "#laragon magic!" under-reported: this tool tags its
 * own writes differently, so a machine whose entries were all written by
 * AgentPress reported zero and looked like nothing had ever been wired.
 */
async function hostsMagicCount() {
  try {
    const content = await readFile(HOSTS_PATH, 'utf8');
    return content.split('\n').filter((l) => /#laragon magic!|#agentpress/i.test(l)).length;
  } catch {
    return null;
  }
}

async function phpIniSummary() {
  const code =
    "echo json_encode(['memory_limit'=>ini_get('memory_limit'),'upload_max_filesize'=>ini_get('upload_max_filesize'),'post_max_size'=>ini_get('post_max_size'),'SMTP'=>ini_get('SMTP'),'smtp_port'=>ini_get('smtp_port'),'exif'=>extension_loaded('exif')?1:0,'ini_path'=>php_ini_loaded_file()]);";
  const { code: exitCode, stdout } = await runPhpCode(code);
  if (exitCode !== 0) return null;
  try {
    return JSON.parse(stdout.trim());
  } catch {
    return null;
  }
}

/**
 * php.ini shorthand ("256M", "8M", "1G", "-1") to bytes. `-1` means unlimited
 * and returns null, same as an unparseable value — both mean "no judgement to
 * make", which is what the callers treat null as.
 */
function parsePhpBytes(value) {
  const m = String(value ?? '').trim().match(/^(\d+)\s*([KMG])?$/i);
  if (!m) return null;
  const n = Number(m[1]);
  const mult = { k: 1024, m: 1024 ** 2, g: 1024 ** 3 }[(m[2] || '').toLowerCase()] ?? 1;
  return n * mult;
}

async function existingSiteNames() {
  try {
    const entries = await readdir(ENV.sitesRoot, { withFileTypes: true });
    return entries.filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {
    return [];
  }
}

/**
 * Which AgentPress sites have no Application Password passthrough in their
 * .htaccess. Silent damage worth a machine-wide sweep: the site keeps serving
 * perfectly and only MCP auth dies, so nobody discovers it until an agent 401s,
 * at which point the symptom looks nothing like its cause.
 *
 * Matches the RULE, not our wording, so a site whose file WordPress has since
 * regenerated still passes — core emits an identical passthrough in its own
 * generated block, and flagging that would be a false positive on a healthy
 * site. What this actually catches is a file some third party rewrote without
 * one.
 *
 * Identified by our own marker, never by "is a folder in www\" — this machine
 * has ~100 folders there and most were never scaffolded by this tool. A site
 * with no AgentPress block is not a broken AgentPress site, it is not one of
 * ours, and counting it would manufacture a warning nobody can clear.
 */
async function sitesMissingAuthPassthrough(names) {
  const missing = [];
  for (const name of names) {
    let content;
    try {
      content = await readFile(join(ENV.sitesRoot, name, 'public', '.htaccess'), 'utf8');
    } catch {
      continue;
    }
    if (!content.includes('# BEGIN AgentPress')) continue;
    if (!content.includes(HTACCESS_AUTH_MARKER)) missing.push(name);
  }
  return missing;
}

/**
 * Is a newer create-agentpress published? Best-effort and short-fused on purpose:
 * `doctor` is very often run offline, or mid-breakage, and a version check must
 * never be the thing that makes it slow or that fails a healthy machine. Returns
 * null for "did not find out", which the caller renders differently from "current".
 *
 * envOn, not bare truthiness, so AGENTPRESS_NO_UPDATE_CHECK=0 means off.
 */
async function latestPublishedVersion() {
  if (envOn('AGENTPRESS_NO_UPDATE_CHECK')) return null;
  try {
    const res = await fetch('https://registry.npmjs.org/create-agentpress/latest', { signal: AbortSignal.timeout(2500) });
    if (!res.ok) return null;
    const data = await res.json();
    // Printed inside a command the reader is told to run, so it is a
    // version number or it is nothing. The site menu makes the same check.
    return typeof data.version === 'string' && /^\d+\.\d+\.\d+$/.test(data.version) ? data.version : null;
  } catch {
    return null;
  }
}

/**
 * The rows only Laragon has: its folder, its app, the web server it chose, and
 * the ports, certificate and instant mode as Laragon serves them. Moved here
 * unchanged from runDoctor when a second environment arrived; returns the
 * preflight state the rest of the report reads `mysqlUp` from.
 */
async function laragonRows({ row, blocked, blockers }) {
  if (await exists(ENV.root)) {
    row('Laragon root', ENV.root, 'ok');
  } else {
    blocked(
      'Laragon root',
      `${ENV.root} — NOT FOUND. If Laragon lives elsewhere, set AGENTPRESS_LARAGON_ROOT to its folder.`,
      'Laragon root not found',
    );
  }

  const state = await preflight();
  row(
    'laragon.exe process',
    state.laragonRunning ? 'running' : 'NOT running — start Laragon first',
    state.laragonRunning ? 'ok' : 'bad',
  );
  if (!state.laragonRunning) blockers.push('Laragon is not running');

  if (state.webServer === 'apache') {
    row('Web server', 'Apache (httpd.exe) — supported', 'ok');
  } else if (state.webServer === 'nginx') {
    blocked(
      'Web server',
      'NGINX — not supported. Switch to Apache in Laragon (Menu ▸ Apache, or Preferences ▸ Services & Ports).',
      'Laragon is in Nginx mode (Apache required)',
    );
  } else if (state.webServer === 'foreign') {
    blocked(
      'Web server',
      "something OTHER than Laragon's Apache owns port 80 (IIS?) — stop it or move it off :80.",
      'a non-Laragon service owns port 80',
    );
  } else {
    blocked('Web server', 'nothing listening on :80 — click Start All in Laragon.', 'Apache is not running');
  }
  row(
    'TCP :80 (web server)',
    state.apacheUp ? 'listening' : 'closed — click Start All in Laragon',
    state.apacheUp ? 'ok' : 'bad',
  );

  // Why these three rows exist: the scheme a scaffolded site reports is NOT
  // hardcoded — wp-config.php derives WP_HOME/WP_SITEURL per request from
  // $_SERVER['HTTPS'] (see src/wordpress.mjs), and engine.js only picks https at
  // scaffold time when a live TLS probe succeeds. So a site showing http:// means
  // SSL wasn't live when it was scaffolded, which used to be invisible here.
  // Status here is CONDITIONAL, not just cert/port present-or-not, because "SSL
  // is simply not enabled" is a normal, fully-supported setup — not a warning.
  // Flagging it yellow made a healthy SSL-less machine print four ⚠ directly
  // above "Ready to scaffold: YES", which teaches the reader to ignore yellow.
  // Yellow is reserved for the genuinely odd combination: a cert exists but
  // :443 isn't serving it.
  const sslPort = await sslPortUp();
  const certPresent = sslCertPresent();
  row(
    'TCP :443 (SSL)',
    sslPort ? 'listening' : 'closed — normal if SSL is not enabled in Laragon; http scaffolds work fine',
    sslPort ? 'ok' : certPresent ? 'warn' : 'info',
  );
  row(
    'SSL certificate',
    certPresent
      ? "Laragon's laragon.crt/.key pair found — https is available"
      : "not found — https is off. Enable SSL in Laragon's menu, then re-run `setup` to add the https half of the wildcard vhost",
    certPresent ? 'ok' : 'info',
  );
  // Conditional because wildcardActive({tls}) creates and deletes a real probe
  // folder under www\ and costs a request: without cert + open :443 + conf on
  // disk it can only fail, and would report a "problem" the two rows above have
  // already explained better.
  if (certPresent && sslPort && wildcardConfInstalled()) {
    const httpsLive = await wildcardActive({ tls: true });
    row(
      'https through wildcard',
      httpsLive
        ? 'https is serving — new scaffolds will report https:// URLs'
        : 'conf on disk but the running Apache predates it — one-time Stop All → Start All in Laragon (not just Reload)',
      httpsLive ? 'ok' : 'warn',
    );
  }

  if (!wildcardConfInstalled()) {
    row('Instant mode', 'off — run `setup` once to enable instant scaffolds (no Laragon reloads)', 'warn');
  } else if (state.apacheUp && (await wildcardActive())) {
    row('Instant mode', 'ACTIVE — scaffolds skip Laragon reloads entirely', 'ok');
  } else {
    row(
      'Instant mode',
      'installed but not live yet — one-time Stop All → Start All in Laragon (not just Reload), then re-run setup to confirm',
      'warn',
    );
  }
  row(
    `TCP :${MYSQL_PORT} (MySQL)`,
    state.mysqlUp ? 'listening' : `closed — click Start All in Laragon${MYSQL_PORT === 3306 ? ' (moved MySQL? set AGENTPRESS_MYSQL_PORT)' : ''}`,
    state.mysqlUp ? 'ok' : 'bad',
  );
  if (!state.mysqlUp) blockers.push('MySQL is not running');
  return state;
}

/**
 * The same part of the report for our own stack (src/stack/). Everything is
 * judged by OUR programs, by the folder they run from, and never by a port
 * answering: with Laragon running and our stack stopped, ports 80, 443 and
 * 3306 all answer, and the first version of this report put a green tick
 * beside each of them and "Apache (httpd.exe) — supported" above (live,
 * 2026-12-09). A port another program holds is named, the way `stack start`
 * names it, because that is the one thing standing between the user and a
 * start.
 *
 * Returns `{ mysqlUp }`: is OUR database up, which is what the MySQL client
 * rows further down need to know.
 */
async function ownStackRows({ row, blocked, cli }) {
  const status = await stackStatus(ENV.layout, { sizes: false });
  const installHint = `the AgentPress stack is not installed (\`${cli} stack install\`)`;
  if (!status.installed) {
    blocked('AgentPress stack', `not installed in ${ENV.root} — run \`${cli} stack install\``, installHint);
    return { mysqlUp: false, installHint };
  }
  const v = status.versions;
  row('AgentPress stack', `${ENV.root}  (PHP ${v.php}, MariaDB ${v.mariadb}, Apache ${v.apache})`, 'ok');
  if (status.behind.length) {
    row(
      '  updates',
      `${status.behind.map((b) => `${b.part} ${b.have} → ${b.want}`).join(', ')} — run \`${cli} stack update\``,
      'warn',
    );
  }
  if (status.running === null) {
    blocked('Stack running', 'could not ask Windows which programs are running', 'could not tell whether the stack is running');
    return { mysqlUp: false, installHint };
  }
  const { apache } = status.running;
  // Our MariaDB running is not our MariaDB on THIS port: started under
  // another AGENTPRESS_MYSQL_PORT, it is up somewhere else, and what answers
  // here may be Laragon's MySQL. The first version ticked that port and went
  // on to try root logins against it (review, 2026-12-09). Same test as
  // ENV.managerRunning: the listener has to be one of our processes.
  let database = status.running.database;
  if (database) {
    const ours = await databaseDaemons(ENV.layout);
    const ports = ours && ours.length ? await listenPortsOf(ours.map((p) => p.pid)) : null;
    database = Boolean(ports && ports.includes(Number(status.ports.mysql.port)));
  }
  if (apache && database) {
    row('Stack running', 'Apache and MariaDB', 'ok');
  } else {
    const down = [!apache && 'Apache', !database && 'MariaDB'].filter(Boolean).join(' and ');
    const dbElsewhere = !database && status.running.database;
    blocked(
      'Stack running',
      dbElsewhere
        ? `MariaDB is running, but not on port ${status.ports.mysql.port}. Set AGENTPRESS_MYSQL_PORT to the port it was started with, or run \`${cli} stack stop\`, then \`${cli} stack start\``
        : `${down} not running — run \`${cli} stack start\``,
      dbElsewhere ? `MariaDB is not on port ${status.ports.mysql.port}` : `the stack is not running (\`${cli} stack start\`)`,
    );
  }
  const ports = [
    ['TCP :' + status.ports.http.port + ' (web server)', status.ports.http, apache, true],
    ['TCP :' + status.ports.https.port + ' (https)', status.ports.https, apache, false],
    ['TCP :' + status.ports.mysql.port + ' (MariaDB)', status.ports.mysql, database, true],
  ];
  for (const [label, port, oursUp, required] of ports) {
    if (oursUp) {
      if (port.answering) row(label, 'listening', 'ok');
      else if (required) blocked(label, `ours is running and does not answer — run \`${cli} stack stop\`, then \`${cli} stack start\``, `port ${port.port} does not answer`);
      else row(label, `ours is running and does not answer, so https is off — run \`${cli} stack stop\`, then \`${cli} stack start\``, 'warn');
    } else if (port.answering) {
      // Not a second blocker: "the stack is not running" above already is
      // one, and this row is the reason a start would be refused.
      row(label, `held by ${await describeHolder(port.port)} — if that is Laragon, press Stop All in it before \`stack start\``, 'bad');
    } else {
      row(label, 'free', 'info');
    }
  }
  // Trust is read from Windows' store, by thumbprint (stack/trust.mjs). A
  // store that could not be read is said as such, never as "not trusted".
  if (!existsSync(ENV.sslCert)) {
    row('SSL certificate', `not made yet — \`${cli} stack start\` makes it`, 'info');
  } else {
    const trust = await trustState(ENV.layout);
    if (!trust.ok) row('SSL certificate', `made by the stack's own authority; whether Windows trusts it is unknown (${trust.reason})`, 'warn');
    else if (trust.trusted) row('SSL certificate', "made by the stack's own authority, which Windows trusts", 'ok');
    else row('SSL certificate', `browsers warn on https until Windows trusts the stack's authority — run \`${cli} stack trust\``, 'warn');
    // 'info': another stack folder on this account has its own authority,
    // still in use, so another one being trusted is not a fault.
    if (trust.ok && trust.others.length) {
      row('  other authority', `Windows also trusts ${trust.others.length === 1 ? 'another AgentPress authority' : `${trust.others.length} other AgentPress authorities`} (another stack folder, or an earlier install); \`${cli} stack trust\` shows how to remove ${trust.others.length === 1 ? 'it' : 'them'}`, 'info');
    }
  }
  if (apache && status.ports.http.answering && wildcardConfInstalled() && (await wildcardActive())) {
    row('Instant mode', 'ACTIVE — new sites are served the moment they exist', 'ok');
  } else if (wildcardConfInstalled() && !apache) {
    row('Instant mode', 'set up; checked again once the stack is running', 'info');
  } else {
    // 'info': the scaffold turns it on by itself on this stack, so there is
    // nothing for the user to do about it.
    row('Instant mode', 'not set up yet — the first scaffold (or `setup`) does it, no restart asked', 'info');
  }
  return { mysqlUp: Boolean(database && status.ports.mysql.answering), installHint };
}

export async function runDoctor({ cli = 'node index.js', version = null } = {}) {
  const lines = [];
  const blockers = [];
  // Pad the RAW label, then colour — the escapes in a coloured string count
  // toward padEnd's width and would eat the column alignment.
  // LABEL_WIDTH must stay >= the longest label ('Defender real-time protection',
  // 29) or that one row's value column hangs to the right of every other row's,
  // which is exactly the alignment this glyph table exists to provide.
  const LABEL_WIDTH = 30;
  const row = (label, value, status = 'info') =>
    lines.push(`  ${mark(status)} ${label.padEnd(LABEL_WIDTH)}  ${tint(status, value)}`);
  const blocked = (label, value, why) => {
    row(label, value, 'bad');
    blockers.push(why);
  };

  lines.push(ENV.restartsItself ? 'AgentPress stack / environment check\n' : 'Laragon / environment check\n');

  // First row, because "am I running the current tool?" changes how you read every
  // row below it. Information only — never a blocker, and silent about the network
  // when it could not reach npm, since being offline is not a fault.
  if (version) {
    const latest = await latestPublishedVersion();
    // compareVersionsDesc sorts descending, so < 0 means its first argument is the
    // newer one. Three outcomes, kept distinct because "(current)" for a build that
    // is actually AHEAD of npm would be a small lie told to whoever is most likely
    // to be reading — someone running from a checkout.
    const delta = latest ? compareVersionsDesc(latest, version) : null;
    let value = `v${version}`;
    let status = 'ok';
    if (delta !== null && delta < 0) {
      // The pinned form is not decoration: right after a release, npx can
      // serve @latest from a stale cache — the exact moment people update.
      value = `v${version} — v${latest} is available. Update with:  npm i -g create-agentpress@latest  (or run it immediately: npx create-agentpress@${latest})`;
      status = 'warn';
    } else if (delta !== null && delta > 0) {
      value = `v${version} (ahead of npm, which has v${latest} — a local checkout or an unpublished build)`;
      status = 'info';
    } else if (delta === 0) {
      value = `v${version} (current)`;
    }
    row('create-agentpress', value, status);
  }

  // Only when something chose it: a machine on the default (Laragon, never
  // asked) prints exactly what it printed before Phase 3.
  if (ENV_CHOICE.source !== 'default') {
    const from = { '--env': '--env on this command', AGENTPRESS_ENV: 'AGENTPRESS_ENV', '"environment" in config.json': 'chosen by setup' }[ENV_CHOICE.source] ?? ENV_CHOICE.source;
    row('Environment', `${ENV.label}  (${from})`);
  }

  const state = ENV.restartsItself ? await ownStackRows({ row, blocked, cli }) : await laragonRows({ row, blocked, blockers });

  try {
    const php = await resolvePhpExe();
    const version = await phpVersion();
    row('PHP (Apache serves with)', `${php}  (v${version})`, 'ok');
    const ini = await phpIniSummary();
    if (ini) {
      // These two rows used to print a bare number at 'info', which hid a real
      // trap: post_max_size SILENTLY caps uploads below upload_max_filesize, so
      // "50M / 8M" means the actual ceiling is 8M and a 9M media upload just
      // fails. The row already explained the rule in its own parenthetical and
      // then passed no judgement on it — that is a problem marked as trivia.
      const mem = parsePhpBytes(ini.memory_limit);
      row(
        '  memory_limit',
        mem !== null && mem < 256 * 1024 * 1024 ? `${ini.memory_limit} — low for a builder like Oxygen; 256M+ recommended` : ini.memory_limit,
        mem !== null && mem < 256 * 1024 * 1024 ? 'warn' : 'info',
      );
      const upload = parsePhpBytes(ini.upload_max_filesize);
      const post = parsePhpBytes(ini.post_max_size);
      const postCaps = upload !== null && post !== null && post < upload;
      row(
        '  upload/post max',
        postCaps
          ? `${ini.upload_max_filesize} / ${ini.post_max_size} — post_max_size is SMALLER, so the real upload ceiling is ${ini.post_max_size}`
          : `${ini.upload_max_filesize} / ${ini.post_max_size} (effective cap = the smaller)`,
        postCaps ? 'warn' : 'info',
      );
      row('  SMTP', `${ini.SMTP || '(unset)'}:${ini.smtp_port || ''} — mail needs Mailpit at 127.0.0.1:1025, or a mail plugin`, 'info');
      // 'info', not 'warn', when absent: the row's own text says "harmless for
      // most sites", and a glyph that contradicts its own sentence is noise.
      row(
        '  exif extension',
        ini.exif ? 'enabled' : 'NOT enabled (WP Site Health will note this; harmless for most sites)',
        ini.exif ? 'ok' : 'info',
      );
    }
  } catch (err) {
    // Every other blocker row names a fix; these two printed a raw libuv errno
    // and nothing else, in the row most likely to fire on exactly the machine
    // AGENTPRESS_LARAGON_ROOT exists for.
    if (ENV.restartsItself) blocked('PHP', err.message, state.installHint);
    else blocked(
      'PHP',
      `no PHP found under the resolved Laragon root — check ${join(ENV.root, 'bin', 'php')} exists, or set AGENTPRESS_LARAGON_ROOT to the right folder (${err.message})`,
      'no PHP found under Laragon — set AGENTPRESS_LARAGON_ROOT, or repair the Laragon install',
    );
  }

  const nodePath = await nodeOnPath();
  row('Node (running this CLI)', `${process.execPath}  (${process.version})`, 'info');
  if (nodePath && nodePath.toLowerCase() !== process.execPath.toLowerCase()) {
    row('  Node on PATH', `${nodePath} — DIFFERS from the Node running this CLI (nvm/version-manager drift)`, 'warn');
  }

  // 'info', not 'warn', when absent: the first scaffold installs it, so a missing
  // wp-cli.phar is a step that hasn't run yet, not something to fix.
  const wpCli = await wpCliPresent();
  row(
    'WP-CLI',
    wpCli ? `installed (${WP_CLI_PHAR})` : 'not installed yet — the first scaffold downloads it automatically',
    wpCli ? 'ok' : 'info',
  );

  const suffix = await inferHostnameSuffix();
  if (ENV.restartsItself) row('Hostname suffix', `${suffix.suffix}  (the stack's certificate covers .test names only)`, 'info');
  else row('Hostname suffix', `${suffix.suffix}  (${suffix.votes ?? 0}/${suffix.sample ?? 0} existing vhosts agree${suffix.sample === 0 ? ' — fresh install, .test assumed' : ''})`, 'info');

  const magicCount = await hostsMagicCount();
  row(
    'hosts entries (dev)',
    magicCount === null
      ? 'could not read hosts file (run doctor as admin to check, or ignore — scaffold will prompt)'
      : `${magicCount} lines tagged "#laragon magic!" or "#agentpress"`,
    // 'info' even when unreadable: the text itself says "or ignore", and the
    // scaffold prompts for it anyway. A yellow glyph beside copy that grants
    // permission to ignore it is the definition of crying wolf.
    'info',
  );

  row('Defender real-time protection', await defenderRealtime(), 'info');

  const sites = await existingSiteNames();
  row(ENV.restartsItself ? `Existing sites in ${ENV.sitesRoot}` : 'Existing sites in www\\', `${sites.length} folders`, 'info');

  // Reported only when there is something to do. A clean machine printing
  // "0 sites affected" is noise, and a machine with no AgentPress sites at all
  // would be asserting something about a population of zero.
  const staleAuth = await sitesMissingAuthPassthrough(sites);
  if (staleAuth.length) {
    row(
      '  MCP auth passthrough',
      `MISSING in ${staleAuth.join(', ')} — nothing re-exposes the Authorization header there, so ` +
        `application passwords on those sites 401. Run \`${cli} update\` in each (then \`${cli} rewire\` if it is your MCP target).`,
      'warn',
    );
  }

  const agents = await detectAgents();
  const anyAgent = Object.values(agents).some(Boolean);
  // Only list the agents actually FOUND. The old row printed every candidate
  // including "not found" ones and tinted the whole string green, so three
  // "not found"s rendered as if they were successes. 'info' rather than 'warn'
  // when none are present: agent CLIs are optional and this tool never installs
  // them (README says so) — same reasoning as the WP-CLI row above.
  const found = Object.entries(agents).filter(([, path]) => path);
  row(
    'AI agent CLIs',
    anyAgent
      ? found.map(([key, path]) => `${AGENT_LABELS[key]}: ${path}`).join('  |  ')
      : 'none found — scaffolding works, it just skips MCP wiring (install Claude Code, Cursor, Codex or OpenCode to get it)',
    anyAgent ? 'ok' : 'info',
  );
  if (anyAgent) {
    row(
      '  MCP servers',
      "BOTH are wired automatically for every scaffolded site — wordpress (the site's REST API) and playwright (browser automation); no separate install step",
      'info',
    );
    // Read the wiring back rather than asserting it. The entry is
    // machine-global and the newest scaffold wins, so "which site am I actually
    // pointed at?" is a real question a user cannot otherwise answer — and
    // getting it wrong means an agent silently edits the wrong site.
    const wired = await readWiredHostnames();
    const targets = [...new Set(Object.values(wired).filter(Boolean))];
    // codex's target is deliberately unreadable (TOML we do not parse), so
    // every statement here must be about the READABLE configs only. Claiming
    // "no wiring" as a warning on a codex-only machine would be crying wolf at
    // a user whose setup is fine and who cannot clear the warning.
    const codexOnly = Boolean(agents.codex) && !targets.length;
    const codexNote = agents.codex ? " (codex's target lives in TOML this tool doesn't read, so it isn't shown)" : '';
    if (!Object.keys(wired).length) {
      row('  MCP target', `no agent config readable yet — scaffold a site, or run \`rewire\` in one${codexNote}`, 'info');
    } else if (!targets.length) {
      row(
        '  MCP target',
        `no wordpress entry in the readable agent configs — run \`rewire\` from a site folder to point agents at it${codexNote}`,
        codexOnly ? 'info' : 'warn',
      );
    } else {
      row(
        '  MCP target',
        `${targets.join(', ')}${targets.length > 1 ? ' (agents disagree)' : ''} — the site the readable agent configs point at; run \`rewire\` in another site's folder to switch${codexNote}`,
        'info',
      );
    }
    const prefix = await npmGlobalPrefix();
    const execDir = process.execPath.replace(/\\[^\\]+$/, '');
    if (prefix && prefix.toLowerCase() !== execDir.toLowerCase()) {
      // 'info', not 'warn'. This fires on every stock Windows Node install, it
      // duplicates the nvm-drift row above, and the user cannot clear it — which is
      // the definition of a row that teaches people to ignore yellow. See the
      // status-colour rule in CLAUDE.md.
      row('  npm global installs', `land in ${prefix} — switching Node versions can leave them behind`, 'info');
    }
  }

  // Resolved on PATH first, exactly as plugins.mjs does and for the reason written
  // there: a bare-name spawn on Windows searches the CURRENT DIRECTORY first, so
  // `doctor` run inside a folder containing a stray gh.exe would execute that. It
  // also stopped doctor and the sync path from being able to disagree about which
  // gh exists.
  const ghExe = await resolveOnPath('gh');
  const gh = ghExe ? await spawnCapture(ghExe, ['--version']) : { code: 1, stdout: '' };
  row(
    'GitHub CLI (gh)',
    gh.code === 0
      ? `${gh.stdout.split('\n')[0].trim()} — premium plugin sync available`
      : `not found — optional; premium plugins fall back to zips in ${PREMIUM_PLUGINS_DIR}`,
    gh.code === 0 ? 'ok' : 'info',
  );

  // Only when doctor runs INSIDE a site that has Oxygen: the html-to-page
  // compatibility patch is an exact-line match that is load-bearing (upstream
  // is still broken as of 6.2.0-beta.3 — issue #3686), and the day the vendor
  // edits that line the patch silently no-ops. This row is where that day
  // surfaces, instead of as a /verify that fails on every input.
  // 'unrecognised' is info, not warn: it may equally mean the vendor FIXED
  // the bug, and a warning for a possibly-good state cries wolf.
  const htpFile = join(process.cwd(), 'public', OXYGEN_HTML_TO_PAGE_REL);
  const htpSource = await readFile(htpFile, 'utf8').catch(() => null);
  if (htpSource !== null) {
    const kind = classifyHtmlToPage(htpSource);
    if (kind === 'patched') {
      row('Oxygen html-to-page', 'compatibility patch applied (upstream bug #3686 still open)', 'ok');
    } else if (kind === 'broken-line-present') {
      row('Oxygen html-to-page', 'UNPATCHED — fails on every input on libxml ≥ 2.10. Run `update` in this site (issue #3686)', 'warn');
    } else {
      row('Oxygen html-to-page', 'a build the compatibility patch does not know — the vendor changed the file. If the tool fails on every input, update this tool (issue #3686)', 'info');
    }
  }

  if (state.mysqlUp) {
    try {
      const mysqlExe = await resolveMysqlClientExe();
      row('MySQL client', mysqlExe, 'ok');
      const cred = await resolveRootCredential();
      if (cred) {
        row('MySQL root credential', `resolved (${cred.source})`, 'ok');
      } else {
        blocked(
          'MySQL root credential',
          'could not resolve — set AGENTPRESS_MYSQL_ROOT_PASSWORD to your MySQL root password and retry',
          'MySQL root credential unknown',
        );
      }
    } catch (err) {
      if (ENV.restartsItself) blocked('MySQL client', err.message, state.installHint);
      else blocked(
        'MySQL client',
        `no mysql.exe found under the resolved Laragon root — check ${join(ENV.root, 'bin', 'mysql')} exists, or set AGENTPRESS_LARAGON_ROOT to the right folder (${err.message})`,
        'no MySQL client found under Laragon — set AGENTPRESS_LARAGON_ROOT, or repair the Laragon install',
      );
    }
  }

  lines.push('');
  if (blockers.length === 0) {
    lines.push(`  ${mark('ok')} ${bold(green('Ready to scaffold: YES'))}`);
    lines.push('');
    if (!wildcardConfInstalled()) {
      lines.push(`  ${mark('step')} Next: run \`${cli} setup\` once (plugin zips, license key, instant mode), then \`${cli} <name>\` to scaffold.`);
    } else {
      lines.push(`  ${mark('step')} Next: \`${cli} <name>\` to scaffold a site.`);
    }
    // Two spaces of filler where the glyph would go, so this closing line stays
    // flush with the column above it instead of hanging a glyph-width left.
    lines.push(`    ${dim(`All commands: ${cli} help`)}`);
  } else {
    lines.push(`  ${mark('bad')} ${bold(red(`Ready to scaffold: NO — fix first: ${[...new Set(blockers)].join('; ')}`))}`);
    lines.push('');
    lines.push(`  ${mark('step')} Fix the items above, then re-run \`${cli} doctor\`.`);
    lines.push(`    ${dim(`All commands: ${cli} help`)}`);
    process.exitCode = 1;
  }
  lines.push('');

  console.log(lines.join('\n'));
}
