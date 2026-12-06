// The listener's half of the linked desktop's boundary, without any SSH:
// which program calls become which request (src/linked-desktop/requests.ts),
// the ssh command lines (ssh-arguments.ts), a prefix shared by screenshot in
// the router, and the linked processors' routing for frames with and
// without the device's screenshot.

import assert from 'node:assert/strict';
import test from 'node:test';

import type { SensorFrame } from '../../src/core/frame.ts';
import { NoIntentModel } from '../../src/core/no-intent-model.ts';
import { UserSensorRouter } from '../../src/core/router.ts';
import { linkRequestFor, maximumTypedBytes } from '../../src/linked-desktop/requests.ts';
import {
  checkHostAlias,
  masterArguments,
  requestArguments,
} from '../../src/linked-desktop/ssh-arguments.ts';
import { Ignore } from '../../src/processors/ignore.ts';
import { TypingWithoutLink } from '../../src/processors/linked/typing-without-link.ts';
import { SendTextToApplication } from '../../src/processors/send-text-to-application.ts';
import { EnterTextToApplication } from '../../src/processors/enter-text-to-application.ts';
import { TypingWithoutDesktop } from '../../src/processors/headless/typing-without-desktop.ts';
import { frame, processor, signal } from '../helpers.ts';

test('exactly the calls of capture.ts and type-text.ts become requests', () => {
  const activeWindow = linkRequestFor('hyprctl', ['-j', 'activewindow']);
  assert.equal(activeWindow.word, 'activewindow');
  assert.equal(activeWindow.input.length, 0);
  assert.equal(activeWindow.keepInputOpen, false);

  assert.equal(linkRequestFor('hyprctl', ['-j', 'monitors']).word, 'monitors');

  const shot = linkRequestFor('grim', [
    '-t',
    'png',
    '-s',
    '0.6666666666666666',
    '-g',
    '-1920,0 1920x1080',
    '-',
  ]);
  assert.equal(shot.word, 'screenshot');
  assert.equal(shot.input.toString(), '0.6666666666666666 -1920 0 1920 1080\n');

  const typed = linkRequestFor('wtype', ['-d', '1', '--', 'héllo $(id)']);
  assert.equal(typed.word, 'type');
  assert.equal(typed.keepInputOpen, true);
  // The byte count on its own line, then exactly those bytes.
  assert.equal(typed.input.toString(), `${Buffer.byteLength('héllo $(id)')}\nhéllo $(id)`);

  assert.equal(linkRequestFor('wtype', ['-k', 'Return']).word, 'key-return');

  // Every request has its own time bound; typing grows with the text.
  const short = linkRequestFor('wtype', ['-d', '1', '--', 'a']).timeLimitMs;
  const long = linkRequestFor('wtype', ['-d', '1', '--', 'a'.repeat(1000)]).timeLimitMs;
  assert.ok(short >= 10_000 && long > short);
});

test('every other program or argument shape is refused before the link', () => {
  const refused: [string, string[]][] = [
    ['sh', ['-c', 'id']],
    ['bash', []],
    ['hyprctl', ['activewindow']],
    ['hyprctl', ['-j', 'clients']],
    ['hyprctl', ['dispatch', 'exec', 'kitty']],
    ['hyprctl', ['-j', 'activewindow', 'extra']],
    ['grim', ['-']],
    ['grim', ['-s', '1', '-g', '0,0 10x10', '/tmp/x.png']],
    ['grim', ['-t', 'png', '-s', '2', '-g', '0,0 10x10', '-']],
    ['grim', ['-t', 'png', '-s', '1e-3', '-g', '0,0 10x10', '-']],
    ['grim', ['-t', 'png', '-s', '1', '-g', '0,0 10x10; id', '-']],
    ['grim', ['-t', 'png', '-s', '1', '-g', '$(id),0 10x10', '-']],
    ['grim', ['-t', 'jpeg', '-s', '1', '-g', '0,0 10x10', '-']],
    ['wtype', ['hello']],
    ['wtype', ['--', 'hello']],
    ['wtype', ['-d', '5', '--', 'hello']],
    ['wtype', ['-d', '1', 'hello']],
    ['wtype', ['-d', '1', '--', 'a', 'b']],
    ['wtype', ['-k', 'Escape']],
    ['wtype', ['-M', 'ctrl', '-k', 'c']],
    ['pw-record', ['-']],
    ['ffmpeg', []],
    ['grim', []],
  ];

  for (const [file, args] of refused) {
    assert.throws(
      () => linkRequestFor(file, args),
      /Not available through the linked desktop/,
      `${file} ${JSON.stringify(args)}`,
    );
  }

  // The refusal never repeats the arguments (they may hold dictated text).
  assert.throws(
    () => linkRequestFor('wtype', ['secret words']),
    (error: Error) => !error.message.includes('secret'),
  );
});

test('typed text with a control character or too many bytes is refused', () => {
  for (const text of ['a\nb', 'a\rb', 'a\tb', 'a\u0000b', 'a\u001bb', 'a\u007fb']) {
    assert.throws(() => linkRequestFor('wtype', ['-d', '1', '--', text]), /control character/);
  }

  const limit = 'x'.repeat(maximumTypedBytes);
  assert.equal(linkRequestFor('wtype', ['-d', '1', '--', limit]).word, 'type');
  assert.throws(() => linkRequestFor('wtype', ['-d', '1', '--', limit + 'x']), /longer than/);
  // Counted in bytes, not characters.
  const wide = 'é'.repeat(maximumTypedBytes / 2 + 1);
  assert.throws(() => linkRequestFor('wtype', ['-d', '1', '--', wide]), /longer than/);
});

test('the ssh command lines end with -- HOST WORD and keep the device honest', () => {
  for (const host of ['companion-device', 'laptop.link', 'a', 'Device_2']) {
    assert.equal(checkHostAlias(host), host);
  }
  for (const host of ['', '-oProxyCommand=id', 'user@host', 'host:22', 'a b', 'host;id', '.x']) {
    assert.throws(() => checkHostAlias(host), /Host entry/, host);
  }

  const master = masterArguments('companion-device', '/run/user/1/companion-link-x/s');
  assert.deepEqual(master.slice(-3), ['--', 'companion-device', 'hold']);
  const request = requestArguments('companion-device', '/run/user/1/companion-link-x/s', 'type');
  assert.deepEqual(request.slice(-3), ['--', 'companion-device', 'type']);

  for (const args of [master, request]) {
    const options = args.join(' ');
    assert.match(options, /-o BatchMode=yes/);
    assert.match(options, /-o StrictHostKeyChecking=yes/);
    assert.match(options, /-o ClearAllForwardings=yes/);
    assert.match(options, /-o ForwardAgent=no/);
    assert.match(options, /-o PermitLocalCommand=no/);
    assert.match(options, /-S \/run\/user\/1\/companion-link-x\/s/);
  }
  assert.ok(master.includes('-M'));
  assert.match(request.join(' '), /-o ControlMaster=no/);
});

test('a prefix is shared only by one processor that needs a screenshot and one that does not', () => {
  const log = () => {};

  // Two that need a screenshot, or two screenless ones: a mistake, as before.
  const twoDesktop = new UserSensorRouter({ detector: new NoIntentModel() }, log);
  new SendTextToApplication(log).subscribe(twoDesktop);
  assert.throws(
    () => twoDesktop.register({ ...processor('OTHER'), prefixes: ['insert'] }),
    /Duplicate prefix: insert/,
  );

  const twoScreenless = new UserSensorRouter({ detector: new NoIntentModel() }, log);
  new TypingWithoutDesktop(log).subscribe(twoScreenless);
  assert.throws(() => new TypingWithoutLink(log).subscribe(twoScreenless), /Duplicate prefix/);

  // A third owner never fits.
  const three = new UserSensorRouter({ detector: new NoIntentModel() }, log);
  new SendTextToApplication(log).subscribe(three);
  new TypingWithoutLink(log).subscribe(three);
  assert.throws(() => new TypingWithoutDesktop(log).subscribe(three), /Duplicate prefix/);

  // The same processor naming one prefix twice.
  const twice = new UserSensorRouter({ detector: new NoIntentModel() }, log);
  assert.throws(
    () => twice.register({ ...processor('TWICE'), prefixes: ['go', 'go'] }),
    /Duplicate prefix: go/,
  );
});

test('linked typing: the device screenshot decides who answers insert and enter', async () => {
  const typedWith: string[] = [];
  const outcomes: [number, string][] = [];
  const intents: [number, string][] = [];
  const activity = {
    outcome: (id: number, outcome: string) => outcomes.push([id, outcome]),
    intentRecognized: (id: number, intent: string) => intents.push([id, intent]),
  };
  const run = async (file: string, args: string[]) => {
    typedWith.push(`${file} ${args.join(' ')}`);
    if (file === 'hyprctl') {
      return Buffer.from(
        JSON.stringify({
          address: frame.screenshot.window.address,
          class: 'editor',
          title: 'Document',
          at: [0, 0],
          size: [100, 100],
          monitor: 0,
          mapped: true,
          hidden: false,
        }),
      );
    }
    return Buffer.alloc(0);
  };

  const log = () => {};
  const router = new UserSensorRouter({ detector: new NoIntentModel() }, log, activity as never);
  new SendTextToApplication(log, false, run, activity as never).subscribe(router);
  new EnterTextToApplication(log, false, run, activity as never).subscribe(router);
  new TypingWithoutLink(log, activity as never).subscribe(router);
  new Ignore(log, activity as never).subscribe(router);

  // With the device's screenshot: typed through `run`.
  assert.equal(
    await router.route({ ...frame, id: 1, utterance: 'insert hello' }, signal()),
    'SEND_TEXT_TO_APPLICATION',
  );
  assert.equal(
    await router.route({ ...frame, id: 2, utterance: 'enter hello' }, signal()),
    'ENTER_TEXT_TO_APPLICATION',
  );
  assert.deepEqual(typedWith, [
    'hyprctl -j activewindow',
    'wtype -d 1 -- hello',
    'hyprctl -j activewindow',
    'wtype -d 1 -- hello',
    'hyprctl -j activewindow',
    'wtype -k Return',
  ]);

  // Without one (the link was down): refused with the reason, nothing run.
  const withoutScreen: SensorFrame = { id: 3, observedAt: 1, utterance: 'insert hello' };
  assert.equal(await router.route(withoutScreen, signal()), 'TYPING_WITHOUT_LINK');
  assert.equal(
    await router.route({ ...withoutScreen, id: 4, utterance: 'enter hello' }, signal()),
    'TYPING_WITHOUT_LINK',
  );
  assert.equal(
    await router.route({ ...withoutScreen, id: 5, utterance: 'insert' }, signal()),
    'TYPING_WITHOUT_LINK',
  );
  assert.equal(typedWith.length, 6);
  assert.deepEqual(
    outcomes.filter(([id]) => id >= 3),
    [
      [3, 'skipped'],
      [4, 'skipped'],
      [5, 'skipped'],
    ],
  );

  const states = router.intentStates();
  const linked = states.find((state) => state.name === 'TYPING_WITHOUT_LINK');
  assert.equal(linked?.label, 'Not typed: the linked device is not connected');
  assert.deepEqual(linked?.prefixes, ['insert', 'enter']);
  assert.equal(linked?.supportsInference, false);
});
