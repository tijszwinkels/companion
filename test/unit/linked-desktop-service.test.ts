// The device's service file (integrations/linked-desktop/companion-link.service)
// and the connection as designed, on loopback with real OpenSSH:
//
//   device: its ExecStart command line ── ssh -R ──▶ a second private sshd
//   ("the server"), configured as the guide's step 4: the device key's
//   authorized_keys line (restrict, port-forwarding, permitlisten) and the
//   `Match User` block for the tunnel account (here: this test's user, as
//   the test's sshd runs unprivileged)
//   listener: DesktopLink ── through the forwarded port ──▶ the device's sshd
//   and its entry script (test/linked-desktop-rig.ts)
//
// Stopping the service cuts the link; starting it again restores it; a
// forward the server's key line does not permit fails the service at once.

import assert from 'node:assert/strict';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { promisify } from 'node:util';

import { DesktopLink } from '../../src/linked-desktop/link.ts';
import { LinkedScreenSensor } from '../../src/sensors/screen/linked-sensor.ts';
import { ScreenUnavailableError } from '../../src/sensors/screen/sensor.ts';
import { root } from '../headless-fixture.ts';
import {
  sshdSettings,
  accepting,
  eventually,
  guideBlock,
  linkedRig,
  processesNaming,
  type LinkedRig,
} from '../linked-desktop-rig.ts';
import { freePort } from '../remote-fixture.ts';

const run = promisify(execFile);
const serviceFile = join(root, 'integrations/linked-desktop/companion-link@.service');

/** The instance (link name) the tests start: companion-link@test.service. */
const instance = 'test';

/** The service's ExecStart as an argument list (it uses no quoting). */
async function execStart(): Promise<string[]> {
  const unit = await readFile(serviceFile, 'utf8');
  const joined = unit.replace(/\\\n\s*/g, ' ');
  const line = joined.split('\n').find((text) => text.startsWith('ExecStart='));
  assert.ok(line, 'the unit has an ExecStart line');
  // systemd puts the instance name where the unit says %i.
  return line
    .slice('ExecStart='.length)
    .trim()
    .split(/\s+/)
    .map((argument) => argument.replaceAll('%i', instance));
}

/** "The server": a private sshd that accepts the device's key for the forward only. */
async function serverSshd(context: TestContext, rig: LinkedRig, forwardPort: number) {
  const directory = join(rig.keys, 'server');
  await mkdir(directory, { mode: 0o700 });
  const hostKey = join(directory, 'host');
  const deviceKey = join(directory, 'device');
  await run('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', hostKey]);
  await run('ssh-keygen', [
    '-q',
    '-t',
    'ed25519',
    '-N',
    '',
    '-C',
    'companion-device',
    '-f',
    deviceKey,
  ]);

  const devicePublic = (await readFile(deviceKey + '.pub', 'utf8')).trim();
  const authorizedKeys = join(directory, 'authorized_keys');
  await writeFile(
    authorizedKeys,
    `restrict,port-forwarding,permitlisten="127.0.0.1:${forwardPort}" ${devicePublic}\n`,
    { mode: 0o600 },
  );

  const port = await freePort();
  const user = (await run('id', ['-un'])).stdout.trim();
  const config = join(directory, 'sshd_config');
  await writeFile(
    config,
    [
      `Port ${port}`,
      'ListenAddress 127.0.0.1',
      `HostKey ${hostKey}`,
      `AuthorizedKeysFile ${authorizedKeys}`,
      `PidFile ${join(directory, 'sshd.pid')}`,
      'UsePAM no',
      'StrictModes no',
      'PasswordAuthentication no',
      'KbdInteractiveAuthentication no',
      'LogLevel ERROR',
      // The guide's Match block, for this test's user.
      ...(await guideBlock('Match User companion-tunnel')).map((line) =>
        line
          .replace(/^Match User companion-tunnel$/, `Match User ${user}`)
          .replace(/127\.0\.0\.1:22022/, `127.0.0.1:${forwardPort}`),
      ),
      '',
    ].join('\n'),
  );
  const sshd = spawn('/usr/sbin/sshd', ['-D', '-e', '-f', config], { stdio: 'ignore' });
  const ended = new Promise<void>((resolve) => sshd.once('close', () => resolve()));
  context.after(async () => {
    sshd.kill('SIGTERM');
    await ended;
  });
  await accepting(port);

  // The device's ~/.ssh/config: the guide's Host entry for the server.
  const hostPublic = (await readFile(hostKey + '.pub', 'utf8')).trim().split(' ');
  const knownHosts = join(directory, 'device_known_hosts');
  await writeFile(knownHosts, `companion-server-test ${hostPublic[0]} ${hostPublic[1]}\n`);
  const deviceConfig = join(directory, 'device_ssh_config');
  await writeFile(
    deviceConfig,
    [
      'Host companion-server-test',
      '  HostName 127.0.0.1',
      `  Port ${port}`,
      `  User ${user}`,
      `  IdentityFile ${deviceKey}`,
      '  IdentitiesOnly yes',
      '  HostKeyAlias companion-server-test',
      `  UserKnownHostsFile ${knownHosts}`,
      '  GlobalKnownHostsFile /dev/null',
      '',
    ].join('\n'),
  );
  return { deviceConfig, directory };
}

/**
 * The service's command, with the test's ports, run as systemd would run it
 * (Type=forking): the command returns once ssh went to the background,
 * which with -f and ExitOnForwardFailure is only once the forward exists on
 * the server. `started` is its exit status; `stop()` ends the backgrounded
 * ssh, as stopping the service does.
 */
async function startService(
  context: TestContext,
  deviceConfig: string,
  forwardPort: number,
  devicePort: number,
): Promise<{ started: number | null; stop: () => Promise<void> }> {
  const args = await execStart();
  assert.equal(args[0], '/usr/bin/ssh');
  assert.ok(args.includes('-f'));
  const forward = args.indexOf('-R');
  assert.equal(args[forward + 1], '127.0.0.1:22022:127.0.0.1:22');
  args[forward + 1] = `127.0.0.1:${forwardPort}:127.0.0.1:${devicePort}`;

  const child = spawn(args[0], ['-F', deviceConfig, ...args.slice(1)], { stdio: 'ignore' });
  const started = await new Promise<number | null>((resolve) =>
    child.once('close', (code) => resolve(code)),
  );

  // The backgrounded ssh is the process whose command line names this
  // test's device configuration.
  const stop = async () => {
    for (const pid of await processesNaming(deviceConfig)) {
      try {
        process.kill(pid, 'SIGTERM');
      } catch {
        // Already gone.
      }
    }
    await eventually(async () => (await processesNaming(deviceConfig)).length === 0);
  };
  context.after(stop);
  return { started, stop };
}

test('the service file is valid systemd', async (context) => {
  const unit = await readFile(serviceFile, 'utf8');
  assert.match(unit, /^PartOf=graphical-session\.target$/m);
  assert.match(unit, /^Requisite=graphical-session\.target$/m);
  assert.match(unit, /^Type=forking$/m);
  assert.match(unit, /^TimeoutStartSec=30$/m);
  assert.match(unit, /^Restart=always$/m);

  const args = await execStart();
  for (const option of [
    'BatchMode=yes',
    'StrictHostKeyChecking=yes',
    'ExitOnForwardFailure=yes',
    'ClearAllForwardings=no',
    'ConnectTimeout=10',
    'ControlMaster=no',
    'ControlPath=none',
    'ServerAliveInterval=5',
    'ServerAliveCountMax=3',
  ]) {
    assert.ok(args.includes(option), option);
  }
  assert.deepEqual(args.slice(-2), ['--', 'companion-server-test']);

  // A template is verified as one of its instances.
  const unitDirectory = await mkdtemp(join(tmpdir(), 'companion-unit-'));
  context.after(() => rm(unitDirectory, { recursive: true, force: true }));
  const instanceFile = join(unitDirectory, `companion-link@${instance}.service`);
  await copyFile(serviceFile, instanceFile);
  try {
    await run('systemd-analyze', ['--user', 'verify', instanceFile]);
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code !== 'ENOENT') {
      throw error;
    }
  }
});

test('the connection as designed: the service holds the forward; stopping it cuts the link', async (context) => {
  const rig = await linkedRig(context, { startCut: true });
  const forwardPort = await freePort();
  const { deviceConfig } = await serverSshd(context, rig, forwardPort);

  // The listener's Host entry leads to the forwarded port on "the server".
  const listenerConfig = join(rig.keys, 'listener_ssh_config');
  const rigConfig = await readFile(rig.sshConfig, 'utf8');
  await writeFile(listenerConfig, rigConfig.replace(/Port \d+/, `Port ${forwardPort}`));
  const ssh = join(rig.serverPrograms, 'ssh-forwarded');
  await writeFile(ssh, `#!/bin/sh\nexec /usr/bin/ssh -F '${listenerConfig}' "$@"\n`, {
    mode: 0o755,
  });

  const runtime = await mkdtemp(join(rig.directory, 'rt-'));
  const link = new DesktopLink({
    host: 'companion-device-test',
    runtimeDirectory: runtime,
    ssh,
    log: () => {},
    retryDelaysMs: [200, 400],
  });
  context.after(() => link.close());
  await link.start();
  const screen = new LinkedScreenSensor(link);

  // The service starts: the forward appears and the link connects.
  let service = await startService(context, deviceConfig, forwardPort, rig.sshdPort);
  assert.equal(service.started, 0);
  // Started means the forward already exists.
  await accepting(forwardPort);
  await eventually(async () => link.connected, 30_000, 'the link through the forward');
  const shot = await screen.capture(new AbortController().signal);
  assert.equal(shot.window.app, 'stand-in-editor');

  // Stopping the service cuts all access.
  await service.stop();
  await eventually(async () => !link.connected, 30_000, 'the link to drop');
  await assert.rejects(screen.capture(new AbortController().signal), ScreenUnavailableError);

  // Started again: the link returns by itself.
  service = await startService(context, deviceConfig, forwardPort, rig.sshdPort);
  assert.equal(service.started, 0);
  await eventually(async () => link.connected, 30_000, 'the link to return');
  assert.equal((await screen.capture(new AbortController().signal)).window.app, 'stand-in-editor');
  await service.stop();

  // A forward the server's key line does not permit: the service exits at
  // once instead of running without its forward.
  const otherPort = await freePort();
  const refused = await startService(context, deviceConfig, otherPort, rig.sshdPort);
  assert.notEqual(refused.started, 0);
  assert.deepEqual(await processesNaming(deviceConfig), [], 'nothing went to the background');
});

test("the device's key opens nothing on the server but the forward", async (context) => {
  const rig = await linkedRig(context, { startCut: true });
  const forwardPort = await freePort();
  const { deviceConfig, directory } = await serverSshd(context, rig, forwardPort);

  // Something on the server the device must not reach: a TCP port and a
  // Unix socket (like the listener's control socket).
  const { createConnection, createServer } = await import('node:net');
  const secret = createServer((socket) => socket.end('secret\n'));
  await new Promise<void>((resolve) => secret.listen(0, '127.0.0.1', () => resolve()));
  const secretSocket = createServer((socket) => socket.end('secret\n'));
  const socketPath = join(directory, 'control.sock');
  await new Promise<void>((resolve) => secretSocket.listen(socketPath, () => resolve()));
  context.after(async () => {
    secret.close();
    secretSocket.close();
  });
  const secretPort = (secret.address() as { port: number }).port;

  // An ssh with the device's key and its own forwards, ended after the test.
  const deviceSsh = (args: string[]) => {
    const child = spawn(
      '/usr/bin/ssh',
      [
        '-F',
        deviceConfig,
        '-N',
        '-o',
        'BatchMode=yes',
        '-o',
        'ExitOnForwardFailure=yes',
        ...args,
        'companion-server-test',
      ],
      { stdio: 'ignore' },
    );
    const ended = new Promise<number | null>((resolve) =>
      child.once('close', (status) => resolve(status)),
    );
    context.after(async () => {
      child.kill('SIGTERM');
      await ended;
    });
    return ended;
  };

  /** What comes back through a local forward: nothing, when it is refused. */
  const throughForward = (connect: () => import('node:net').Socket) =>
    new Promise<string>((resolve) => {
      let text = '';
      const socket = connect();
      socket.setEncoding('utf8');
      socket.on('data', (chunk) => {
        text += chunk;
      });
      socket.on('close', () => resolve(text));
      socket.on('error', () => resolve(text));
    });

  // Local forwards into the server's TCP service and its Unix socket. ssh
  // binds its own side first and learns of a refusal only when a
  // connection uses the forward: connect through each, nothing comes back.
  const localPort = await freePort();
  const localSocket = join(rig.keys, 'local.sock');
  void deviceSsh(['-L', `127.0.0.1:${localPort}:127.0.0.1:${secretPort}`]);
  void deviceSsh(['-L', `${localSocket}:${socketPath}`]);
  await accepting(localPort);
  await eventually(async () => {
    try {
      const { stat } = await import('node:fs/promises');
      return (await stat(localSocket)).isSocket();
    } catch {
      return false;
    }
  });
  assert.equal(await throughForward(() => createConnection(localPort, '127.0.0.1')), '');
  assert.equal(await throughForward(() => createConnection(localSocket)), '');

  // A reverse forward on another port, or on all addresses: refused, and
  // ssh exits at once (ExitOnForwardFailure).
  assert.notEqual(await deviceSsh(['-R', `127.0.0.1:${await freePort()}:127.0.0.1:22`]), 0);
  assert.notEqual(await deviceSsh(['-R', `0.0.0.0:${forwardPort}:127.0.0.1:22`]), 0);
});

test("the guide's tunnel-account block wins over a permissive server", async (context) => {
  const { mkdtemp: makeTemporary, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const directory = await makeTemporary(join(tmpdir(), 'companion-linked-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  await run('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', join(directory, 'host')]);
  const user = (await run('id', ['-un'])).stdout.trim();

  const config = join(directory, 'sshd_config');
  await writeFile(
    config,
    [
      `HostKey ${join(directory, 'host')}`,
      'PermitTunnel yes',
      'GatewayPorts yes',
      'AllowTcpForwarding yes',
      'AllowStreamLocalForwarding yes',
      'X11Forwarding yes',
      ...(await guideBlock('Match User companion-tunnel')).map((line) =>
        line.replace(/^Match User companion-tunnel$/, `Match User ${user}`),
      ),
      '',
    ].join('\n'),
  );
  const { stdout } = await run('/usr/sbin/sshd', [
    '-T',
    '-f',
    config,
    '-C',
    `addr=192.0.2.9,user=${user},host=device,laddr=127.0.0.1,lport=22`,
  ]);
  const settings = sshdSettings(stdout);
  assert.equal(settings.get('permittunnel'), 'no');
  assert.equal(settings.get('gatewayports'), 'no');
  assert.equal(settings.get('allowtcpforwarding'), 'remote');
  assert.equal(settings.get('allowstreamlocalforwarding'), 'no');
  assert.equal(settings.get('permitopen'), 'none');
  assert.equal(settings.get('permitlisten'), '127.0.0.1:22022');
  assert.equal(settings.get('forcecommand'), '/usr/bin/false');
  assert.equal(settings.get('x11forwarding'), 'no');
});
