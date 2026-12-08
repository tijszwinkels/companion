// The linked desktop end to end: the real listener (`src/cli.ts --headless
// --linked-desktop HOST`), the real gateway, a paired browser that streams
// real speech, the test recogniser, the synthetic Claude Code, and the
// stand-in device behind a real sshd and the relay
// (test/linked-desktop-rig.ts, test/headless-voice-fixture.ts).
//
// The rows of the rule (src/desktop/README.md, "Linked desktop"), with the
// listening tab showing conversation Y and no intent model:
//
//   utterance          connected                          not connected
//   insert …           typed on the device, sent          "Not typed: the linked device …", skipped
//   enter …            typed + Enter on the device, sent  "Not typed: the linked device …", skipped
//   plain words        to Y, with the device's screenshot to Y, without a screenshot
//
// then back again without a restart, and typing that is cut off: the
// Activity entry ends `interrupted` and the device stopped typing.

import assert from 'node:assert/strict';
import { copyFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';

import {
  headlessMachine,
  interrupt,
  listenerArguments,
  startChild,
  type HeadlessMachine,
} from '../headless-fixture.ts';
import { headlessVoiceWorld } from '../headless-voice-fixture.ts';
import { eventually, linkedHost, linkedRig, processesNaming } from '../linked-desktop-rig.ts';

test('linked desktop: screenshot and typing on the device, refused while the link is down', async (context) => {
  const rig = await linkedRig(context);
  let machine: HeadlessMachine | undefined;
  const world = await headlessVoiceWorld(context, {
    intentModel: false,
    linkedDesktop: {
      host: linkedHost,
      async prepare(prepared) {
        machine = prepared;
        // The listener's PATH: node, flock and the rig's ssh (with its config).
        await copyFile(rig.ssh, join(prepared.binaries, 'ssh'));
      },
    },
  });
  const listener = world.companion.listener;
  const linkLines = () =>
    listener
      .output()
      .split('\n')
      .filter((line) => line.includes(' link '));

  await eventually(async () => linkLines().some((line) => line.endsWith(': connected')));
  assert.match(listener.output(), /headless: browsers listen, linked desktop/);

  // The intents of this mode: typing through the link, its refusal, and the
  // rest as without a desktop.
  const state = await world.listeningTab.engine('state');
  const intents = (state.intents as { name: string; label: string }[]).map((intent) => intent.name);
  for (const name of [
    'SEND_TEXT_TO_APPLICATION',
    'ENTER_TEXT_TO_APPLICATION',
    'TYPING_WITHOUT_LINK',
  ]) {
    assert.ok(intents.includes(name), name);
  }
  assert.ok(!intents.includes('TYPING_WITHOUT_DESKTOP'));
  assert.equal(state.microphones.computerAvailable, false);

  const started = await world.microphone.start();
  assert.equal(started.type, 'result', JSON.stringify(started));
  await world.shows(world.listeningTab, world.ids.y);

  // Connected: "insert …" types on the device, into the window in front.
  const marker = join(rig.directory, 'pwned');
  const hostile = `hello $(touch ${marker}) 'quoted' "double"`;
  let entry = await world.say(`insert ${hostile}`);
  assert.equal(entry.intent, 'SEND_TEXT_TO_APPLICATION');
  assert.equal(entry.outcome, 'sent');
  assert.equal(entry.application, 'stand-in-editor');
  assert.equal(await rig.typed(), hostile);

  entry = await world.say('enter and submit');
  assert.equal(entry.intent, 'ENTER_TEXT_TO_APPLICATION');
  assert.equal(entry.outcome, 'sent');
  assert.equal(await rig.typed(), hostile + 'and submit⏎');

  // Plain words: to the conversation the tab shows (a follow-up carries no
  // screenshot, as on a desktop); Activity names the device's application.
  await world.idle();
  entry = await world.say('please look at this window');
  assert.equal(entry.intent, 'CONTINUE_OPEN_AGENT_CONVERSATION');
  assert.equal(entry.application, 'stand-in-editor');
  await world.idle();
  assert.deepEqual(world.receivedBy('please look at this window'), [world.ids.y]);

  // A new conversation starts with the device's screenshot attached.
  // The synthetic agent writes request.json itself, in its own process: wait
  // until it holds the request for the words just spoken (a half-written
  // file is read again).
  const agentRequest = async (words: string) => {
    const path = join(machine!.home, 'companion', 'agents', 'request.json');
    let found: { message: unknown } | undefined;
    await eventually(
      async () => {
        try {
          const request = JSON.parse(await readFile(path, 'utf8'));
          if (JSON.stringify(request.message).includes(words)) {
            found = request;
          }
        } catch {
          // Not written yet, or being written.
        }
        return found !== undefined;
      },
      20_000,
      `the agent's request for "${words}"`,
    );
    return found!;
  };
  entry = await world.say('new session what is on my screen');
  assert.equal(entry.intent, 'START_CODING_AGENT_SESSION');
  await world.idle();
  let request = await agentRequest('what is on my screen');
  assert.match(JSON.stringify(request.message), /what is on my screen/);
  assert.match(JSON.stringify(request.message), /"type":"image"/, 'the screenshot is attached');
  assert.match(JSON.stringify(request.message), /stand-in-editor/);
  await world.shows(world.listeningTab, world.ids.y);

  // The link goes down: the device's service stopped.
  await rig.relay.cut();
  await eventually(async () =>
    linkLines().some((line) => line.includes(': the linked device is not connected')),
  );
  const typedBefore = await rig.typed();

  entry = await world.say('insert not now');
  assert.equal(entry.intent, 'TYPING_WITHOUT_LINK');
  assert.equal(entry.outcome, 'skipped');
  const label = (state.intents as { name: string; label: string }[]).find(
    (intent) => intent.name === 'TYPING_WITHOUT_LINK',
  )?.label;
  assert.equal(label, 'Not typed: the linked device is not connected');

  entry = await world.say('enter not now');
  assert.equal(entry.intent, 'TYPING_WITHOUT_LINK');
  assert.equal(entry.outcome, 'skipped');

  entry = await world.say('new session without a screen');
  assert.equal(entry.intent, 'START_CODING_AGENT_SESSION');
  await world.idle();
  request = await agentRequest('without a screen');
  assert.match(JSON.stringify(request.message), /without a screen/);
  assert.doesNotMatch(JSON.stringify(request.message), /"type":"image"/);
  await world.shows(world.listeningTab, world.ids.y);

  await world.idle();
  entry = await world.say('words while the link is down');
  assert.equal(entry.intent, 'CONTINUE_OPEN_AGENT_CONVERSATION');
  assert.equal(entry.application, null, 'no screenshot, no application');
  await world.idle();
  assert.deepEqual(world.receivedBy('words while the link is down'), [world.ids.y]);
  assert.equal(await rig.typed(), typedBefore, 'nothing was typed');
  // The listener's log comes on its own stream: wait for the line.
  await eventually(
    async () => /No screenshot: the linked device is not connected/.test(listener.output()),
    20_000,
    'the log line about the missing screenshot',
  );

  // Back again, without a restart.
  await rig.relay.restore();
  await eventually(async () => linkLines().at(-1)!.endsWith(': connected'));
  entry = await world.say('insert back again');
  assert.equal(entry.intent, 'SEND_TEXT_TO_APPLICATION');
  assert.equal(entry.outcome, 'sent');
  assert.equal(await rig.typed(), typedBefore + 'back again');

  // Typing cut off part-way: interrupted; the device stopped typing.
  await rig.control({ typeDelayMs: 50 });
  const long = 'a long dictation that takes a while to type on the device';
  const before = (await rig.typed()).length;
  const cutEntry = world.say(`insert ${long}`);
  await eventually(async () => (await rig.typed()).length > before + 5, 20_000, 'some typing');
  await rig.relay.cut();
  entry = await cutEntry;
  assert.equal(entry.intent, 'SEND_TEXT_TO_APPLICATION');
  assert.equal(entry.outcome, 'interrupted');
  await eventually(async () => (await rig.programsRunning()).length === 0, 20_000, 'wtype to end');
  const partly = (await rig.typed()).slice(before);
  assert.ok(partly.length > 5 && partly.length < long.length, partly);
  assert.ok(long.startsWith(partly));

  // The listener stops cleanly and leaves no ssh process behind. (Its exit
  // status is 1, as with a desktop, because one utterance failed: the
  // interrupted typing above.)
  await world.microphone.stop();
  assert.equal(await interrupt(listener), 1, listener.output().slice(-2000));
  assert.deepEqual(
    await processesNaming(join(machine!.directory, 'runtime', 'companion-link')),
    [],
  );
  assert.match(listener.output(), /Capture and processing stopped/);
});

test('--linked-desktop needs --headless and a Host name', async (context) => {
  const machine = await headlessMachine(context);

  const cases: [string[], RegExp][] = [
    [['--linked-desktop', 'companion-device'], /--linked-desktop applies only to --headless/],
    [['--headless', '--linked-desktop=-oProxyCommand=id'], /needs the name of a Host entry/],
    [['--headless', '--linked-desktop', '-oProxyCommand=id'], /argument is ambiguous/],
    [['--headless', '--linked-desktop', 'you@device'], /needs the name of a Host entry/],
    [['--headless', '--linked-desktop', ''], /needs the name of a Host entry/],
  ];
  for (const [args, message] of cases) {
    const child = startChild(
      process.execPath,
      listenerArguments(machine.config, args),
      machine.env,
    );
    assert.equal(await child.exited, 1, args.join(' '));
    assert.match(child.output(), message);
  }
});
