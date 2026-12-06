/**
 * Linked desktop timing: `npm run linked-desktop:measure`.
 *
 * Measures, on this machine, the two functions of the linked desktop with
 * the same stand-in device programs called two ways:
 *
 *   - locally, as a listener with a desktop calls them (src/system/command.ts);
 *   - through the link: a real SSH connection on loopback to a private sshd,
 *     one shared connection, the real entry script (test/linked-desktop-rig.ts).
 *
 * "Screenshot at the end of speech" is captureActiveWindow (four program
 * calls: window, monitors, grim, window again). "Typing" is typeText of a
 * short dictation (two calls: the focus check and wtype; through the link
 * the device checks the window once more right before typing). The stand-ins are
 * small Node programs, so their own start-up is part of both columns; the
 * difference between the columns is what the link adds. Loopback has no
 * network delay: these are lower bounds. Every real network round trip adds
 * to each program call through the link.
 */

import { join } from 'node:path';
import { mkdtemp } from 'node:fs/promises';

import { DesktopLink } from '../../src/linked-desktop/link.ts';
import { captureActiveWindow } from '../../src/sensors/screen/capture.ts';
import { command } from '../../src/system/command.ts';
import { typeText } from '../../src/system/type-text.ts';
import { eventually, linkedHost, linkedRig } from '../../test/linked-desktop-rig.ts';

const rounds = 20;
const warmUp = 3;

const cleanups: (() => Promise<unknown>)[] = [];
const context = {
  after(callback: () => Promise<unknown>) {
    cleanups.push(callback);
  },
};

type Run = typeof command;

async function measure(work: () => Promise<unknown>): Promise<number[]> {
  const times: number[] = [];
  for (let round = 0; round < warmUp + rounds; round += 1) {
    const start = performance.now();
    await work();
    const elapsed = performance.now() - start;
    if (round >= warmUp) {
      times.push(elapsed);
    }
  }
  return times.sort((left, right) => left - right);
}

function summary(times: number[]): string {
  const median = times[Math.floor(times.length / 2)];
  const p90 = times[Math.floor(times.length * 0.9)];
  return `median ${median.toFixed(0)} ms, fastest ${times[0].toFixed(0)} ms, 90% ${p90.toFixed(0)} ms`;
}

async function main(): Promise<void> {
  const rig = await linkedRig(context, { shellSessionLookup: true });
  const runtime = await mkdtemp(join(rig.directory, 'rt-'));
  const link = new DesktopLink({
    host: linkedHost,
    runtimeDirectory: runtime,
    ssh: rig.ssh,
    log: () => {},
  });
  context.after(() => link.close());
  await link.start();
  await eventually(async () => link.connected);

  const address = '0x5a5a5a5a';

  // The same stand-ins, called directly.
  const local: Run = (file, args, signal, maxBuffer) =>
    command(join(rig.programs, file), args, signal, maxBuffer);

  const screenshot = (run: Run) => () => captureActiveWindow(new AbortController().signal, run);
  const typing = (run: Run) => () =>
    typeText('hello from the server', address, new AbortController().signal, run);
  const oneCall = (run: Run) => () =>
    run('hyprctl', ['-j', 'monitors'], new AbortController().signal);

  const rows: [string, Run, string][] = [
    ['Screenshot at the end of speech (4 calls)', local, 'locally'],
    ['Screenshot at the end of speech (4 calls)', link.run, 'through the link'],
    ['Typing "hello from the server" (2 calls)', local, 'locally'],
    ['Typing "hello from the server" (2 calls)', link.runFor(address), 'through the link'],
    ['One program call (hyprctl -j monitors)', local, 'locally'],
    ['One program call (hyprctl -j monitors)', link.run, 'through the link'],
  ];

  console.log(`Linked desktop timing on loopback, ${rounds} rounds each after ${warmUp} warm-up.`);
  console.log('Stand-in programs (Node) in both columns; loopback: a lower bound.\n');
  for (const [name, run, how] of rows) {
    let work: () => Promise<unknown> = oneCall(run);
    if (name.startsWith('Screenshot')) {
      work = screenshot(run);
    } else if (name.startsWith('Typing')) {
      work = typing(run);
    }
    const times = await measure(work);
    console.log(`${name}, ${how}: ${summary(times)}`);
  }
}

try {
  await main();
} finally {
  for (const cleanup of cleanups.reverse()) {
    await cleanup();
  }
}
