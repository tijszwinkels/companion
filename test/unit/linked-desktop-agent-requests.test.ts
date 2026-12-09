// The request words the agents' desktop tools added (clients, focus, click,
// key), on both sides of the link:
//
// - the device's entry script: the exact programs and arguments each one
//   runs, its checks before acting (window in front, point inside it,
//   pointer where it was moved, the keyboard not taken), and hostile values
//   refused before anything runs;
// - the listener's checks (src/linked-desktop/agent-requests.ts): what a call
//   from the bridge may become, byte for byte, and what is refused.
//
// The entry script runs as sshd would run it, against the stand-in device
// (test/linked-desktop-rig.ts), with both switches on.

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';

import { agentLinkRequest } from '../../src/linked-desktop/agent-requests.ts';
import { standInDevice, type StandInDevice } from '../linked-desktop-rig.ts';

const refused = 64;
const otherWindow = 65;

/** The stand-in's window in front: at 100,80, 800x600. */
const window = '0x5a5a5a5a';

function ask(device: StandInDevice, word: string, input: string) {
  return device.runEntry(word, input, {}, { keepOpen: true }).finished;
}

/** The desktop programs' calls, as program and arguments. */
async function programCalls(device: StandInDevice): Promise<string[][]> {
  const calls = await device.calls();
  return calls
    .filter((call) => call.program !== 'systemctl')
    .map((call) => [call.program, ...call.args]);
}

async function clicks(device: StandInDevice): Promise<string> {
  const path = join(device.device, 'clicks.txt');
  return existsSync(path) ? readFile(path, 'utf8') : '';
}

/** The Lua code the entry script sends with `hyprctl repl` (fixed). */
const exclusiveLayersLua =
  'local names = {} for _, layer in ipairs(hl.get_layers()) do if type(layer.mapped) ~= "boolean" or type(layer.interactivity) ~= "number" then return "unknown" end if layer.mapped and layer.interactivity == 1 then names[#names + 1] = tostring(layer.namespace) end end return #names .. ":" .. table.concat(names, ",")';

/** The fixed checks before an acting request: lock, layers, window in front. */
const keyboardChecks = (lua: string) => [
  ['hyprctl', '-j', 'locked'],
  ['hyprctl', 'repl', lua],
  ['hyprctl', '-j', 'activewindow'],
];

test('clients and focus run exactly their programs; focus re-renders the address', async (context) => {
  const device = await standInDevice(context);

  let result = await ask(device, 'clients', '');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout.toString())[0].address, window);

  // The address is printed again by the script (0x%x of the number): upper
  // case and leading zeros are normalised, nothing else is copied.
  for (const given of [window, '0x5A5A5A5A', '0x0005a5a5a5a']) {
    await rm(join(device.device, 'calls.jsonl'), { force: true });
    result = await ask(device, 'focus', `${given}\n`);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.toString(), 'ok\n');
    assert.deepEqual(await programCalls(device), [
      ['hyprctl', '-j', 'locked'],
      ['hyprctl', 'repl', exclusiveLayersLua],
      ['hyprctl', 'dispatch', `hl.dsp.focus({ window = "address:${window}" })`],
    ]);
  }

  // Hostile or impossible addresses: refused before anything runs.
  await rm(join(device.device, 'calls.jsonl'), { force: true });
  for (const hostile of [
    '0x0\n',
    '0x\n',
    '0x5a5a5a5a" }) os.execute("id") --\n',
    '0x5a5a5a5a5a5a5a5a\n', // 16 digits: more than a positive bash integer may hold
    '5a5a5a5a\n',
    '0x5a5a5a5a \n',
    '$(id)\n',
    '0x5a5a\u00005a\n',
    '',
  ]) {
    result = await ask(device, 'focus', hostile);
    assert.equal(result.status, refused, JSON.stringify(hostile));
  }
  assert.deepEqual(await programCalls(device), []);

  // Not while the screen is locked or an exclusive layer holds the keyboard.
  for (const [settings, message] of [
    [{ locked: true }, /not focused: the screen is locked/],
    [{ exclusiveLayers: ['launcher'] }, /not focused: the keyboard is in a layer surface/],
  ] as const) {
    await device.control(settings);
    result = await ask(device, 'focus', `${window}\n`);
    assert.equal(result.status, otherWindow);
    assert.match(result.stderr, message);
  }
  const dispatched = (await programCalls(device)).filter((call) => call[1] === 'dispatch');
  assert.deepEqual(dispatched, []);
});

test('click: the window, the point and the pointer are checked; then one click', async (context) => {
  const device = await standInDevice(context);

  // A point inside the window (100,80 800x600): moved there, checked,
  // clicked. The Lua holds the numbers the script printed itself.
  const rectangle = '100 80 800 600';
  let result = await ask(device, 'click', `${window}\n110 100\n${rectangle}\n`);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(await clicks(device), 'click 110,100\n');
  const pointer = join(device.directory, 'companion-link-pointer');
  assert.deepEqual(await programCalls(device), [
    ...keyboardChecks(exclusiveLayersLua),
    ['hyprctl', '-j', 'activewindow'],
    ['companion-link-pointer', '--check'],
    ['hyprctl', 'dispatch', 'hl.dsp.cursor.move({ x = 110, y = 100 })'],
    ...keyboardChecks(exclusiveLayersLua),
    ['hyprctl', '-j', 'activewindow'],
    ['hyprctl', '-j', 'cursorpos'],
    ['companion-link-pointer', '--left'],
  ]);
  assert.ok(existsSync(pointer));

  // Refused before the pointer moves: another window, the window moved or
  // resized since the screenshot, a locked screen, an exclusive layer.
  const refusals: [string, Record<string, unknown>, string, RegExp][] = [
    ['another window', {}, `0x1234\n110 100\n${rectangle}\n`, /another window is in front/],
    [
      'the window moved',
      {},
      `${window}\n110 100\n101 80 800 600\n`,
      /the window moved or changed size/,
    ],
    [
      'the window resized',
      {},
      `${window}\n110 100\n100 80 800 601\n`,
      /the window moved or changed size/,
    ],
    [
      'a locked screen',
      { locked: true },
      `${window}\n110 100\n${rectangle}\n`,
      /not clicked: the screen is locked/,
    ],
    [
      'an exclusive layer',
      { exclusiveLayers: ['launcher'] },
      `${window}\n110 100\n${rectangle}\n`,
      /not clicked: the keyboard is in a layer surface/,
    ],
  ];
  for (const [name, settings, input, message] of refusals) {
    await device.control(settings);
    await rm(join(device.device, 'calls.jsonl'), { force: true });
    result = await ask(device, 'click', input);
    assert.equal(result.status, otherWindow, name);
    assert.match(result.stderr, message, name);
    const programs = (await programCalls(device)).map((call) => call.slice(0, 2).join(' '));
    assert.ok(!programs.includes('hyprctl dispatch'), name);
    assert.ok(!programs.includes('companion-link-pointer --left'), name);
  }

  // The pointer did not land where it was sent: no click.
  await device.control({ pointerOffset: [1, 0] });
  result = await ask(device, 'click', `${window}\n110 100\n${rectangle}\n`);
  assert.equal(result.status, otherWindow);
  assert.match(result.stderr, /the pointer is not where it was moved/);

  // A window title that spoofs "at" and "size" lines cannot move the
  // rectangle: titles are JSON strings and never start a line.
  await device.control({
    window: {
      address: window,
      title: 'x",\n"at": [0, 0],\n"size": [9999, 9999],\n"y": "',
      at: [100, 80],
      size: [800, 600],
      mapped: true,
      class: 'stand-in-editor',
      pid: 4242,
    },
  });
  result = await ask(device, 'click', `${window}\n5 5\n0 0 9999 9999\n`);
  assert.equal(result.status, otherWindow);
  assert.match(result.stderr, /the window moved or changed size/);
  assert.equal(await clicks(device), 'click 110,100\n');

  // Hostile points: refused before anything runs.
  await device.control({});
  await rm(join(device.device, 'calls.jsonl'), { force: true });
  for (const point of [
    '110 100; id',
    '0110 100',
    '110 0100',
    '-0 5',
    '1e3 5',
    '110  100',
    '110,100',
    '999999 1',
    '$(id) 1',
    '110',
    '',
  ]) {
    result = await ask(device, 'click', `${window}\n${point}\n${rectangle}\n`);
    assert.equal(result.status, refused, point);
  }
  // Hostile or impossible rectangles, and points outside the rectangle.
  for (const [point, box] of [
    ['110 100', '100 80 800'],
    ['110 100', '100 80 800 0'],
    ['110 100', '100 80 800 600; id'],
    ['110 100', '0100 80 800 600'],
    ['99 100', rectangle],
    ['110 680', rectangle],
  ]) {
    result = await ask(device, 'click', `${window}\n${point}\n${box}\n`);
    assert.equal(result.status, refused, `${point} / ${box}`);
  }
  assert.deepEqual(await programCalls(device), []);

  // No pointer helper beside the entry script: nothing moves.
  await rm(pointer);
  result = await ask(device, 'click', `${window}\n110 100\n${rectangle}\n`);
  assert.equal(result.status, otherWindow);
  assert.match(result.stderr, /no pointer helper on this computer/);
  const programs = (await programCalls(device)).map((call) => call.slice(0, 2).join(' '));
  assert.ok(!programs.includes('hyprctl dispatch'));
});

test('key: a fixed list, mapped by the script to wtype arguments', async (context) => {
  const device = await standInDevice(context);

  const accepted: [string, string[]][] = [
    ['Return', ['-k', 'Return']],
    ['ctrl+l', ['-M', 'ctrl', '-k', 'l', '-m', 'ctrl']],
    ['ctrl+shift+t', ['-M', 'ctrl', '-M', 'shift', '-k', 't', '-m', 'shift', '-m', 'ctrl']],
    ['super+alt+F12', ['-M', 'logo', '-M', 'alt', '-k', 'F12', '-m', 'alt', '-m', 'logo']],
    ['Page_Down', ['-k', 'Page_Down']],
    ['shift+Tab', ['-M', 'shift', '-k', 'Tab', '-m', 'shift']],
    ['slash', ['-k', 'slash']],
  ];
  for (const [keys, args] of accepted) {
    await rm(join(device.device, 'calls.jsonl'), { force: true });
    const result = await ask(device, 'key', `${window}\n${keys}\n`);
    assert.equal(result.status, 0, `${keys}: ${result.stderr}`);
    const calls = await programCalls(device);
    assert.deepEqual(calls.at(-1), ['wtype', ...args], keys);
  }

  // Refused before anything runs.
  await rm(join(device.device, 'calls.jsonl'), { force: true });
  for (const keys of [
    'ctrl+ctrl+l',
    'ctrl+L',
    'hyper+x',
    'ctrl+',
    '+l',
    'Return;id',
    '$(id)',
    'a b',
    'ctrl+shift+alt+super+x',
    'F13',
    'Return\u0000',
    '-k',
    '',
  ]) {
    const result = await ask(device, 'key', `${window}\n${keys}\n`);
    assert.equal(result.status, refused, JSON.stringify(keys));
  }
  assert.deepEqual(await programCalls(device), []);

  // A layer surface's name (what is open on the screen) is told only to a
  // server that may look: with input on and the screen off, not.
  await device.control({ exclusiveLayers: ['secret-launcher'] });
  let refusedKey = await ask(device, 'key', `${window}\nReturn\n`);
  assert.match(refusedKey.stderr, /\(secret-launcher\)/);
  assert.equal((await device.switches('deny', 'screen')).status, 0);
  refusedKey = await ask(device, 'key', `${window}\nReturn\n`);
  assert.equal(refusedKey.status, otherWindow);
  assert.equal(
    refusedKey.stderr,
    'companion-link: not pressed: the keyboard is in a layer surface\n',
  );
  await device.control({});
  assert.equal((await device.switches('allow', 'screen')).status, 0);

  // Only into the window named.
  const result = await ask(device, 'key', '0x1234\nReturn\n');
  assert.equal(result.status, otherWindow);
  assert.match(result.stderr, /not pressed: another window is in front/);
});

test('the listener sends exactly these bytes for a call, or refuses it', () => {
  const text = (call: Record<string, unknown>) => {
    const request = agentLinkRequest(call);
    return [request.word, request.input.toString('utf8'), request.keepInputOpen];
  };

  assert.deepEqual(text({ request: 'clients' }), ['clients', '', true]);
  assert.deepEqual(text({ request: 'activewindow', method: 'linked-desktop', requestId: 'x' }), [
    'activewindow',
    '',
    true,
  ]);
  assert.deepEqual(text({ request: 'focus', window }), ['focus', `${window}\n`, true]);
  assert.deepEqual(text({ request: 'click', window, x: -20, y: 0, region: '-30,0 800x600' }), [
    'click',
    `${window}\n-20 0\n-30 0 800 600\n`,
    true,
  ]);
  assert.deepEqual(text({ request: 'click', window, x: -0, y: 5, region: '0,0 10x10' }), [
    'click',
    `${window}\n0 5\n0 0 10 10\n`,
    true,
  ]);
  assert.deepEqual(text({ request: 'key', window, keys: 'ctrl+l' }), [
    'key',
    `${window}\nctrl+l\n`,
    true,
  ]);
  assert.deepEqual(text({ request: 'type', window, text: 'héllo' }), [
    'type',
    `${window}\n6\nhéllo`,
    true,
  ]);
  assert.deepEqual(text({ request: 'screenshot', scale: '0.5', region: '-10,20 800x600' }), [
    'screenshot',
    '0.5 -10 20 800 600\n',
    true,
  ]);

  const refusedCalls: Record<string, unknown>[] = [
    {},
    { request: 'hold' },
    { request: 'key-return', window },
    { request: 'shell', command: 'id' },
    { request: 'clients', extra: 1 },
    { request: 'focus', window: '0x0' },
    { request: 'focus', window: `${window}\n` },
    { request: 'focus', window: '0x5a5a5a5a5a5a5a5a' },
    { request: 'focus', window: 1 },
    { request: 'click', window, x: 1.5, y: 1, region: '0,0 10x10' },
    { request: 'click', window, x: '1', y: 1, region: '0,0 10x10' },
    { request: 'click', window, x: 100_000, y: 1, region: '0,0 10x10' },
    { request: 'click', window, x: 1, region: '0,0 10x10' },
    { request: 'click', window, x: 1, y: 1 },
    { request: 'click', window, x: 10, y: 1, region: '0,0 10x10' },
    { request: 'click', window, x: 1, y: 1, region: '00,0 10x10' },
    { request: 'click', window, x: 1, y: 1, region: '0,0 10x10\n' },
    { request: 'key', window, keys: 'ctrl+ctrl+l' },
    { request: 'key', window, keys: 'ctrl+l\nReturn' },
    { request: 'key', window, keys: 'Return;id' },
    { request: 'type', window, text: '' },
    { request: 'type', window, text: 'line\nbreak' },
    { request: 'type', window, text: 'x'.repeat(4001) },
    { request: 'type', text: 'no window' },
    { request: 'screenshot', scale: '2', region: '0,0 800x600' },
    { request: 'screenshot', scale: '1', region: '0,0 1920x1080' },
    { request: 'screenshot', scale: '1', region: '0,0 800x600; id' },
  ];
  for (const call of refusedCalls) {
    assert.throws(() => agentLinkRequest(call), Error, JSON.stringify(call));
  }
});
