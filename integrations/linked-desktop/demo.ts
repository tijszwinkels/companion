/**
 * Linked desktop demonstration: `npm run linked-desktop:demo`.
 *
 * Plays one case end to end and says what happened at each step:
 *
 *   1. The real listener starts without a desktop, linked to a stand-in
 *      device (`--headless --linked-desktop`), with the real gateway.
 *   2. A paired browser connection streams real speech, as Listen here does;
 *      the test recogniser hears the phrase the demo chose.
 *   3. "insert …": the screenshot is taken on the device, the text typed
 *      there. "new session …": a conversation starts with the screenshot.
 *   4. The link is cut (the device's service stopped): the same "insert …"
 *      is refused with the reason.
 *   5. The link returns: typing works again, without a restart.
 *
 * The device is a stand-in: programs named hyprctl, grim and wtype that log
 * what they are asked and answer like the real ones, behind a real OpenSSH
 * server started for the demo on loopback, with its own keys, and the real
 * entry script. The agent is the synthetic Claude Code of the tests. Nothing
 * reads personal data, uses ~/.ssh, calls a model or binds a non-loopback
 * address. Everything is removed at the end.
 */

import { copyFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { HeadlessMachine } from '../../test/headless-fixture.ts';
import { headlessVoiceWorld } from '../../test/headless-voice-fixture.ts';
import { eventually, linkedHost, linkedRig } from '../../test/linked-desktop-rig.ts';

type Json = Record<string, any>;

/** The fixtures' clean-up hooks, run at the end in reverse order. */
const cleanups: (() => Promise<unknown>)[] = [];
const context = {
  after(callback: () => Promise<unknown>) {
    cleanups.push(callback);
  },
};

let step = 0;
function say(text: string): void {
  step += 1;
  console.log(`\n${step}. ${text}`);
}
function detail(text: string): void {
  console.log(`   ${text}`);
}

async function main(): Promise<void> {
  say('Starting a stand-in device behind a real SSH server on this machine (loopback only).');
  const rig = await linkedRig(context);
  detail('Its programs hyprctl, grim and wtype are stand-ins; the entry script is the real one.');

  say('Starting the listener: npm start -- --headless --linked-desktop companion-device-test');
  let machine: HeadlessMachine | undefined;
  const world = await headlessVoiceWorld(context, {
    intentModel: false,
    linkedDesktop: {
      host: linkedHost,
      async prepare(prepared) {
        machine = prepared;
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
  detail(`Listener log: ${linkLines().at(-1)!.trim()}`);
  detail('A browser is paired; it shows conversation Y and switches Listen here on.');
  await world.microphone.start();
  await world.shows(world.listeningTab, world.ids.y);

  const describe = (entry: Json) =>
    `Activity: "${entry.utterance}" → ${entry.intent} · ${entry.outcome}` +
    (entry.application ? ` · application ${entry.application}` : ' · no application');

  say('The user says "insert hello from the server" into the browser.');
  let calls = (await rig.calls()).length;
  let entry = await world.say('insert hello from the server');
  detail(describe(entry));
  const programs = (await rig.calls())
    .slice(calls)
    .filter((call) => call.program !== 'systemctl')
    .map((call) => {
      // The Lua line of the keyboard check is long: show its start.
      const line = `${call.program} ${call.args.join(' ')}`;
      return line.length > 72 ? `${line.slice(0, 72)}…` : line;
    });
  detail('On the device, through the link:');
  for (const program of programs) {
    detail(`  ${program}`);
  }
  detail(`Typed on the device: "${await rig.typed()}"`);

  say('The user says "new session what is on my screen".');
  entry = await world.say('new session what is on my screen');
  detail(describe(entry));
  await world.idle();
  const request = JSON.parse(
    await readFile(join(machine!.home, 'companion', 'agents', 'request.json'), 'utf8'),
  );
  const attached = JSON.stringify(request.message).includes('"type":"image"');
  detail(
    attached
      ? 'The new conversation received the device screenshot as an image.'
      : 'The new conversation received NO screenshot (unexpected).',
  );
  await world.shows(world.listeningTab, world.ids.y);

  say("The link is cut, as when the device's service stops.");
  await rig.relay.cut();
  await eventually(async () =>
    linkLines().some((line) => line.includes('the linked device is not connected')),
  );
  detail(`Listener log: ${linkLines().at(-1)!.trim()}`);

  say('The user says "insert hello again".');
  const typedBefore = await rig.typed();
  calls = (await rig.calls()).length;
  entry = await world.say('insert hello again');
  detail(describe(entry));
  const states = (await world.listeningTab.engine('state')).intents as Json[];
  const label = states.find((state) => state.name === entry.intent)?.label;
  detail(`The browser shows it as: "${label}"`);
  const reached = (await rig.calls()).length !== calls;
  detail(reached ? 'The device WAS reached (unexpected).' : 'The device was not reached.');
  detail(
    (await rig.typed()) === typedBefore
      ? 'Nothing more was typed.'
      : 'Something was typed (unexpected).',
  );

  say('The link returns (the service starts again). No restart of the listener.');
  await rig.relay.restore();
  await eventually(async () => linkLines().at(-1)!.endsWith(': connected'));
  detail(`Listener log: ${linkLines().at(-1)!.trim()}`);

  say('The user says "insert back again".');
  entry = await world.say('insert back again');
  detail(describe(entry));
  detail(`Typed on the device so far: "${await rig.typed()}"`);

  say('Stopping the listener and removing everything.');
  await world.microphone.stop();
}

let failed = false;
try {
  await main();
} catch (error) {
  failed = true;
  console.error('\nThe demonstration failed:', error);
} finally {
  for (const cleanup of cleanups.reverse()) {
    try {
      await cleanup();
    } catch (error) {
      console.error('Clean-up failed:', error);
    }
  }
  console.log(failed ? '\nDone, with a failure (see above).' : '\nDone.');
  process.exitCode = failed ? 1 : 0;
}
