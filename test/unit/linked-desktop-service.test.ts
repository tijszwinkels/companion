// The device's service file (integrations/linked-desktop/companion-link.service)
// and the connection as designed, on loopback with real OpenSSH:
//
//   device: its ExecStart command line ── ssh -R ──▶ a second private sshd
//   ("the server"), whose authorized_keys holds the guide's line for the
//   device's key (restrict, port-forwarding, permitlisten, command=false)
//   listener: DesktopLink ── through the forwarded port ──▶ the device's sshd
//   and its entry script (test/linked-desktop-rig.ts)
//
// Stopping the service cuts the link; starting it again restores it; a
// forward the server's key line does not permit fails the service at once.

import assert from 'node:assert/strict';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { promisify } from 'node:util';

import { DesktopLink } from '../../src/linked-desktop/link.ts';
import { LinkedScreenSensor } from '../../src/sensors/screen/linked-sensor.ts';
import { ScreenUnavailableError } from '../../src/sensors/screen/sensor.ts';
import { root } from '../headless-fixture.ts';
import { accepting, eventually, linkedRig, type LinkedRig } from '../linked-desktop-rig.ts';
import { freePort } from '../remote-fixture.ts';

const run = promisify(execFile);
const serviceFile = join(root, 'integrations/linked-desktop/companion-link.service');

/** The service's ExecStart as an argument list (it uses no quoting). */
async function execStart(): Promise<string[]> {
  const unit = await readFile(serviceFile, 'utf8');
  const joined = unit.replace(/\\\n\s*/g, ' ');
  const line = joined.split('\n').find((text) => text.startsWith('ExecStart='));
  assert.ok(line, 'the unit has an ExecStart line');
  return line.slice('ExecStart='.length).trim().split(/\s+/);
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
    `restrict,port-forwarding,permitlisten="127.0.0.1:${forwardPort}",command="/usr/bin/false" ${devicePublic}\n`,
    { mode: 0o600 },
  );

  const port = await freePort();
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
  await writeFile(knownHosts, `companion-server ${hostPublic[0]} ${hostPublic[1]}\n`);
  const deviceConfig = join(directory, 'device_ssh_config');
  const user = (await run('id', ['-un'])).stdout.trim();
  await writeFile(
    deviceConfig,
    [
      'Host companion-server',
      '  HostName 127.0.0.1',
      `  Port ${port}`,
      `  User ${user}`,
      `  IdentityFile ${deviceKey}`,
      '  IdentitiesOnly yes',
      '  HostKeyAlias companion-server',
      `  UserKnownHostsFile ${knownHosts}`,
      '  GlobalKnownHostsFile /dev/null',
      '',
    ].join('\n'),
  );
  return { deviceConfig };
}

/** The service's command, with the test's ports, run as the device would. */
async function startService(
  context: TestContext,
  deviceConfig: string,
  forwardPort: number,
  devicePort: number,
): Promise<{ child: ChildProcess; ended: Promise<number | null> }> {
  const args = await execStart();
  assert.equal(args[0], '/usr/bin/ssh');
  const forward = args.indexOf('-R');
  assert.equal(args[forward + 1], '127.0.0.1:22022:127.0.0.1:22');
  args[forward + 1] = `127.0.0.1:${forwardPort}:127.0.0.1:${devicePort}`;

  const child = spawn(args[0], ['-F', deviceConfig, ...args.slice(1)], { stdio: 'ignore' });
  const ended = new Promise<number | null>((resolve) =>
    child.once('close', (code) => resolve(code)),
  );
  context.after(async () => {
    child.kill('SIGTERM');
    await ended;
  });
  return { child, ended };
}

test('the service file is valid systemd', async () => {
  const unit = await readFile(serviceFile, 'utf8');
  assert.match(unit, /^PartOf=graphical-session\.target$/m);
  assert.match(unit, /^Restart=always$/m);

  const args = await execStart();
  for (const option of [
    'BatchMode=yes',
    'StrictHostKeyChecking=yes',
    'ExitOnForwardFailure=yes',
    'ServerAliveInterval=5',
    'ServerAliveCountMax=3',
  ]) {
    assert.ok(args.includes(option), option);
  }
  assert.deepEqual(args.slice(-2), ['--', 'companion-server']);

  try {
    await run('systemd-analyze', ['--user', 'verify', serviceFile]);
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
  await eventually(async () => link.connected, 30_000, 'the link through the forward');
  const shot = await screen.capture(new AbortController().signal);
  assert.equal(shot.window.app, 'stand-in-editor');

  // Stopping the service cuts all access.
  service.child.kill('SIGTERM');
  await service.ended;
  await eventually(async () => !link.connected, 30_000, 'the link to drop');
  await assert.rejects(screen.capture(new AbortController().signal), ScreenUnavailableError);

  // Started again: the link returns by itself.
  service = await startService(context, deviceConfig, forwardPort, rig.sshdPort);
  await eventually(async () => link.connected, 30_000, 'the link to return');
  assert.equal((await screen.capture(new AbortController().signal)).window.app, 'stand-in-editor');
  service.child.kill('SIGTERM');
  await service.ended;

  // A forward the server's key line does not permit: the service exits at
  // once instead of running without its forward.
  const otherPort = await freePort();
  const refused = await startService(context, deviceConfig, otherPort, rig.sshdPort);
  assert.notEqual(await refused.ended, 0);
});
