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
//
// wtype "types" by appending each character to DEVICE_DIRECTORY/typed.txt as
// it goes, so a test can see how much was typed before it was stopped;
// `wtype -k Return` appends "⏎".

import { appendFileSync, existsSync, fstatSync, readFileSync, statSync } from 'node:fs';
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

log({
  program,
  args,
  inputIsNull: inputIsNull(),
  environment: {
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
} else if (program === 'hyprctl' && args[1] === 'activewindow') {
  // Pretty-printed with four spaces and the address first, as hyprctl does.
  process.stdout.write(JSON.stringify(settings.window ?? defaultWindow, null, 4));
} else if (program === 'hyprctl' && args[1] === 'monitors') {
  process.stdout.write(JSON.stringify(settings.monitors ?? defaultMonitors, null, 4));
} else if (program === 'grim') {
  const scale = Number(args[args.indexOf('-s') + 1]);
  const geometry = /(\d+)x(\d+)$/.exec(args[args.indexOf('-g') + 1]);
  const width = Math.max(1, Math.round(Number(geometry[1]) * scale));
  const height = Math.max(1, Math.round(Number(geometry[2]) * scale));
  process.stdout.write(png(width, height));
} else if (program === 'wtype' && args[0] === '-k') {
  appendFileSync(join(directory, 'typed.txt'), '⏎');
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
