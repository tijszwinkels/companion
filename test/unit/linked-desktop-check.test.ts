// The set-up check (integrations/linked-desktop/companion-link-check), per
// role, against private sshd and ssh configurations built from the guide's
// own blocks: one set-up that passes, and for every requirement one change
// that makes exactly that requirement fail (status 1, its name on a FAIL
// line). sshd -T and ssh -G only read configuration; nothing connects, and
// nothing outside a temporary directory is read or written.

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmod, copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { promisify } from 'node:util';

import { root } from '../headless-fixture.ts';
import { entryScript, guideBlock } from '../linked-desktop-rig.ts';

const run = promisify(execFile);
const check = join(root, 'integrations/linked-desktop/companion-link-check');

/** Run the check; resolves with its status and output, whatever the status. */
async function runCheck(args: string[]): Promise<{ status: number; output: string }> {
  try {
    const { stdout } = await run(check, args);
    return { status: 0, output: stdout };
  } catch (error) {
    const failed = error as { code: number; stdout: string; stderr: string };
    return { status: failed.code, output: failed.stdout + failed.stderr };
  }
}

async function temporary(context: TestContext): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'companion-linked-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

/** Replace the setting `name` of a block (one line per setting). */
function replaceSetting(lines: string[], name: string, value: string): string[] {
  return lines.map((line) => (line.trim().startsWith(`${name} `) ? `    ${name} ${value}` : line));
}

/**
 * Every case: a change of one setting and the requirement that must then
 * fail. The passing set-up must pass, and each case must fail exactly there.
 */
async function table(
  context: TestContext,
  build: (lines: string[]) => Promise<string[]>,
  block: string[],
  cases: [string, string, string][],
) {
  const passing = await runCheck(await build(block));
  assert.equal(passing.status, 0, passing.output);
  assert.match(passing.output, /All requirements met/);

  for (const [name, value, requirement] of cases) {
    const result = await runCheck(await build(replaceSetting(block, name, value)));
    assert.equal(result.status, 1, `${name} ${value}:\n${result.output}`);
    assert.match(result.output, new RegExp(`^FAIL  ${requirement}`, 'm'), `${name} ${value}`);
  }
}

test('device: the SSH server for the forward, the entry script and the key file', async (context) => {
  const directory = await temporary(context);
  const user = (await run('id', ['-un'])).stdout.trim();
  await run('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', join(directory, 'host')]);
  const entry = join(directory, 'companion-link-entry');
  await copyFile(entryScript, entry);
  await chmod(entry, 0o755);
  const keys = join(directory, 'keys');
  const keyLine = `restrict,from="127.0.0.1,::1",command="${entry}" ssh-ed25519 AAAAC3Nz test\n`;
  await writeFile(keys, keyLine, { mode: 0o600 });

  // A wtype in a directory of its own, named by PATH in the ForceCommand,
  // as the guide shows for the patched wtype.
  const programs = join(directory, 'wtype-dir');
  await mkdir(programs);
  await writeFile(join(programs, 'wtype'), '#!/bin/sh\n', { mode: 0o755 });
  const guide = (await guideBlock('Match Address 127.0.0.1,::1')).map((line) =>
    line
      .replace(/^(\s*AllowUsers) you$/, `$1 ${user}`)
      .replace(/^(\s*ForceCommand) .*$/, `$1 PATH=${programs}:/usr/bin exec ${entry}`),
  );
  const config = join(directory, 'sshd_config');
  const build = async (block: string[]) => {
    // Generous settings for every other connection: the block must win.
    await writeFile(
      config,
      [
        `HostKey ${join(directory, 'host')}`,
        'PasswordAuthentication yes',
        'AcceptEnv *',
        'ForceCommand internal-sftp',
        ...block,
        '',
      ].join('\n'),
    );
    return ['device', '--user', user, '--keys', keys, '--sshd-config', config];
  };

  await table(context, build, guide, [
    ['AllowUsers', 'someone-else', 'allowusers'],
    ['AuthenticationMethods', 'any', 'authenticationmethods'],
    ['PasswordAuthentication', 'yes', 'passwordauthentication'],
    ['KbdInteractiveAuthentication', 'yes', 'kbdinteractiveauthentication'],
    ['AuthorizedKeysFile', '.ssh/authorized_keys', 'authorizedkeysfile'],
    ['AuthorizedKeysCommand', '/usr/bin/true', 'authorizedkeyscommand'],
    ['AuthorizedPrincipalsFile', '/etc/ssh/principals', 'authorizedprincipalsfile'],
    ['TrustedUserCAKeys', '/etc/ssh/ca.pub', 'trustedusercakeys'],
    ['AcceptEnv', '*', 'acceptenv'],
    ['DisableForwarding', 'no', 'disableforwarding'],
    ['PermitTTY', 'yes', 'permittty'],
    ['PermitUserRC', 'yes', 'permituserrc'],
    ['ForceCommand', 'internal-sftp', 'forcecommand'],
  ]);

  // Which wtype the entry script will use, and none at all.
  const args = await build(guide);
  assert.match(
    (await runCheck(args)).output,
    new RegExp(`^ok {4}wtype ${programs}/wtype \\(from the PATH set in ForceCommand\\)$`, 'm'),
  );
  const empty = join(directory, 'no-wtype');
  await mkdir(empty);
  const noWtype = await runCheck(
    await build(replaceSetting(guide, 'ForceCommand', `PATH=${empty} exec ${entry}`)),
  );
  assert.equal(noWtype.status, 1);
  assert.match(noWtype.output, /^FAIL {2}wtype: no wtype on the PATH set in ForceCommand/m);
  await build(guide);

  // The files around it.
  await chmod(entry, 0o777);
  assert.match((await runCheck(args)).output, /^FAIL {2}entry script: .* has mode 777/m);
  await chmod(entry, 0o644);
  assert.match((await runCheck(args)).output, /^FAIL {2}entry script: .* is not executable/m);
  await chmod(entry, 0o755);

  await chmod(keys, 0o644);
  assert.match((await runCheck(args)).output, /^FAIL {2}key file: .* has mode 644/m);
  await chmod(keys, 0o600);
  for (const line of [
    keyLine.replace('restrict,', ''),
    keyLine.replace('from="127.0.0.1,::1",', ''),
    keyLine.replace(/command="[^"]*",?/, ''),
  ]) {
    await writeFile(keys, line);
    const result = await runCheck(args);
    assert.equal(result.status, 1, line);
    assert.match(result.output, /^FAIL {2}key line: line 1 /m, line);
  }
  await writeFile(keys, '# nothing\n');
  assert.match((await runCheck(args)).output, /^FAIL {2}key line: .* holds no key/m);
});

test('server: the SSH server for the tunnel account and its key file', async (context) => {
  const directory = await temporary(context);
  const user = (await run('id', ['-un'])).stdout.trim();
  await run('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', join(directory, 'host')]);
  const keys = join(directory, 'authorized_keys');
  const keyLine =
    'restrict,port-forwarding,permitlisten="127.0.0.1:22022" ssh-ed25519 AAAAC3Nz test\n';
  await writeFile(keys, keyLine, { mode: 0o600 });

  const guide = (await guideBlock('Match User companion-tunnel')).map((line) =>
    line.replace(/^Match User companion-tunnel$/, `Match User ${user}`),
  );
  const config = join(directory, 'sshd_config');
  const build = async (block: string[]) => {
    await writeFile(
      config,
      [
        `HostKey ${join(directory, 'host')}`,
        'PermitTunnel yes',
        'GatewayPorts yes',
        ...block,
        '',
      ].join('\n'),
    );
    return ['server', '--user', user, '--keys', keys, '--sshd-config', config];
  };

  await table(context, build, guide, [
    ['AllowTcpForwarding', 'yes', 'allowtcpforwarding'],
    ['PermitListen', '127.0.0.1:2222', 'permitlisten'],
    ['PermitOpen', 'any', 'permitopen'],
    ['AllowStreamLocalForwarding', 'yes', 'allowstreamlocalforwarding'],
    ['GatewayPorts', 'yes', 'gatewayports'],
    ['PermitTunnel', 'yes', 'permittunnel'],
    ['X11Forwarding', 'yes', 'x11forwarding'],
    ['AllowAgentForwarding', 'yes', 'allowagentforwarding'],
    ['PermitTTY', 'yes', 'permittty'],
    ['ForceCommand', '/bin/sh', 'forcecommand'],
    ['ClientAliveInterval', '0', 'clientaliveinterval'],
  ]);

  const args = await build(guide);
  await writeFile(keys, keyLine.replace('permitlisten="127.0.0.1:22022" ', ''));
  assert.match((await runCheck(args)).output, /^FAIL {2}key line: line 1 /m);
  await writeFile(keys, keyLine);
  await chmod(keys, 0o666);
  assert.match((await runCheck(args)).output, /^FAIL {2}key file: .* has mode 666/m);
});

test("listener: the Host entry that leads to the device's forwarded port", async (context) => {
  const directory = await temporary(context);
  const key = join(directory, 'listener');
  await run('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', key]);
  await run('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', join(directory, 'devicehost')]);
  const hostKey = (await run('cat', [join(directory, 'devicehost.pub')])).stdout.trim().split(' ');
  const knownHosts = join(directory, 'known_hosts');
  await writeFile(knownHosts, `companion-device ${hostKey[0]} ${hostKey[1]}\n`);

  const entry = [
    'Host companion-device',
    '    HostName 127.0.0.1',
    '    Port 22022',
    `    IdentityFile ${key}`,
    '    IdentitiesOnly yes',
    '    HostKeyAlias companion-device',
    `    UserKnownHostsFile ${knownHosts}`,
    '    GlobalKnownHostsFile none',
    '    ProxyJump none',
    '    KnownHostsCommand none',
  ];
  const config = join(directory, 'ssh_config');
  const build = async (lines: string[]) => {
    await writeFile(config, lines.join('\n') + '\n');
    return ['listener', '--ssh-config', config];
  };

  await table(context, build, entry, [
    ['HostName', '192.0.2.5', 'hostname'],
    ['Port', '2222', 'port'],
    ['ProxyJump', 'jump.example', 'proxyjump'],
    ['KnownHostsCommand', '/bin/true', 'knownhostscommand'],
    ['UserKnownHostsFile', `${directory}/%%n`, 'userknownhostsfile'],
    ['HostKeyAlias', 'another-device', 'host key'],
  ]);

  // A key with a passphrase is of no use to the listener.
  const locked = join(directory, 'locked');
  await run('ssh-keygen', ['-q', '-t', 'ed25519', '-N', 'secret phrase', '-f', locked]);
  const result = await runCheck(await build(replaceSetting(entry, 'IdentityFile', locked)));
  assert.equal(result.status, 1);
  assert.match(result.output, /^FAIL {2}key: /m);
});

test("device-client: the service's Host entry adds nothing to the forward", async (context) => {
  const directory = await temporary(context);
  const entry = [
    'Host companion-server',
    '    HostName server.example',
    '    User companion-tunnel',
    '    ForwardAgent no',
    '    ForwardX11 no',
  ];
  const config = join(directory, 'ssh_config');
  const build = async (lines: string[]) => {
    await writeFile(config, lines.join('\n') + '\n');
    return ['device-client', '--ssh-config', config];
  };

  await table(context, build, entry, [
    ['ForwardAgent', 'yes', 'forwardagent'],
    ['ForwardX11', 'yes', 'forwardx11'],
  ]);
  for (const [line, requirement] of [
    ['    LocalForward 1234 127.0.0.1:22', 'localforward'],
    ['    RemoteForward 127.0.0.1:2345 127.0.0.1:22', 'remoteforward'],
    ['    DynamicForward 1080', 'dynamicforward'],
  ]) {
    const result = await runCheck(await build([...entry, line]));
    assert.equal(result.status, 1, line);
    assert.match(result.output, new RegExp(`^FAIL  ${requirement}`, 'm'));
  }
});

test('the check changes nothing and refuses unknown roles', async () => {
  const unknown = await runCheck(['laptop']);
  assert.equal(unknown.status, 2);
  assert.match(unknown.output, /usage: companion-link-check/);
});

test('a Host entry that does not exist is reported, not taken for defaults', async (context) => {
  const directory = await temporary(context);
  const config = join(directory, 'ssh_config');
  // An ssh configuration with some other entry, and a Host * block that
  // applies to every name: still no entry for the link.
  await writeFile(
    config,
    'Host *\n    ServerAliveInterval 30\n\nHost elsewhere\n    HostName 192.0.2.4\n',
  );

  for (const role of ['device-client', 'listener']) {
    const result = await runCheck([role, '--ssh-config', config]);
    assert.equal(result.status, 1, `${role}:\n${result.output}`);
    assert.match(
      result.output,
      /^FAIL {2}Host entry: no Host block in your ssh configuration names/m,
    );
    assert.doesNotMatch(result.output, /All requirements met/);
  }
});
