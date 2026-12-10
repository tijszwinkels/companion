// The switches of the linked desktop on the device (integrations/linked-desktop/
// README.md, "The switches"): which Companion server is asking, what its
// switches allow at the moment of each request, and the `companion-link`
// command that is the only way to change them.
//
// The entry script runs as sshd would run it, against the stand-in device
// (test/linked-desktop-rig.ts), with nothing switched on at the start. The
// last case goes through a real sshd with two server keys: two links with
// different switches.
//
// Tables:
//   request (every word) × switch state (missing, screen only, input until
//   a time, input until logout, time run out, unreadable, malformed)
//     → carried out, or refused with the switch named and nothing run;
//   which server: no SSH_USER_AUTH, a password login, an unknown key, a key
//     only in a comment, a key with two names → "cannot tell";
//   companion-link: each form, wrong arguments, several links, the file's
//     mode and its one-step replacement.

import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

import { DesktopLink } from '../../src/linked-desktop/link.ts';
import {
  collect,
  eventually,
  linkedHost,
  linkedRig,
  linkName,
  standInDevice,
  standInInstance,
  switchCommand,
  type StandInDevice,
} from '../linked-desktop-rig.ts';

const switchedOff = 77;

/** The stand-in's window in front (test/fixtures/linked-device/stand-in.mjs). */
const window = '0x5a5a5a5a';

/** Each request word with a valid input, and the switch it needs. */
const requests: { word: string; input: string; needs: 'screen' | 'input' }[] = [
  { word: 'activewindow', input: '', needs: 'screen' },
  { word: 'monitors', input: '', needs: 'screen' },
  { word: 'clients', input: '', needs: 'screen' },
  { word: 'screenshot', input: '1 0 0 400 300\n', needs: 'screen' },
  { word: 'type', input: `${window}\n5\nhello`, needs: 'input' },
  { word: 'key-return', input: `${window}\n`, needs: 'input' },
  { word: 'key', input: `${window}\nctrl+l\n`, needs: 'input' },
  { word: 'click', input: `${window}\n110 100\n100 80 800 600\n`, needs: 'input' },
  { word: 'focus', input: `${window}\n`, needs: 'input' },
];

/** What each refusal says, by the request. */
function offMessage(word: string): string {
  const notDone =
    word === 'click'
      ? 'not clicked'
      : word === 'focus'
        ? 'not focused'
        : word === 'key'
          ? 'not pressed'
          : 'not typed';
  const screen = ['activewindow', 'monitors', 'clients', 'screenshot'].includes(word);
  // The refusal names the command that switches it on for this link.
  return screen
    ? `companion-link: the screen is switched off on this computer (to allow it there: companion-link ${linkName} allow screen)\n`
    : `companion-link: ${notDone}: input is switched off on this computer (to allow it there: companion-link ${linkName} allow input 15m)\n`;
}

/** Run one request as the listener does (input open until the answer). */
function ask(device: StandInDevice, word: string, input: string, environment = {}) {
  return device.runEntry(word, input, environment, { keepOpen: true }).finished;
}

/** The desktop programs started so far (systemctl only supplies session variables). */
async function programs(device: StandInDevice): Promise<string[]> {
  const calls = await device.calls();
  return calls.filter((call) => call.program !== 'systemctl').map((call) => call.program);
}

/** The link's switch file, written directly (as companion-link would, or broken). */
function switchFile(device: StandInDevice, name = linkName): string {
  return join(device.runtime, 'companion-link', 'permissions', name);
}

/**
 * The switch file's last two lines: the stand-in's graphical login and the
 * rig's server key the switches are for.
 */
function lastLines(device: StandInDevice): string {
  const [keyType, keyBlob] = device.clientPublic.split(' ');
  return `hyprland ${standInInstance}\nkey ${keyType} ${keyBlob}\n`;
}

/** The key line of the switch file for the rig's server key. */
function keyLine(device: StandInDevice): string {
  const [keyType, keyBlob] = device.clientPublic.split(' ');
  return `key ${keyType} ${keyBlob}\n`;
}

async function writeSwitches(device: StandInDevice, text: string): Promise<void> {
  await mkdir(join(device.runtime, 'companion-link', 'permissions'), {
    recursive: true,
    mode: 0o700,
  });
  await writeFile(switchFile(device), text, { mode: 0o600 });
}

/** Seconds since 1970, as the switch file stores an end time. */
function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

test('every request needs its switch: carried out only while it is on', async (context) => {
  const device = await standInDevice(context, { switchesOn: false });

  const states: {
    name: string;
    prepare: () => Promise<void>;
    allowed: { screen: boolean; input: boolean };
  }[] = [
    {
      name: 'missing (nothing switched on yet)',
      prepare: async () => {},
      allowed: { screen: false, input: false },
    },
    {
      name: 'screen only',
      prepare: () => writeSwitches(device, 'screen on\ninput off\n' + lastLines(device)),
      allowed: { screen: true, input: false },
    },
    {
      name: 'input until a time to come, screen off',
      prepare: () =>
        writeSwitches(
          device,
          `screen off\ninput until ${nowSeconds() + 600}\n` + lastLines(device),
        ),
      allowed: { screen: false, input: true },
    },
    {
      name: 'both, input until logout',
      prepare: () => writeSwitches(device, 'screen on\ninput session\n' + lastLines(device)),
      allowed: { screen: true, input: true },
    },
    {
      name: 'both on, but set in another graphical login',
      prepare: () =>
        writeSwitches(
          device,
          'screen on\ninput session\nhyprland earlier-login\n' + keyLine(device),
        ),
      allowed: { screen: false, input: false },
    },
    {
      name: 'both on, but for another key under this name (a replaced server)',
      prepare: () =>
        writeSwitches(
          device,
          `screen on\ninput session\nhyprland ${standInInstance}\nkey ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIReplaced\n`,
        ),
      allowed: { screen: false, input: false },
    },
    {
      name: 'input whose time has run out',
      prepare: () =>
        writeSwitches(device, `screen on\ninput until ${nowSeconds() - 1}\n` + lastLines(device)),
      allowed: { screen: true, input: false },
    },
  ];

  for (const state of states) {
    await state.prepare();
    for (const request of requests) {
      const before = (await programs(device)).length;
      const result = await ask(device, request.word, request.input);
      const allowed = state.allowed[request.needs];
      const what = `${state.name}: ${request.word}`;
      if (allowed) {
        assert.equal(result.status, 0, `${what}: ${result.stderr}`);
        assert.ok((await programs(device)).length > before, what);
      } else {
        assert.equal(result.status, switchedOff, what);
        assert.equal(result.stderr, offMessage(request.word), what);
        // Refused before anything ran on the desktop.
        assert.equal((await programs(device)).length, before, what);
      }
    }
  }

  // `hold` needs no switch, and no key identity either.
  const hold = await device.runEntry('hold', '', { SSH_USER_AUTH: '' }).finished;
  assert.equal(hold.status, 0);
  assert.equal(hold.stdout.toString(), 'companion-link ready with switches\n');
});

test('switches that cannot be told refuse every request ("cannot tell")', async (context) => {
  const device = await standInDevice(context, { switchesOn: false });
  const later = nowSeconds() + 600;

  const good = 'screen on\ninput session\n' + lastLines(device);
  const broken: [string, () => Promise<void>][] = [
    [
      'an unknown screen value',
      () => writeSwitches(device, `screen yes\ninput until ${later}\n` + lastLines(device)),
    ],
    [
      'an unknown input value',
      () => writeSwitches(device, 'screen on\ninput always\n' + lastLines(device)),
    ],
    ['a fourth line', () => writeSwitches(device, good + 'screen on\n')],
    ['an empty fourth line, then more', () => writeSwitches(device, good + '\nscreen on\n')],
    [
      'without the key line (an earlier version)',
      () => writeSwitches(device, `screen on\ninput session\nhyprland ${standInInstance}\n`),
    ],
    ['no final newline', () => writeSwitches(device, good.slice(0, -1))],
    [
      'a NUL byte in a value',
      () => writeSwitches(device, 'screen on\ninput ses\u0000sion\n' + lastLines(device)),
    ],
    [
      'a leading zero in the time',
      () => writeSwitches(device, `screen on\ninput until 0${later}\n` + lastLines(device)),
    ],
    ['an empty file', () => writeSwitches(device, '')],
    ['a very long line', () => writeSwitches(device, 'screen on' + ' '.repeat(10_000) + '\n')],
    [
      'an unreadable file',
      async () => {
        await writeSwitches(device, good);
        await chmod(switchFile(device), 0o000);
      },
    ],
    [
      'a directory',
      async () => {
        await mkdir(switchFile(device), { recursive: true });
      },
    ],
    [
      'a symbolic link',
      async () => {
        const target = join(device.directory, 'elsewhere');
        await writeFile(target, good);
        await mkdir(join(device.runtime, 'companion-link', 'permissions'), { recursive: true });
        await symlink(target, switchFile(device));
      },
    ],
  ];

  for (const [name, prepare] of broken) {
    await prepare();
    for (const request of requests) {
      const result = await ask(device, request.word, request.input);
      assert.equal(result.status, switchedOff, `${name}: ${request.word}`);
      assert.match(
        result.stderr,
        /^companion-link: cannot tell whether /,
        `${name}: ${request.word}`,
      );
    }
    await rm(switchFile(device), { force: true, recursive: true });
  }

  // A permissions directory that cannot be searched: its file cannot be
  // seen, which is not the same as missing.
  await writeSwitches(device, good);
  const permissions = join(device.runtime, 'companion-link', 'permissions');
  await chmod(permissions, 0o600);
  for (const request of requests) {
    const result = await ask(device, request.word, request.input);
    assert.equal(result.status, switchedOff, `unsearchable: ${request.word}`);
    assert.match(result.stderr, /cannot tell whether .*is not a directory of this user/);
  }
  let status = await companionLink(device, ['status']);
  assert.match(status.stdout.toString(), /cannot tell/);
  await chmod(permissions, 0o700);

  // The same for the outer directory.
  const outer = join(device.runtime, 'companion-link');
  await chmod(outer, 0o600);
  status = await companionLink(device, ['status']);
  assert.match(status.stdout.toString(), /cannot tell/);
  const refused = await ask(device, 'activewindow', '');
  assert.match(refused.stderr, /cannot tell whether/);
  await chmod(outer, 0o700);
  await rm(switchFile(device), { force: true });
  assert.deepEqual(await programs(device), []);
});

test('the switches of the server that asks: told by its key, or refused', async (context) => {
  const device = await standInDevice(context);
  const [keyType, keyBlob] = device.clientPublic.split(' ');
  const auth = join(device.keys, 'other-auth');

  // Switched on, and the right key: carried out.
  let result = await ask(device, 'activewindow', '');
  assert.equal(result.status, 0, result.stderr);

  // Blanks between the fields may be tabs or several spaces: the entry
  // script and companion-link read the line the same way.
  const tabbed = join(device.keys, 'tabbed');
  await writeFile(tabbed, `restrict  ${keyType}\t${keyBlob} \tcompanion-link:${linkName}\t\n`);
  result = await ask(device, 'activewindow', '', { COMPANION_LINK_KEYS: tabbed });
  assert.equal(result.status, 0, result.stderr);
  const tabbedStatus = await companionLink(device, ['status'], tabbed);
  assert.equal(tabbedStatus.stdout.toString(), `${linkName}: screen, input until logout\n`);

  const cases: [string, NodeJS.ProcessEnv, string | undefined, RegExp][] = [
    [
      'no SSH_USER_AUTH (ExposeAuthInfo not set)',
      { SSH_USER_AUTH: '' },
      undefined,
      /ExposeAuthInfo yes is required/,
    ],
    [
      'a login without a key',
      { SSH_USER_AUTH: auth },
      'password\n',
      /the server did not log in with a key/,
    ],
    [
      'two ways of logging in',
      { SSH_USER_AUTH: auth },
      `publickey ${keyType} ${keyBlob}\npassword\n`,
      /more than one way of logging in/,
    ],
    [
      'a key that is not in the key file',
      { SSH_USER_AUTH: auth },
      `publickey ${keyType} AAAAC3NzaC1lZDI1NTE5AAAAIOtherKeyOtherKeyOtherKeyOtherKey\n`,
      /no companion-link:NAME comment/,
    ],
    [
      'a key whose line has no link name',
      { SSH_USER_AUTH: auth, COMPANION_LINK_KEYS: join(device.keys, 'unnamed') },
      `publickey ${keyType} ${keyBlob}\n`,
      /no companion-link:NAME comment/,
    ],
    [
      'a key named only in a comment line',
      { SSH_USER_AUTH: auth, COMPANION_LINK_KEYS: join(device.keys, 'commented') },
      `publickey ${keyType} ${keyBlob}\n`,
      /no companion-link:NAME comment/,
    ],
    [
      'a key with two link names',
      { SSH_USER_AUTH: auth, COMPANION_LINK_KEYS: join(device.keys, 'two-names') },
      `publickey ${keyType} ${keyBlob}\n`,
      /the key has two link names/,
    ],
    [
      'a link name that breaks the pattern',
      { SSH_USER_AUTH: auth, COMPANION_LINK_KEYS: join(device.keys, 'bad-name') },
      `publickey ${keyType} ${keyBlob}\n`,
      /does not end with companion-link:NAME/,
    ],
  ];
  await writeFile(join(device.keys, 'unnamed'), `restrict ${keyType} ${keyBlob} laptop\n`);
  await writeFile(
    join(device.keys, 'commented'),
    `# restrict ${keyType} ${keyBlob} companion-link:${linkName}\n`,
  );
  await writeFile(
    join(device.keys, 'two-names'),
    `restrict ${keyType} ${keyBlob} companion-link:${linkName}\n` +
      `restrict ${keyType} ${keyBlob} companion-link:other\n`,
  );
  await writeFile(
    join(device.keys, 'bad-name'),
    `restrict ${keyType} ${keyBlob} companion-link:../${linkName}\n`,
  );

  for (const [name, environment, authText, message] of cases) {
    if (authText !== undefined) {
      await writeFile(auth, authText);
    }
    for (const request of requests) {
      result = await ask(device, request.word, request.input, environment);
      assert.equal(result.status, switchedOff, `${name}: ${request.word}`);
      assert.match(result.stderr, message, `${name}: ${request.word}`);
    }
  }
});

/**
 * Run the real companion-link command on the device, in its desktop session
 * (`instance`, the stand-in's Hyprland instance) unless told otherwise
 * (`instance: null`: from outside the desktop session).
 */
function companionLink(
  device: StandInDevice,
  args: string[],
  keys = device.authorizedKeys,
  instance: string | null = standInInstance,
) {
  const child = spawn(switchCommand, args, {
    env: {
      PATH: '/usr/bin:/bin',
      HOME: device.directory,
      XDG_RUNTIME_DIR: device.runtime,
      COMPANION_LINK_KEYS: keys,
      ...(instance === null ? {} : { HYPRLAND_INSTANCE_SIGNATURE: instance }),
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  return collect(child, '').finished;
}

test('companion-link: each form, its file, and wrong arguments', async (context) => {
  const device = await standInDevice(context, { switchesOn: false });
  const run = (...args: string[]) => companionLink(device, args);

  let result = await run('status');
  assert.equal(result.status, 0);
  assert.equal(result.stdout.toString(), `${linkName}: off\n`);

  result = await run('allow', 'screen');
  assert.equal(result.stdout.toString(), `${linkName}: screen\n`);
  assert.equal(
    await readFile(switchFile(device), 'utf8'),
    'screen on\ninput off\n' + lastLines(device),
  );

  // Durations: an end time that far from now, as a clock time in status.
  for (const [duration, seconds] of [
    ['15m', 15 * 60],
    ['1h', 60 * 60],
    ['8h', 8 * 60 * 60],
  ] as const) {
    const before = nowSeconds();
    result = await run('allow', 'input', duration);
    assert.equal(result.status, 0, result.stderr);
    const [, until] =
      /^screen on\ninput until ([0-9]+)\nhyprland stand-in-signature\nkey [^\n]+\n$/.exec(
        await readFile(switchFile(device), 'utf8'),
      )!;
    assert.ok(Number(until) >= before + seconds && Number(until) <= nowSeconds() + seconds);
    const clock = new Date(Number(until) * 1000).toTimeString().slice(0, 5);
    assert.equal(result.stdout.toString(), `${linkName}: screen, input until ${clock}\n`);
  }

  result = await run(linkName, 'allow', 'input', 'session');
  assert.equal(result.stdout.toString(), `${linkName}: screen, input until logout\n`);
  assert.equal(
    await readFile(switchFile(device), 'utf8'),
    'screen on\ninput session\n' + lastLines(device),
  );

  result = await run('deny', 'screen');
  assert.equal(result.stdout.toString(), `${linkName}: input until logout\n`);
  result = await run('deny', 'input');
  assert.equal(result.stdout.toString(), `${linkName}: off\n`);
  await run('allow', 'screen');
  result = await run('deny', 'all');
  assert.equal(result.stdout.toString(), `${linkName}: off\n`);
  assert.equal(
    await readFile(switchFile(device), 'utf8'),
    'screen off\ninput off\n' + lastLines(device),
  );

  // The file and its directories are this user's alone; no draft is left.
  const permissions = join(device.runtime, 'companion-link', 'permissions');
  assert.equal((await stat(switchFile(device))).mode & 0o777, 0o600);
  assert.equal((await stat(permissions)).mode & 0o777, 0o700);
  assert.equal((await stat(join(device.runtime, 'companion-link'))).mode & 0o777, 0o700);
  assert.deepEqual((await readdir(permissions)).sort(), ['.lock', linkName]);

  // A time that has run out shows as off.
  await writeSwitches(device, `screen on\ninput until ${nowSeconds() - 5}\n` + lastLines(device));
  result = await run('status');
  assert.equal(result.stdout.toString(), `${linkName}: screen\n`);

  // Switches of another graphical login show as off.
  await writeSwitches(
    device,
    'screen on\ninput session\nhyprland earlier-login\n' + keyLine(device),
  );
  result = await run('status');
  assert.equal(result.stdout.toString(), `${linkName}: off\n`);

  // Outside the desktop session: allow is refused, deny works (writes off),
  // status cannot compare the login.
  result = await companionLink(device, ['allow', 'screen'], undefined, null);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /allow must run inside your desktop session/);
  result = await companionLink(device, ['status'], undefined, null);
  assert.match(
    result.stdout.toString(),
    /cannot tell \(run companion-link in your desktop session/,
  );
  result = await companionLink(device, ['deny', 'screen'], undefined, null);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    await readFile(switchFile(device), 'utf8'),
    // Only the screen is switched off; input and the login stay as stored.
    'screen off\ninput session\nhyprland earlier-login\n' + keyLine(device),
  );

  // A broken file shows "cannot tell"; a change starts again from off.
  await writeSwitches(device, 'screen maybe\ninput session\n' + lastLines(device));
  result = await run('status');
  assert.match(result.stdout.toString(), new RegExp(`^${linkName}: cannot tell \\(`));
  result = await run('allow', 'screen');
  assert.equal(
    await readFile(switchFile(device), 'utf8'),
    'screen on\ninput off\n' + lastLines(device),
  );

  // Wrong arguments: usage, status 64, nothing changed.
  const before = await readFile(switchFile(device), 'utf8');
  for (const args of [
    [],
    ['allow'],
    ['allow', 'input'],
    ['allow', 'input', '2h'],
    ['allow', 'input', 'always'],
    ['allow', 'screen', 'now'],
    ['allow', 'everything'],
    ['deny'],
    ['deny', 'keyboard'],
    ['status', 'extra'],
    ['switch', 'on'],
    ['Bad_Name', 'status'],
    ['../x', 'status'],
    ['help', 'allow', 'screen'],
  ]) {
    result = await run(...args);
    assert.equal(result.status, 64, args.join(' '));
  }
  assert.equal(await readFile(switchFile(device), 'utf8'), before);

  // A link that is not in the key file.
  result = await run('other', 'allow', 'screen');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /no link named other/);

  // A directory where the switch file belongs: the change fails, and says so.
  await rm(switchFile(device));
  await mkdir(switchFile(device));
  result = await run('deny', 'all');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /cannot write the switches of test/);
  assert.deepEqual(await readdir(switchFile(device)), []);
});

test('companion-link: several links, each with its own switches', async (context) => {
  const device = await standInDevice(context, { switchesOn: false });
  const keys = join(device.keys, 'several');
  // A comment line, two invalid names (a typo, a reserved word) and a last
  // line without a newline.
  await writeFile(
    keys,
    'restrict ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOffice companion-link:office\n' +
      '# restrict ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOld companion-link:old\n' +
      'restrict ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITypo companion-link:Bad_Name\n' +
      'restrict ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIWord companion-link:status\n' +
      'restrict ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIHome companion-link:home',
  );
  const run = (...args: string[]) => companionLink(device, args, keys);

  // The invalid lines are reported and left out; the others still work.
  let result = await run('status');
  assert.equal(result.stdout.toString(), 'office: off\nhome: off\n');
  assert.match(result.stderr, /ignored: .*companion-link:Bad_Name/);
  assert.match(result.stderr, /ignored: .*companion-link:status/);

  // `allow` needs a name now; `deny` without one switches every link off.
  result = await run('allow', 'screen');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /several links \(office home\): name one/);

  await run('office', 'allow', 'screen');
  await run('home', 'allow', 'input', 'session');
  result = await run('status');
  assert.equal(result.stdout.toString(), 'office: screen\nhome: input until logout\n');
  result = await run('home', 'status');
  assert.equal(result.stdout.toString(), 'home: input until logout\n');

  result = await run('deny', 'all');
  assert.equal(result.stdout.toString(), 'office: off\nhome: off\n');

  // Outside the desktop session, `deny` switches off only what it names and
  // keeps the login the switches belong to.
  await run('office', 'allow', 'screen');
  await run('office', 'allow', 'input', 'session');
  result = await companionLink(device, ['office', 'deny', 'input'], keys, null);
  assert.equal(result.status, 0, result.stderr);
  result = await run('office', 'status');
  assert.equal(result.stdout.toString(), 'office: screen\n');

  // One link's file cannot be written: `deny all` still reaches the other.
  await run('home', 'allow', 'screen');
  await rm(switchFile(device, 'office'));
  await mkdir(switchFile(device, 'office'));
  result = await run('deny', 'all');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /cannot write the switches of office/);
  result = await run('home', 'status');
  assert.equal(result.stdout.toString(), 'home: off\n');

  // A server removed during this login: `deny all` still switches off its
  // stored switches, so they do not come back with its key line.
  await rm(switchFile(device, 'office'), { recursive: true });
  await run('office', 'allow', 'screen');
  const withoutOffice = join(device.keys, 'without-office');
  await writeFile(
    withoutOffice,
    'restrict ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIHome companion-link:home\n',
  );
  result = await companionLink(device, ['deny', 'all'], withoutOffice);
  assert.equal(result.status, 0, result.stderr);
  assert.match(await readFile(switchFile(device, 'office'), 'utf8'), /^screen off\ninput off\n/);

  // No link left in the key file at all, or no key file: `deny all` still
  // reaches what is stored.
  await run('home', 'allow', 'screen');
  const empty = join(device.keys, 'empty');
  await writeFile(empty, '');
  result = await companionLink(device, ['deny', 'all'], empty);
  assert.equal(result.status, 0, result.stderr);
  assert.match(await readFile(switchFile(device, 'home'), 'utf8'), /^screen off\ninput off\n/);
  await run('home', 'allow', 'screen');
  result = await companionLink(device, ['deny', 'all'], join(device.keys, 'missing'));
  assert.equal(result.status, 0, result.stderr);
  assert.match(await readFile(switchFile(device, 'home'), 'utf8'), /^screen off\ninput off\n/);

  // The stored switches cannot be listed: `deny all` fails instead of
  // reporting success without reaching them.
  await run('home', 'allow', 'screen');
  const permissions = join(device.runtime, 'companion-link', 'permissions');
  await chmod(permissions, 0o300);
  result = await companionLink(device, ['deny', 'all'], join(device.keys, 'missing'));
  assert.equal(result.status, 1);
  assert.match(result.stderr, /cannot list the stored switches/);
  await chmod(permissions, 0o700);
  assert.match(await readFile(switchFile(device, 'home'), 'utf8'), /^screen on\n/);

  // A partial `deny` for a link whose key line was removed keeps the other
  // switch and its key: back with the same key line, it is as before but
  // for what was denied.
  await run('home', 'allow', 'input', 'session');
  result = await companionLink(device, ['home', 'deny', 'input'], withoutOffice);
  assert.equal(result.status, 0, result.stderr);
  const emptyOfHome = join(device.keys, 'without-home');
  await writeFile(
    emptyOfHome,
    'restrict ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOffice companion-link:office\n',
  );
  // Removed now: only `deny all` can still reach it, and keeps the screen
  // switch when it denies input.
  await run('home', 'allow', 'input', 'session');
  result = await companionLink(device, ['deny', 'input'], emptyOfHome);
  assert.equal(result.status, 0, result.stderr);
  result = await run('home', 'status');
  assert.equal(result.stdout.toString(), 'home: screen\n');

  // Shell options inherited through the environment (noglob) do not keep
  // `deny all` from reaching a stored link.
  await run('home', 'allow', 'screen');
  const noglob = spawn(switchCommand, ['deny', 'all'], {
    env: {
      PATH: '/usr/bin:/bin',
      HOME: device.directory,
      XDG_RUNTIME_DIR: device.runtime,
      COMPANION_LINK_KEYS: emptyOfHome,
      HYPRLAND_INSTANCE_SIGNATURE: standInInstance,
      SHELLOPTS: 'noglob',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  result = await collect(noglob, '').finished;
  assert.equal(result.status, 0, result.stderr);
  assert.match(await readFile(switchFile(device, 'home'), 'utf8'), /^screen off\ninput off\n/);

  // A runtime directory of this user that cannot be searched, or one behind
  // a directory that cannot be searched, is not replaced by another one:
  // the command stops, the entry script refuses.
  await chmod(device.runtime, 0o600);
  result = await run('status');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /no runtime directory of this user/);
  const entryRefusal = await ask(device, 'activewindow', '');
  assert.equal(entryRefusal.status, 69);
  await chmod(device.runtime, 0o700);
  await chmod(device.device, 0o600);
  result = await run('status');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /no runtime directory of this user/);
  await chmod(device.device, 0o700);

  // Shell options from the environment cannot stop or change the command
  // or the entry script: no execution (noexec), job control, tracing.
  await run('home', 'allow', 'screen');
  for (const options of ['noexec', 'monitor', 'xtrace']) {
    const child = spawn(switchCommand, ['home', 'status'], {
      env: {
        PATH: '/usr/bin:/bin',
        HOME: device.directory,
        XDG_RUNTIME_DIR: device.runtime,
        COMPANION_LINK_KEYS: keys,
        HYPRLAND_INSTANCE_SIGNATURE: standInInstance,
        SHELLOPTS: options,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const optioned = await collect(child, '').finished;
    assert.equal(optioned.stdout.toString(), 'home: screen\n', options);
    // No trace lines (the key file's invalid names are still reported).
    assert.doesNotMatch(optioned.stderr, /^\+/m, options);
  }
  // The entry script under the same options: no trace of its values on the
  // server's side, and a program's own status still passed on.
  assert.equal((await device.switches('allow', 'screen')).status, 0);
  await device.control({ fail: { hyprctl: 'failed on purpose' }, status: { hyprctl: 37 } });
  for (const options of ['xtrace', 'monitor', 'noexec']) {
    const answered = await ask(device, 'monitors', '', { SHELLOPTS: options });
    assert.equal(answered.status, 37, options);
    assert.doesNotMatch(answered.stderr, /^\+/m, options);
  }
  await device.control({});

  // A link only in a comment does not exist.
  result = await run('old', 'allow', 'screen');
  assert.equal(result.status, 1);
});

test('companion-link: concurrent changes each leave a whole file', async (context) => {
  const device = await standInDevice(context, { switchesOn: false });
  const changes: Promise<unknown>[] = [];
  let reading = true;
  const seen = new Set<string>();
  const reader = (async () => {
    while (reading) {
      try {
        seen.add(await readFile(switchFile(device), 'utf8'));
      } catch {
        // Not written yet.
      }
    }
  })();
  // The first use after login: no directory exists yet, and every
  // invocation may try to create it at the same moment.
  for (let index = 0; index < 40; index += 1) {
    const args = index % 2 === 0 ? ['allow', 'screen'] : ['allow', 'input', 'session'];
    changes.push(companionLink(device, args));
  }
  const results = (await Promise.all(changes)) as { status: number | null; stderr: string }[];
  for (const result of results) {
    assert.equal(result.status, 0, result.stderr);
  }
  reading = false;
  await reader;

  // Every version a reader saw was a whole file.
  for (const text of seen) {
    assert.match(
      text,
      /^screen (on|off)\ninput (off|session)\nhyprland stand-in-signature\nkey [^\n]+\n$/,
      JSON.stringify(text),
    );
  }
  // Each change read the other's result under the lock: both are on.
  assert.equal(
    await readFile(switchFile(device), 'utf8'),
    'screen on\ninput session\n' + lastLines(device),
  );
});

test('through a real sshd: two links, each server held to its own switches', async (context) => {
  const rig = await linkedRig(context, { switchesOn: false });

  // A second server's key, named "other" on the device, beside the rig's.
  const otherKey = join(rig.keys, 'other');
  await promisify(execFile)('ssh-keygen', [
    '-q',
    '-t',
    'ed25519',
    '-N',
    '',
    '-C',
    'companion-link:other',
    '-f',
    otherKey,
  ]);
  const otherPublic = (await readFile(otherKey + '.pub', 'utf8')).trim();
  const firstLine = (await readFile(rig.authorizedKeys, 'utf8')).trim();
  const options = firstLine.slice(0, firstLine.indexOf(' ssh-ed25519 '));
  await writeFile(rig.authorizedKeys, `${firstLine}\n${options} ${otherPublic}\n`, {
    mode: 0o600,
  });

  /** One request through sshd with `key`, as a listener would send it. */
  const through = (key: string, word: string, input = '') => {
    const child = spawn(
      rig.ssh,
      [
        '-T',
        '-o',
        'BatchMode=yes',
        '-o',
        'StrictHostKeyChecking=yes',
        '-i',
        key,
        '--',
        'companion-device-test',
        word,
      ],
      { stdio: ['pipe', 'pipe', 'pipe'] },
    );
    return collect(child, input, { keepOpen: true }).finished;
  };

  const switches = (...args: string[]) => companionLink(rig.device, args);

  // Nothing on: both refused.
  for (const key of [rig.clientKey, otherKey]) {
    const result = await through(key, 'activewindow');
    assert.equal(result.status, switchedOff);
    assert.match(result.stderr, /^companion-link: the screen is switched off on this computer /);
  }

  // The screen for the rig's link only: the other server is still refused.
  await switches(linkName, 'allow', 'screen');
  let result = await through(rig.clientKey, 'activewindow');
  assert.equal(result.status, 0, result.stderr);
  result = await through(otherKey, 'activewindow');
  assert.equal(result.status, switchedOff);
  // The refusal names the command for the asking server's own link.
  assert.match(result.stderr, /\(to allow it there: companion-link other allow screen\)/);

  // Input for the other link only: it may type, but not look; the rig's
  // link may look, but not type.
  await switches('other', 'allow', 'input', '15m');
  result = await through(otherKey, 'type', `${window}\n5\nhello`);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(await rig.typed(), 'hello');
  result = await through(rig.clientKey, 'type', `${window}\n5\nworld`);
  assert.equal(result.status, switchedOff);
  assert.equal(
    result.stderr,
    'companion-link: not typed: input is switched off on this computer (to allow it there: companion-link test allow input 15m)\n',
  );
  assert.equal(await rig.typed(), 'hello');

  result = await switches('status');
  assert.match(result.stdout.toString(), /^test: screen\nother: input until [0-9]{2}:[0-9]{2}\n$/);
});

test('the listener connects when the ready line arrives in pieces', async (context) => {
  const rig = await linkedRig(context);
  await writeFile(
    rig.entry,
    "#!/bin/sh\nprintf 'companion-link ready'\nsleep 0.5\nprintf ' with switches\\n'\nexec cat >/dev/null\n",
  );
  const runtime = await mkdtemp(join(rig.directory, 'rt-'));
  const link = new DesktopLink({
    host: linkedHost,
    runtimeDirectory: runtime,
    ssh: rig.ssh,
    log: () => {},
  });
  context.after(() => link.close());
  await link.start();
  await eventually(async () => link.connected, 20_000, 'the link to connect');
});

test('the listener does not use an older entry script, which enforces no switches', async (context) => {
  const rig = await linkedRig(context);
  // The device still runs an entry script of the earlier version: it
  // answers `hold` with the old ready line.
  await writeFile(rig.entry, "#!/bin/sh\nprintf 'companion-link ready\\n'\nexec cat >/dev/null\n");

  const runtime = await mkdtemp(join(rig.directory, 'rt-'));
  const lines: string[] = [];
  const link = new DesktopLink({
    host: linkedHost,
    runtimeDirectory: runtime,
    ssh: rig.ssh,
    log: (line) => lines.push(line),
    retryDelaysMs: [200, 400],
  });
  context.after(() => link.close());
  await link.start();
  await eventually(
    async () =>
      lines.some((line) => /entry script is older and does not enforce the switches/.test(line)),
    20_000,
    'the reason in the log',
  );
  assert.equal(link.connected, false);
  await assert.rejects(
    link.run('hyprctl', ['-j', 'activewindow'], AbortSignal.timeout(5000)),
    /the linked device is not connected/,
  );
});
