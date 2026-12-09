// The device's entry script (integrations/linked-desktop/companion-link-entry)
// on its own: which requests it accepts and how it runs them, what it
// refuses, hostile requests and standard input, missing session variables,
// and typing that is stopped when the server goes away.
//
// The script runs as sshd would run it (the request in SSH_ORIGINAL_COMMAND)
// against the stand-in device (test/linked-desktop-rig.ts); the last cases go
// through a real sshd with the forced command, as on a device.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:net';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import {
  sshdSettings,
  deviceMatchBlock,
  guidePath,
  eventually,
  linkedRig,
  standInDevice,
  type StandInDevice,
} from '../linked-desktop-rig.ts';

const refused = 64;
const otherWindow = 65;
const noSession = 69;
const stopped = 75;

/** The Lua code the entry script sends with `hyprctl repl` (fixed). */
const exclusiveLayersLua =
  'local names = {} for _, layer in ipairs(hl.get_layers()) do if type(layer.mapped) ~= "boolean" or type(layer.interactivity) ~= "number" then return "unknown" end if layer.mapped and layer.interactivity == 1 then names[#names + 1] = tostring(layer.namespace) end end return #names .. ":" .. table.concat(names, ",")';

/** The UTF-8 locale this machine has, as the entry script picks it. */
const utf8Locale = (() => {
  const names = execFileSync('locale', ['-a'], { encoding: 'utf8' }).split('\n');
  return names.find((name) => /^C\.(utf8|UTF-8)$/.test(name)) ?? '';
})();

/** The stand-in's window in front (test/fixtures/linked-device/stand-in.mjs). */
const window = '0x5a5a5a5a';
const windowLine = Buffer.from(`${window}\n`);

/**
 * The typing input: the window, the byte count on its own line, then the
 * bytes.
 */
function typingInput(text: string | Buffer, forWindow = window): Buffer {
  const bytes = typeof text === 'string' ? Buffer.from(text, 'utf8') : text;
  return Buffer.concat([Buffer.from(`${forWindow}\n${bytes.length}\n`), bytes]);
}

/**
 * A query as the listener sends it: the input stays open until the answer
 * (an input that ends early stops the program, or keeps it from starting).
 */
function query(device: StandInDevice, request: string, input = '') {
  return device.runEntry(request, input, {}, { keepOpen: true }).finished;
}

/** Press Return into the window, as the listener does (input kept open). */
function pressReturn(device: StandInDevice, forWindow = window) {
  return device.runEntry('key-return', `${forWindow}\n`, {}, { keepOpen: true }).finished;
}

/**
 * Type `text` as the listener does: the input stays open until the device
 * answers. (An input that ends early stops typing; see below.)
 */
function typeText(device: StandInDevice, text: string | Buffer, forWindow = window) {
  return device.runEntry('type', typingInput(text, forWindow), {}, { keepOpen: true }).finished;
}

/** The calls of desktop programs (systemctl only supplies session variables). */
async function desktopCalls(device: StandInDevice) {
  return (await device.calls()).filter((call) => call.program !== 'systemctl');
}

/** A Unix socket at `path`, closed after the test. */
async function socketAt(context: TestContext, path: string): Promise<void> {
  const server: Server = createServer();
  await new Promise<void>((resolve) => server.listen(path, () => resolve()));
  context.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
}

test('accepted requests run exactly their program, with the session variables', async (context) => {
  const device = await standInDevice(context);

  const active = await query(device, 'activewindow');
  assert.equal(active.status, 0, active.stderr);
  assert.equal(JSON.parse(active.stdout.toString()).class, 'stand-in-editor');

  const monitors = await query(device, 'monitors');
  assert.equal(monitors.status, 0, monitors.stderr);
  assert.equal(JSON.parse(monitors.stdout.toString())[0].width, 1920);

  const shot = await query(device, 'screenshot', '0.5 -10 20 640 480\n');
  assert.equal(shot.status, 0, shot.stderr);
  assert.deepEqual([...shot.stdout.subarray(1, 4)], [...Buffer.from('PNG')]);
  assert.equal(shot.stdout.readUInt32BE(16), 320);

  const typed = await typeText(device, 'Hello, wörld 👋');
  assert.equal(typed.status, 0, typed.stderr);

  const enter = await pressReturn(device);
  assert.equal(enter.status, 0, enter.stderr);

  const calls = await device.calls();
  const desktopCalls = calls.filter((call) => call.program !== 'systemctl');
  assert.deepEqual(
    desktopCalls.map((call) => [call.program, call.args]),
    [
      ['hyprctl', ['-j', 'activewindow']],
      ['hyprctl', ['-j', 'monitors']],
      ['grim', ['-t', 'png', '-s', '0.5', '-g', '-10,20 640x480', '-']],
      // Each keyboard action first checks that the keyboard is not known to
      // be elsewhere (a locked session, a layer surface with exclusive
      // keyboard interactivity), then, last before wtype, the window.
      ['hyprctl', ['-j', 'locked']],
      ['hyprctl', ['repl', exclusiveLayersLua]],
      ['hyprctl', ['-j', 'activewindow']],
      ['wtype', ['-d', '1', '--', 'Hello, wörld 👋']],
      ['hyprctl', ['-j', 'locked']],
      ['hyprctl', ['repl', exclusiveLayersLua]],
      ['hyprctl', ['-j', 'activewindow']],
      ['wtype', ['-k', 'Return']],
    ],
  );
  assert.equal(await device.typed(), 'Hello, wörld 👋⏎');

  for (const call of desktopCalls) {
    // Nothing reaches a program on its standard input.
    assert.equal(call.inputIsNull, true, call.program);
    // wtype reads its text under a UTF-8 locale; everything else runs under
    // the script's own C locale.
    const typing = call.program === 'wtype' && call.args[0] === '-d';
    assert.deepEqual(call.environment, {
      LC_ALL: typing ? utf8Locale : 'C',
      WAYLAND_DISPLAY: 'wayland-1',
      HYPRLAND_INSTANCE_SIGNATURE: 'stand-in-signature',
      DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
      XDG_RUNTIME_DIR: device.runtime,
    });
  }
});

test('hold answers ready, needs no session and ends with its input', async (context) => {
  const device = await standInDevice(context);
  await device.control({ environment: [] });

  const hold = device.runEntry('hold', '', {});
  // runEntry ends the input at once: hold answers and ends.
  const result = await hold.finished;
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.toString(), 'companion-link ready with switches\n');
  assert.deepEqual(await device.calls(), []);
});

test('unknown and malformed requests are refused before any program runs', async (context) => {
  const device = await standInDevice(context);
  const marker = join(device.directory, 'pwned');

  const requests = [
    undefined,
    '',
    'ls',
    'sh',
    'bash -i',
    'activewindow ',
    ' activewindow',
    'ACTIVEWINDOW',
    'activewindow;id',
    `activewindow; touch ${marker}`,
    `activewindow && touch ${marker}`,
    `$(touch ${marker})`,
    `\`touch ${marker}\``,
    'activewindow\nmonitors',
    'type\n',
    'hyprctl -j activewindow',
    'hyprctl',
    'grim -',
    'wtype -- hello',
    'screenshot 1 0 0 10 10',
    'hold\t',
    '*',
    '-c',
    'scp -t /tmp',
    'internal-sftp',
  ];

  for (const request of requests) {
    const result = await device.runEntry(request).finished;
    assert.equal(result.status, refused, JSON.stringify(request));
    assert.match(result.stderr, /companion-link: refused: unknown request/);
    assert.equal(result.stdout.length, 0);
  }

  assert.equal(existsSync(marker), false);
  assert.deepEqual(await device.calls(), []);
});

test('screenshot values are checked; anything else is refused', async (context) => {
  const device = await standInDevice(context);
  const marker = join(device.directory, 'pwned');

  const inputs = [
    '',
    '\n',
    '1 0 0 10\n',
    '1 0 0 10 10 10\n',
    '2 0 0 10 10\n',
    '1.5 0 0 10 10\n',
    '-1 0 0 10 10\n',
    '1e0 0 0 10 10\n',
    '0.5e1 0 0 10 10\n',
    'NaN 0 0 10 10\n',
    '1 0 0 -10 10\n',
    '1 0 0 1234567 10\n',
    '1 0x10 0 10 10\n',
    '1 0 0 10 10; id\n',
    `1 $(touch ${marker}) 0 10 10\n`,
    `1 0 0 10 \`touch ${marker}\`\n`,
    '1  0 0 10 10\n',
    ' 1 0 0 10 10\n',
    '1\t0\t0\t10\t10\n',
    '1 0 0 10 10\r\n',
    '1,0,0,10,10\n',
    '1 0 0 10x10\n',
    // Zero, a trailing zero, a zero-sized rectangle, or more than Companion
    // takes: at most 1280 pixels a side after scaling, 16384 before.
    '0 0 0 10 10\n',
    '0.0 0 0 10 10\n',
    '0.50 0 0 10 10\n',
    '1 0 0 0 10\n',
    '1 0 0 10 0\n',
    '1 0 0 1281 10\n',
    '0.5 0 0 2562 10\n',
    '0.01 0 0 16385 10\n',
    '1 123456 0 10 10\n',
    `${'1 0 0 10 10 '.repeat(10)}\n`,
    '1'.repeat(10_000),
  ];

  for (const input of inputs) {
    const result = await device.runEntry('screenshot', input).finished;
    assert.equal(result.status, refused, JSON.stringify(input.slice(0, 60)));
    assert.match(result.stderr, /refused: (no|invalid) screenshot rectangle/);
  }

  assert.deepEqual(await desktopCalls(device), [], 'grim never ran');

  // The largest that Companion asks for passes.
  const largest = await query(device, 'screenshot', '0.078125 0 0 16384 100\n');
  assert.equal(largest.status, 0, largest.stderr);

  assert.equal(existsSync(marker), false);
});

test('typed text reaches wtype as one literal argument, whatever it holds', async (context) => {
  const device = await standInDevice(context);
  const marker = join(device.directory, 'pwned');

  const hostile = [
    `$(touch ${marker})`,
    `\`touch ${marker}\``,
    `'; touch ${marker}; echo '`,
    `"; touch ${marker}; echo "`,
    `\\"; touch ${marker} #`,
    `| touch ${marker}`,
    `&& touch ${marker}`,
    `> ${marker}`,
    '-- --help',
    '-d 1000',
    '-k Return',
    '*',
    '~',
    '$HOME ${PATH} $0 $1 $@',
    '!! !$ ^foo^bar',
    'It\'s a "quoted" test',
    ' leading and trailing spaces ',
    '',
    'ünïcödé — 中文 — 👋🏽',
    'x'.repeat(65_536),
  ];

  for (const text of hostile) {
    const before = (await device.calls()).length;
    const result = await typeText(device, text);
    assert.equal(result.status, 0, `${JSON.stringify(text.slice(0, 40))}: ${result.stderr}`);
    const call = (await device.calls()).slice(before).find((entry) => entry.program === 'wtype');
    assert.deepEqual(call?.args, ['-d', '1', '--', text]);
  }

  assert.equal(existsSync(marker), false);
  assert.equal(await device.typed(), hostile.join(''));
});

test('typing input that breaks the rule is refused before wtype runs', async (context) => {
  const device = await standInDevice(context);

  // The window line comes first.
  for (const line of [
    '',
    '\n',
    'abc\n',
    '0x\n',
    '0xZZ\n',
    '0x1; id\n',
    '5a5a5a5a\n',
    '0x' + '1'.repeat(17) + '\n',
    'x'.repeat(5000),
  ]) {
    for (const request of ['type', 'key-return']) {
      const result = await device.runEntry(request, `${line}5\nhello`).finished;
      assert.equal(result.status, refused, `${request} ${JSON.stringify(line.slice(0, 30))}`);
      assert.match(result.stderr, /refused: (no|invalid) window/);
    }
  }

  const cases: [string, Buffer | string][] = [
    ['no length', ''],
    ['an empty length', '\nhello'],
    ['a length that is not a number', 'abc\nhello'],
    ['a negative length', '-5\nhello'],
    ['a length with leading zeros', '005\nhello'],
    ['a length in exponent form', '5e0\nhello'],
    ['a length with spaces', ' 5\nhello'],
    ['a length above the limit', `65537\n${'x'.repeat(65_537)}`],
    ['a huge length', '99999999999\nhello'],
    ['text shorter than announced', '10\nhello'],
    ['a NUL byte', Buffer.concat([Buffer.from('5\nab'), Buffer.from([0]), Buffer.from('cd')])],
    ['a newline', '5\nab\ncd'],
    ['a carriage return', '5\nab\rcd'],
    ['a tab', '5\nab\tcd'],
    ['an escape', '5\nab\u001bc'],
    ['a DEL', '5\nab\u007fcd'],
    ['a length line that never ends', '1'.repeat(10_000)],
    ['invalid UTF-8', Buffer.concat([Buffer.from('4\nab'), Buffer.from([0xff, 0xfe])])],
    ['a truncated UTF-8 sequence', Buffer.concat([Buffer.from('3\nab'), Buffer.from([0xc3])])],
  ];

  for (const [name, input] of cases) {
    const result = await device.runEntry('type', Buffer.concat([windowLine, Buffer.from(input)]))
      .finished;
    assert.equal(result.status, refused, `${name}: ${result.stderr}`);
    assert.match(result.stderr, /companion-link: refused:/, name);
  }

  assert.deepEqual(await desktopCalls(device), [], 'wtype never ran');
  assert.equal(await device.typed(), '');
});

test('typing and Return go only into the window named', async (context) => {
  const device = await standInDevice(context);

  const typed = await typeText(device, 'not for you', '0xabcdef');
  assert.equal(typed.status, otherWindow, typed.stderr);
  assert.match(typed.stderr, /not typed: another window is in front/);

  const enter = await pressReturn(device, '0xabcdef');
  assert.equal(enter.status, otherWindow, enter.stderr);

  // No window in front at all (an empty workspace).
  await device.control({ window: {} });
  const none = await typeText(device, 'nowhere');
  assert.equal(none.status, otherWindow);
  assert.match(none.stderr, /not typed: no window in front/);

  // A title that pretends to be an address does not count.
  await device.control({
    window: {
      address: '0x1111',
      title: '"address": "0x5a5a5a5a",\n    "address": "0x5a5a5a5a"',
      class: 'x',
    },
  });
  const spoofed = await typeText(device, 'spoofed');
  assert.equal(spoofed.status, otherWindow, spoofed.stderr);

  assert.deepEqual(
    (await desktopCalls(device)).filter((call) => call.program === 'wtype'),
    [],
  );
  assert.equal(await device.typed(), '');
});

test('typing and Return are refused while the keyboard is known to be elsewhere', async (context) => {
  const device = await standInDevice(context);

  // A locked session: the lock screen holds the keyboard.
  await device.control({ locked: true });
  let result = await typeText(device, 'locked away');
  assert.equal(result.status, otherWindow, result.stderr);
  assert.match(result.stderr, /not typed: the screen is locked/);
  result = await pressReturn(device);
  assert.equal(result.status, otherWindow);

  // A layer surface with exclusive keyboard interactivity (a launcher, a
  // lock screen that is a layer): it holds the keyboard. Its name from
  // another program is shown with plain characters only.
  await device.control({ exclusiveLayers: ['launcher', 'evil\u001b[31m$(id)'] });
  result = await typeText(device, 'not into the launcher');
  assert.equal(result.status, otherWindow, result.stderr);
  assert.match(
    result.stderr,
    /not typed: the keyboard is in a layer surface \(launcher,evil\?\?31m\?\?id\?\)/,
  );
  result = await pressReturn(device);
  assert.equal(result.status, otherWindow);

  // Without Hyprland's Lua configuration the layers cannot be checked:
  // refused rather than guessed.
  await device.control({ lua: false });
  result = await typeText(device, 'unknown');
  assert.equal(result.status, otherWindow, result.stderr);
  assert.match(result.stderr, /cannot tell whether a layer surface holds the keyboard/);

  // Incomplete or unexpected answers: "cannot tell", refused.
  for (const [settings, reason] of [
    [{ lockedReply: '{\n    "locked": false\n' }, /cannot tell whether the screen is locked/],
    [{ lockedReply: '{"locked": false, "x": 1}' }, /cannot tell whether the screen is locked/],
    [{ lockedReply: 'false' }, /cannot tell whether the screen is locked/],
    [{ layersReply: 'unknown\n' }, /cannot tell whether a layer surface/],
    [{ layersReply: '0:junk\n' }, /cannot tell whether a layer surface/],
    [{ layersReply: '0:\n0:\n' }, /cannot tell whether a layer surface/],
    [{ layersReply: '' }, /cannot tell whether a layer surface/],
    [{ layersReply: '01:x\n' }, /cannot tell whether a layer surface/],
  ] as const) {
    await device.control(settings);
    result = await typeText(device, 'unclear');
    assert.equal(result.status, otherWindow, `${JSON.stringify(settings)}: ${result.stderr}`);
    assert.match(result.stderr, reason, JSON.stringify(settings));
  }

  assert.deepEqual(
    (await desktopCalls(device)).filter((call) => call.program === 'wtype'),
    [],
  );
  assert.equal(await device.typed(), '');

  // Nothing known elsewhere: typed. (A layer surface with on-demand keyboard
  // interactivity that holds the keyboard cannot be seen: known limit.)
  await device.control({});
  result = await typeText(device, 'typed');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(await device.typed(), 'typed');
});

test("a launched program's own 64, 65 or 69 never reads as 'nothing typed'", async (context) => {
  const device = await standInDevice(context);
  const { readFile: read, writeFile: write } = await import('node:fs/promises');
  // A wtype wrapper that types, then exits with a status of the script's own.
  const wrapper = join(device.programs, 'wtype');
  const original = await read(wrapper, 'utf8');
  for (const status of [64, 65, 69]) {
    await write(wrapper, original.replace('exec ', '').trimEnd() + `\nexit ${status}\n`, {
      mode: 0o755,
    });
    const result = await pressReturn(device);
    assert.equal(result.status, 1, `wrapper status ${status}: ${result.stderr}`);
  }
  assert.equal(await device.typed(), '⏎⏎⏎', 'Return was pressed each time');
});

test('without a UTF-8 locale on the device, only ASCII text is typed', async (context) => {
  const device = await standInDevice(context);
  const { writeFile: write } = await import('node:fs/promises');
  // A device whose `locale -a` lists no UTF-8 locale.
  await write(join(device.programs, 'locale'), "#!/bin/sh\nprintf 'C\\nPOSIX\\n'\n", {
    mode: 0o755,
  });

  let result = await typeText(device, 'Grüße');
  assert.equal(result.status, otherWindow, result.stderr);
  assert.match(result.stderr, /no UTF-8 locale \(install one, for example C\.UTF-8\)/);
  assert.equal(await device.typed(), '');

  result = await typeText(device, 'plain ascii');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(await device.typed(), 'plain ascii');
  const call = (await device.calls()).filter((entry) => entry.program === 'wtype').at(-1);
  assert.equal(call?.environment.LC_ALL, 'C');
});

test('text beyond ASCII is typed under a UTF-8 locale, as the real wtype needs', async (context) => {
  const device = await standInDevice(context);
  for (const text of ['ü é ë', 'Grüße, 中文', '👋🏽']) {
    const result = await typeText(device, text);
    assert.equal(result.status, 0, `${text}: ${result.stderr}`);
  }
  assert.equal(await device.typed(), 'ü é ë' + 'Grüße, 中文' + '👋🏽');

  // The stand-in fails like the real wtype under the C locale.
  const { execFile } = await import('node:child_process');
  const failed = await new Promise<{ code: number | null; stderr: string }>((resolve) => {
    execFile(
      join(device.programs, 'wtype'),
      ['-d', '1', '--', 'ü'],
      { env: { PATH: device.path, LC_ALL: 'C' } },
      (error, _stdout, stderr) => resolve({ code: error ? (error.code as number) : 0, stderr }),
    );
  });
  assert.equal(failed.code, 1);
  assert.match(failed.stderr, /Failed to deencode input argv/);
});

test('every program on the device has a time limit', async (context) => {
  const device = await standInDevice(context);

  // A query: hyprctl that hangs is ended after ten seconds.
  await device.control({ slowMs: { hyprctl: 60_000 } });
  const start = performance.now();
  const slow = await query(device, 'monitors');
  assert.equal(slow.status, 124, slow.stderr);
  assert.match(slow.stderr, /did not finish in time/);
  assert.ok(performance.now() - start < 13_000);

  // Return that hangs is stopped after five seconds, even with the input open.
  await device.control({ slowMs: { wtype: 60_000 } });
  const enter = await pressReturn(device);
  assert.equal(enter.status, 124, enter.stderr);
  assert.match(enter.stderr, /did not finish in time/);

  await eventually(
    async () => (await device.programsRunning()).length === 0,
    20_000,
    'no program left',
  );
  assert.equal(await device.typed(), '');
});

test('a keyboard request whose input already ended starts nothing', async (context) => {
  const device = await standInDevice(context);

  // The listener cancelled while the device was checking the window: the
  // input has ended before the keyboard program would start.
  await device.control({ slowMs: { hyprctl: 300 } });
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const enter = await device.runEntry('key-return', windowLine).finished;
    assert.equal(enter.status, stopped, enter.stderr);
    const typed = await device.runEntry('type', typingInput('never')).finished;
    assert.equal(typed.status, stopped, typed.stderr);
  }
  assert.deepEqual(
    (await desktopCalls(device)).filter((call) => call.program === 'wtype'),
    [],
  );
  assert.equal(await device.typed(), '');
});

test('a NUL byte in a header line is refused, not dropped', async (context) => {
  const device = await standInDevice(context);
  const nul = Buffer.from([0]);

  const window = await device.runEntry(
    'key-return',
    Buffer.concat([Buffer.from('0x5a5a'), nul, Buffer.from('5a5a\n')]),
  ).finished;
  assert.equal(window.status, refused);
  assert.match(window.stderr, /invalid window/);

  const length = await device.runEntry(
    'type',
    Buffer.concat([windowLine, Buffer.from('1'), nul, Buffer.from('1\nhello world')]),
  ).finished;
  assert.equal(length.status, refused);
  assert.match(length.stderr, /invalid text length/);

  const rectangle = await device.runEntry(
    'screenshot',
    Buffer.concat([Buffer.from('1 0 0 1'), nul, Buffer.from('0 10\n')]),
  ).finished;
  assert.equal(rectangle.status, refused);
  assert.deepEqual(await desktopCalls(device), []);
});

test('the display and the Hyprland instance are one session', async (context) => {
  const device = await standInDevice(context);
  const instance = join(device.runtime, 'hypr', 'stand-in-signature');
  await mkdir(instance, { recursive: true });

  // The instance's lock file names its display: it must agree with systemd's.
  await writeFile(join(instance, 'hyprland.lock'), '4242\nwayland-2\n');
  let result = await query(device, 'activewindow');
  assert.equal(result.status, noSession, result.stderr);
  assert.match(result.stderr, /WAYLAND_DISPLAY does not belong to the Hyprland instance/);

  await writeFile(join(instance, 'hyprland.lock'), '4242\nwayland-1\n');
  result = await query(device, 'activewindow');
  assert.equal(result.status, 0, result.stderr);

  // systemd knows only the instance: its lock file supplies the display.
  await device.control({ environment: ['HYPRLAND_INSTANCE_SIGNATURE=stand-in-signature'] });
  await writeFile(join(instance, 'hyprland.lock'), '4242\nwayland-7\n');
  result = await query(device, 'activewindow');
  assert.equal(result.status, 0, result.stderr);
  assert.equal((await device.calls()).at(-1)?.environment.WAYLAND_DISPLAY, 'wayland-7');

  // A signature that is not a plain name is not used as a path.
  await device.control({
    environment: ['WAYLAND_DISPLAY=wayland-1', 'HYPRLAND_INSTANCE_SIGNATURE=../../etc'],
  });
  result = await query(device, 'activewindow');
  assert.equal(result.status, noSession);
});

test('the focus check before typing is stopped too when the input ends', async (context) => {
  const device = await standInDevice(context);
  // The compositor hangs while the device checks the window in front.
  await device.control({ slowMs: { hyprctl: 60_000 } });

  for (const request of ['key-return', 'type']) {
    const input = request === 'type' ? typingInput('never typed') : windowLine;
    const running = device.runEntry(request, input, {}, { keepOpen: true });
    await eventually(async () => (await device.programsRunning()).length > 0, 20_000, 'hyprctl');
    const endedAt = performance.now();
    running.child.stdin!.end();
    const result = await running.finished;

    assert.equal(result.status, stopped, `${request}: ${result.stderr}`);
    assert.ok(performance.now() - endedAt < 5000, 'not after the time limit');
    await eventually(
      async () => (await device.programsRunning()).length === 0,
      10_000,
      'no hyprctl',
    );
  }
  assert.deepEqual(
    (await desktopCalls(device)).filter((call) => call.program === 'wtype'),
    [],
  );
  assert.equal(await device.typed(), '');
});

test('Return is stopped when the input ends before it is pressed', async (context) => {
  const device = await standInDevice(context);
  await device.control({ slowMs: { wtype: 60_000 } });

  const enter = device.runEntry('key-return', windowLine, {}, { keepOpen: true });
  await eventually(async () => (await device.calls()).some((call) => call.program === 'wtype'));
  enter.child.stdin!.end();
  const result = await enter.finished;
  assert.equal(result.status, stopped, result.stderr);
  assert.deepEqual(await device.programsRunning(), []);
  assert.equal(await device.typed(), '', 'Return was not pressed');
});

test('typing stops when the input ends before typing does', async (context) => {
  const device = await standInDevice(context);
  await device.control({ typeDelayMs: 40 });
  const text = 'abcdefghijklmnopqrstuvwxyz'.repeat(4);

  // The listener keeps the input open while typing runs, then goes away
  // (it gave up, or the link dropped): the input ends.
  const typing = device.runEntry('type', typingInput(text), {}, { keepOpen: true });
  await eventually(async () => (await device.typed()).length > 3, 20_000, 'some typing');
  typing.child.stdin!.end();
  const result = await typing.finished;

  assert.equal(result.status, stopped, result.stderr);
  assert.match(result.stderr, /stopped: the server went away/);
  assert.deepEqual(await device.programsRunning(), [], 'wtype has ended');

  const typed = await device.typed();
  assert.ok(typed.length > 3 && typed.length < text.length, typed);
  assert.ok(text.startsWith(typed), 'what was typed is the start of the text');

  // Input that ends right after the text: typing is stopped at once.
  const before = typed.length;
  const ended = await device.runEntry('type', typingInput(text)).finished;
  assert.equal(ended.status, stopped, ended.stderr);
  assert.deepEqual(await device.programsRunning(), []);
  assert.ok((await device.typed()).length - before < text.length);

  // A byte after the text counts as the end: typing stops too.
  const extra = device.runEntry(
    'type',
    Buffer.concat([typingInput(text), Buffer.from('!')]),
    {},
    { keepOpen: true },
  );
  const extraResult = await extra.finished;
  assert.equal(extraResult.status, stopped, extraResult.stderr);
  assert.deepEqual(await device.programsRunning(), []);
});

test('typing stops even when wtype is a wrapper that starts the writer as a child', async (context) => {
  const device = await standInDevice(context);
  await device.control({ typeDelayMs: 40 });
  const { readFile: read, writeFile: write } = await import('node:fs/promises');

  // A wrapper that does not exec: the writer is its child, not itself.
  const wrapper = join(device.programs, 'wtype');
  const original = await read(wrapper, 'utf8');
  await write(wrapper, original.replace('exec ', '').trimEnd() + ' &\nwait\n', { mode: 0o755 });

  const text = 'abcdefghijklmnopqrstuvwxyz'.repeat(4);
  const typing = device.runEntry('type', typingInput(text), {}, { keepOpen: true });
  await eventually(async () => (await device.typed()).length > 3, 20_000, 'some typing');
  typing.child.stdin!.end();
  const result = await typing.finished;
  assert.equal(result.status, stopped, result.stderr);

  // The writer (the wrapper's child) has ended too: typing stopped.
  await eventually(
    async () => (await device.programsRunning()).length === 0,
    5000,
    'the writer to end',
  );
  const typed = await device.typed();
  assert.ok(typed.length < text.length, `${typed.length} characters`);
});

test('typing finishes and answers while the input stays open', async (context) => {
  const device = await standInDevice(context);
  await device.control({ typeDelayMs: 5 });

  const result = await typeText(device, 'complete text');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(await device.typed(), 'complete text');
  assert.deepEqual(await device.programsRunning(), []);
});

test('a program failure is passed on; 255 becomes 1', async (context) => {
  const device = await standInDevice(context);

  await device.control({ fail: { hyprctl: 'no compositor' } });
  const failed = await query(device, 'activewindow');
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /hyprctl: no compositor/);

  await device.control({ fail: { wtype: 'odd failure' }, status: { wtype: 255 } });
  const typed = await typeText(device, 'x');
  assert.equal(typed.status, 1, 'ssh reserves 255 for its own failures');
  const enter = await pressReturn(device);
  assert.equal(enter.status, 1);
});

test('session variables: from systemd, checked, or found by the socket', async (context) => {
  const device = await standInDevice(context);
  const activeWindow = async (environment: NodeJS.ProcessEnv = {}) =>
    device.runEntry('activewindow', '', environment, { keepOpen: true }).finished;
  const lastEnvironment = async () => (await device.calls()).at(-1)?.environment;

  // Missing: systemd has none and no Hyprland instance has a socket.
  await device.control({ environment: [] });
  let result = await activeWindow();
  assert.equal(result.status, noSession);
  assert.match(result.stderr, /no graphical session: HYPRLAND_INSTANCE_SIGNATURE not found/);

  // Values from the caller's environment are not trusted.
  result = await activeWindow({
    WAYLAND_DISPLAY: 'wayland-1',
    HYPRLAND_INSTANCE_SIGNATURE: 'stand-in-signature',
  });
  assert.equal(result.status, noSession);

  // Values with anything but plain characters are ignored.
  await device.control({
    environment: [
      'WAYLAND_DISPLAY=$(touch /tmp/never)',
      "HYPRLAND_INSTANCE_SIGNATURE=$'quoted'",
      'DBUS_SESSION_BUS_ADDRESS=unix:path=/x;id',
      'PATH=/evil',
      'LD_PRELOAD=/evil.so',
    ],
  });
  result = await activeWindow();
  assert.equal(result.status, noSession);

  // Only the display from systemd: the instance is still missing.
  await device.control({ environment: ['WAYLAND_DISPLAY=wayland-1'] });
  result = await activeWindow();
  assert.equal(result.status, noSession);
  assert.match(result.stderr, /HYPRLAND_INSTANCE_SIGNATURE not found/);

  // Found by its socket when exactly one instance has one; the display is
  // the one its lock file names.
  await device.control({ environment: [] });
  const instance = join(device.runtime, 'hypr', 'abc123_1700000000_42');
  await mkdir(instance, { recursive: true });
  await socketAt(context, join(instance, '.socket.sock'));
  await writeFile(join(instance, 'hyprland.lock'), '42\nwayland-3\n');
  await socketAt(context, join(device.runtime, 'bus'));
  // The switches belong to the login they were set in: set them in this one.
  await device.switchesIn('abc123_1700000000_42', 'allow', 'screen');
  result = await activeWindow();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(await lastEnvironment(), {
    LC_ALL: 'C',
    WAYLAND_DISPLAY: 'wayland-3',
    HYPRLAND_INSTANCE_SIGNATURE: 'abc123_1700000000_42',
    DBUS_SESSION_BUS_ADDRESS: `unix:path=${join(device.runtime, 'bus')}`,
    XDG_RUNTIME_DIR: device.runtime,
  });

  // Without a lock file naming its display: no proof, nothing runs.
  for (const lock of ['', '42\n', '42\nnot-a-display\n']) {
    await writeFile(join(instance, 'hyprland.lock'), lock);
    result = await activeWindow();
    assert.equal(result.status, noSession, JSON.stringify(lock));
    assert.match(result.stderr, /cannot tell which display belongs to the Hyprland instance/);
  }

  // Two instances with a socket: no guess.
  await writeFile(join(instance, 'hyprland.lock'), '42\nwayland-3\n');
  await socketAt(context, join(device.runtime, 'hypr', 'stand-in-signature', '.socket.sock'));
  result = await activeWindow();
  assert.equal(result.status, noSession);
  assert.match(result.stderr, /HYPRLAND_INSTANCE_SIGNATURE not found/);
});

test('through a real sshd: the forced command, and nothing else, runs', async (context) => {
  const rig = await linkedRig(context);
  const marker = join(rig.directory, 'pwned');

  const ready = await rig.sshRequest('hold').finished;
  assert.equal(ready.status, 0, ready.stderr);
  assert.equal(ready.stdout.toString(), 'companion-link ready with switches\n');

  const active = await rig.sshRequest('activewindow', '', true).finished;
  assert.equal(active.status, 0, active.stderr);
  assert.equal(JSON.parse(active.stdout.toString()).title, 'Stand-in window');

  // A shell command line, as an attacker with the key would send it: SSH
  // joins it into one string, the forced command refuses the whole string.
  const shell = await rig.sshRequest(`id; touch ${marker}`).finished;
  assert.equal(shell.status, refused);
  const split = await rig.sshRequest(`activewindow $(touch ${marker})`).finished;
  assert.equal(split.status, refused);

  const typed = await rig.sshRequest('type', typingInput(`$(touch ${marker})`), true).finished;
  assert.equal(typed.status, 0, typed.stderr);
  assert.equal(await rig.typed(), `$(touch ${marker})`);
  assert.equal(existsSync(marker), false);

  // No forwarding (`restrict`, and the Match block's DisableForwarding): a
  // valid reverse forward is refused by the device's sshd after
  // authentication ("remote port forwarding failed" can only come from the
  // authenticated server); ExitOnForwardFailure turns that refusal into an
  // exit before the request runs.
  const { spawn } = await import('node:child_process');
  const { collect } = await import('../linked-desktop-rig.ts');
  const { freePort } = await import('../remote-fixture.ts');
  const forwardAttempt = async () => {
    const forward = spawn(
      rig.ssh,
      [
        '-T',
        '-o',
        'BatchMode=yes',
        '-o',
        'ExitOnForwardFailure=yes',
        '-R',
        `127.0.0.1:${await freePort()}:127.0.0.1:${rig.sshdPort}`,
        '--',
        'companion-device-test',
        'activewindow',
      ],
      { stdio: ['pipe', 'pipe', 'pipe'] },
    );
    return collect(forward, '').finished;
  };
  // Through the forward, the device offers nothing but public keys: no
  // password or keyboard-interactive login for anyone who reaches the port.
  const password = spawn(
    rig.ssh,
    [
      '-T',
      '-o',
      'BatchMode=yes',
      '-o',
      'PubkeyAuthentication=no',
      '-o',
      'PreferredAuthentications=password,keyboard-interactive',
      '--',
      'companion-device-test',
      'activewindow',
    ],
    { stdio: ['pipe', 'pipe', 'pipe'] },
  );
  const passwordResult = await collect(password, '').finished;
  assert.equal(passwordResult.status, 255);
  assert.match(passwordResult.stderr, /Permission denied \(publickey\)/);

  const refusedForward = await forwardAttempt();
  assert.equal(refusedForward.status, 255, refusedForward.stderr);
  assert.match(refusedForward.stderr, /remote port forwarding failed/);
});

test("the guide's device Match block wins over permissive settings for the forward", async (context) => {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const run = promisify(execFile);

  const directory = await mkdtemp(join(tmpdir(), 'companion-linked-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  await run('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', join(directory, 'host')]);
  await run('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', join(directory, 'ca')]);
  const user = (await run('id', ['-un'])).stdout.trim();

  // A device whose SSH server is set up generously: other key sources, a
  // certificate authority, any environment variable, passwords.
  const config = join(directory, 'sshd_config');
  await writeFile(
    config,
    [
      `HostKey ${join(directory, 'host')}`,
      'PasswordAuthentication yes',
      'AcceptEnv *',
      `TrustedUserCAKeys ${join(directory, 'ca.pub')}`,
      'AuthorizedKeysCommand /usr/bin/true',
      'AuthorizedKeysCommandUser nobody',
      'AuthorizedPrincipalsFile /etc/ssh/principals',
      'AllowTcpForwarding yes',
      'ForceCommand internal-sftp',
      ...(await deviceMatchBlock(
        user,
        '.ssh/companion-link_authorized_keys',
        '/home/user/.local/bin/companion-link-entry',
      )),
      '',
    ].join('\n'),
  );

  const effective = async (address: string) => {
    const { stdout } = await run('/usr/sbin/sshd', [
      '-T',
      '-f',
      config,
      '-C',
      `addr=${address},user=${user},host=localhost,laddr=${address},lport=22`,
    ]);
    return sshdSettings(stdout);
  };

  for (const address of ['127.0.0.1', '::1']) {
    const settings = await effective(address);
    assert.equal(settings.get('allowusers'), user, address);
    assert.equal(settings.get('authenticationmethods'), 'publickey');
    assert.equal(settings.get('authorizedkeysfile'), '.ssh/companion-link_authorized_keys');
    assert.equal(settings.get('authorizedkeyscommand'), 'none');
    assert.equal(settings.get('authorizedprincipalsfile'), 'none');
    assert.equal(settings.get('trustedusercakeys'), 'none');
    assert.equal(settings.get('acceptenv'), 'COMPANION_LINK_ACCEPTS_NO_VARIABLES');
    // A ForceCommand of the whole device (file transfer) does not apply.
    assert.equal(settings.get('forcecommand'), '/home/user/.local/bin/companion-link-entry');
    assert.equal(settings.get('passwordauthentication'), 'no');
    assert.equal(settings.get('kbdinteractiveauthentication'), 'no');
    assert.equal(settings.get('disableforwarding'), 'yes');
    assert.equal(settings.get('permittty'), 'no');
  }

  // Other addresses keep the device's own settings: the block is only for
  // what arrives through the forward.
  const elsewhere = await effective('192.0.2.1');
  assert.equal(elsewhere.get('acceptenv'), '*');
  assert.equal(elsewhere.get('forcecommand'), 'internal-sftp');

  // The guide's checklist reads these same names (none hidden by a stray
  // space in its filter), ignoring case: newer OpenSSH prints capitals.
  const guide = await readFile(guidePath, 'utf8');
  const filter = /grep -i -E '\^\(([^)]*)\) '/.exec(guide);
  assert.ok(filter, 'the guide has the sshd -T filter');
  const names = filter[1].split('|');
  for (const name of [
    'allowusers',
    'authorizedkeyscommand',
    'trustedusercakeys',
    'acceptenv',
    'forcecommand',
    'disableforwarding',
  ]) {
    assert.ok(names.includes(name), name);
  }
  assert.ok(
    names.every((name) => /^[a-z]+$/.test(name)),
    names.join('|'),
  );
});

test('sshd -T output is read in both forms: lower-case names and capitals (OpenSSH 10)', () => {
  // A sample in the form newer OpenSSH versions print.
  const capitalised = [
    'AllowUsers testuser',
    'AllowTcpForwarding no',
    'PermitTTY no',
    'ForceCommand /home/user/.local/bin/companion-link-entry',
    'AuthorizedKeysFile .ssh/companion-link_authorized_keys',
    'ClientAliveInterval 15',
    '',
  ].join('\n');
  const lower = capitalised
    .split('\n')
    .map((line) => line.replace(/^\S+/, (name) => name.toLowerCase()))
    .join('\n');

  for (const output of [capitalised, lower]) {
    const settings = sshdSettings(output);
    assert.equal(settings.get('allowusers'), 'testuser');
    assert.equal(settings.get('allowtcpforwarding'), 'no');
    assert.equal(settings.get('permittty'), 'no');
    assert.equal(settings.get('forcecommand'), '/home/user/.local/bin/companion-link-entry');
    assert.equal(settings.get('authorizedkeysfile'), '.ssh/companion-link_authorized_keys');
    assert.equal(settings.get('clientaliveinterval'), '15');
  }
});
