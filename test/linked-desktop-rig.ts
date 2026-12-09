// The test rig of the linked desktop (`--headless --linked-desktop HOST`, see
// "Linked desktop" in src/desktop/README.md): a stand-in device reached over
// a real SSH connection.
//
// - The device: a directory with stand-in programs under their real names
//   (hyprctl, grim, wtype, systemctl; test/fixtures/linked-device/stand-in.mjs)
//   that log every call and answer like the real ones, a private runtime
//   directory, and a copy of the real entry script
//   (integrations/linked-desktop/companion-link-entry, byte for byte).
// - The device's SSH server: this machine's OpenSSH sshd, started by the test
//   as this user on a free loopback port with its own host key and its own
//   authorized_keys, which holds one line: the test's client key, restricted
//   to loopback and forced to the entry script. Nothing in ~/.ssh is read
//   or written, and no system service is involved.
// - The reverse forward: a TCP relay on another free loopback port that
//   passes bytes to the sshd. It stands in for the port the device's service
//   forwards to the server, and a test can cut it (every connection closed,
//   nothing listening: the device's service stopped or its network went
//   away), freeze it (bytes held back: a silent link) and restore it.
// - The server's side: an ssh configuration file with one Host entry
//   (`companion-device-test`) leading to the relay, with the client key and
//   a known_hosts file that holds the sshd's host key, and an `ssh` wrapper
//   that uses that file (`ssh -F`), because ssh reads ~/.ssh/config from the
//   user's real home, not from $HOME.
//
// Everything lives in one temporary directory, removed after the test, and
// every process whose command line names it is ended.

import assert from 'node:assert/strict';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { createConnection, createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { waitFor } from './desktop-fixture.ts';
import { root } from './headless-fixture.ts';
import { freePort } from './remote-fixture.ts';

type Context = { after(callback: () => Promise<unknown>): void };
type Json = Record<string, any>;

const run = promisify(execFile);

/** The Host entry the server's ssh configuration gives the device. */
export const linkedHost = 'companion-device-test';

/** The entry script as the repository ships it. */
export const entryScript = join(root, 'integrations/linked-desktop/companion-link-entry');

/** The switch command as the repository ships it. */
export const switchCommand = join(root, 'integrations/linked-desktop/companion-link');

/** The stand-in device's Hyprland instance (its session variables). */
export const standInInstance = 'stand-in-signature';

/**
 * The link name of the rig's server key on the stand-in device: its key
 * line ends with the comment "companion-link:test".
 */
export const linkName = 'test';

/** The stand-in programs; the entry script finds them first on its PATH. */
const standInPrograms = ['hyprctl', 'grim', 'wtype', 'systemctl'];

/** One logged call of a stand-in program. */
export interface StandInCall {
  program: string;
  args: string[];
  inputIsNull: boolean;
  environment: Record<string, string | undefined>;
  pid: number;
  at: number;
}

/**
 * The stand-in device: its directory, programs and log, without any SSH.
 * Used directly by the entry script's own tests and by `linkedRig`.
 */
export async function standInDevice(
  context: Context,
  options: {
    /**
     * A plain shell `systemctl` that prints the default session variables,
     * instead of the configurable Node stand-in: for timing, where starting
     * Node for every request would hide the link's own cost.
     */
    shellSessionLookup?: boolean;
    /**
     * Switch on both switches of the link (screen, and input until logout)
     * through the real `companion-link` command, as the person at the
     * device would. Default true: the tests written before the switches
     * existed run with everything allowed. False: nothing is switched on.
     */
    switchesOn?: boolean;
    /** Install the stand-in pointer helper beside the entry script (default true). */
    pointerHelper?: boolean;
  } = {},
) {
  const directory = await mkdtemp(join(tmpdir(), 'companion-linked-'));
  context.after(async () => {
    await endProcessesNaming(directory);
    await rm(directory, { recursive: true, force: true });
  });

  const device = join(directory, 'device');
  const programs = join(device, 'bin');
  const runtime = join(device, 'runtime');
  await mkdir(programs, { recursive: true });
  await mkdir(runtime, { mode: 0o700 });

  // The Hyprland instance the stand-in session variables name, with the
  // lock file that pairs it with its display (process number, display).
  const instance = join(runtime, 'hypr', 'stand-in-signature');
  await mkdir(instance, { recursive: true });
  await writeFile(join(instance, 'hyprland.lock'), '4242\nwayland-1\n');

  const standIn = join(root, 'test/fixtures/linked-device/stand-in.mjs');
  for (const program of standInPrograms) {
    const wrapper = join(programs, program);
    let script =
      '#!/bin/sh\n' + `exec '${process.execPath}' '${standIn}' '${device}' ${program} "$@"\n`;
    if (program === 'systemctl' && options.shellSessionLookup) {
      script =
        '#!/bin/sh\n' +
        "printf '%s\\n' WAYLAND_DISPLAY=wayland-1 HYPRLAND_INSTANCE_SIGNATURE=stand-in-signature\n";
    }
    await writeFile(wrapper, script, { mode: 0o755 });
  }

  // A copy, so that the processes of this test can be told apart by path.
  const entry = join(directory, 'companion-link-entry');
  await copyFile(entryScript, entry);
  await chmod(entry, 0o755);
  assert.deepEqual(await readFile(entry), await readFile(entryScript));

  // The pointer helper beside it, as the guide installs it.
  if (options.pointerHelper !== false) {
    await writeFile(
      join(directory, 'companion-link-pointer'),
      '#!/bin/sh\n' +
        `exec '${process.execPath}' '${standIn}' '${device}' companion-link-pointer "$@"\n`,
      { mode: 0o755 },
    );
  }

  /** The device's PATH: the stand-ins first, then the system's tools. */
  const path = `${programs}:/usr/bin:/bin`;

  // The server's key and the device's key file. The key line ends with the
  // link's name; linkedRig rewrites the line with the guide's options.
  const keys = join(directory, 'keys');
  await mkdir(keys, { mode: 0o700 });
  const clientKey = join(keys, 'client');
  await run('ssh-keygen', [
    '-q',
    '-t',
    'ed25519',
    '-N',
    '',
    '-C',
    `companion-link:${linkName}`,
    '-f',
    clientKey,
  ]);
  const clientPublic = (await readFile(clientKey + '.pub', 'utf8')).trim();
  const authorizedKeys = join(keys, 'authorized_keys');
  await writeFile(authorizedKeys, `restrict ${clientPublic}\n`, { mode: 0o600 });

  // What sshd writes for the entry script with ExposeAuthInfo: the key used.
  const userAuth = join(keys, 'user-auth');
  const [keyType, keyBlob] = clientPublic.split(' ');
  await writeFile(userAuth, `publickey ${keyType} ${keyBlob}\n`, { mode: 0o600 });

  /** The environment both device programs read their key file from. */
  const linkEnvironment = { COMPANION_LINK_KEYS: authorizedKeys, XDG_RUNTIME_DIR: runtime };

  /**
   * Run the real `companion-link` command on the stand-in device, as in its
   * desktop session (the stand-in Hyprland instance). Resolves with its
   * status and output.
   */
  function switches(...args: string[]) {
    return switchesIn(standInInstance, ...args);
  }

  /** `switches` as in the desktop session of another Hyprland instance. */
  function switchesIn(instance: string, ...args: string[]) {
    const child = spawn(switchCommand, args, {
      env: {
        PATH: '/usr/bin:/bin',
        HOME: directory,
        HYPRLAND_INSTANCE_SIGNATURE: instance,
        ...linkEnvironment,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    return collect(child, '', {}).finished;
  }

  if (options.switchesOn !== false) {
    for (const args of [
      ['allow', 'screen'],
      ['allow', 'input', 'session'],
    ]) {
      const result = await switches(...args);
      assert.equal(result.status, 0, result.stderr);
    }
  }

  async function calls(): Promise<StandInCall[]> {
    let text = '';
    try {
      text = await readFile(join(device, 'calls.jsonl'), 'utf8');
    } catch {
      return [];
    }
    const lines = text.split('\n').filter((line) => line !== '');
    const entries = lines.map((line) => JSON.parse(line) as Json);
    return entries.filter((entry) => entry.finished === undefined) as StandInCall[];
  }

  async function typed(): Promise<string> {
    try {
      return await readFile(join(device, 'typed.txt'), 'utf8');
    } catch {
      return '';
    }
  }

  async function control(settings: Json): Promise<void> {
    await writeFile(join(device, 'control.json'), JSON.stringify(settings));
  }

  /** Whether any stand-in program started so far is still running. */
  async function programsRunning(): Promise<number[]> {
    const pids = (await calls()).map((call) => call.pid);
    return pids.filter((pid) => isAlive(pid));
  }

  /**
   * Run the entry script directly (no SSH), as sshd would: the request in
   * SSH_ORIGINAL_COMMAND, `input` on standard input. `environment` adds or
   * replaces variables. The input ends after `input` unless `keepOpen`
   * (as the listener does for typing: it then ends with the process, or
   * when the test calls `child.stdin.end()`). Resolves with its status and
   * output.
   */
  function runEntry(
    request: string | undefined,
    input: Buffer | string = '',
    environment: NodeJS.ProcessEnv = {},
    options: { keepOpen?: boolean } = {},
  ) {
    const env: NodeJS.ProcessEnv = {
      PATH: path,
      HOME: directory,
      SSH_USER_AUTH: userAuth,
      ...linkEnvironment,
      ...environment,
    };
    if (request !== undefined) {
      env.SSH_ORIGINAL_COMMAND = request;
    }
    const child = spawn(entry, [], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    return collect(child, input, options);
  }

  return {
    directory,
    device,
    programs,
    runtime,
    entry,
    path,
    keys,
    clientKey,
    clientPublic,
    authorizedKeys,
    userAuth,
    switches,
    switchesIn,
    calls,
    typed,
    control,
    programsRunning,
    runEntry,
  };
}

export type StandInDevice = Awaited<ReturnType<typeof standInDevice>>;

/** A started entry script or ssh: its result once it ended. */
export interface Finished {
  status: number | null;
  signal: NodeJS.Signals | null;
  stdout: Buffer;
  stderr: string;
}

/**
 * Write `input` to a child and collect its output. With `keepOpen`, the
 * input stays open until `child.stdin.end()` is called by the test.
 */
export function collect(
  child: ChildProcess,
  input: Buffer | string,
  options: { keepOpen?: boolean } = {},
): { child: ChildProcess; finished: Promise<Finished> } {
  const stdout: Buffer[] = [];
  let stderr = '';
  child.stdout!.on('data', (chunk: Buffer) => stdout.push(chunk));
  child.stderr!.setEncoding('utf8');
  child.stderr!.on('data', (text: string) => {
    stderr += text;
  });
  child.stdin!.on('error', () => {});
  child.stdin!.write(input);
  if (!options.keepOpen) {
    child.stdin!.end();
  }

  const finished = new Promise<Finished>((resolve) => {
    child.once('close', (status, signal) => {
      resolve({ status, signal, stdout: Buffer.concat(stdout), stderr });
    });
  });
  return { child, finished };
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Process numbers of every process whose command line contains `text`. */
export async function processesNaming(text: string): Promise<number[]> {
  const found: number[] = [];
  for (const name of await readdir('/proc')) {
    if (!/^\d+$/.test(name) || Number(name) === process.pid) {
      continue;
    }
    try {
      const commandLine = await readFile(join('/proc', name, 'cmdline'), 'utf8');
      if (commandLine.includes(text)) {
        found.push(Number(name));
      }
    } catch {
      // The process ended meanwhile.
    }
  }
  return found;
}

/** End (by process number) every process whose command line names `text`. */
async function endProcessesNaming(text: string): Promise<void> {
  for (const pid of await processesNaming(text)) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // Already gone.
    }
  }
}

/**
 * The reverse forward's stand-in: passes bytes between the server's ssh and
 * the device's sshd. `cut` closes every connection and stops listening;
 * `restore` listens again on the same port; `freeze` holds bytes back in
 * both directions until `thaw`.
 */
export class Relay {
  private server: Server | undefined;
  private readonly sockets = new Set<Socket>();
  private frozen = false;
  private readonly held: (() => void)[] = [];

  constructor(
    readonly port: number,
    private readonly target: number,
  ) {}

  get open(): boolean {
    return this.server !== undefined;
  }

  async restore(): Promise<void> {
    assert.ok(!this.server, 'the relay is already open');
    const server = createServer((client) => this.connect(client));
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.port, '127.0.0.1', () => resolve());
    });
    this.server = server;
  }

  async cut(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    for (const socket of this.sockets) {
      socket.destroy();
    }
    this.sockets.clear();
    this.held.length = 0;
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  freeze(): void {
    this.frozen = true;
  }

  thaw(): void {
    this.frozen = false;
    for (const send of this.held.splice(0)) {
      send();
    }
  }

  private connect(client: Socket): void {
    const upstream = createConnection(this.target, '127.0.0.1');
    this.sockets.add(client);
    this.sockets.add(upstream);

    const forward = (from: Socket, to: Socket) => {
      from.on('data', (chunk: Buffer) => {
        const send = () => {
          if (!to.destroyed) {
            to.write(chunk);
          }
        };
        if (this.frozen) {
          this.held.push(send);
        } else {
          send();
        }
      });
    };
    forward(client, upstream);
    forward(upstream, client);

    const close = () => {
      client.destroy();
      upstream.destroy();
      this.sockets.delete(client);
      this.sockets.delete(upstream);
    };
    client.on('close', close);
    upstream.on('close', close);
    client.on('error', close);
    upstream.on('error', close);
  }
}

/** Wait until something accepts TCP connections on a loopback port. */
export async function accepting(port: number): Promise<void> {
  const until = Date.now() + 10_000;
  for (;;) {
    const ok = await new Promise<boolean>((resolve) => {
      const socket = createConnection(port, '127.0.0.1');
      socket.once('connect', () => {
        socket.destroy();
        resolve(true);
      });
      socket.once('error', () => resolve(false));
    });
    if (ok) {
      return;
    }
    assert.ok(Date.now() < until, `nothing listens on port ${port}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/**
 * The settings `sshd -T` printed, by name. Older OpenSSH versions print the
 * names in lower case ("allowusers you"), newer ones (10.x) with capitals
 * ("AllowUsers you"): the names are lower-cased here, the values kept.
 */
export function sshdSettings(output: string): Map<string, string> {
  const settings = new Map<string, string>();
  for (const line of output.split('\n')) {
    const space = line.indexOf(' ');
    if (space > 0) {
      settings.set(line.slice(0, space).toLowerCase(), line.slice(space + 1));
    }
  }
  return settings;
}

/** The integration guide (integrations/linked-desktop/README.md). */
export const guidePath = join(root, 'integrations/linked-desktop/README.md');

/**
 * A `text` code block of the guide, by its first line, as lines. The tests
 * use the guide's own text, so what is documented is what is tested.
 */
export async function guideBlock(firstLine: string): Promise<string[]> {
  const guide = await readFile(guidePath, 'utf8');
  const start = guide.indexOf('```text\n' + firstLine + '\n');
  assert.ok(start >= 0, `the guide has a block starting with ${firstLine}`);
  const body = guide.slice(start + '```text\n'.length);
  return body.slice(0, body.indexOf('\n```')).split('\n');
}

/**
 * The guide's `Match Address 127.0.0.1,::1` block for the device's sshd,
 * with `you` replaced by `user`, the key file by `authorizedKeys` and the
 * entry script's forced command by `forcedCommand`.
 */
export async function deviceMatchBlock(
  user: string,
  authorizedKeys: string,
  forcedCommand: string,
): Promise<string[]> {
  const block = await guideBlock('Match Address 127.0.0.1,::1');
  return block.map((line) =>
    line
      .replace(/^(\s*AllowUsers) you$/, `$1 ${user}`)
      .replace(/^(\s*AuthorizedKeysFile) .*$/, `$1 ${authorizedKeys}`)
      .replace(/^(\s*ForceCommand) .*$/, `$1 ${forcedCommand}`),
  );
}

/**
 * The whole rig: the stand-in device behind a real sshd, the relay in front
 * of it, and the server's ssh configuration. The relay is open unless
 * `startCut` is given (a link that was never connected).
 */
export async function linkedRig(
  context: Context,
  options: {
    startCut?: boolean;
    shellSessionLookup?: boolean;
    switchesOn?: boolean;
    pointerHelper?: boolean;
  } = {},
) {
  const device = await standInDevice(context, {
    shellSessionLookup: options.shellSessionLookup,
    switchesOn: options.switchesOn,
    pointerHelper: options.pointerHelper,
  });
  const { keys, clientKey, clientPublic, authorizedKeys } = device;

  // A host key for the device's sshd (the server's client key is the
  // stand-in device's own, see standInDevice).
  const hostKey = join(keys, 'host');
  await run('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'device-host', '-f', hostKey]);
  const hostPublic = (await readFile(hostKey + '.pub', 'utf8')).trim().split(' ');

  // The device's authorized_keys line, as the guide writes it, ending with
  // the link's name; PATH, the runtime directory and the key file point at
  // the stand-in device.
  const forced =
    `PATH=${device.path} XDG_RUNTIME_DIR=${device.runtime} ` +
    `COMPANION_LINK_KEYS=${authorizedKeys} exec ${device.entry}`;
  await writeFile(
    authorizedKeys,
    `restrict,from="127.0.0.1,::1",command="${forced}" ${clientPublic}\n`,
    { mode: 0o600 },
  );

  const user = (await run('id', ['-un'])).stdout.trim();
  const sshdPort = await freePort();
  const sshdConfig = join(keys, 'sshd_config');
  await writeFile(
    sshdConfig,
    [
      `Port ${sshdPort}`,
      'ListenAddress 127.0.0.1',
      `HostKey ${hostKey}`,
      `AuthorizedKeysFile ${authorizedKeys}`,
      `PidFile ${join(keys, 'sshd.pid')}`,
      'UsePAM no',
      // The temporary directory's parents are not the user's home.
      'StrictModes no',
      'PasswordAuthentication no',
      'KbdInteractiveAuthentication no',
      'AuthenticationMethods publickey',
      'LogLevel ERROR',
      // The guide's block for connections arriving on the device's loopback,
      // as the guide prints it, with this test's user and key file.
      ...(await deviceMatchBlock(user, authorizedKeys, forced)),
      '',
    ].join('\n'),
  );
  const sshd = spawn('/usr/sbin/sshd', ['-D', '-e', '-f', sshdConfig], {
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let sshdLog = '';
  sshd.stderr!.setEncoding('utf8');
  sshd.stderr!.on('data', (text: string) => {
    sshdLog += text;
  });
  const sshdEnded = new Promise<void>((resolve) => sshd.once('close', () => resolve()));
  context.after(async () => {
    sshd.kill('SIGTERM');
    await sshdEnded;
  });
  await accepting(sshdPort);

  const relay = new Relay(await freePort(), sshdPort);
  context.after(() => relay.cut());
  if (!options.startCut) {
    await relay.restore();
  }

  // The server's side: one Host entry, the device's host key, a wrapper.
  const knownHosts = join(keys, 'known_hosts');
  await writeFile(knownHosts, `${linkedHost} ${hostPublic[0]} ${hostPublic[1]}\n`);
  const sshConfig = join(keys, 'ssh_config');
  await writeFile(
    sshConfig,
    [
      `Host ${linkedHost}`,
      '  HostName 127.0.0.1',
      `  Port ${relay.port}`,
      `  User ${user}`,
      `  IdentityFile ${clientKey}`,
      '  IdentitiesOnly yes',
      `  HostKeyAlias ${linkedHost}`,
      `  UserKnownHostsFile ${knownHosts}`,
      '  GlobalKnownHostsFile /dev/null',
      '',
    ].join('\n'),
  );
  const serverPrograms = join(device.directory, 'server-bin');
  await mkdir(serverPrograms);
  const ssh = join(serverPrograms, 'ssh');
  await writeFile(ssh, `#!/bin/sh\nexec /usr/bin/ssh -F '${sshConfig}' "$@"\n`, { mode: 0o755 });

  /** One request through ssh as the listener would send it, without the link. */
  function sshRequest(request: string, input: Buffer | string = '', keepOpen = false) {
    const child = spawn(
      ssh,
      ['-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '--', linkedHost, request],
      { stdio: ['pipe', 'pipe', 'pipe'] },
    );
    return collect(child, input, { keepOpen });
  }

  return {
    ...device,
    device,
    relay,
    ssh,
    sshConfig,
    serverPrograms,
    knownHosts,
    sshdPort,
    sshRequest,
    sshdLog: () => sshdLog,
  };
}

export type LinkedRig = Awaited<ReturnType<typeof linkedRig>>;

/** Wait until `check` holds; asynchronous checks are awaited each time. */
export async function eventually(
  check: () => Promise<boolean>,
  milliseconds = 20_000,
  what = 'the expected state',
): Promise<void> {
  let ok = false;
  const until = Date.now() + milliseconds;
  while (!ok) {
    ok = await check();
    if (!ok) {
      assert.ok(Date.now() < until, `Timed out waiting for ${what}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
}

export { waitFor };
