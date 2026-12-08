// A machine without a desktop for tests of `--headless` (see "Running without
// a desktop" in src/desktop/README.md): a temporary HOME and private
// XDG_RUNTIME_DIR, a PATH that holds only `node` and `flock` (no compositor,
// screenshot, typing, sound or PipeWire program can be found), the synthetic
// Claude Code fixture (test/fixtures/claude-stream.mjs) as the coding
// harness, the test recogniser as the speech recognition worker
// (test/fixtures/asr-scripted.cjs: it answers with the phrase the test
// chose, see `nextPhrase`), the real voice detector, and the real listener
// and gateway as child processes on loopback. No model is called unless a
// test passes its own synthetic one, and no personal state is read.

import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { chmod, copyFile, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { defaultAgentSettings } from '../src/agents/settings.ts';
import { waitFor } from './desktop-fixture.ts';
import { freePort } from './remote-fixture.ts';

type Context = { after(callback: () => Promise<unknown>): void };

export const root = fileURLToPath(new URL('..', import.meta.url));

/** Every refusal of the mode starts with this (src/desktop/runtime.ts). */
export const withoutDesktop = 'This Companion runs without a desktop';

/** Programs a desktop listener uses; none of them may be on the test's PATH. */
export const desktopPrograms = [
  'hyprctl',
  'grim',
  'wtype',
  'pw-record',
  'pw-play',
  'playerctl',
  'notify-send',
];

/** A child process with its output collected as text. */
export interface Child {
  process: ChildProcess;
  output: () => string;
  /** The exit code, once the process ended and its output was read to the end. */
  exited: Promise<number | null>;
}

/**
 * Every child started by `startChild` that has not ended yet. Cleanup stops
 * them all before a temporary directory they write into is removed
 * (`headlessMachine`), and the last-resort handler below ends them if this
 * test process exits first.
 */
const running = new Set<Child>();

/** How long a child may take to end after SIGINT before it is killed. */
const exitBoundMs = 15_000;

/**
 * Machines being cleaned up, by HOME: no new child may start for them, also
 * not from a test body that resumes after its timeout (see headlessMachine).
 */
const closedHomes = new Set<string>();

function killAll(): void {
  for (const child of running) {
    killGroup(child, 'SIGKILL');
  }
}

process.once('exit', killAll);

// Children have groups of their own, so Ctrl+C (or a SIGTERM) to the test
// run does not reach them: end them here, then end this process with the
// same signal, as without these handlers.
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    killAll();
    process.kill(process.pid, signal);
  });
}

/**
 * Signal a child's whole process group: the child and what it started in
 * that group (for the listener: its recognition worker). Each child is
 * started as the leader of its own group (`detached`), so this reaches
 * nothing else. A process that makes a group of its own (Claude Code does)
 * is not reached; the fixtures' agent and recogniser end on stdin EOF when
 * the listener goes.
 */
function killGroup(child: Child, signal: NodeJS.Signals): void {
  const pid = child.process.pid;
  if (pid === undefined) {
    return;
  }
  try {
    process.kill(-pid, signal);
  } catch {
    // The group has already ended.
  }
}

export function startChild(command: string, args: string[], env: NodeJS.ProcessEnv): Child {
  if (env.HOME !== undefined && closedHomes.has(env.HOME)) {
    throw Error('This test machine is being cleaned up; no new process may start');
  }
  // A group of its own (see killGroup); its output is still read here.
  const child = spawn(command, args, {
    cwd: root,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  });
  let output = '';
  child.stdout!.setEncoding('utf8');
  child.stderr!.setEncoding('utf8');
  child.stdout!.on('data', (text: string) => {
    output += text;
  });
  child.stderr!.on('data', (text: string) => {
    output += text;
  });
  // 'close' rather than 'exit': only then has all of its output arrived.
  const exited = new Promise<number | null>((resolve) => {
    child.once('close', (code) => resolve(code));
  });
  const started: Child = { process: child, output: () => output, exited };
  running.add(started);
  void exited.then(() => {
    running.delete(started);
  });
  return started;
}

/** Wait until a child prints `text`, failing early if it exits first. */
export async function printed(child: Child, text: string, milliseconds = 20000): Promise<void> {
  let exited = false;
  void child.exited.then(() => {
    exited = true;
  });
  await waitFor(() => child.output().includes(text) || exited, milliseconds);
  assert.ok(child.output().includes(text), `Expected "${text}" in:\n${child.output()}`);
}

/**
 * Stop a child with SIGINT (unless it already ended) and return its exit
 * code. A child that has not ended within `exitBoundMs` is killed with its
 * group and gives `null`, so a caller that expects 0 fails instead of
 * waiting forever. Once the child has ended, whatever it left running in its
 * group is killed too.
 */
export async function interrupt(child: Child): Promise<number | null> {
  if (child.process.exitCode === null && child.process.signalCode === null) {
    child.process.kill('SIGINT');
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  const bound = new Promise<'bound'>((resolve) => {
    timer = setTimeout(() => resolve('bound'), exitBoundMs);
  });
  const result = await Promise.race([child.exited, bound]);
  clearTimeout(timer);

  if (result === 'bound') {
    killGroup(child, 'SIGKILL');
    await child.exited;
    killGroup(child, 'SIGKILL');
    return null;
  }
  killGroup(child, 'SIGKILL');
  return result;
}

/** Stop every child still running (see `interrupt`), all at once. */
export async function stopChildren(): Promise<void> {
  await Promise.all([...running].map((child) => interrupt(child)));
}

/**
 * A temporary machine without a desktop: HOME, a private runtime directory,
 * a PATH with only node and flock, a synthetic Claude Code as the coding
 * harness, the test recogniser, and an intent model address: a synthetic
 * one the test serves (`llmBaseUrl`), or one that is never contacted.
 */
export async function headlessMachine(context: Context, options: { llmBaseUrl?: string } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'companion-headless-'));
  // One cleanup, in this order: no new child may start for this machine;
  // what the test registered with `beforeRemoval` (a browser) is closed;
  // every child is stopped (they write into this directory until they have
  // ended); then the directory is removed. Hooks run in the order they were
  // registered and a failing hook skips the later ones, so none of this may
  // depend on a hook registered after this one. Runs also after a failed
  // assertion or a test's timeout.
  const home = join(directory, 'home');
  const beforeRemoval: (() => Promise<unknown>)[] = [];
  context.after(async () => {
    closedHomes.add(home);
    let disposeError: unknown;
    try {
      // A failure here must not keep the children running: it is reported
      // once they are stopped and the directory is removed.
      for (const dispose of beforeRemoval) {
        try {
          await dispose();
        } catch (error) {
          disposeError ??= error;
        }
      }
      await stopChildren();
    } finally {
      // Both failures are reported when the removal fails too.
      try {
        await rm(directory, { recursive: true, force: true });
      } catch (error) {
        if (disposeError === undefined) {
          throw error;
        }
        throw new AggregateError([disposeError, error], 'Machine cleanup failed');
      }
    }
    if (disposeError !== undefined) {
      throw disposeError;
    }
  });

  const runtime = join(directory, 'runtime');
  const binaries = join(directory, 'bin');
  const agents = join(home, 'companion', 'agents');
  await mkdir(agents, { recursive: true });
  await mkdir(runtime, { mode: 0o700 });
  await mkdir(binaries);
  await symlink(process.execPath, join(binaries, 'node'));
  await symlink('/usr/bin/flock', join(binaries, 'flock'));

  const claude = join(directory, 'fixture-claude');
  await copyFile(join(root, 'test/fixtures/claude-stream.mjs'), claude);
  await chmod(claude, 0o700);
  await writeFile(
    join(agents, 'companion-agent.json'),
    JSON.stringify({
      ...defaultAgentSettings,
      codingDefaultHarness: 'claude-code',
      claudeCode: { executable: claude, model: 'claude-opus-5-5', effort: 'high' },
    }),
  );

  // The test recogniser: its "model directory" holds the next phrase.
  const speech = join(directory, 'speech');
  await mkdir(speech);
  const recogniser = join(directory, 'asr-worker');
  await copyFile(join(root, 'test/fixtures/asr-scripted.cjs'), recogniser);
  await chmod(recogniser, 0o700);

  const config = join(directory, 'config.json');
  await writeFile(
    config,
    JSON.stringify({
      llm: { baseUrl: options.llmBaseUrl ?? 'http://127.0.0.1:1/v1', model: 'synthetic' },
      asr: { workerBinary: recogniser, modelDir: speech },
    }),
  );

  // No desktop variables at all, and nothing inherited from this process.
  const env: NodeJS.ProcessEnv = {
    HOME: home,
    XDG_RUNTIME_DIR: runtime,
    PATH: binaries,
    LANG: 'C.UTF-8',
  };

  return {
    directory,
    home,
    binaries,
    env,
    config,
    controlSocket: join(runtime, 'companion', 'control.sock'),
    remoteState: join(home, 'companion', 'remote'),
    /**
     * Close `dispose` (for example a browser) in the machine's cleanup,
     * before its children are stopped and its directory is removed.
     */
    beforeRemoval(dispose: () => Promise<unknown>): void {
      beforeRemoval.push(dispose);
    },
    /** The phrase the test recogniser answers for the next sound it is given. */
    async nextPhrase(text: string): Promise<void> {
      await writeFile(join(speech, 'next.txt'), text);
    },
  };
}

export type HeadlessMachine = Awaited<ReturnType<typeof headlessMachine>>;

/** The listener's command line: tsx through node, as `npm start` runs it. */
export function listenerArguments(config: string, extra: string[]): string[] {
  return ['--import', 'tsx', 'src/cli.ts', '--config', config, ...extra];
}

/**
 * The real listener (`src/cli.ts --headless`) and the real gateway
 * (`src/remote/cli.ts serve`) on a free loopback port with its loopback
 * origins, as the running Companion on a server is started. Both are stopped
 * with SIGINT after the test. `pairingCode` asks `companion-remote pair` for
 * a code, as a user would.
 */
export async function startHeadlessCompanion(
  context: Context,
  machine: HeadlessMachine,
  options: {
    appDirectory?: string;
    intentModel?: boolean;
    allowMicrophone?: boolean;
    /** `--linked-desktop HOST` (test/linked-desktop-rig.ts). */
    linkedDesktop?: string;
  } = {},
) {
  const extra = options.intentModel ? ['--headless', '--intent-model'] : ['--headless'];
  if (options.linkedDesktop !== undefined) {
    extra.push('--linked-desktop', options.linkedDesktop);
  }
  const listener = startChild(
    process.execPath,
    listenerArguments(machine.config, extra),
    machine.env,
  );
  // Stopped by the machine's cleanup (headlessMachine), before its
  // directory is removed.
  await printed(listener, 'Without a desktop: paired browsers listen');

  const port = await freePort();
  let appDirectory = options.appDirectory;
  if (appDirectory === undefined) {
    appDirectory = join(machine.directory, 'no-app');
    await mkdir(appDirectory);
  }
  const gateway = startChild(
    process.execPath,
    [
      '--import',
      'tsx',
      'src/remote/cli.ts',
      'serve',
      '--port',
      String(port),
      '--control-socket',
      machine.controlSocket,
      '--state-directory',
      machine.remoteState,
      '--app-directory',
      appDirectory,
      ...(options.allowMicrophone ? ['--allow-microphone'] : []),
    ],
    machine.env,
  );
  await printed(gateway, '[remote] Serving on');

  async function pairingCode(): Promise<string> {
    const pairing = startChild(
      process.execPath,
      ['--import', 'tsx', 'src/remote/cli.ts', 'pair', '--state-directory', machine.remoteState],
      machine.env,
    );
    assert.equal(await pairing.exited, 0);
    const code = /Pairing code: (\w{5})-(\w{5})/.exec(pairing.output());
    assert.ok(code, pairing.output());
    return code[1] + code[2];
  }

  return { listener, gateway, port, origin: `http://127.0.0.1:${port}`, pairingCode };
}
