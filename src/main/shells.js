'use strict';

const fs = require('fs');
const { execSync } = require('child_process');

const isWin = process.platform === 'win32';

let cachedBashPath; // undefined = not looked up, null = not found, string = path

/**
 * Locate Git Bash on Windows. Tries common install locations, then derives from
 * `where git`. Result is cached for the process lifetime.
 * @returns {string|null} absolute path to bash.exe, or null if not found.
 */
function findGitBash() {
  if (cachedBashPath !== undefined) return cachedBashPath;

  const candidates = [
    'C:\\Program Files\\Git\\bin\\bash.exe',
    'C:\\Program Files (x86)\\Git\\bin\\bash.exe',
    process.env.ProgramW6432 && `${process.env.ProgramW6432}\\Git\\bin\\bash.exe`,
    process.env.LOCALAPPDATA && `${process.env.LOCALAPPDATA}\\Programs\\Git\\bin\\bash.exe`,
  ].filter(Boolean);

  for (const c of candidates) {
    try {
      if (fs.existsSync(c)) {
        cachedBashPath = c;
        return c;
      }
    } catch (_) {
      /* ignore */
    }
  }

  // Derive from `where git` -> <gitroot>\cmd\git.exe -> <gitroot>\bin\bash.exe
  try {
    const out = execSync('where git', { encoding: 'utf8' }).split(/\r?\n/)[0].trim();
    if (out) {
      const gitRoot = out.replace(/\\cmd\\git\.exe$/i, '').replace(/\\bin\\git\.exe$/i, '');
      const derived = `${gitRoot}\\bin\\bash.exe`;
      if (fs.existsSync(derived)) {
        cachedBashPath = derived;
        return derived;
      }
    }
  } catch (_) {
    /* git not on PATH */
  }

  cachedBashPath = null;
  return null;
}

/** Is a binary resolvable on PATH (POSIX)? */
const onPathCache = {};
function onPath(bin) {
  if (bin in onPathCache) return onPathCache[bin];
  try {
    execSync(`command -v ${bin}`, { stdio: 'ignore' });
    onPathCache[bin] = true;
  } catch (_) {
    onPathCache[bin] = false;
  }
  return onPathCache[bin];
}

/**
 * Which shells are usable on this machine. Keys are shell ids; values booleans.
 * - Windows: cmd, powershell, bash (bash only if Git Bash is installed).
 * - macOS/Linux: bash, zsh, sh (only those found on PATH; sh is assumed present).
 * @returns {Record<string, boolean>}
 */
function availableShells() {
  if (isWin) {
    return { cmd: true, powershell: true, bash: findGitBash() !== null };
  }
  return { bash: onPath('bash'), zsh: onPath('zsh'), sh: true };
}

// --- exit sentinel -------------------------------------------------------
//
// The shell deliberately OUTLIVES the command (`cmd /k`, `-NoExit`,
// `exec bash -i`) so the log stays readable and the prompt stays usable. That
// means the pty's own exit tells us nothing about the command: a crashed
// `yarn dev` leaves a perfectly healthy shell behind. So we append a second
// command that prints the exit code, and the manager watches the output stream
// for it (see ServerManager._scanExit).
//
// Marker format: @@IVSM_<token>_EXIT_<code>@@
// Only `@`, `_` and alphanumerics — no quotes, brackets, redirection or glob
// characters — so it needs zero escaping in cmd, PowerShell or bash and
// survives node-pty's argv -> Windows command-line conversion untouched.
// The token is fresh per spawn, so output that happens to contain a marker
// from some other source can't spoof it.

const EXIT_MARK = '@@IVSM_';

/** Unique-per-spawn token (alphanumeric only, safe in every shell). */
function newExitToken() {
  return Math.random().toString(36).slice(2, 8) + Date.now().toString(36).slice(-4);
}

/** The literal text that precedes the exit code, e.g. `@@IVSM_ab12cd_EXIT_`. */
function exitMarkerPrefix(token) {
  return `${EXIT_MARK}${token}_EXIT_`;
}

/** Global regex matching a COMPLETE marker; capture group 1 is the exit code. */
function exitMarkerRe(token) {
  return new RegExp(`${EXIT_MARK}${token}_EXIT_(-?\\d+)@@`, 'g');
}

/**
 * Append the exit sentinel to a user command, in that shell's syntax.
 * @param {string} shell   shell id ('cmd' | 'powershell' | bash-like)
 * @param {string} command the user's command (non-empty)
 * @param {string} mark    exitMarkerPrefix(token)
 */
function withExitSentinel(shell, command, mark) {
  if (shell === 'cmd') {
    // `call echo %^errorlevel%` defers expansion: cmd parses the whole `a & b`
    // line up front, so a plain %errorlevel% would print the value from BEFORE
    // the command ran. The caret survives percent-expansion, is stripped by the
    // escape phase, and `call` then re-expands at execution time.
    return `${command} & call echo ${mark}%^errorlevel%@@`;
  }
  if (shell === 'powershell') {
    // $LASTEXITCODE only tracks native commands; fall back to $? for a failed
    // cmdlet. Capture both immediately — later statements clobber them. Built
    // with string concatenation so the argument carries no double quotes.
    return (
      `${command}; $ivsmOk=$?; $ivsmCode=$LASTEXITCODE; ` +
      `if ($null -eq $ivsmCode) { if ($ivsmOk) { $ivsmCode = 0 } else { $ivsmCode = 1 } }; ` +
      `Write-Host ('${mark}' + $ivsmCode + '@@')`
    );
  }
  // bash / zsh / sh — unquoted is safe, the marker has no glob characters.
  return `${command}; echo ${mark}$?@@`;
}

/**
 * Resolve a shell id + command into a spawnable file/args pair for node-pty.
 * When command is empty the shell opens interactively (used by the scratch
 * terminal). Handles both Windows and POSIX; a shell id from another OS falls
 * back to a sensible local default.
 * @param {string} shell
 * @param {string} command
 * @param {{exitToken?: string}} [opts] when exitToken is given (and there IS a
 *   command), the exit sentinel is appended so the caller can detect the
 *   command finishing without the shell dying.
 * @returns {{file: string, args: string[]}}
 */
function resolveShell(shell, command, opts = {}) {
  const hasCmd = String(command || '').trim().length > 0;
  const mark = hasCmd && opts.exitToken ? exitMarkerPrefix(opts.exitToken) : null;
  const wrap = (id, cmd) => (mark ? withExitSentinel(id, cmd, mark) : cmd);

  if (isWin) {
    switch (shell) {
      case 'powershell':
        return {
          file: 'powershell.exe',
          args: hasCmd
            ? ['-NoLogo', '-NoExit', '-Command', wrap('powershell', command)]
            : ['-NoLogo', '-NoExit'],
        };
      case 'bash': {
        const bash = findGitBash();
        if (!bash) throw new Error('Git Bash (bash.exe) not found on this machine.');
        return {
          file: bash,
          args: hasCmd
            ? ['-l', '-i', '-c', `${wrap('bash', command)}; exec bash -i`]
            : ['-l', '-i'],
        };
      }
      case 'cmd':
      default:
        return { file: 'cmd.exe', args: hasCmd ? ['/d', '/k', wrap('cmd', command)] : ['/k'] };
    }
  }

  // POSIX (macOS / Linux)
  const avail = availableShells();
  // Map Windows shell ids (from a config authored elsewhere) to a local shell.
  let sh = shell;
  if (!(sh in avail) || !avail[sh]) sh = avail.bash ? 'bash' : avail.zsh ? 'zsh' : 'sh';
  // Run the command, then drop into an interactive shell so the window stays open.
  return {
    file: sh,
    args: hasCmd ? ['-i', '-c', `${wrap(sh, command)}; exec ${sh} -i`] : ['-i'],
  };
}

module.exports = {
  findGitBash,
  availableShells,
  resolveShell,
  newExitToken,
  exitMarkerPrefix,
  exitMarkerRe,
};
