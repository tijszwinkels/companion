// A stand-in for the desktop programs of a linked device (hyprctl, grim,
// wtype, and systemctl for the session variables), for the linked desktop
// tests (test/linked-desktop-rig.ts). Each program on the stand-in device is
// a small wrapper that runs this file with the device directory and the
// program's name first:
//
//   node stand-in.mjs DEVICE_DIRECTORY PROGRAM ARGUMENTS...
//
// Every call is written to DEVICE_DIRECTORY/calls.jsonl: the program, its
// arguments exactly as received, whether its standard input is /dev/null
// (the entry script gives programs nothing else), the session variables it was given and its process number; a second line when
// it finishes. It answers like the real program, from
// DEVICE_DIRECTORY/control.json when present:
//
//   window       the active window hyprctl reports (title may be hostile)
//   monitors     the monitors hyprctl reports
//   slowMs       { program: milliseconds } to wait before answering
//   fail         { program: "message" } to fail with status 1 (or `status`)
//   status       { program: number } exit status for `fail`
//   typeDelayMs  milliseconds between typed characters (wtype)
//   environment  the lines `systemctl --user show-environment` prints
//   locked       whether `hyprctl -j locked` reports a locked session
//   exclusiveLayers  namespaces of mapped layers with exclusive keyboard
//                interactivity (`hyprctl repl …`, as Hyprland's Lua answers)
//   lua          false: `hyprctl repl` answers as without the Lua config
//   lockedReply  the exact text `hyprctl -j locked` prints (overrides locked)
//   layersReply  the exact text `hyprctl repl …` prints (overrides the above)
//   clients      the windows `hyprctl -j clients` reports (default: the
//                active window only)
//   dispatchReply  what `hyprctl dispatch …` prints (default "ok")
//   pointerOffset  [dx, dy] added where a cursor move lands (a pointer that
//                does not end up where it was sent)
//   largePngAboveScale  grim adds 5 MiB to the PNG when its scale is above
//                this (a detailed window whose image is too large)
//
// `hyprctl dispatch` understands the two Lua forms the entry script sends:
// `hl.dsp.focus({ window = "address:0x…" })` makes that window of `clients`
// the active one (DEVICE_DIRECTORY/focused.json), and
// `hl.dsp.cursor.move({ x = X, y = Y })` moves the pointer
// (DEVICE_DIRECTORY/pointer.json, read by `hyprctl -j cursorpos`).
// `companion-link-pointer --check` answers ok; `--left` appends
// "click X,Y\n" (the pointer's position) to DEVICE_DIRECTORY/clicks.txt.
//
// Like the real wtype, the stand-in fails to read text beyond ASCII under a
// locale that is not UTF-8 ("Failed to deencode input argv", status 1).
//
// wtype "types" by appending each character to DEVICE_DIRECTORY/typed.txt as
// it goes, so a test can see how much was typed before it was stopped;
// `wtype -k Return` appends "⏎"; any other `wtype -M/-k/-m` call appends
// its arguments in brackets, for example "[-M ctrl -k l -m ctrl]".

import {
  appendFileSync,
  existsSync,
  fstatSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';

const [directory, program, ...args] = process.argv.slice(2);

function control() {
  const path = join(directory, 'control.json');
  if (!existsSync(path)) {
    return {};
  }
  return JSON.parse(readFileSync(path, 'utf8'));
}

const settings = control();

function log(entry) {
  appendFileSync(join(directory, 'calls.jsonl'), JSON.stringify(entry) + '\n');
}

function sleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

/** Whether standard input is /dev/null. It is never read: it may stay open. */
function inputIsNull() {
  const input = fstatSync(0);
  const devNull = statSync('/dev/null');
  return input.isCharacterDevice() && input.rdev === devNull.rdev;
}

const defaultWindow = {
  address: '0x5a5a5a5a',
  mapped: true,
  hidden: false,
  at: [100, 80],
  size: [800, 600],
  workspace: { id: 1, name: '1' },
  floating: false,
  monitor: 0,
  class: 'stand-in-editor',
  title: 'Stand-in window',
  pid: 4242,
};

/** A small JSON state file of the stand-in desktop, or undefined. */
function readState(name) {
  const path = join(directory, name);
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : undefined;
}

function writeState(name, value) {
  writeFileSync(join(directory, name), JSON.stringify(value));
}

/** The windows `hyprctl -j clients` reports. */
function clients() {
  return settings.clients ?? [settings.window ?? defaultWindow];
}

/** The active window: the one last focused, otherwise from control.json. */
function activeWindow() {
  const focused = readState('focused.json');
  if (focused !== undefined) {
    const window = clients().find((client) => client.address === focused.address);
    if (window !== undefined) {
      return window;
    }
  }
  return settings.window ?? defaultWindow;
}

/**
 * JSON as hyprctl prints it: four spaces, and a pair of numbers (`at`,
 * `size`) on one line, `"at": [100, 80],`. Only arrays that JSON.stringify
 * spread over lines are joined, and a JSON string never holds a line break,
 * so a title is never changed.
 */
function hyprctlJson(value) {
  const text = JSON.stringify(value, null, 4);
  return text.replace(/\[\n\s*(-?\d+),\n\s*(-?\d+)\n\s*\]/g, '[$1, $2]');
}

const defaultMonitors = [
  { id: 0, name: 'STAND-IN-1', x: 0, y: 0, width: 1920, height: 1080, scale: 1, transform: 0 },
];

/** A valid PNG of the given size: black, 8-bit RGB. */
function png(width, height) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const chunk = (type, data) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    // The CRC is not checked by Companion; a fixed value keeps this short.
    return Buffer.concat([length, Buffer.from(type, 'ascii'), data, Buffer.alloc(4)]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  const rows = Buffer.alloc((width * 3 + 1) * height);
  return Buffer.concat([
    signature,
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(rows)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** Whether the effective character locale is UTF-8 (LC_ALL, LC_CTYPE, LANG). */
function utf8Locale() {
  const name = process.env.LC_ALL || process.env.LC_CTYPE || process.env.LANG || 'C';
  return /utf-?8/i.test(name);
}

log({
  program,
  args,
  inputIsNull: inputIsNull(),
  environment: {
    LC_ALL: process.env.LC_ALL,
    WAYLAND_DISPLAY: process.env.WAYLAND_DISPLAY,
    HYPRLAND_INSTANCE_SIGNATURE: process.env.HYPRLAND_INSTANCE_SIGNATURE,
    DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS,
    XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR,
  },
  pid: process.pid,
  at: Date.now(),
});

const slow = settings.slowMs?.[program];
if (slow) {
  await sleep(slow);
}

const failure = settings.fail?.[program];
if (failure !== undefined) {
  process.stderr.write(`${program}: ${failure}\n`);
  log({ program, finished: true, pid: process.pid, status: settings.status?.[program] ?? 1 });
  process.exit(settings.status?.[program] ?? 1);
}

if (program === 'systemctl') {
  const lines = settings.environment ?? [
    'WAYLAND_DISPLAY=wayland-1',
    'HYPRLAND_INSTANCE_SIGNATURE=stand-in-signature',
    'DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1000/bus',
  ];
  process.stdout.write(lines.map((line) => line + '\n').join(''));
} else if (program === 'hyprctl' && args[0] === '-j' && args[1] === 'locked') {
  if (settings.lockedReply !== undefined) {
    process.stdout.write(settings.lockedReply);
  } else {
    process.stdout.write(`\n{\n    "locked": ${settings.locked === true}\n}\n`);
  }
} else if (program === 'hyprctl' && args[0] === 'repl') {
  if (settings.layersReply !== undefined) {
    process.stdout.write(settings.layersReply);
  } else if (settings.lua === false) {
    process.stdout.write('eval is only supported with the lua config manager\n');
  } else {
    const names = settings.exclusiveLayers ?? [];
    process.stdout.write(`${names.length}:${names.join(',')}\n`);
  }
} else if (program === 'hyprctl' && args[1] === 'activewindow') {
  process.stdout.write(hyprctlJson(activeWindow()));
} else if (program === 'hyprctl' && args[1] === 'clients') {
  process.stdout.write(hyprctlJson(clients()));
} else if (program === 'hyprctl' && args[1] === 'cursorpos') {
  const pointer = readState('pointer.json') ?? { x: 0, y: 0 };
  process.stdout.write(`{\n    "x": ${pointer.x},\n    "y": ${pointer.y}\n}\n`);
} else if (program === 'hyprctl' && args[0] === 'dispatch') {
  const focus = /^hl\.dsp\.focus\(\{ window = "address:(0x[0-9a-f]+)" \}\)$/.exec(args[1]);
  const move = /^hl\.dsp\.cursor\.move\(\{ x = (-?[0-9]+), y = (-?[0-9]+) \}\)$/.exec(args[1]);
  if (args.length !== 2 || (!focus && !move)) {
    process.stdout.write('error: not understood by the stand-in\n');
  } else {
    if (focus) {
      writeState('focused.json', { address: focus[1] });
    } else {
      const [dx, dy] = settings.pointerOffset ?? [0, 0];
      writeState('pointer.json', { x: Number(move[1]) + dx, y: Number(move[2]) + dy });
    }
    process.stdout.write(settings.dispatchReply ?? 'ok\n');
  }
} else if (program === 'companion-link-pointer' && args[0] === '--check') {
  process.stdout.write('ok\n');
} else if (program === 'companion-link-pointer' && args[0] === '--left') {
  const pointer = readState('pointer.json') ?? { x: 0, y: 0 };
  appendFileSync(join(directory, 'clicks.txt'), `click ${pointer.x},${pointer.y}\n`);
} else if (program === 'hyprctl' && args[1] === 'monitors') {
  process.stdout.write(JSON.stringify(settings.monitors ?? defaultMonitors, null, 4));
} else if (program === 'grim') {
  const scale = Number(args[args.indexOf('-s') + 1]);
  const geometry = /(\d+)x(\d+)$/.exec(args[args.indexOf('-g') + 1]);
  const width = Math.max(1, Math.round(Number(geometry[1]) * scale));
  const height = Math.max(1, Math.round(Number(geometry[2]) * scale));
  const image = png(width, height);
  if (settings.largePngAboveScale !== undefined && scale > settings.largePngAboveScale) {
    process.stdout.write(Buffer.concat([image, Buffer.alloc(5 * 1024 * 1024, 7)]));
  } else {
    process.stdout.write(image);
  }
} else if (program === 'wtype' && args.length === 2 && args[0] === '-k' && args[1] === 'Return') {
  appendFileSync(join(directory, 'typed.txt'), '⏎');
} else if (program === 'wtype' && (args[0] === '-k' || args[0] === '-M')) {
  appendFileSync(join(directory, 'typed.txt'), `[${args.join(' ')}]`);
} else if (program === 'wtype' && !utf8Locale() && /[^\u0000-\u007f]/.test(args.join(''))) {
  // The real wtype decodes its argument with the C library's locale.
  process.stderr.write('Failed to deencode input argv\n');
  log({ program, finished: true, pid: process.pid, status: 1 });
  process.exit(1);
} else if (program === 'wtype') {
  const text = args[args.indexOf('--') + 1];
  const typed = join(directory, 'typed.txt');
  const pause = settings.typeDelayMs ?? 0;
  if (pause === 0) {
    appendFileSync(typed, text);
  } else {
    for (const character of text) {
      appendFileSync(typed, character);
      await sleep(pause);
    }
  }
}

log({ program, finished: true, pid: process.pid, status: 0 });
