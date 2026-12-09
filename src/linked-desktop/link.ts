/**
 * The linked desktop's link: one shared SSH connection from the listener on
 * the server to the device, through the port the device forwards to the
 * server, and the requests that run through it.
 *
 * See "Linked desktop" in src/desktop/README.md for the rule and
 * integrations/linked-desktop/README.md for the device's side.
 *
 * Lifetime and ownership:
 *
 * - `start()` checks where the `Host` entry leads (`ssh -G`: only to this
 *   machine's loopback, the device's forwarded port, and through no proxy),
 *   makes a private directory for the connection's socket and starts
 *   keeping the connection: it starts the shared connection (an
 *   `ssh -M` child process running the device's `hold` request), waits for
 *   its ready line, and when it ends starts it again after a short delay
 *   (1, 2, 4, then every 5 seconds). It never waits for the device: the
 *   listener starts whether the device is there or not.
 * - The state is `connected` from the ready line until that child exits,
 *   `not connected` otherwise. Every change is logged once.
 * - `run` is a `RunCommand` (src/system/command.ts): the desktop code calls
 *   it with a program and its arguments, as it would call the program
 *   locally. `runFor(window)` is the same for typing into one window: the
 *   device checks that window is in front right before each keystroke
 *   request (`run` refuses typing). Each call becomes one request (requests.ts), one short-lived
 *   `ssh` child through the shared connection, bounded by the caller's signal
 *   and by the request's own time limit. On cancellation the child is killed
 *   and waited for; no request outlives its call.
 * - `close()` ends the shared connection and removes the private directory.
 *   The caller closes the link after the pipeline is idle, so no request is
 *   running then.
 *
 * If the listener dies without `close()`, the shared connection's input ends
 * with it, the device's `hold` request ends and that ssh process exits by
 * itself: nothing is left running.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import type { Dirent } from 'node:fs';
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  rmdir,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { LinkedDeviceError, LinkUnavailableError, linkNotConnected } from './errors.ts';
import {
  linkRequestFor,
  screenRequestWords,
  type LinkRequest,
  type LinkRequestWord,
} from './requests.ts';
import {
  checkHostAlias,
  checkResolvedConfiguration,
  masterArguments,
  requestArguments,
  privateConfiguration,
  sshEnvironment,
  type LinkConfiguration,
  resolveArguments,
} from './ssh-arguments.ts';

/** What the device's `hold` request prints once the connection is usable. */
export const readyLine = 'companion-link ready';

/** The exit status with which `ssh` itself reports a failed connection. */
const sshFailureStatus = 255;

/** The longest error text kept from a process (its end is the useful part). */
const errorTailCharacters = 300;

/** The same answer limit as src/system/command.ts: a screenshot fits easily. */
const defaultMaximumAnswerBytes = 3 * 1024 * 1024;

/**
 * Unix socket paths hold at most 107 bytes (108 with the closing NUL), and
 * ssh creates the socket under a temporary name first: the path, a dot and
 * 16 random characters (17 bytes more). 90 leaves exactly that room.
 */
const maximumControlPathLength = 90;

export type LinkState = 'connected' | 'not connected';

export interface DesktopLinkOptions {
  /** The `Host` entry of ~/.ssh/config that leads to the device. */
  host: string;
  /** A private directory (XDG_RUNTIME_DIR) for the connection's socket. */
  runtimeDirectory: string;
  /** One line per state change, for the listener's log. */
  log: (detail: string) => void;
  /** The ssh program; tests may name another. */
  ssh?: string;
  /** Waits before each new attempt after a failed or ended connection. */
  retryDelaysMs?: readonly number[];
  /** How long a new connection may take to print its ready line. */
  readyTimeoutMs?: number;
}

/** The directory, inside the runtime directory, that holds every link's own. */
const linkParentName = 'companion-link';

/**
 * A link directory's name: "run-", the owning process's number, "-" and the
 * six characters of mkdtemp. The number is in the name, so a directory whose
 * start was cut off before its owner file was written can still be judged.
 */
const runDirectoryPattern = /^run-([1-9][0-9]{0,9})-[A-Za-z0-9]{6}$/;

/** What a link directory may hold: its configuration, owner and sockets. */
function isLinkArtifact(name: string): boolean {
  return (
    name === 'config' || name === 'owner' || name === 'owner.draft' || /^s[0-9]{1,6}$/.test(name)
  );
}

/**
 * Remove the link directories of listeners that are gone. Only in the
 * link's own parent directory, only directories named like ours whose
 * process (from the name) no longer exists, only when they hold nothing but
 * link artifacts, and, when an owner file is there, only when it is a small
 * regular file naming the same process (it is never opened otherwise).
 * Anything else is left alone.
 */
async function reclaimStaleDirectories(parent: string): Promise<void> {
  let entries: Dirent[] = [];
  try {
    entries = await readdir(parent, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    const named = runDirectoryPattern.exec(entry.name);
    if (!entry.isDirectory() || !named || processExists(Number(named[1]))) {
      continue;
    }
    const directory = join(parent, entry.name);
    try {
      const names = await readdir(directory);
      if (!names.every(isLinkArtifact)) {
        continue;
      }
      if (names.includes('owner')) {
        const owner = join(directory, 'owner');
        const info = await lstat(owner);
        if (!info.isFile() || info.size > 16) {
          continue;
        }
        if ((await readFile(owner, 'utf8')) !== `${named[1]}\n`) {
          continue;
        }
      }
      for (const name of names) {
        await rm(join(directory, name), { force: true });
      }
      await rmdir(directory);
    } catch {
      // Gone meanwhile, or not ours to judge: left alone.
    }
  }
}

/**
 * The link's own parent directory in the runtime directory, made private
 * when it does not exist yet. One that exists must be a real directory of
 * this user, closed to everyone else.
 */
async function linkParent(runtimeDirectory: string): Promise<string> {
  const parent = join(runtimeDirectory, linkParentName);
  try {
    await mkdir(parent, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
      throw error;
    }
  }
  const info = await lstat(parent);
  const ownUser = process.getuid ? info.uid === process.getuid() : true;
  if (!info.isDirectory() || !ownUser || (info.mode & 0o077) !== 0) {
    throw Error(
      `--linked-desktop: ${parent} must be a directory of this user, closed to others (chmod 700)`,
    );
  }
  return parent;
}

/** Whether a process with this number exists (of any user). */
function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Keep only the end of a process's error output, on one line. */
function tail(text: string): string {
  return text.trim().replace(/\s+/g, ' ').slice(-errorTailCharacters);
}

export class DesktopLink extends EventEmitter {
  readonly host: string;

  private currentState: LinkState = 'not connected';
  private controlDirectory: string | undefined;
  /** The current shared connection's socket: a new name for every attempt. */
  private controlPath = '';
  private attempts = 0;
  /** The checked settings of the Host entry (ssh-arguments.ts). */
  private configuration: LinkConfiguration | undefined;
  /** The private ssh configuration file every ssh of the link reads alone. */
  private configurationPath = '';
  private master: ChildProcess | undefined;
  private keeping: Promise<void> | undefined;
  private readonly closing = new AbortController();
  /** The last reason logged while not connected, so each outage logs once. */
  private loggedReason: string | undefined;

  private readonly retryDelaysMs: readonly number[];
  private readonly readyTimeoutMs: number;
  private readonly ssh: string;

  constructor(private readonly options: DesktopLinkOptions) {
    super();
    this.host = checkHostAlias(options.host);
    this.retryDelaysMs = options.retryDelaysMs ?? [1000, 2000, 4000, 5000];
    this.readyTimeoutMs = options.readyTimeoutMs ?? 15_000;
    this.ssh = options.ssh ?? 'ssh';
  }

  get state(): LinkState {
    return this.currentState;
  }

  /**
   * Whether the device's latest answer to a request of the listener's own
   * (the screenshot at the end of speech, the focus check before typing)
   * that looks at its screen was "the screen is switched off on this
   * computer". Only `run`/`runFor` update it, never the agents' calls
   * (`carry`), so an agent looking at the screen cannot change the reason
   * shown for speech. It is only what the device last said: the server
   * learns the switches only when it asks. TypingWithoutLink uses it to name
   * the reason a frame has no screenshot.
   */
  screenSwitchedOff = false;

  get connected(): boolean {
    return this.currentState === 'connected';
  }

  /** Check the Host entry, make the socket directory, start keeping the connection. */
  async start(): Promise<void> {
    await this.checkHostEntry();

    // Directories left by listeners that ended without closing (a crash)
    // are removed first.
    const parent = await linkParent(this.options.runtimeDirectory);
    await reclaimStaleDirectories(parent);

    // mkdtemp creates the directory with mode 0700. A new name per start
    // means a socket left by a crashed listener can never be in the way.
    // The owner file names this process, for the clean-up above; it is
    // written under another name and renamed, so it is never seen half
    // written.
    this.controlDirectory = await mkdtemp(join(parent, `run-${process.pid}-`));
    const ownerDraft = join(this.controlDirectory, 'owner.draft');
    await writeFile(ownerDraft, `${process.pid}\n`, { mode: 0o600 });
    await rename(ownerDraft, join(this.controlDirectory, 'owner'));
    // The longest socket name this link will use (see holdOneConnection).
    // The limit is in bytes, as the kernel counts it.
    const longest = Buffer.byteLength(join(this.controlDirectory, 's999999'));
    if (longest > maximumControlPathLength) {
      await rm(this.controlDirectory, { recursive: true, force: true });
      throw Error(
        `--linked-desktop needs a shorter XDG_RUNTIME_DIR: the link's socket path ` +
          `would be ${longest} bytes (at most ${maximumControlPathLength})`,
      );
    }

    // The private ssh configuration (ssh-arguments.ts), in the same
    // private directory.
    this.configurationPath = join(this.controlDirectory, 'config');
    await writeFile(this.configurationPath, privateConfiguration(this.host, this.configuration!), {
      mode: 0o600,
    });

    this.options.log(`Linked desktop ${this.host}: connecting`);
    this.keeping = this.keepConnected();
  }

  /**
   * The `RunCommand` for the screenshot and typing code. Same contract as
   * src/system/command.ts: resolves with the program's standard output,
   * rejects with the caller's abort reason when the caller's signal ends it.
   */
  readonly run = (
    file: string,
    args: string[],
    signal: AbortSignal,
    maxBuffer = defaultMaximumAnswerBytes,
  ): Promise<Buffer> => this.request(file, args, signal, maxBuffer);

  /** `run` for keyboard requests into `window` (see the module comment). */
  runFor(
    window: string,
  ): (file: string, args: string[], signal: AbortSignal, maxBuffer?: number) => Promise<Buffer> {
    return (file, args, signal, maxBuffer = defaultMaximumAnswerBytes) =>
      this.request(file, args, signal, maxBuffer, window);
  }

  /**
   * Ask ssh where the Host entry leads (`ssh -G` only reads configuration,
   * it does not connect) and refuse anything but the device's forwarded
   * port on this machine's loopback, reached without a proxy: a typo or an
   * ordinary entry for the laptop must not send the link somewhere else.
   */
  private async checkHostEntry(): Promise<void> {
    // `ssh -G` may run helpers of the configuration (`Match exec`). It runs
    // in a process group of its own, and on its time limit the whole group
    // is killed, so a stuck helper is not left behind.
    const child = spawn(this.ssh, resolveArguments(this.host), {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: sshEnvironment(),
      detached: true,
    });

    let output = '';
    let errors = '';
    let tooLong = false;
    child.stdout!.setEncoding('utf8');
    child.stdout!.on('data', (text: string) => {
      output += text;
      if (output.length > 1024 * 1024) {
        tooLong = true;
        killGroup();
      }
    });
    child.stderr!.setEncoding('utf8');
    child.stderr!.on('data', (text: string) => {
      errors = (errors + text).slice(-4 * errorTailCharacters);
    });

    let timedOut = false;
    const killGroup = () => {
      try {
        process.kill(-child.pid!, 'SIGKILL');
      } catch {
        // The group has already ended.
      }
    };

    // Settles when ssh has exited and its output has ended, or shortly
    // after it exited (a helper that went to the background may keep the
    // pipes open; ssh's own output is complete when it exits), or at the
    // deadline: never later than five seconds.
    const code = await new Promise<number | null>((resolve) => {
      let exited = false;
      let exitCode: number | null = null;
      let outputEnded = false;
      const timer = setTimeout(() => {
        timedOut = true;
        killGroup();
        resolve(null);
      }, 5000);
      const settle = (status: number | null) => {
        clearTimeout(timer);
        resolve(status);
      };

      child.stdout!.once('end', () => {
        outputEnded = true;
        if (exited) {
          settle(exitCode);
        }
      });
      child.once('exit', (status) => {
        exited = true;
        exitCode = status;
        if (outputEnded) {
          settle(status);
        } else {
          setTimeout(() => settle(status), 200);
        }
      });
      child.once('error', (error) => {
        errors = error.message;
        settle(null);
      });
    });
    child.stdout!.destroy();
    child.stderr!.destroy();
    // ssh has exited (or was killed): anything left in its group, such as
    // a helper of the configuration, is ended too.
    killGroup();

    if (timedOut) {
      throw Error(`--linked-desktop: ssh -G ${this.host} did not answer within 5 s`);
    }
    if (code !== 0 || tooLong) {
      throw Error(`--linked-desktop: ssh -G ${this.host} failed: ${tail(errors)}`);
    }
    this.configuration = checkResolvedConfiguration(this.host, output);
  }

  /** End the shared connection and remove the socket directory. */
  async close(): Promise<void> {
    this.closing.abort();
    await this.keeping;

    if (this.controlDirectory) {
      await rm(this.controlDirectory, { recursive: true, force: true });
    }
  }

  private setState(state: LinkState, detail: string): void {
    if (state === 'connected') {
      this.loggedReason = undefined;
      if (this.currentState !== 'connected') {
        this.currentState = state;
        this.options.log(`Linked desktop ${this.host}: connected`);
        this.emit('change', state);
      }
      return;
    }

    // Not connected: log the first reason of each outage, not every retry.
    const changed = this.currentState !== state;
    this.currentState = state;
    if (changed || this.loggedReason === undefined) {
      this.loggedReason = detail;
      this.options.log(`Linked desktop ${this.host}: ${linkNotConnected} (${detail})`);
    }
    if (changed) {
      this.emit('change', state);
    }
  }

  /** Start the shared connection again and again until `close()`. */
  private async keepConnected(): Promise<void> {
    let failures = 0;

    while (!this.closing.signal.aborted) {
      const wasReady = await this.holdOneConnection();
      if (this.closing.signal.aborted) {
        break;
      }

      // A connection that was ready starts the delays from the beginning.
      if (wasReady) {
        failures = 0;
      }
      const index = Math.min(failures, this.retryDelaysMs.length - 1);
      failures += 1;

      try {
        await delay(this.retryDelaysMs[index], undefined, { signal: this.closing.signal });
      } catch {
        break;
      }
    }

    this.currentState = 'not connected';
  }

  /**
   * Run one shared connection until it ends. Resolves with whether it ever
   * became ready. Never rejects.
   */
  private holdOneConnection(): Promise<boolean> {
    return new Promise((resolve) => {
      // A socket name of its own for every attempt: a socket left behind by
      // an earlier attempt is never in the way, and a request can never
      // reach an earlier, retired connection.
      this.attempts = (this.attempts % 999_999) + 1;
      this.controlPath = join(this.controlDirectory!, `s${this.attempts}`);

      const controlPath = this.controlPath;
      const child = spawn(
        this.ssh,
        masterArguments(this.host, controlPath, this.configurationPath),
        { stdio: ['pipe', 'pipe', 'pipe'], env: sshEnvironment() },
      );
      this.master = child;

      let ready = false;
      let output = '';
      let errors = '';
      let settled = false;

      // The input stays open for the life of the connection (see `hold`).
      // Writing nothing; errors after the process ended are expected.
      child.stdin!.on('error', () => {});

      const readyTimer = setTimeout(() => {
        if (!ready) {
          errors += ` no ready answer within ${this.readyTimeoutMs / 1000} s`;
          child.kill('SIGKILL');
        }
      }, this.readyTimeoutMs);

      child.stdout!.setEncoding('utf8');
      child.stdout!.on('data', (text: string) => {
        if (ready) {
          return;
        }
        output += text;
        if (output.split('\n').includes(readyLine)) {
          ready = true;
          clearTimeout(readyTimer);
          this.setState('connected', '');
        } else if (output.length > 1000) {
          // Not the entry script: an unexpected program answers.
          errors += ' unexpected answer from the device';
          child.kill('SIGKILL');
        }
      });

      child.stderr!.setEncoding('utf8');
      child.stderr!.on('data', (text: string) => {
        errors = (errors + text).slice(-4 * errorTailCharacters);
      });

      // Closing: end the input first (the device's `hold` then ends and
      // ssh exits cleanly), then terminate, then kill.
      const stop = () => {
        child.stdin!.end();
        const terminate = setTimeout(() => child.kill('SIGTERM'), 1000);
        const kill = setTimeout(() => child.kill('SIGKILL'), 3000);
        child.once('close', () => {
          clearTimeout(terminate);
          clearTimeout(kill);
        });
      };
      this.closing.signal.addEventListener('abort', stop, { once: true });

      const finish = (reason: string) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(readyTimer);
        this.closing.signal.removeEventListener('abort', stop);
        this.master = undefined;
        this.setState('not connected', reason);

        // A killed ssh cannot remove its socket: remove it here, so failed
        // attempts leave nothing behind.
        rm(controlPath, { force: true })
          .catch(() => {})
          .finally(() => resolve(ready));
      };

      child.once('error', (error) => finish(error.message));
      child.once('close', (code, signal) => {
        let reason = tail(errors);
        if (!reason) {
          reason = ready ? 'the connection ended' : `ssh exited with ${code ?? signal}`;
        }
        finish(reason);
      });
    });
  }

  /** One program call through the shared connection; see `run`. */
  private async request(
    file: string,
    args: string[],
    signal: AbortSignal,
    maxBuffer: number,
    window?: string,
  ): Promise<Buffer> {
    // Refused calls never reach the link (requests.ts).
    const request = linkRequestFor(file, args, window);
    try {
      const answer = await this.carry(request, signal, maxBuffer, file);
      this.noteScreenSwitch(request.word, undefined);
      return answer;
    } catch (error) {
      if (error instanceof LinkUnavailableError || error instanceof LinkedDeviceError) {
        this.noteScreenSwitch(request.word, error);
      }
      throw error;
    }
  }

  /**
   * One request that was already built and checked (requests.ts or
   * agent-requests.ts) through the shared connection: the agents' desktop
   * tools use it. Same contract as `run`. `label` names the request in
   * error messages.
   */
  async carry(
    request: LinkRequest,
    signal: AbortSignal,
    maxBuffer: number,
    label: string,
  ): Promise<Buffer> {
    signal.throwIfAborted();

    if (!this.connected) {
      throw new LinkUnavailableError();
    }

    const limit = AbortSignal.timeout(request.timeLimitMs);
    const deadline = AbortSignal.any([signal, limit]);

    const master = this.master;
    const child = spawn(
      this.ssh,
      requestArguments(this.host, this.controlPath, this.configurationPath, request.word),
      {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: sshEnvironment(),
      },
    );

    const answer: Buffer[] = [];
    let answerBytes = 0;
    let tooLong = false;
    let errors = '';

    // The device may close its input before reading all of it (a refusal);
    // the write error that follows is expected and must not throw.
    child.stdin!.on('error', () => {});
    child.stdin!.write(request.input);
    if (!request.keepInputOpen) {
      child.stdin!.end();
    }

    child.stdout!.on('data', (chunk: Buffer) => {
      answerBytes += chunk.length;
      if (answerBytes > maxBuffer) {
        tooLong = true;
        child.kill('SIGKILL');
        return;
      }
      answer.push(chunk);
    });
    child.stderr!.setEncoding('utf8');
    child.stderr!.on('data', (text: string) => {
      errors = (errors + text).slice(-4 * errorTailCharacters);
    });

    // A request that ends by itself settles on 'close': the process has
    // exited and all of its answer has been read. A request this code ends
    // (cancelled, over its bound, answer too long) is killed and settles on
    // 'exit' instead, dropping its pipes: an ssh client of a shared
    // connection hands its input and output to the shared connection, which
    // keeps them open until the device's side of the request ends, possibly
    // only when the link is found dead. Dropping our ends also ends the
    // request's input on the device, so typing stops there (entry script).
    let killed = false;
    let exited = false;
    let settle: (ended: { code: number | null; failure?: Error }) => void = () => {};
    const ended = new Promise<{ code: number | null; failure?: Error }>((resolve) => {
      settle = resolve;
    });
    let exitCode: number | null = null;

    const kill = () => {
      killed = true;
      child.kill('SIGKILL');
      // Already exited, but its pipes are still held: settle now.
      if (exited) {
        settle({ code: exitCode });
      }
    };

    child.once('error', (failure) => settle({ code: null, failure }));
    child.once('exit', (code) => {
      exited = true;
      exitCode = code;
      if (killed || tooLong) {
        settle({ code });
      }
    });
    child.once('close', (code) => settle({ code }));

    deadline.addEventListener('abort', kill, { once: true });
    if (deadline.aborted) {
      kill();
    }

    const outcome = await ended;
    deadline.removeEventListener('abort', kill);
    child.stdin!.destroy();
    child.stdout!.destroy();
    child.stderr!.destroy();

    // The caller's own cancellation wins, exactly as with a local program.
    if (signal.aborted) {
      throw signal.reason;
    }
    const failure = this.failureOf(outcome, limit, request.timeLimitMs, tooLong, errors, label);
    if (failure !== undefined) {
      // Which request failed: for `key-return` the keystroke may have been
      // made even though its answer was lost (TypingThroughLink says so).
      failure.request = request.word;

      // The shared connection could not carry the request (its socket gone,
      // or the link dropped): retire it, so the link reconnects instead of
      // staying "connected" with nothing usable behind it.
      if (outcome.code === sshFailureStatus && master !== undefined && master === this.master) {
        master.kill('SIGTERM');
      }
      throw failure;
    }

    return Buffer.concat(answer);
  }

  /**
   * Keep `screenSwitchedOff` up to date from a request that looks at the
   * screen: answered means on, refused with the switched-off status means
   * off. Anything else (the link dropped, another failure) says nothing.
   */
  private noteScreenSwitch(
    word: LinkRequestWord,
    failure: LinkUnavailableError | LinkedDeviceError | undefined,
  ): void {
    if (!screenRequestWords.has(word)) {
      return;
    }
    if (failure === undefined) {
      this.screenSwitchedOff = false;
    } else if (failure instanceof LinkedDeviceError && failure.switchedOff) {
      this.screenSwitchedOff = true;
    }
  }

  /** The error for a request that ended, or nothing when it succeeded. */
  private failureOf(
    outcome: { code: number | null; failure?: Error },
    limit: AbortSignal,
    timeLimitMs: number,
    tooLong: boolean,
    errors: string,
    file: string,
  ): LinkUnavailableError | LinkedDeviceError | undefined {
    if (limit.aborted) {
      return new LinkUnavailableError(`no answer within ${timeLimitMs / 1000} s`);
    }
    if (outcome.failure) {
      return new LinkUnavailableError(outcome.failure.message);
    }
    if (tooLong) {
      return new LinkedDeviceError(`${file}: the linked device's answer is too long`);
    }
    if (outcome.code === sshFailureStatus) {
      return new LinkUnavailableError(tail(errors) || 'ssh failed');
    }
    if (outcome.code !== 0) {
      const detail = tail(errors) || `exit status ${outcome.code}`;
      const failure = new LinkedDeviceError(`${file} on the linked device: ${detail}`);
      failure.status = outcome.code ?? undefined;
      return failure;
    }
    return undefined;
  }
}
