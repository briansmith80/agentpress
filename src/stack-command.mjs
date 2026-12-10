// `stack install | start | stop | status | remove`: what a person types to
// run our own Apache, PHP and MariaDB (src/stack/).
//
// This file is only the talking. Every decision is in src/stack/index.mjs,
// which returns results and prints nothing, so this and `doctor` and the
// tests cannot drift apart on what "running" or "installed" means.
//
// The command works whichever environment is chosen: someone on Laragon has
// to be able to install and try the stack before pointing the tool at it.
// It follows the output theme in CLAUDE.md: a glyph says what kind of line
// it is, `…` lines are steps, and the result comes last.
import { createInterface } from 'node:readline/promises';
import { bold, cyan, dim, green, pink, red, yellow, BAD, INFO, OK, STEP, WARN } from './ansi.mjs';
import { STACK_PINS } from './stack/pins.mjs';
import { installStack, removeStack, stackLayout, stackStatus, startStack, stopStack } from './stack/index.mjs';
import { mysqlPortFromEnv } from './stack/layout.mjs';

export const STACK_SUBCOMMANDS = Object.freeze(['install', 'update', 'start', 'stop', 'status', 'remove']);

/** One layout for the command, `doctor` and env/own.mjs: the default root, and the database port the rest of the tool uses. Throws on a root or a port that is not usable. */
export function commandLayout() {
  return stackLayout({ ports: { mysql: mysqlPortFromEnv() } });
}

/** The flags a stack command understands. Everything else is refused: see stackCommand. */
export const STACK_FLAGS = Object.freeze(['data']);

export function formatBytes(n) {
  if (!n) return '0 MB';
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(1)} GB`;
  return `${Math.max(1, Math.round(n / 1024 ** 2))} MB`;
}

function fail(reason) {
  console.log(`${red(BAD)} ${reason}`);
  process.exitCode = 1;
}

/**
 * Ask a yes/no question. `fallback` is what a bare Enter means, and the
 * prompt shows it as the capital letter. Returns null when there is nobody
 * to ask (no terminal): the caller says so, instead of hanging on a closed
 * stdin or taking silence for a yes.
 */
async function ask(question, fallback) {
  if (!process.stdin.isTTY) return null;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = (await rl.question(question)).trim().toLowerCase();
  rl.close();
  if (!answer) return fallback;
  return answer === 'y' || answer === 'yes';
}

function usage(cli) {
  const row = (c, d) => `  ${pink(c.padEnd(16))}  ${d}`;
  console.log(
    [
      `${bold('Usage')}  ${cli} ${pink('stack <what>')}`,
      '',
      row('stack install', 'Download Apache, PHP and MariaDB into this tool\'s own folder'),
      row('stack start', 'Start them (refuses when another program has the ports)'),
      row('stack stop', 'Stop them'),
      row('stack status', 'What is installed, what is running, and the disk space used'),
      row('stack remove', 'Delete the programs. Databases are kept unless you add --data'),
    ].join('\n'),
  );
}

async function install(layout, { yes }) {
  const status = await stackStatus(layout);
  const fresh = !status.installed;
  if (fresh) {
    console.log(
      [
        `${bold('This downloads and unpacks:')}`,
        `  PHP ${STACK_PINS.php.version}, MariaDB ${STACK_PINS.mariadb.version}, Apache ${STACK_PINS.apache.version}`,
        `  ${dim(`into ${layout.root}`)}`,
        `  ${dim('About 145 MB to download and 530 MB on disk. No installer, no administrator prompt.')}`,
        `  ${dim('Each file is checked against a fixed SHA-256 before it is unpacked.')}`,
      ].join('\n'),
    );
    if (!yes) {
      const ok = await ask('? Install it? [Y/n]: ', true);
      if (ok === null) {
        fail('Not installing: confirm with --yes when running non-interactively.');
        return;
      }
      if (!ok) {
        console.log('Cancelled.');
        return;
      }
    }
  }
  let lastPart = '';
  const res = await installStack(layout, {
    log: (line) => console.log(`  … ${line}`),
    onBytes: (part, done, total) => {
      // One line per file when it completes. A live counter would need the
      // cursor tricks the site menu has, for a download that takes seconds.
      if (total && done === total && part !== lastPart) {
        lastPart = part;
        console.log(`  ${dim(`${STEP} got ${formatBytes(total)}, checksum next`)}`);
      }
    },
  });
  if (!res.ok) {
    fail(`${fresh ? 'The stack was not installed' : 'The stack was not updated, and what was installed before is still there'}.\n  ${res.reason}`);
    if (res.stopped) reportRestart(res);
    return;
  }
  const v = res.versions;
  if (!res.installed.length && !res.databaseCreated && !res.certificateCreated) {
    console.log(`${green(OK)} Already installed and up to date: PHP ${v.php}, MariaDB ${v.mariadb}, Apache ${v.apache}.`);
  } else {
    console.log(`${green(OK)} Installed: PHP ${v.php}, MariaDB ${v.mariadb}, Apache ${v.apache}.`);
    if (res.databaseCreated) console.log(`  ${dim(`${STEP} made the database folder and gave root a random password`)}`);
    if (res.certificateCreated) console.log(`  ${dim(`${STEP} made the HTTPS certificate for .test sites`)}`);
  }
  if (res.stopped) {
    reportRestart(res);
    if (res.restarted) return;
  } else if (status.running && status.running.apache && status.running.database) {
    return; // it was running and nothing had to stop: there is no next step
  }
  console.log(`${cyan(STEP)} Next: ${pink('stack start')}`);
}

/** An install that replaces a program has to stop the stack. Say that it did, and whether it is back. */
function reportRestart(res) {
  if (res.restarted) {
    console.log(`  ${dim(`${STEP} stopped the stack for this and started it again`)}`);
    return;
  }
  console.log(`${yellow(WARN)} The stack was stopped for this and did not start again.\n  ${res.restartProblem}`);
}

async function start(layout) {
  const res = await startStack(layout, { log: (line) => console.log(`  … ${line}`) });
  if (!res.ok) {
    if (res.portsHeld) {
      fail(
        `Not started, because the ports are taken.\n  ${res.reason}\n` +
          '  Only one web server can have them. If that is Laragon, press Stop All in Laragon and run this again.',
      );
      return;
    }
    fail(`Not started.\n  ${res.reason}`);
    return;
  }
  if (res.already) {
    console.log(`${green(OK)} Already running.`);
    return;
  }
  const what = [res.started.database ? 'MariaDB' : null, res.started.apache ? 'Apache and PHP' : null].filter(Boolean).join(', ');
  console.log(`${green(OK)} Started ${what}.`);
  console.log(`  ${dim(`${STEP} web on 127.0.0.1:${layout.ports.http} and :${layout.ports.https}, database on 127.0.0.1:${layout.ports.mysql}`)}`);
}

async function stop(layout) {
  const res = await stopStack(layout);
  if (!res.ok) {
    fail(`Not fully stopped.\n  ${res.reason}`);
    return;
  }
  if (!res.wasRunning) {
    console.log(`${dim(INFO)} It was not running.`);
    return;
  }
  console.log(`${green(OK)} Stopped.`);
  if (res.database.wasRunning && res.database.clean === false) {
    console.log(`${yellow(WARN)} MariaDB could not be asked to shut down (${res.database.why ?? 'no reason was given'}) and was ended instead. It checks its files on the next start.`);
  }
}

async function status(layout) {
  const s = await stackStatus(layout);
  const row = (label, value) => console.log(`  ${label.padEnd(12)} ${value}`);
  if (!s.installed) {
    console.log(`${dim(INFO)} Not installed. ${dim(`(${s.root})`)}`);
    if (s.bytes.data) console.log(`  ${dim(`Databases from an earlier install are still there: ${formatBytes(s.bytes.data)}`)}`);
    console.log(`${cyan(STEP)} To install: ${pink('stack install')}`);
    return;
  }
  const up = (yes) => (yes ? green('running') : dim('stopped'));
  row('Folder', s.root);
  row('PHP', s.versions.php);
  row('MariaDB', `${s.versions.mariadb}  ${s.running === null ? yellow('unknown') : up(s.running.database)}  ${dim(`port ${s.ports.mysql.port}`)}`);
  row('Apache', `${s.versions.apache}  ${s.running === null ? yellow('unknown') : up(s.running.apache)}  ${dim(`ports ${s.ports.http.port}, ${s.ports.https.port}`)}`);
  row('Disk', `${formatBytes(s.bytes.programs + s.bytes.config)} programs, ${formatBytes(s.bytes.data)} databases`);
  if (s.running === null) console.log(`${yellow(WARN)} Windows could not be asked which programs are running.`);
  // A port that answers while ours is stopped is someone else's server, and
  // it is what the next `stack start` will be refused over.
  if (s.running && !s.running.apache && (s.ports.http.answering || s.ports.https.answering)) {
    console.log(`${dim(INFO)} Another web server has port ${s.ports.http.answering ? s.ports.http.port : s.ports.https.port} right now, so ${pink('stack start')} would be refused.`);
  }
  for (const b of s.behind) {
    console.log(`${cyan(STEP)} ${b.part} ${b.have} is installed and this version of the tool ships ${b.want}: ${pink('stack install')} updates it.`);
  }
}

async function remove(layout, { yes, data }) {
  const s = await stackStatus(layout);
  // A folder in the way is said first, before any question is asked.
  const inTheWay = s.foreign.filter((dir) => data || dir !== layout.dataDir);
  if (inTheWay.length) {
    fail(`Not removing: ${inTheWay.join(', ')} ${inTheWay.length === 1 ? 'is' : 'are'} not this tool's (no .agentpress-stack or .agentpress-data file inside, or a link to another folder).\n  Nothing was changed.`);
    return;
  }
  const programs = s.bytes.programs + s.bytes.config;
  // "Is it there" is asked of the folders. The sizes are only for showing:
  // a folder that cannot be read, or holds nothing but empty folders, counts
  // 0 bytes, and the first version then said "Nothing to remove" about it.
  if (!s.exists.programs && !(data && s.exists.data)) {
    console.log(`${dim(INFO)} Nothing to remove.${s.exists.data ? ` ${dim(`The databases (${formatBytes(s.bytes.data)}) are kept; add --data to delete them too.`)}` : ''}`);
    return;
  }
  console.log(
    [
      bold(`This deletes from ${layout.root}:`),
      s.exists.programs ? `  - the programs and their config (${formatBytes(programs)})` : null,
      data && s.exists.data ? `  - ${bold('every database')} of every site on this stack (${formatBytes(s.bytes.data)}). ${bold('This cannot be undone.')}` : null,
      !data && s.exists.data ? `  ${dim(`The databases (${formatBytes(s.bytes.data)}) are kept.`)}` : null,
      `  ${dim('Site folders are not touched.')}`,
    ]
      .filter(Boolean)
      .join('\n'),
  );
  // The destructive default is the safe one: Enter is no. And deleting the
  // databases is never covered by a bare --yes: it takes --data as well,
  // which is the "asked on its own" the plan requires.
  if (!yes) {
    const ok = await ask('? Remove? [y/N]: ', false);
    if (ok === null) {
      fail('Not removing: confirm with --yes when running non-interactively.');
      return;
    }
    if (!ok) {
      console.log('Cancelled.');
      return;
    }
  }
  const res = await removeStack(layout, { data });
  if (!res.ok) {
    fail(`Not fully removed.\n  ${res.reason}`);
    return;
  }
  console.log(`${green(OK)} Removed. ${formatBytes(res.freed)} of disk space came back.`);
  if (res.dataKept && res.dataBytes) {
    console.log(`  ${dim(`${STEP} kept the databases (${formatBytes(res.dataBytes)}) in ${layout.dataDir}`)}`);
  }
}

export async function stackCommand(sub, { yes = false, data = false, cli = 'agentpress', extra = [], flags = [] } = {}) {
  if (!sub || !STACK_SUBCOMMANDS.includes(sub)) {
    if (sub) console.log(`${red(BAD)} Unknown: stack ${sub}`);
    usage(cli);
    if (sub) process.exitCode = 1;
    return;
  }
  let layout;
  try {
    layout = commandLayout();
  } catch (err) {
    fail(`AGENTPRESS_STACK_ROOT or AGENTPRESS_MYSQL_PORT is not usable.\n  ${err.message}`);
    return;
  }
  // `stack remove D:\old-stack --yes` reads as "remove that folder". It was
  // run as "remove the stack in the default folder", with the folder name
  // thrown away and --yes answering the only question (review, 2026-12-04).
  // No stack command takes a folder: it is one stack, and where it lives is
  // AGENTPRESS_STACK_ROOT.
  // A flag this command does not act on is refused, not ignored. `stack
  // remove --data --dry-run --yes` was accepted, because --dry-run is a flag
  // the tool knows elsewhere, and then deleted every database for real
  // (second review, 2026-12-04). There is no dry run here: `stack status`
  // shows what is there, and `remove` lists what it will delete and asks.
  const unknown = flags.filter((f) => !STACK_FLAGS.includes(f));
  if (unknown.length) {
    fail(
      `stack ${sub} does not take ${unknown.map((f) => `--${f}`).join(', ')}, so nothing was done.\n` +
        `  It takes --yes, and ${pink('stack remove')} takes --data to delete the databases too.`,
    );
    return;
  }
  if (data && sub !== 'remove') {
    fail(`--data only goes with ${pink('stack remove')}, so nothing was done.`);
    return;
  }
  if (extra.length) {
    fail(
      `stack ${sub} takes nothing after it, and got: ${extra.join(' ')}\n` +
        `  It always works on the stack in ${layout.root}. To use another folder, set AGENTPRESS_STACK_ROOT.`,
    );
    return;
  }
  if (sub === 'install' || sub === 'update') return install(layout, { yes });
  if (sub === 'start') return start(layout);
  if (sub === 'stop') return stop(layout);
  if (sub === 'status') return status(layout);
  return remove(layout, { yes, data });
}
