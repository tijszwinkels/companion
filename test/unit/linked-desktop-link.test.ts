// The linked desktop's two functions through a real SSH link, by link state
// (see "Linked desktop" in src/desktop/README.md):
//
//   function \ link   connected   never    lost between   lost during   back   silent
//   screenshot        image       none     none           none          image  none (5 s)
//   typing            typed       refused  refused        interrupted   typed  refused (5 s)
//
// "none": the screen sensor answers ScreenUnavailableError (the frame goes on
// without a screenshot, as without a desktop). "refused": typing fails
// before anything is typed (LinkUnavailableError). "interrupted": typing
// fails with DeliveryInterruptedError; the start of the text was typed and
// typing stopped on the device.
//
// Also: hostile window titles and text in both directions, the time bound
// of every request, cancellation, refused programs, and that neither a
// closed nor a crashed listener leaves a process behind.
//
// The device is the stand-in behind a real sshd and the relay that stands
// in for the reverse forward (test/linked-desktop-rig.ts).

import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import { DeliveryInterruptedError } from '../../src/core/delivery-error.ts';
import { LinkUnavailableError, LinkedDeviceError } from '../../src/linked-desktop/errors.ts';
import { DesktopLink } from '../../src/linked-desktop/link.ts';
import { LinkedScreenSensor } from '../../src/sensors/screen/linked-sensor.ts';
import { ScreenUnavailableError } from '../../src/sensors/screen/sensor.ts';
import { typeText } from '../../src/system/type-text.ts';
import { root } from '../headless-fixture.ts';
import {
  eventually,
  linkedHost,
  linkedRig,
  processesNaming,
  type LinkedRig,
} from '../linked-desktop-rig.ts';

const windowAddress = '0x5a5a5a5a';
const run = promisify(execFile);

/** A link to the rig's device, closed after the test. */
async function startLink(context: TestContext, rig: LinkedRig) {
  const runtime = await mkdtemp(join(rig.directory, 'rt-'));
  const lines: string[] = [];
  const link = new DesktopLink({
    host: linkedHost,
    runtimeDirectory: runtime,
    ssh: rig.ssh,
    log: (detail) => lines.push(detail),
    // Short waits, so "back again" does not wait for the defaults.
    retryDelaysMs: [200, 400],
  });
  context.after(() => link.close());
  await link.start();
  return { link, lines, runtime, screen: new LinkedScreenSensor(link) };
}

async function connected(link: DesktopLink): Promise<void> {
  await eventually(async () => link.connected, 20_000, 'the link to connect');
}

async function notConnected(link: DesktopLink): Promise<void> {
  await eventually(async () => !link.connected, 30_000, 'the link to drop');
}

/** Type `text` into the stand-in's window, recording whether typing started. */
function typeOnDevice(link: DesktopLink, text: string, signal = new AbortController().signal) {
  const marks = { started: false };
  const result = typeText(
    text,
    windowAddress,
    signal,
    link.runFor(windowAddress),
    () => true,
    () => {
      marks.started = true;
    },
  );
  return { result, marks };
}

/** Milliseconds `work` takes to settle, and how. */
async function timed<T>(work: Promise<T>) {
  const start = performance.now();
  try {
    const value = await work;
    return { value, error: undefined, ms: performance.now() - start };
  } catch (error) {
    return { value: undefined, error, ms: performance.now() - start };
  }
}

test('connected: screenshot and typing run on the device; hostile text stays text', async (context) => {
  const rig = await linkedRig(context);
  const marker = join(rig.directory, 'pwned');
  const hostileTitle = `Doc "$(touch ${marker})" \`id\` '; rm -rf ~ ; \n\u001b[31mred\u0007 — ✓`;
  await rig.control({
    window: {
      address: windowAddress,
      mapped: true,
      hidden: false,
      at: [100, 80],
      size: [800, 600],
      monitor: 0,
      class: 'editor; $(id)',
      title: hostileTitle,
    },
  });
  const { link, lines, screen } = await startLink(context, rig);
  await connected(link);
  assert.ok(
    lines.some((line) => line.endsWith(': connected')),
    lines.join('\n'),
  );

  // The window's title comes back exactly as the device reported it.
  const shot = await screen.capture(new AbortController().signal);
  assert.equal(shot.window.title, hostileTitle);
  assert.equal(shot.window.app, 'editor; $(id)');
  assert.equal(shot.window.address, windowAddress);
  assert.equal(shot.width, 800);
  assert.equal(shot.height, 600);

  // Text with shell syntax and the title itself are typed literally.
  const text = `insert $(touch ${marker}) && \`id\` '"; ${hostileTitle}`;
  const typing = typeOnDevice(link, text);
  assert.equal(await typing.result, true);
  const expected = text.replace(/[\u0000-\u001f\u007f]/g, ' ');
  assert.equal(await rig.typed(), expected);

  // Enter, through the same path.
  const enter = typeText(
    'next',
    windowAddress,
    new AbortController().signal,
    link.runFor(windowAddress),
    () => true,
    () => {},
    true,
  );
  assert.equal(await enter, true);
  assert.equal(await rig.typed(), expected + 'next⏎');

  assert.equal(existsSync(marker), false, 'nothing was executed anywhere');
  const programs = (await rig.calls())
    .map((call) => call.program)
    .filter((name) => name !== 'systemctl');
  // The screenshot: window, monitors, grim, window. Each keyboard action:
  // the listener's focus check, then the device's own checks (the window
  // in front, a locked session, an exclusive layer surface) and wtype.
  const keyboardAction = ['hyprctl', 'hyprctl', 'hyprctl', 'hyprctl', 'wtype'];
  assert.deepEqual(programs, [
    'hyprctl',
    'hyprctl',
    'grim',
    'hyprctl',
    ...keyboardAction,
    ...keyboardAction,
    ...keyboardAction,
  ]);
});

test('never connected: no screenshot and no typing, at once, with the reason', async (context) => {
  const rig = await linkedRig(context, { startCut: true });
  const { link, lines, screen } = await startLink(context, rig);

  await eventually(async () => lines.some((line) => line.includes('not connected')));
  assert.equal(link.connected, false);
  assert.match(
    lines.join('\n'),
    /Linked desktop companion-device-test: the linked device is not connected \(/,
  );

  const shot = await timed(screen.capture(new AbortController().signal));
  assert.ok(shot.error instanceof ScreenUnavailableError);
  assert.equal((shot.error as Error).message, 'the linked device is not connected');
  assert.ok(shot.ms < 100, `answered in ${shot.ms} ms`);

  const typing = typeOnDevice(link, 'hello');
  const typed = await timed(typing.result);
  assert.ok(typed.error instanceof LinkUnavailableError, String(typed.error));
  assert.equal(typing.marks.started, false, 'nothing was typed');
  assert.deepEqual(await rig.calls(), [], 'the device was never reached');

  // One log line per outage, not one per retry.
  await eventually(async () => lines.filter((line) => line.includes('not connected')).length >= 1);
  const outageLines = lines.filter((line) => line.includes('not connected'));
  assert.equal(outageLines.length, 1, outageLines.join('\n'));
});

test('lost between calls, then back again', async (context) => {
  const rig = await linkedRig(context);
  const { link, lines, screen, runtime } = await startLink(context, rig);
  await connected(link);
  await screen.capture(new AbortController().signal);

  // The device's service stops: the forwarded port closes.
  await rig.relay.cut();
  await notConnected(link);
  assert.ok(lines.at(-1)!.includes('the linked device is not connected'), lines.join('\n'));

  const calls = (await rig.calls()).length;
  const shot = await timed(screen.capture(new AbortController().signal));
  assert.ok(shot.error instanceof ScreenUnavailableError);
  assert.ok(shot.ms < 100);
  const typing = typeOnDevice(link, 'hello');
  assert.ok((await timed(typing.result)).error instanceof LinkUnavailableError);
  assert.equal(typing.marks.started, false);
  assert.equal((await rig.calls()).length, calls, 'the device was not reached');

  // Back again: no restart, the link reconnects by itself.
  await rig.relay.restore();
  await connected(link);
  assert.ok(lines.at(-1)!.endsWith(': connected'));

  // Only the current connection's socket is left, beside the configuration.
  const { readdir } = await import('node:fs/promises');
  const [directory] = (await readdir(join(runtime, 'companion-link'))).map((name) =>
    join('companion-link', name),
  );
  const files = (await readdir(join(runtime, directory))).sort();
  // The configuration, the owner file and exactly one socket.
  assert.deepEqual(
    files.filter((name) => name !== 'config' && name !== 'owner').length,
    1,
    files.join(' '),
  );
  assert.ok(files.includes('config') && files.includes('owner'));

  const again = await screen.capture(new AbortController().signal);
  assert.equal(again.window.address, windowAddress);
  assert.equal(await typeOnDevice(link, 'again').result, true);
  assert.equal(await rig.typed(), 'again');
});

test('lost during a screenshot: none, at once; nothing left running', async (context) => {
  const rig = await linkedRig(context);
  const { link, screen } = await startLink(context, rig);
  await connected(link);
  await rig.control({ slowMs: { grim: 3000 } });

  const capture = timed(screen.capture(new AbortController().signal));
  await eventually(async () => (await rig.calls()).some((call) => call.program === 'grim'));
  const cutAt = performance.now();
  await rig.relay.cut();

  const shot = await capture;
  assert.ok(shot.error instanceof ScreenUnavailableError, String(shot.error));
  assert.match((shot.error as Error).message, /the linked device is not connected/);
  assert.ok(performance.now() - cutAt < 2000, 'answered long before grim would have');

  await notConnected(link);
  await eventually(async () => (await rig.programsRunning()).length === 0, 20_000, 'grim to end');
  await eventually(
    async () => (await processesNaming(rig.entry)).length === 0,
    20_000,
    'no entry script',
  );
});

test('lost during typing: interrupted; typing stops on the device', async (context) => {
  const rig = await linkedRig(context);
  const { link } = await startLink(context, rig);
  await connected(link);
  await rig.control({ typeDelayMs: 50 });
  const text = 'the quick brown fox jumps over the lazy dog '.repeat(3);

  const typing = typeOnDevice(link, text);
  const outcome = timed(typing.result);
  await eventually(async () => (await rig.typed()).length > 5, 20_000, 'some typing');
  await rig.relay.cut();

  const result = await outcome;
  assert.ok(result.error instanceof DeliveryInterruptedError, String(result.error));
  assert.ok((result.error as Error).cause instanceof LinkUnavailableError);
  assert.equal(typing.marks.started, true);

  // The device stops typing when its side of the connection closes: wtype
  // ends, and what was typed is the start of the text.
  await eventually(async () => (await rig.programsRunning()).length === 0, 20_000, 'wtype to end');
  const typed = await rig.typed();
  assert.ok(typed.length > 5 && typed.length < text.length, `${typed.length} characters`);
  assert.ok(text.startsWith(typed));
  await eventually(
    async () => (await processesNaming(rig.entry)).length === 0,
    20_000,
    'no entry script',
  );
});

test('the listener gives up during typing: typing stops on the device too', async (context) => {
  const rig = await linkedRig(context);
  const { link } = await startLink(context, rig);
  await connected(link);
  await rig.control({ typeDelayMs: 50 });
  const text = 'abcdefghijklmnopqrstuvwxyz'.repeat(4);

  // Its own deadline, a pause or shutdown: the typing call is cancelled.
  const controller = new AbortController();
  const typing = typeOnDevice(link, text, controller.signal);
  const outcome = timed(typing.result);
  await eventually(async () => (await rig.typed()).length > 5, 20_000, 'some typing');
  controller.abort(Error('the listener gave up'));

  const result = await outcome;
  assert.ok(result.error instanceof DeliveryInterruptedError, String(result.error));
  assert.ok(result.ms < 20_000);

  await eventually(async () => (await rig.programsRunning()).length === 0, 20_000, 'wtype to end');
  const typed = await rig.typed();
  assert.ok(typed.length > 5 && typed.length < text.length, `${typed.length} characters`);
  assert.ok(text.startsWith(typed));
  assert.equal(link.connected, true, 'the link stays up');

  // And the next typing works.
  await rig.control({});
  assert.equal(await typeOnDevice(link, '!').result, true);
  assert.equal(await rig.typed(), typed + '!');
});

test('caller cancellation and the time bounds end every request', async (context) => {
  const rig = await linkedRig(context);
  const { link, screen } = await startLink(context, rig);
  await connected(link);

  // A caller that cancels: rejected with its reason, the request ends.
  await rig.control({ slowMs: { hyprctl: 60_000 } });
  const controller = new AbortController();
  const cancelled = timed(link.run('hyprctl', ['-j', 'monitors'], controller.signal));
  await eventually(async () => (await rig.calls()).some((call) => call.program === 'hyprctl'));
  controller.abort(Error('cancelled by the test'));
  const result = await cancelled;
  assert.equal((result.error as Error).message, 'cancelled by the test');
  // The device stops the query too, long before its own time limit.
  const stoppedAt = performance.now();
  await eventually(
    async () => (await rig.programsRunning()).length === 0,
    20_000,
    'hyprctl to end',
  );
  assert.ok(performance.now() - stoppedAt < 5000);

  // A silent link (bytes held back): the screenshot gives up within the
  // five seconds of capture.ts and says why; typing gives up at its focus
  // check, before typing anything.
  await rig.control({});
  rig.relay.freeze();
  // A request without any deadline of its own: the link's bound ends it.
  const unbounded = await timed(
    link.run('hyprctl', ['-j', 'monitors'], new AbortController().signal),
  );
  assert.ok(unbounded.error instanceof LinkUnavailableError, String(unbounded.error));
  assert.match((unbounded.error as Error).message, /no answer within 10 s/);
  assert.ok(unbounded.ms < 11_000);

  const silentShot = await timed(screen.capture(new AbortController().signal));
  assert.ok(silentShot.error instanceof ScreenUnavailableError, String(silentShot.error));
  // By now the shared connection may have noticed the silence itself.
  assert.match((silentShot.error as Error).message, /no answer in time|not connected/);
  assert.ok(silentShot.ms < 6000, `${silentShot.ms} ms`);

  const silentTyping = typeOnDevice(link, 'never typed');
  const typed = await timed(silentTyping.result);
  assert.ok(typed.error !== undefined && typed.ms < 6000);
  assert.equal(silentTyping.marks.started, false);

  // The shared connection notices the silence by itself.
  await notConnected(link);
  rig.relay.thaw();
  await rig.relay.cut();
  await rig.relay.restore();
  await connected(link);
  assert.equal((await screen.capture(new AbortController().signal)).window.address, windowAddress);
});

test('refused programs and device failures', async (context) => {
  const rig = await linkedRig(context);
  const { link, screen } = await startLink(context, rig);
  await connected(link);

  await assert.rejects(
    link.run('sh', ['-c', 'id'], new AbortController().signal),
    /Not available through the linked desktop: sh with 2 arguments/,
  );
  await assert.rejects(
    link.runFor(windowAddress)('wtype', ['-d', '1', '--', 'a\nb'], new AbortController().signal),
    /control character/,
  );
  // Typing needs the window it is for.
  await assert.rejects(
    link.run('wtype', ['-d', '1', '--', 'hello'], new AbortController().signal),
    /no window to type into/,
  );
  assert.deepEqual(await rig.calls(), []);

  // The device answers but fails: as a failing program on a local desktop.
  await rig.control({ fail: { hyprctl: 'compositor gone' } });
  const failed = await timed(screen.capture(new AbortController().signal));
  assert.ok(failed.error instanceof LinkedDeviceError, String(failed.error));
  assert.match(
    (failed.error as Error).message,
    /hyprctl on the linked device: hyprctl: compositor gone/,
  );

  // No graphical session on the device.
  await rig.control({ environment: [] });
  const noSession = await timed(screen.capture(new AbortController().signal));
  assert.ok(noSession.error instanceof LinkedDeviceError);
  assert.match((noSession.error as Error).message, /no graphical session/);
  assert.equal(link.connected, true, 'the link itself is fine');
});

test('closing, or a crash, leaves no ssh process behind', async (context) => {
  const rig = await linkedRig(context);

  const { link, runtime } = await startLink(context, rig);
  await connected(link);
  assert.ok((await processesNaming(runtime)).length > 0, 'the shared connection runs');
  await link.close();
  assert.deepEqual(await processesNaming(runtime), []);
  assert.equal(existsSync(join(runtime)), true);

  // A listener killed without any clean-up: its ssh process ends by itself,
  // because the device's `hold` ends with its input.
  const crashRuntime = await mkdtemp(join(rig.directory, 'crash-'));
  const holder = spawn(
    process.execPath,
    [
      '--import',
      'tsx',
      'test/fixtures/linked-device/hold-link.ts',
      linkedHost,
      crashRuntime,
      rig.ssh,
    ],
    { cwd: root, stdio: ['ignore', 'pipe', 'inherit'] },
  );
  let output = '';
  holder.stdout!.setEncoding('utf8');
  holder.stdout!.on('data', (text: string) => {
    output += text;
  });
  await eventually(async () => output.includes('connected'), 20_000, 'the holder to connect');
  assert.ok((await processesNaming(crashRuntime)).length > 0);

  holder.kill('SIGKILL');
  await eventually(
    async () => (await processesNaming(crashRuntime)).length === 0,
    20_000,
    'ssh to end',
  );
  await eventually(
    async () => (await processesNaming(rig.entry)).length === 0,
    20_000,
    'hold to end',
  );
});

test('typing goes only into the window it is for, checked on the device', async (context) => {
  const rig = await linkedRig(context);
  const { link } = await startLink(context, rig);
  await connected(link);

  // As if the user switched windows after the listener's own focus check:
  // the device sees another window in front and types nothing.
  await assert.rejects(
    link.runFor('0xabcdef')('wtype', ['-d', '1', '--', 'misplaced'], new AbortController().signal),
    (error: Error) =>
      error instanceof LinkedDeviceError && /another window is in front/.test(error.message),
  );
  await assert.rejects(
    link.runFor('0xabcdef')('wtype', ['-k', 'Return'], new AbortController().signal),
    /another window is in front/,
  );
  assert.equal(await rig.typed(), '');
  assert.equal(link.connected, true);
});

test('a request never opens a connection of its own', async (context) => {
  const rig = await linkedRig(context);
  const { link, runtime } = await startLink(context, rig);
  await connected(link);

  // The shared connection's socket disappears while the link still counts
  // as connected: the request fails instead of connecting by itself.
  const { readdir, rm } = await import('node:fs/promises');
  const [directory] = (await readdir(join(runtime, 'companion-link'))).map((name) =>
    join('companion-link', name),
  );
  // Every socket (named s1, s2, …), not the private configuration.
  for (const name of await readdir(join(runtime, directory))) {
    if (name !== 'config') {
      await rm(join(runtime, directory, name));
    }
  }
  const calls = (await rig.calls()).length;

  const result = await timed(link.run('hyprctl', ['-j', 'monitors'], new AbortController().signal));
  assert.ok(result.error instanceof LinkUnavailableError, String(result.error));
  assert.equal((await rig.calls()).length, calls, 'the device was not reached');

  // The unusable shared connection is retired; the link connects again
  // with a fresh socket and works.
  await notConnected(link);
  await connected(link);
  const again = await link.run('hyprctl', ['-j', 'monitors'], new AbortController().signal);
  assert.equal(JSON.parse(again.toString())[0].width, 1920);
});

test('a Host entry that does not lead to loopback is refused at start', async (context) => {
  const rig = await linkedRig(context);
  const { writeFile, readFile } = await import('node:fs/promises');

  const cases: [string, RegExp][] = [
    ['  HostName 192.0.2.7', /leads to "192.0.2.7"/],
    ['  HostName 127.0.0.1\n  ProxyJump jump.example', /must not use a proxy/],
    ['  HostName 127.0.0.1\n  ProxyCommand nc %h %p', /must not use a proxy/],
  ];
  for (const [entry, message] of cases) {
    const config = join(rig.keys, `config-${cases.findIndex(([e]) => e === entry)}`);
    const original = await readFile(rig.sshConfig, 'utf8');
    await writeFile(config, original.replace('  HostName 127.0.0.1', entry));
    const ssh = join(rig.serverPrograms, `ssh-${cases.findIndex(([e]) => e === entry)}`);
    await writeFile(ssh, `#!/bin/sh\nexec /usr/bin/ssh -F '${config}' "$@"\n`, { mode: 0o755 });

    const runtime = await mkdtemp(join(rig.directory, 'rt-'));
    const link = new DesktopLink({
      host: linkedHost,
      runtimeDirectory: runtime,
      ssh,
      log: () => {},
    });
    await assert.rejects(link.start(), message);
    assert.deepEqual(await processesNaming(runtime), [], 'nothing was started');
  }

  // A name without any Host entry resolves to itself: refused too.
  const runtime = await mkdtemp(join(rig.directory, 'rt-'));
  const unknown = new DesktopLink({
    host: 'no-such-entry',
    runtimeDirectory: runtime,
    ssh: rig.ssh,
    log: () => {},
  });
  await assert.rejects(unknown.start(), /leads to "no-such-entry"/);
});

test('a stuck helper of the SSH configuration is ended with ssh -G', async (context) => {
  const rig = await linkedRig(context);
  const { writeFile, readFile } = await import('node:fs/promises');

  // `Match exec` runs a helper while ssh reads its configuration; this one
  // never finishes. The marker tells its process apart.
  const marker = '61.4321';
  const config = join(rig.keys, 'config-stuck');
  const original = await readFile(rig.sshConfig, 'utf8');
  await writeFile(config, `Match exec "sleep ${marker}"\n  User nobody\n\n${original}`);
  const ssh = join(rig.serverPrograms, 'ssh-stuck');
  await writeFile(ssh, `#!/bin/sh\nexec /usr/bin/ssh -F '${config}' "$@"\n`, { mode: 0o755 });

  const runtime = await mkdtemp(join(rig.directory, 'rt-'));
  const link = new DesktopLink({ host: linkedHost, runtimeDirectory: runtime, ssh, log: () => {} });
  const started = await timed(link.start());
  assert.match(String(started.error), /did not answer within 5 s/);
  assert.ok(started.ms < 7000, `${started.ms} ms`);

  // The helper went with it. Only processes that run the helper count: the
  // command line of whoever started this test may name the marker too.
  const helpers = async () => {
    const found: number[] = [];
    for (const pid of await processesNaming(marker)) {
      const commandLine = await readFile(`/proc/${pid}/cmdline`, 'utf8').catch(() => '');
      if (commandLine.startsWith('sleep\u0000') || commandLine.includes('-c\u0000sleep ')) {
        found.push(pid);
      }
    }
    return found;
  };
  await eventually(async () => (await helpers()).length === 0, 5000, 'the helper to end');
});

test('a configuration helper that stays in the background does not hold up the start', async (context) => {
  const rig = await linkedRig(context);
  const { writeFile: write, readFile: read } = await import('node:fs/promises');

  // `Match exec` starts a helper that goes to the background and keeps
  // ssh's output open after ssh itself has exited.
  const marker = '6.7891';
  const config = join(rig.keys, 'config-background');
  const original = await read(rig.sshConfig, 'utf8');
  await write(config, `Match exec "sleep ${marker} &"\n  ServerAliveInterval 7\n\n${original}`);
  const ssh = join(rig.serverPrograms, 'ssh-background');
  await write(ssh, `#!/bin/sh\nexec /usr/bin/ssh -F '${config}' "$@"\n`, { mode: 0o755 });
  context.after(async () => {
    // The helper ends by itself after its sleep; do not wait for it.
    for (const pid of await processesNaming(marker)) {
      const commandLine = await read(`/proc/${pid}/cmdline`, 'utf8').catch(() => '');
      if (commandLine.startsWith('sleep\u0000')) {
        process.kill(pid, 'SIGKILL');
      }
    }
  });

  const runtime = await mkdtemp(join(rig.directory, 'rt-'));
  const link = new DesktopLink({ host: linkedHost, runtimeDirectory: runtime, ssh, log: () => {} });
  context.after(() => link.close());
  const started = await timed(link.start());
  assert.equal(started.error, undefined, String(started.error));
  assert.ok(started.ms < 3000, `${started.ms} ms, not the helper's ${marker} s`);

  // The helper was ended with ssh's group, not left running.
  const helpers = async () => {
    const found: number[] = [];
    for (const pid of await processesNaming(marker)) {
      const commandLine = await read(`/proc/${pid}/cmdline`, 'utf8').catch(() => '');
      if (commandLine.startsWith('sleep\u0000')) {
        found.push(pid);
      }
    }
    return found;
  };
  await eventually(async () => (await helpers()).length === 0, 3000, 'the helper to end');
});

test('directories left by a crashed listener are removed at the next start, nothing else', async (context) => {
  const rig = await linkedRig(context);
  const { mkdir: makeDirectory, writeFile: write, readdir } = await import('node:fs/promises');
  const runtime = await mkdtemp(join(rig.directory, 'rt-'));
  const parent = join(runtime, 'companion-link');
  await makeDirectory(parent, { mode: 0o700 });

  // A process that has ended, for the owner of the stale directories.
  const ended = spawn('true');
  const endedPid = ended.pid!;
  await new Promise((resolve) => ended.once('close', resolve));

  /** A link directory with these files (name → content). */
  const directory = async (name: string, files: Record<string, string>) => {
    await makeDirectory(join(parent, name), { mode: 0o700 });
    for (const [file, content] of Object.entries(files)) {
      await write(join(parent, name, file), content);
    }
  };
  const gone = `run-${endedPid}-`;
  const alive = `run-${process.pid}-`;
  // Reclaimed: an ended run, and runs whose start was cut off before the
  // owner file was in place (an empty directory, only the draft).
  await directory(`${gone}stale1`, { owner: `${endedPid}\n`, config: 'Host x\n', s3: '' });
  await directory(`${gone}draft1`, { 'owner.draft': `${endedPid}\n` });
  await directory(`${gone}empty0`, {});
  // Left alone: a living process, an owner file that does not match the
  // name, an empty owner file, anything that is not a link artifact.
  await directory(`${alive}alive1`, { owner: `${process.pid}\n` });
  await directory(`${gone}wrong1`, { owner: '1\n' });
  await directory(`${gone}empty1`, { owner: '' });
  await directory(`${gone}other1`, { owner: `${endedPid}\n`, 'notes.txt': 'keep me' });
  await directory('somebody-else', { owner: `${endedPid}\n` });
  // An owner that is a FIFO: never opened (it would block the start).
  await directory(`${gone}fifo11`, {});
  await run('mkfifo', [join(parent, `${gone}fifo11`, 'owner')]);
  // Something in the runtime directory itself is never looked at.
  await makeDirectory(join(runtime, 'companion-link-old'), { mode: 0o700 });
  await write(join(runtime, 'companion-link-old', 'owner'), `${endedPid}\n`);

  const link = new DesktopLink({
    host: linkedHost,
    runtimeDirectory: runtime,
    ssh: rig.ssh,
    log: () => {},
  });
  context.after(() => link.close());
  const started = await timed(link.start());
  assert.equal(started.error, undefined, String(started.error));

  const names = (await readdir(parent)).sort();
  for (const removed of ['stale1', 'draft1', 'empty0']) {
    assert.ok(!names.includes(`${gone}${removed}`), `${removed}: ${names.join(' ')}`);
  }
  for (const kept of [
    `${alive}alive1`,
    `${gone}wrong1`,
    `${gone}empty1`,
    `${gone}other1`,
    'somebody-else',
    `${gone}fifo11`,
  ]) {
    assert.ok(names.includes(kept), `${kept} is left alone`);
  }
  assert.ok((await readdir(runtime)).includes('companion-link-old'));
});
