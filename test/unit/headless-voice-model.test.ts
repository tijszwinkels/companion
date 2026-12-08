// The voice rule without a desktop, intent model present (`--intent-model`,
// a synthetic model on loopback): test/headless-voice-table.ts against the
// real listener and gateway.

import test from 'node:test';

import { headlessVoiceWorld } from '../headless-voice-fixture.ts';
import { pausedRow, runVoiceTable } from '../headless-voice-table.ts';

// A bound for the whole test: a stuck step fails it with a message instead
// of holding the suite; the machine's cleanup then stops every child.
test(
  'without a desktop and with an intent model, browsers listen by the rule',
  { timeout: 300_000 },
  async (context) => {
    const world = await headlessVoiceWorld(context, { intentModel: true });
    await runVoiceTable(world, 'present');
    await pausedRow(world);
  },
);
