'use strict';

const { exec, execSync } = require('child_process');
const fs = require('fs');
const pty = require('@lydell/node-pty');
const { resolveShell, newExitToken, exitMarkerPrefix, exitMarkerRe } = require('./shells');
const { parsePorts, freePorts, waitPortsFree } = require('./ports');

// A marker can be split across two pty chunks. We hold back at most this many
// trailing characters while a partial marker is still growing.
const HOLD_MAX = 64;

/**
 * Owns the running pseudo-terminals keyed by server id. Emits output and state
 * changes back to the caller via the callbacks passed to the constructor.
 */
class ServerManager {
  /**
   * @param {(id: string, data: string) => void} onData   pty output chunk
   * @param {(id: string, state: string, info?: object) => void} onState  state change
   */
  constructor(onData, onState) {
    this.onData = onData;
    this.onState = onState;
    /** @type {Map<string, {proc: import('node-pty').IPty, pid: number, server: object}>} */
    this.procs = new Map();
  }

  /** Is there a live pty for this id? (True even if its command already exited —
   *  the shell survives on purpose. Stop/quit cleanup must still see it.) */
  isRunning(id) {
    return this.procs.has(id);
  }

  /** Every live pty id — what cleanup (stopAll, before-quit) must act on. */
  runningIds() {
    return [...this.procs.keys()];
  }

  /** Ids whose COMMAND is still running — what the UI should show as green. */
  activeIds() {
    return [...this.procs.entries()].filter(([, e]) => !e.commandExited).map(([id]) => id);
  }

  /**
   * Spawn a server. If its command is still running this is a no-op (use restart
   * instead). If the command already exited but the shell is idle at a prompt,
   * Run means "run it again" — restart, so the user isn't left clicking a dead
   * button after a crash.
   * @param {{id,name,folder,command,shell}} server
   */
  start(server) {
    const existing = this.procs.get(server.id);
    if (existing) {
      if (existing.commandExited) this.restart(server).catch(() => {});
      return;
    }

    const folder = server.folder && fs.existsSync(server.folder) ? server.folder : process.cwd();
    if (!server.folder || !fs.existsSync(server.folder)) {
      this.onData(server.id, `\x1b[33m[manager] folder not found, using ${folder}\x1b[0m\r\n`);
    }

    // Fresh token per spawn so a stale/echoed marker can never spoof the state.
    const exitToken = newExitToken();
    const hasCommand = String(server.command || '').trim().length > 0;

    let file, args;
    try {
      ({ file, args } = resolveShell(server.shell, server.command, { exitToken }));
    } catch (err) {
      this.onData(server.id, `\x1b[31m[manager] ${err.message}\x1b[0m\r\n`);
      this.onState(server.id, 'error', { message: err.message });
      return;
    }

    let proc;
    try {
      proc = pty.spawn(file, args, {
        name: 'xterm-color',
        cols: 120,
        rows: 30,
        cwd: folder,
        env: process.env,
      });
    } catch (err) {
      this.onData(server.id, `\x1b[31m[manager] spawn failed: ${err.message}\x1b[0m\r\n`);
      this.onState(server.id, 'error', { message: err.message });
      return;
    }

    const entry = {
      proc,
      pid: proc.pid,
      server,
      exitToken,
      // Null for a bare interactive shell (the scratch terminal) — resolveShell
      // injects no sentinel there, so the scanner must stay out of its stream.
      exitMark: hasCommand ? exitMarkerPrefix(exitToken) : null,
      tail: '', // partial marker held back between chunks
      commandExited: false,
    };
    this.procs.set(server.id, entry);
    this.onState(server.id, 'running', { pid: proc.pid });
    this.onData(
      server.id,
      `\x1b[36m[manager] started "${server.name}" (${server.shell}) in ${folder}\x1b[0m\r\n`
    );

    proc.onData((data) => {
      const text = this._scanExit(entry, server.id, data);
      if (text) this.onData(server.id, text);
    });
    proc.onExit(({ exitCode }) => {
      // A restart replaces the entry for this id with a new pty. If that has
      // already happened, this is the OLD pty exiting late — ignore it so we
      // don't wipe the running state of the new process.
      if (this.procs.get(server.id) !== entry) return;
      if (entry.tail) {
        this.onData(server.id, entry.tail); // flush any held-back partial marker
        entry.tail = '';
      }
      this.procs.delete(server.id);
      this.onData(server.id, `\r\n\x1b[90m[manager] process exited (code ${exitCode})\x1b[0m\r\n`);
      this.onState(server.id, 'stopped', { exitCode });
    });
  }

  /**
   * Strip exit-sentinel markers out of a pty chunk and turn them into state.
   *
   * The shell outlives the command by design, so the marker is the only signal
   * that the command itself ended. It's plumbing, not log output, so it never
   * reaches the terminal. A marker can straddle two chunks, so an in-progress
   * partial is held in entry.tail until it completes (or is proven not to be a
   * marker). Re-running the command by hand in that same terminal prints the
   * marker again, so the status self-corrects.
   *
   * @returns {string} the chunk with markers removed and any partial held back
   */
  _scanExit(entry, id, chunk) {
    if (!entry.exitMark) return chunk;

    let buf = entry.tail + chunk;
    entry.tail = '';

    let code = null;
    buf = buf.replace(exitMarkerRe(entry.exitToken), (_m, c) => {
      code = Number(c);
      return '';
    });

    // Hold back a trailing fragment only while it could still become a marker.
    const mark = entry.exitMark;
    for (let i = Math.max(0, buf.length - HOLD_MAX); i < buf.length; i++) {
      if (buf[i] !== '@') continue;
      const cand = buf.slice(i);
      if (mark.startsWith(cand) || cand.startsWith(mark)) {
        entry.tail = cand;
        buf = buf.slice(0, i);
        break;
      }
    }

    if (code !== null) {
      entry.commandExited = true;
      // Append the note to this chunk (not a separate onData) so it lands after
      // the output that preceded the marker, not before it.
      buf +=
        code === 0
          ? '\r\n\x1b[90m[manager] command finished (code 0) — shell still open\x1b[0m\r\n'
          : `\r\n\x1b[31m[manager] command failed (code ${code}) — shell still open\x1b[0m\r\n`;
      this.onState(id, code === 0 ? 'exited' : 'crashed', { exitCode: code });
    }
    return buf;
  }

  /**
   * Start (or restart) an ad-hoc scratch terminal: an interactive shell with no
   * command, in the given folder. Tracked under a per-server scratch id
   * (`__scratch__<serverId>`, or the bare prefix for the "no server" default) and
   * streamed through the same onData/onState pipeline. Each server keeps its own
   * scratch pty so switching the active server never kills a running command.
   * @param {string} scratchId  a scratch pty id (see ServerManager.isScratchId)
   * @param {"cmd"|"powershell"|"bash"} shell
   * @param {string} folder
   */
  async startScratch(scratchId, shell, folder) {
    // Renderer spawns each scratch once and never respawns on switch, so this
    // stop is a no-op in the common path; kept for idempotency.
    await this.stop(scratchId);
    this.start({
      id: scratchId,
      name: 'Terminal',
      folder: folder || process.cwd(),
      command: '', // no command → interactive shell
      // Any known id; resolveShell maps one that isn't usable here to a local shell.
      shell: ['cmd', 'powershell', 'bash', 'zsh', 'sh'].includes(shell)
        ? shell
        : process.platform === 'win32'
          ? 'cmd'
          : 'bash',
    });
  }

  stopScratch(scratchId) {
    return this.stop(scratchId);
  }

  /** Forward keystrokes / input from the UI into the pty. */
  write(id, data) {
    const entry = this.procs.get(id);
    if (entry) entry.proc.write(data);
  }

  /** Keep the pty sized to the visible xterm. */
  resize(id, cols, rows) {
    const entry = this.procs.get(id);
    if (entry) {
      try {
        entry.proc.resize(Math.max(1, cols), Math.max(1, rows));
      } catch (_) {
        /* ignore transient resize errors */
      }
    }
  }

  /** Kill a pid and its whole child tree (best-effort, cross-platform). */
  killPidTree(pid) {
    return new Promise((resolve) => {
      if (process.platform === 'win32') {
        exec(`taskkill /PID ${pid} /T /F`, { windowsHide: true }, () => resolve());
        return;
      }
      // POSIX: node-pty spawns the shell in its own session (sid = pty pid). An
      // interactive shell (`-i`) has job control, so it runs the user's command in a
      // SEPARATE process group — killing only the shell's group would miss it. Kill
      // the whole session first (pkill -s), then the group as a fallback.
      try {
        execSync(`pkill -KILL -s ${pid}`, { stdio: 'ignore' });
      } catch (_) {
        /* no match, or pkill missing */
      }
      try {
        process.kill(-pid, 'SIGKILL');
      } catch (_) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch (_) {
          /* already dead */
        }
      }
      resolve();
    });
  }

  /**
   * Stop a server, killing the whole process tree AND freeing its port(s) so a
   * lingering child (e.g. an orphaned nodemon `node`) can't keep the port bound.
   * @param {string} id
   * @param {object} [server] config for the id (used for its port when not running)
   * @returns {Promise<void>}
   */
  async stop(id, server) {
    const entry = this.procs.get(id);
    const cfg = (entry && entry.server) || server || {};
    const ports = parsePorts(cfg.port);

    if (entry) {
      await this.killPidTree(entry.pid);
      try {
        entry.proc.kill();
      } catch (_) {
        /* already dead */
      }
      // onExit normally clears the map; do it defensively in case it doesn't fire.
      if (this.procs.has(id)) {
        this.procs.delete(id);
        this.onState(id, 'stopped', {});
      }
    }

    // Free any port still held by a survivor, whether or not we tracked the proc.
    if (ports.length) {
      const killed = await freePorts(ports);
      if (killed.length) {
        this.onData(
          id,
          `\x1b[33m[manager] freed port ${ports.join(', ')} (killed pid ${killed.join(', ')})\x1b[0m\r\n`
        );
      }
    }
  }

  /**
   * Restart: stop (freeing ports), wait until the port is actually free, then start.
   * @param {{id,name,folder,command,shell,port?}} server
   */
  async restart(server) {
    await this.stop(server.id, server);
    const ports = parsePorts(server.port);
    if (ports.length) {
      const free = await waitPortsFree(ports, 5000);
      if (!free) {
        this.onData(
          server.id,
          `\x1b[31m[manager] port ${ports.join(', ')} still busy after 5s; starting anyway\x1b[0m\r\n`
        );
      }
    } else {
      await new Promise((r) => setTimeout(r, 400));
    }
    this.start(server);
  }

  async startAll(servers) {
    for (const s of servers) this.start(s);
  }

  /** Stop a specific set of servers (freeing their ports). */
  async stopMany(servers) {
    await Promise.all(servers.map((s) => this.stop(s.id, s)));
  }

  /** Restart a specific set: stop, wait for their ports to free, then start. */
  async restartMany(servers) {
    await this.stopMany(servers);
    const ports = servers.flatMap((s) => parsePorts(s.port));
    if (ports.length) await waitPortsFree(ports, 5000);
    else await new Promise((r) => setTimeout(r, 400));
    await this.startAll(servers);
  }

  async stopAll() {
    const running = this.runningIds().map((id) => {
      const e = this.procs.get(id);
      return (e && e.server) || { id };
    });
    await this.stopMany(running);
  }

  async restartAll(servers) {
    await this.stopAll();
    const allPorts = servers.flatMap((s) => parsePorts(s.port));
    if (allPorts.length) await waitPortsFree(allPorts, 5000);
    else await new Promise((r) => setTimeout(r, 400));
    await this.startAll(servers);
  }
}

// Reserved id/prefix for ad-hoc scratch terminals (not configured servers).
// The bare value is the default/global scratch; per-server ids append the
// server id: `__scratch__<serverId>`.
ServerManager.SCRATCH_ID = '__scratch__';
ServerManager.isScratchId = (id) => typeof id === 'string' && id.startsWith('__scratch__');

module.exports = ServerManager;
