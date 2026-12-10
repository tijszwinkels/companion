// The switches and the agents' desktop tools end to end, with the real
// listener (`src/cli.ts --headless --linked-desktop HOST`), the real
// gateway, a paired browser that streams real speech, the synthetic Claude
// Code (test/fixtures/claude-stream.mjs) and the stand-in device behind a
// real sshd (test/linked-desktop-rig.ts). Nothing is switched on at the
// start; the test switches on with the real `companion-link` command, as
// the person at the device would.
//
// Speech ("insert …"):
//   nothing on          → no screenshot (the log says why), "Not typed: the
//                          screen is switched off on the linked device", skipped
//   the screen only     → "Not typed: input is switched off on the linked
//                          device", skipped, nothing typed
//   both                → typed, sent
//
// An agent turn: the synthetic Claude Code starts the real MCP bridge from
// its --mcp-config and calls the six desktop tools through it; the bridge
// reaches the device only through the listener's link.

import assert from 'node:assert/strict';
import { copyFile, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';

import { headlessVoiceWorld } from '../headless-voice-fixture.ts';
import type { HeadlessMachine } from '../headless-fixture.ts';
import { eventually, linkedHost, linkedRig } from '../linked-desktop-rig.ts';

type Json = Record<string, any>;

test('linked desktop: the switches decide, for speech and for an agent turn', async (context) => {
  const rig = await linkedRig(context, { switchesOn: false });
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
  await eventually(async () => /link .*: connected/.test(listener.output()));

  // The two refusals have their own labels in Activity.
  const state = await world.listeningTab.engine('state');
  const label = (name: string) =>
    (state.intents as { name: string; label: string }[]).find((intent) => intent.name === name)
      ?.label;
  assert.equal(
    label('TYPING_INPUT_SWITCHED_OFF'),
    'Not typed: input is switched off on the linked device',
  );
  assert.equal(
    label('TYPING_SCREEN_SWITCHED_OFF'),
    'Not typed: the screen is switched off on the linked device',
  );

  const started = await world.microphone.start();
  assert.equal(started.type, 'result', JSON.stringify(started));
  await world.shows(world.listeningTab, world.ids.y);

  // Nothing switched on: no screenshot, and typing is refused for that reason.
  let entry = await world.say('insert first try');
  assert.equal(entry.intent, 'TYPING_SCREEN_SWITCHED_OFF');
  assert.equal(entry.outcome, 'skipped');
  await eventually(
    async () =>
      /No screenshot: the screen is switched off on the linked device/.test(listener.output()),
    20_000,
    'the log line about the screenshot',
  );

  // The screen only: the screenshot is taken, typing is refused on the device.
  assert.equal((await rig.switches('allow', 'screen')).status, 0);
  entry = await world.say('insert second try');
  assert.equal(entry.intent, 'TYPING_INPUT_SWITCHED_OFF');
  assert.equal(entry.outcome, 'skipped');
  assert.equal(entry.application, 'stand-in-editor');
  assert.equal(await rig.typed(), '');

  // Both: typed.
  assert.equal((await rig.switches('allow', 'input', '15m')).status, 0);
  entry = await world.say('insert third try');
  assert.equal(entry.intent, 'SEND_TEXT_TO_APPLICATION');
  assert.equal(entry.outcome, 'sent');
  assert.equal(await rig.typed(), 'third try');
  await world.microphone.stop();

  // An agent turn with the desktop tools switched on for this Companion.
  const agents = join(machine!.home, 'companion', 'agents');
  await writeFile(
    join(agents, 'claude-tools.json'),
    JSON.stringify({ desktop: { linkedDevice: true } }),
  );
  await world.idle();

  const turn = async (switchState: string): Promise<Json[]> => {
    await world.conversation(`desktop ${switchState}`);
    return JSON.parse(await readFile(join(agents, 'desktop-tools.json'), 'utf8'));
  };

  let results = await turn('both on');
  assert.deepEqual(results[0].names.slice(-6), [
    'list_windows',
    'focus_window',
    'click_active_window',
    'screenshot_active_window',
    'type_text_active_window',
    'press_keys_active_window',
  ]);
  const byTool = (list: Json[]) => new Map(list.slice(1).map((result) => [result.tool, result]));
  let tools = byTool(results);
  for (const [name, result] of tools) {
    assert.equal(result.isError, false, `${name}: ${result.text}`);
  }
  assert.equal(tools.get('screenshot_active_window')!.images, 1);
  assert.equal(await rig.typed(), 'third trytyped by the agent[-M ctrl -k l -m ctrl]');
  assert.equal(await readFile(join(rig.device.device, 'clicks.txt'), 'utf8'), 'click 110,100\n');

  // Input switched off again: the agent may look, not act, and is told why.
  assert.equal((await rig.switches('deny', 'input')).status, 0);
  results = await turn('screen only');
  tools = byTool(results);
  assert.equal(tools.get('list_windows')!.isError, false);
  assert.equal(tools.get('screenshot_active_window')!.isError, false);
  for (const name of [
    'focus_window',
    'click_active_window',
    'type_text_active_window',
    'press_keys_active_window',
  ]) {
    assert.equal(tools.get(name)!.isError, true, name);
    assert.match(tools.get(name)!.text, /input is switched off on this computer/, name);
    assert.match(tools.get(name)!.text, /companion-link test allow/, name);
  }

  // The link down: every tool says so.
  await rig.relay.cut();
  await eventually(async () =>
    /link .*: the linked device is not connected/.test(listener.output()),
  );
  results = await turn('link down');
  for (const [name, result] of byTool(results)) {
    assert.equal(result.isError, true, name);
    assert.match(result.text, /the linked device is not connected/, name);
  }
  assert.equal(await rig.typed(), 'third trytyped by the agent[-M ctrl -k l -m ctrl]');
});
