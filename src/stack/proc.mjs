// Running and finding processes for the stack. No dependency on the rest of
// the tool except win.mjs, so src/stack/ stays liftable.
import { spawn } from 'node:child_process';
import { psCapture } from '../win.mjs';

/**
 * Run a program and collect its output. Never throws and never uses a shell:
 * always check `.code` (null means it could not be started at all). `input`
 * is written to stdin, which is how a password reaches the database client
 * without ever being an argument. `timeoutMs` kills a run that hangs and
 * reports it as code null, so "took too long" cannot read as success.
 */
export function run(cmd, args, { input, timeoutMs, ...spawnOpts } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(cmd, args, { shell: false, windowsHide: true, ...spawnOpts });
    } catch (err) {
      resolve({ code: null, stdout: '', stderr: String(err) });
      return;
    }
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          child.kill();
        }, timeoutMs)
      : null;
    child.stdout?.on('data', (d) => (stdout += d));
    child.stderr?.on('data', (d) => (stderr += d));
    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      resolve(timedOut ? { code: null, stdout, stderr: `${stderr}\n(timed out after ${timeoutMs} ms)` } : { code, stdout, stderr });
    });
    child.on('error', (err) => {
      if (timer) clearTimeout(timer);
      resolve({ code: null, stdout, stderr: stderr + String(err) });
    });
    if (child.stdin) {
      // A program that exits before reading its input closes the pipe under
      // us; without a listener that is an unhandled 'error' and the whole
      // Node process dies outside any try/catch.
      child.stdin.on('error', () => {});
      if (input !== undefined) child.stdin.write(input);
      child.stdin.end();
    }
  });
}

/**
 * Start a long-lived program and let go of it: it must outlive this command.
 * `detached` gives it its own (hidden) console, so closing the terminal that
 * ran `stack start` does not take the web server with it. Resolves with the
 * pid, or null when it could not be launched. That it STAYED up is not known
 * here; the caller waits for its port.
 */
export function launch(exe, args, { cwd, env } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(exe, args, { cwd, env, detached: true, stdio: 'ignore', windowsHide: true, shell: false });
    } catch {
      resolve(null);
      return;
    }
    // Same reason as reloadVhosts in env/laragon.mjs: without this listener a
    // missing exe is an unhandled 'error' event that kills the process.
    child.once('error', () => resolve(null));
    child.once('spawn', () => {
      child.unref();
      resolve(child.pid ?? null);
    });
  });
}

/**
 * Every running process whose program file is inside `dir`, as
 * [{ pid, parent, name, path, cmd }]. `cmd` is the command line it was
 * started with, which is how a stop reads the port OUR database was given
 * (see stopDatabase in db.mjs); it is null when Windows will not show it.
 *
 * This is the stack's answer to "is that pid still ours?". A number in a pid
 * file can be reused by anything once the process is gone, so a stop that
 * trusts the file can kill a stranger. Asking Windows which processes run
 * FROM OUR FOLDER cannot be fooled that way, and it also finds the ones no
 * pid file names: Apache's child, and the php-cgi.exe workers.
 *
 * Returns null when the question could not be asked. Callers must treat that
 * as "unknown", never as "nothing running": this project's worst failures
 * were a failed read taken for an empty answer.
 */
export async function processesUnder(dir) {
  // Backslashes throughout: Windows reports a program's path with them, and
  // a folder handed over as `C:/x/y` would match nothing and read as
  // "nothing of ours is running".
  const prefix = `${String(dir).replace(/\//g, '\\').replace(/\\+$/, '')}\\`.toLowerCase();
  // The filter runs in JavaScript, not in the query: a folder name can hold
  // an apostrophe or a WQL wildcard, and nothing of ours belongs in a query
  // string that could be got wrong.
  const res = await psCapture(
    "$ErrorActionPreference = 'Stop'; " +
      '$rows = @(Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath } | ' +
      'ForEach-Object { [pscustomobject]@{ pid = $_.ProcessId; parent = $_.ParentProcessId; name = $_.Name; path = $_.ExecutablePath; cmd = $_.CommandLine } }); ' +
      'ConvertTo-Json -Compress -InputObject $rows',
  );
  if (res.code !== 0) return null;
  let rows;
  try {
    rows = JSON.parse(res.stdout.trim() || '[]');
  } catch {
    return null;
  }
  if (!Array.isArray(rows)) return null;
  return rows.filter((r) => typeof r.path === 'string' && r.path.toLowerCase().startsWith(prefix));
}

/** Who is listening on a local TCP port: [{ pid, name, path }] (path is null for a process we may not look at). Null when the question failed. */
export async function listenersOn(port) {
  const n = Number(port);
  if (!Number.isInteger(n)) return null;
  const res = await psCapture(
    `$c = @(Get-NetTCPConnection -LocalPort ${n} -State Listen -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess -Unique); ` +
      '$rows = @($c | ForEach-Object { $p = Get-CimInstance Win32_Process -Filter "ProcessId=$_" -ErrorAction SilentlyContinue; ' +
      '[pscustomobject]@{ pid = $_; name = $p.Name; path = $p.ExecutablePath } }); ' +
      'ConvertTo-Json -Compress -InputObject $rows',
  );
  if (res.code !== 0) return null;
  try {
    const rows = JSON.parse(res.stdout.trim() || '[]');
    return Array.isArray(rows) ? rows : null;
  } catch {
    return null;
  }
}

/**
 * The TCP ports these processes listen on, on this PC's own address
 * (127.0.0.1, or every address), as numbers. Null when the question failed.
 *
 * `-ErrorAction Stop`, and no quiet fallback: the first version asked with
 * SilentlyContinue, so a query that FAILED came back as "listens on
 * nothing", and a caller acting on that is acting on a guess (review,
 * 2026-12-04). A Windows PC always has something listening, so the list of
 * every listener being empty is itself a failed answer.
 */
export async function listenPortsOf(pids) {
  const list = pids.map(Number).filter((n) => Number.isInteger(n) && n > 0);
  if (!list.length) return [];
  const res = await psCapture(
    "$ErrorActionPreference = 'Stop'; " +
      '$all = @(Get-NetTCPConnection -State Listen -ErrorAction Stop); if ($all.Count -eq 0) { exit 4 }; ' +
      `$p = @($all | Where-Object { @(${list.join(',')}) -contains $_.OwningProcess -and @('127.0.0.1','0.0.0.0','::','::1') -contains $_.LocalAddress } | ` +
      'Select-Object -ExpandProperty LocalPort -Unique); ConvertTo-Json -Compress -InputObject $p',
  );
  if (res.code !== 0) return null;
  try {
    const rows = JSON.parse(res.stdout.trim() || 'null');
    return Array.isArray(rows) ? rows.map(Number).filter((n) => Number.isInteger(n) && n > 0) : null;
  } catch {
    return null;
  }
}

/**
 * Set a named Windows event. True when it existed and was set.
 *
 * This is how a console Apache is told to stop or restart: its parent
 * process waits on `ap<pid>_shutdown` and `ap<pid>_restart` (mpm_winnt
 * creates both at start). With no `Global` prefix: that spelling is for an
 * Apache running as a service, and for ours it does not exist ("No handle
 * of the given name exists", seen 2026-12-04). The plain name lives in the
 * user's own login session, which is where this tool started Apache.
 *
 * The name is built by the caller from a pid that processesUnder just
 * returned, and it is checked here to be only what such a name can be
 * before it goes into a PowerShell string.
 */
export async function signalEvent(name) {
  if (!/^ap\d+_(shutdown|restart)$/.test(String(name))) return false;
  const res = await psCapture(
    `try { $e = [System.Threading.EventWaitHandle]::OpenExisting('${name}'); [void]$e.Set(); $e.Close(); exit 0 } catch { exit 3 }`,
  );
  return res.code === 0;
}

/** Kill exactly these pids. Only ever called with pids processesUnder just returned. */
export async function killPids(pids) {
  const list = pids.map(Number).filter((n) => Number.isInteger(n) && n > 0);
  if (!list.length) return { code: 0, stdout: '', stderr: '' };
  return psCapture(`Stop-Process -Id ${list.join(',')} -Force -ErrorAction SilentlyContinue; exit 0`);
}
