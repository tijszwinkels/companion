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
  checkResolvedConfiguration,
  masterArguments,
  requestArguments,
  privateConfiguration,
  sshEnvironment,
} from '../../src/linked-desktop/ssh-arguments.ts';
import { Ignore } from '../../src/processors/ignore.ts';
import { TypingWithoutLink } from '../../src/processors/linked/typing-without-link.ts';
import { TypingThroughLink } from '../../src/processors/linked/typing-through-link.ts';
import { DeliveryInterruptedError } from '../../src/core/delivery-error.ts';
import { LinkedDeviceError, LinkUnavailableError } from '../../src/linked-desktop/errors.ts';
import type { DesktopLink } from '../../src/linked-desktop/link.ts';
import { SendTextToApplication } from '../../src/processors/send-text-to-application.ts';
import { EnterTextToApplication } from '../../src/processors/enter-text-to-application.ts';
import { TypingWithoutDesktop } from '../../src/processors/headless/typing-without-desktop.ts';
import { frame, processor, signal } from '../helpers.ts';

test('exactly the calls of capture.ts and type-text.ts become requests', () => {
  const activeWindow = linkRequestFor('hyprctl', ['-j', 'activewindow']);
  assert.equal(activeWindow.word, 'activewindow');
  assert.equal(activeWindow.input.length, 0);
  // Every request keeps its input open: its end is how the device learns
  // that the listener gave up.
  assert.equal(activeWindow.keepInputOpen, true);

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

  const typed = linkRequestFor('wtype', ['-d', '1', '--', 'héllo $(id)'], '0xabc');
  assert.equal(typed.word, 'type');
  assert.equal(typed.keepInputOpen, true);
  // The window, the byte count on its own line, then exactly those bytes.
  assert.equal(typed.input.toString(), `0xabc\n${Buffer.byteLength('héllo $(id)')}\nhéllo $(id)`);

  const enter = linkRequestFor('wtype', ['-k', 'Return'], '0xabc');
  assert.equal(enter.word, 'key-return');
  assert.equal(enter.input.toString(), '0xabc\n');
  assert.equal(enter.keepInputOpen, true);

  // Every request has its own time bound; typing grows with the text.
  const short = linkRequestFor('wtype', ['-d', '1', '--', 'a'], '0xabc').timeLimitMs;
  const long = linkRequestFor('wtype', ['-d', '1', '--', 'a'.repeat(1000)], '0xabc').timeLimitMs;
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
    ['grim', ['-t', 'png', '-s', '0', '-g', '0,0 10x10', '-']],
    ['grim', ['-t', 'png', '-s', '0.0', '-g', '0,0 10x10', '-']],
    ['grim', ['-t', 'png', '-s', '1', '-g', '0,0 0x10', '-']],
    ['grim', ['-t', 'png', '-s', '1', '-g', '0,0 1281x10', '-']],
    ['grim', ['-t', 'png', '-s', '0.01', '-g', '0,0 16385x10', '-']],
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
      () => linkRequestFor(file, args, '0xabc'),
      /Not available through the linked desktop/,
      `${file} ${JSON.stringify(args)}`,
    );
  }

  // The refusal never repeats the arguments (they may hold dictated text).
  assert.throws(
    () => linkRequestFor('wtype', ['secret words'], '0xabc'),
    (error: Error) => !error.message.includes('secret'),
  );

  // Keyboard requests need a valid window to go into.
  for (const window of [undefined, '', 'abc', '0x', '0x1;id', '0x' + '1'.repeat(17)]) {
    assert.throws(
      () => linkRequestFor('wtype', ['-d', '1', '--', 'hello'], window),
      /no window to type into/,
    );
    assert.throws(() => linkRequestFor('wtype', ['-k', 'Return'], window), /no window/);
  }
});

test('typed text with a control character or too many bytes is refused', () => {
  const type = (text: string) => linkRequestFor('wtype', ['-d', '1', '--', text], '0xabc');
  for (const text of ['a\nb', 'a\rb', 'a\tb', 'a\u0000b', 'a\u001bb', 'a\u007fb', 'a\u0085b']) {
    assert.throws(() => type(text), /control character/);
  }

  const limit = 'x'.repeat(maximumTypedBytes);
  assert.equal(type(limit).word, 'type');
  assert.throws(() => type(limit + 'x'), /longer than/);
  // Counted in bytes, not characters.
  const wide = 'é'.repeat(maximumTypedBytes / 2 + 1);
  assert.throws(() => type(wide), /longer than/);
});

test('the ssh command lines end with -- HOST WORD and keep the device honest', () => {
  for (const host of ['companion-device', 'laptop.link', 'a', 'Device_2']) {
    assert.equal(checkHostAlias(host), host);
  }
  for (const host of ['', '-oProxyCommand=id', 'user@host', 'host:22', 'a b', 'host;id', '.x']) {
    assert.throws(() => checkHostAlias(host), /Host entry/, host);
  }

  const master = masterArguments(
    'companion-device',
    '/run/user/1/companion-link-x/s',
    '/run/user/1/companion-link-x/config',
  );
  assert.deepEqual(master.slice(-3), ['--', 'companion-device', 'hold']);
  const request = requestArguments(
    'companion-device',
    '/run/user/1/companion-link-x/s',
    '/run/user/1/companion-link-x/config',
    'type',
  );
  assert.deepEqual(request.slice(-3), ['--', 'companion-device', 'type']);

  for (const args of [master, request]) {
    const options = args.join(' ');
    assert.match(options, /-o BatchMode=yes/);
    assert.match(options, /-o StrictHostKeyChecking=yes/);
    assert.match(options, /-o ClearAllForwardings=yes/);
    assert.match(options, /-o ForwardAgent=no/);
    assert.match(options, /-o PermitLocalCommand=no/);
    assert.match(options, /-S \/run\/user\/1\/companion-link-x\/s/);
    // Only the private configuration file.
    assert.match(options, /-F \/run\/user\/1\/companion-link-x\/config/);
  }
  assert.ok(master.includes('-M'));
  assert.match(request.join(' '), /-o ControlMaster=no/);
  // A request never opens a connection of its own.
  assert.match(request.join(' '), /-o ProxyCommand=false/);

  // Where the Host entry leads (ssh -G): only loopback, no proxy.
  const resolved = (lines: string[]) => lines.join('\n') + '\n';
  for (const name of ['127.0.0.1', '::1', 'localhost']) {
    const checked = checkResolvedConfiguration('d', resolved([`hostname ${name}`, 'port 22022']));
    assert.equal(checked.hostName, name);
    assert.equal(checked.port, '22022');
  }

  // Only these settings reach the private configuration; SendEnv, SetEnv,
  // LocalCommand and the rest of `ssh -G` are left behind.
  const checked = checkResolvedConfiguration(
    'companion-device',
    resolved([
      'hostname 127.0.0.1',
      'port 22022',
      'user you',
      'identityfile ~/.ssh/companion-listener',
      'identityfile ~/.ssh/id_ed25519',
      'identitiesonly yes',
      'hostkeyalias companion-device',
      // ssh -G prints these expanded to absolute paths.
      'userknownhostsfile /home/you/.ssh/known_hosts /home/you/.ssh/known_hosts2',
      'revokedhostkeys /home/you/.ssh/revoked_host_keys',
      'globalknownhostsfile /etc/ssh/ssh_known_hosts',
      'sendenv COMPANION_LLM_API_KEY',
      'setenv SECRET=1',
      'localcommand touch /tmp/x',
      'permitlocalcommand yes',
    ]),
  );
  assert.equal(
    privateConfiguration('companion-device', checked),
    [
      'Host companion-device',
      '  HostName 127.0.0.1',
      '  Port 22022',
      '  User you',
      '  IdentitiesOnly yes',
      '  IdentityFile ~/.ssh/companion-listener',
      '  IdentityFile ~/.ssh/id_ed25519',
      '  HostKeyAlias companion-device',
      '  UserKnownHostsFile /home/you/.ssh/known_hosts /home/you/.ssh/known_hosts2',
      '  GlobalKnownHostsFile /etc/ssh/ssh_known_hosts',
      '  RevokedHostKeys /home/you/.ssh/revoked_host_keys',
      '',
    ].join('\n'),
  );

  // A command supplying host keys cannot be copied: refused. A known-hosts
  // path with a space (printed unquoted, so split) is refused too.
  const base = ['hostname 127.0.0.1', 'port 22'];
  assert.throws(
    () =>
      checkResolvedConfiguration('d', resolved([...base, 'knownhostscommand /bin/hostkeys %H'])),
    /must not use a KnownHostsCommand/,
  );
  checkResolvedConfiguration('d', resolved([...base, 'knownhostscommand none']));
  for (const line of [
    'userknownhostsfile /run/private path/device /home/you/.ssh/known_hosts',
    'globalknownhostsfile /etc/ssh/known hosts',
  ]) {
    assert.throws(
      () => checkResolvedConfiguration('d', resolved([...base, line])),
      /cannot be told apart/,
      line,
    );
  }

  // A value that would not read back as one value is refused.
  for (const line of ['user a b', 'identityfile "x"', 'hostkeyalias a#b', 'user x\\y']) {
    assert.throws(
      () => checkResolvedConfiguration('d', resolved(['hostname 127.0.0.1', 'port 22', line])),
      /not a plain value/,
      line,
    );
  }
  checkResolvedConfiguration('d', resolved(['hostname 127.0.0.1', 'port 22', 'proxycommand none']));
  for (const port of ['port 0', 'port 70000', 'port x', 'port 22; id']) {
    assert.throws(
      () => checkResolvedConfiguration('d', resolved(['hostname 127.0.0.1', port])),
      /no valid Port/,
    );
  }
  for (const lines of [
    ['hostname companion-device', 'port 22'],
    ['hostname laptop.example.ts.net'],
    ['hostname 127.0.0.2'],
    ['port 22022'],
  ]) {
    assert.throws(() => checkResolvedConfiguration('d', resolved(lines)), /must lead to/);
  }
  for (const proxy of ['proxycommand nc %h %p', 'proxyjump jump.example']) {
    assert.throws(
      () => checkResolvedConfiguration('d', resolved(['hostname 127.0.0.1', 'port 22', proxy])),
      /must not use a proxy/,
    );
  }
});

test('ssh runs with a minimal environment: nothing for SendEnv to send', () => {
  const kept = sshEnvironment({
    HOME: '/home/user',
    PATH: '/usr/bin',
    USER: 'user',
    LOGNAME: 'user',
    COMPANION_LLM_API_KEY: 'secret',
    LANG: 'C.UTF-8',
    SSH_AUTH_SOCK: '/run/agent',
  });
  assert.deepEqual(kept, { HOME: '/home/user', PATH: '/usr/bin', USER: 'user', LOGNAME: 'user' });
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

  // A screenless processor that does not say it stands in for frames
  // without a screenshot cannot share, exactly as on the base.
  const notOptedIn = new UserSensorRouter({ detector: new NoIntentModel() }, log);
  new SendTextToApplication(log).subscribe(notOptedIn);
  assert.throws(() => new TypingWithoutDesktop(log).subscribe(notOptedIn), /Duplicate prefix/);
  const reversed = new UserSensorRouter({ detector: new NoIntentModel() }, log);
  new TypingWithoutDesktop(log).subscribe(reversed);
  assert.throws(() => new SendTextToApplication(log).subscribe(reversed), /Duplicate prefix/);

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

test("typing through the link keeps the device's reason in the log", async () => {
  const lines: string[] = [];
  const log = (stage: string, detail: string) => lines.push(`${stage} ${detail}`);
  const windowJson = JSON.stringify({
    address: frame.screenshot.window.address,
    class: 'editor',
    title: 'Document',
    at: [0, 0],
    size: [100, 100],
    monitor: 0,
    mapped: true,
    hidden: false,
  });
  const runs: string[] = [];
  const link = {
    runFor(window: string) {
      runs.push(window);
      return async (file: string) => {
        if (file === 'hyprctl') {
          return Buffer.from(windowJson);
        }
        throw new LinkedDeviceError(
          'wtype on the linked device: companion-link: not typed: another window is in front',
        );
      };
    },
  } as unknown as DesktopLink;

  const typing = new TypingThroughLink(new SendTextToApplication(log), false, link, log);
  assert.equal(typing.name, 'SEND_TEXT_TO_APPLICATION');
  assert.deepEqual(typing.prefixes, ['insert']);
  assert.equal(typing.instruction, new SendTextToApplication(log).instruction);

  await assert.rejects(
    typing.process({ ...frame, utterance: 'hello' }, signal()),
    DeliveryInterruptedError,
  );
  assert.deepEqual(runs, [frame.screenshot.window.address], 'typed only for the frame window');
  assert.ok(
    lines.some((line) =>
      /linked Typing on the linked device: .*another window is in front/.test(line),
    ),
    lines.join('\n'),
  );

  const enter = new TypingThroughLink(new EnterTextToApplication(log), true, link, log);
  assert.equal(enter.name, 'ENTER_TEXT_TO_APPLICATION');
  assert.equal(enter.instruction, undefined, 'the model can never choose Enter');
});

test('typing through the link: known not connected is skipped; a lost Return is said', async () => {
  const lines: string[] = [];
  const log = (stage: string, detail: string) => lines.push(`${stage} ${detail}`);
  const intents: string[] = [];
  const outcomes: string[] = [];
  const activity = {
    intentRecognized: (_id: number, intent: string) => intents.push(intent),
    outcome: (_id: number, outcome: string) => outcomes.push(outcome),
  };
  const windowJson = JSON.stringify({
    address: frame.screenshot.window.address,
    class: 'editor',
    title: 'Document',
    at: [0, 0],
    size: [100, 100],
    monitor: 0,
    mapped: true,
    hidden: false,
  });

  // The link is down before anything reaches the keyboard: the listener's
  // own focus check fails. Nothing was typed: skipped, with the reason.
  const down = {
    runFor: () => async () => {
      throw new LinkUnavailableError();
    },
  } as unknown as DesktopLink;
  const typing = new TypingThroughLink(
    new SendTextToApplication(log),
    false,
    down,
    log,
    activity as never,
  );
  await typing.process({ ...frame, utterance: 'hello' }, signal());
  assert.deepEqual(intents, ['TYPING_WITHOUT_LINK']);
  assert.deepEqual(outcomes, ['skipped']);

  // The link drops right after Return was asked for: interrupted, and the
  // log says that Return may have been pressed.
  const returnLost = {
    runFor: () => async (file: string, args: string[]) => {
      if (file === 'hyprctl') {
        return Buffer.from(windowJson);
      }
      if (args[0] === '-k') {
        const lost = new LinkUnavailableError('Connection closed');
        lost.request = 'key-return';
        throw lost;
      }
      return Buffer.alloc(0);
    },
  } as unknown as DesktopLink;
  const enter = new TypingThroughLink(new EnterTextToApplication(log), true, returnLost, log);
  await assert.rejects(
    enter.process({ ...frame, utterance: 'go' }, signal()),
    DeliveryInterruptedError,
  );
  assert.ok(
    lines.some((line) => /Return may already have been pressed/.test(line)),
    lines.join('\n'),
  );
});

test('a Return ended by the listener itself is still reported as perhaps pressed', async () => {
  const lines: string[] = [];
  const log = (stage: string, detail: string) => lines.push(`${stage} ${detail}`);
  const windowJson = JSON.stringify({
    address: frame.screenshot.window.address,
    class: 'editor',
    title: 'Document',
    at: [0, 0],
    size: [100, 100],
    monitor: 0,
    mapped: true,
    hidden: false,
  });
  const controller = new AbortController();
  let returnAsked!: () => void;
  const asked = new Promise<void>((resolve) => {
    returnAsked = resolve;
  });

  // Return goes out and its answer never comes; the listener gives up
  // (its deadline, a pause or shutdown).
  const silent = {
    runFor: () => async (file: string, args: string[], callSignal: AbortSignal) => {
      if (file === 'hyprctl') {
        return Buffer.from(windowJson);
      }
      if (args[0] === '-k') {
        returnAsked();
        return new Promise<Buffer>((_resolve, reject) => {
          callSignal.addEventListener('abort', () => reject(callSignal.reason), { once: true });
        });
      }
      return Buffer.alloc(0);
    },
  } as unknown as DesktopLink;

  const enter = new TypingThroughLink(new EnterTextToApplication(log), true, silent, log);
  const done = enter.process({ ...frame, utterance: 'go' }, controller.signal);
  await asked;
  controller.abort(Error('the listener gave up'));
  await assert.rejects(done, DeliveryInterruptedError);
  assert.ok(
    lines.some((line) => /the listener gave up; Return may already have been pressed/.test(line)),
    lines.join('\n'),
  );

  // A Return the device refused before the keystroke (another window in
  // front, status 65) is not "perhaps"; a wtype that failed or was stopped
  // (status 1, 124, 75) may have pressed it already.
  for (const [status, perhaps] of [
    [65, false],
    [64, false],
    [69, false],
    [1, true],
    [124, true],
    [75, true],
  ] as const) {
    lines.length = 0;
    const device = {
      runFor: () => async (file: string, args: string[]) => {
        if (file === 'hyprctl') {
          return Buffer.from(windowJson);
        }
        if (args[0] === '-k') {
          const failure = new LinkedDeviceError(`wtype on the linked device: status ${status}`);
          failure.status = status;
          throw failure;
        }
        return Buffer.alloc(0);
      },
    } as unknown as DesktopLink;
    const deviceEnter = new TypingThroughLink(new EnterTextToApplication(log), true, device, log);
    await assert.rejects(
      deviceEnter.process({ ...frame, utterance: 'go' }, signal()),
      DeliveryInterruptedError,
    );
    assert.equal(
      lines.some((line) => /Return may already/.test(line)),
      perhaps,
      `status ${status}: ${lines.join(' / ')}`,
    );
  }
});

test('the private configuration keeps the host-key policy and refuses unclear trust files', async (context) => {
  const resolved = (lines: string[]) => lines.join('\n') + '\n';
  const base = ['hostname 127.0.0.1', 'port 22022'];

  // A policy that accepts only host certificates is kept, word for word.
  const strict = checkResolvedConfiguration(
    'd',
    resolved([
      ...base,
      'hostkeyalgorithms ssh-ed25519-cert-v01@openssh.com',
      'casignaturealgorithms ssh-ed25519',
    ]),
  );
  const text = privateConfiguration('d', strict);
  assert.match(text, /^ {2}HostKeyAlgorithms ssh-ed25519-cert-v01@openssh\.com$/m);
  assert.match(text, /^ {2}CASignatureAlgorithms ssh-ed25519$/m);

  // The smallest RSA host key accepted is kept too.
  const rsa = checkResolvedConfiguration('d', resolved([...base, 'requiredrsasize 3072']));
  assert.match(privateConfiguration('d', rsa), /^ {2}RequiredRSASize 3072$/m);
  assert.throws(
    () => checkResolvedConfiguration('d', resolved([...base, 'requiredrsasize 3072;x'])),
    /RequiredRSASize is not a number/,
  );

  // `none` (no global known-hosts file) is OpenSSH's own word, kept.
  const dedicated = checkResolvedConfiguration(
    'd',
    resolved([
      ...base,
      'userknownhostsfile /home/you/.ssh/device_key',
      'globalknownhostsfile none',
    ]),
  );
  assert.match(privateConfiguration('d', dedicated), /^ {2}GlobalKnownHostsFile none$/m);

  // A % would be expanded a second time when the copy is read.
  for (const line of [
    'userknownhostsfile /keys/%n',
    'globalknownhostsfile /etc/ssh/%h',
    'revokedhostkeys /keys/%n',
  ]) {
    assert.throws(
      () => checkResolvedConfiguration('d', resolved([...base, line])),
      /cannot be told apart/,
      line,
    );
  }

  // One quoted path with a space, printed like two: refused when the joined
  // path is a file that exists.
  const { mkdtemp, mkdir, rm, writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const directory = await mkdtemp(join(tmpdir(), 'companion-linked-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  // The path "…/example/keys /archive": a directory "keys " (with its
  // space) holding the file "archive".
  await mkdir(join(directory, 'example', 'keys '), { recursive: true });
  await writeFile(join(directory, 'example', 'keys ', 'archive'), '');
  const split = `userknownhostsfile ${join(directory, 'example', 'keys')} /archive`;
  assert.throws(
    () => checkResolvedConfiguration('d', resolved([...base, split])),
    /cannot be told apart/,
  );
});

test('a first keyboard request that never left is "not typed", not interrupted', async () => {
  const log = () => {};
  const windowJson = JSON.stringify({
    address: frame.screenshot.window.address,
    class: 'editor',
    title: 'Document',
    at: [0, 0],
    size: [100, 100],
    monitor: 0,
    mapped: true,
    hidden: false,
  });

  // The focus check succeeds; then the link is down: the type request is
  // refused before it is sent (no `request` on the error).
  const intents: string[] = [];
  const outcomes: string[] = [];
  const activity = {
    intentRecognized: (_id: number, intent: string) => intents.push(intent),
    outcome: (_id: number, outcome: string) => outcomes.push(outcome),
  };
  const downAtType = {
    runFor: () => async (file: string) => {
      if (file === 'hyprctl') {
        return Buffer.from(windowJson);
      }
      throw new LinkUnavailableError();
    },
  } as unknown as DesktopLink;
  const typing = new TypingThroughLink(
    new SendTextToApplication(log),
    false,
    downAtType,
    log,
    activity as never,
  );
  await typing.process({ ...frame, utterance: 'hello' }, signal());
  assert.deepEqual(intents, ['TYPING_WITHOUT_LINK']);
  assert.deepEqual(outcomes, ['skipped']);

  // After the text went out, an unsent Return is still an interruption:
  // the text was typed, Enter was not pressed.
  const downAtReturn = {
    runFor: () => async (file: string, args: string[]) => {
      if (file === 'hyprctl') {
        return Buffer.from(windowJson);
      }
      if (args[0] === '-k') {
        throw new LinkUnavailableError();
      }
      return Buffer.alloc(0);
    },
  } as unknown as DesktopLink;
  const enter = new TypingThroughLink(new EnterTextToApplication(log), true, downAtReturn, log);
  await assert.rejects(
    enter.process({ ...frame, utterance: 'go' }, signal()),
    DeliveryInterruptedError,
  );
});
