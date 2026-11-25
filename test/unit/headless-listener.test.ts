// The rule of "Running without a desktop" (src/desktop/README.md) as one table
// of cases.
//
// The process tests start the real listener (`src/cli.ts --headless`) and the
// real gateway (`src/remote/cli.ts serve`) as child processes, with a PATH
// that holds only `node` and `flock`: no compositor, screenshot, typing,
// sound or PipeWire program can be found. The agent is the synthetic Claude
// Code fixture (test/fixtures/claude-stream.mjs); no model is called. All
// state lives in a temporary HOME and XDG_RUNTIME_DIR; the gateway binds a
// free loopback port.
//
// The agent-tool cases (panel browser, pop-out windows) need a turn that
// holds its tool lease open, so they use the runtime in-process
// (desktopFixture) with `headless: true`, against the same rule.

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { AgentSessions } from '../../src/agents/sessions.ts';
import { defaultAgentSettings } from '../../src/agents/settings.ts';
import { sessionTools } from '../../src/agents/session-tools.ts';
import { desktopFixture, waitFor } from '../desktop-fixture.ts';
import { frame, signal } from '../helpers.ts';
import {
  desktopPrograms,
  headlessMachine,
  interrupt,
  listenerArguments,
  printed,
  startChild,
  startHeadlessCompanion,
  withoutDesktop,
} from '../headless-fixture.ts';
import { connectPhone, type PhoneClient } from '../remote-fixture.ts';

/** A plain control-socket client, as a local panel would connect. */
async function controlClient(path: string) {
  const socket = createConnection(path);
  await once(socket, 'connect');
  const messages: Array<Record<string, unknown>> = [];
  let buffered = '';
  socket.setEncoding('utf8');
  socket.on('data', (chunk: string) => {
    buffered += chunk;
    let newline: number;
    while ((newline = buffered.indexOf('\n')) >= 0) {
      messages.push(JSON.parse(buffered.slice(0, newline)));
      buffered = buffered.slice(newline + 1);
    }
  });

  return {
    socket,
    messages,
    async request(request: Record<string, unknown>) {
      const requestId = randomUUID();
      socket.write(JSON.stringify({ ...request, requestId }) + '\n');
      const matches = (message: Record<string, unknown>) => message.requestId === requestId;
      await waitFor(() => messages.some(matches), 5000);
      return messages.find(matches)!;
    },
  };
}

/** One remote request through the gateway, answered with its reply. */
async function remote(phone: PhoneClient, request: Record<string, unknown>) {
  const requestId = randomUUID();
  phone.send({ requestId, ...request });
  return (await phone.reply(requestId, 10000)) as {
    type: string;
    result?: unknown;
    message?: string;
  };
}

// A bound for the whole test: a stuck step fails it with a message instead
// of holding the suite; the machine's cleanup then stops every child.
test(
  '--headless cannot be combined with options that need the desktop or speech',
  { timeout: 120_000 },
  async (context) => {
    const machine = await headlessMachine(context);

    const conflicting = [
      ['--text', 'Synthetic words'],
      ['--wav', 'test/fixtures/speech.wav'],
      ['--device', 'synthetic'],
      ['--seconds', '1'],
      ['--preview'],
      ['--graph', 'json'],
      ['--paused'],
      ['--no-desktop'],
      ['--no-startup-capture'],
      ['--phone'],
    ];

    // Each refusal comes before anything is opened; they can run together.
    const results = await Promise.all(
      conflicting.map(async (options) => {
        const child = startChild(
          process.execPath,
          listenerArguments(machine.config, ['--headless', ...options]),
          machine.env,
        );
        const code = await child.exited;
        return { options, code, output: child.output() };
      }),
    );

    for (const { options, code, output } of results) {
      assert.equal(code, 1, options.join(' '));
      assert.match(output, new RegExp(`--headless cannot be combined with ${options[0]}`));
    }

    // The intent model option belongs to --headless.
    const modelAlone = startChild(
      process.execPath,
      listenerArguments(machine.config, ['--intent-model']),
      machine.env,
    );
    assert.equal(await modelAlone.exited, 1);
    assert.match(modelAlone.output(), /--intent-model applies only to --headless/);

    // Without its speech recogniser the start stops with the reason, as with a
    // desktop, before the control socket opens.
    const noRecogniser = join(machine.directory, 'no-recogniser.json');
    await writeFile(
      noRecogniser,
      JSON.stringify({
        llm: { baseUrl: 'http://127.0.0.1:1/v1' },
        asr: {
          workerBinary: join(machine.directory, 'missing-worker'),
          modelDir: machine.directory,
        },
      }),
    );
    const missing = startChild(
      process.execPath,
      listenerArguments(noRecogniser, ['--headless']),
      machine.env,
    );
    assert.equal(await missing.exited, 1);
    assert.match(missing.output(), /error/);
    assert.doesNotMatch(missing.output(), /Utterances:/);

    // Without a runtime directory the reason names it, not --no-desktop.
    const withoutRuntime = { ...machine.env };
    delete withoutRuntime.XDG_RUNTIME_DIR;
    const child = startChild(
      process.execPath,
      listenerArguments(machine.config, ['--headless']),
      withoutRuntime,
    );
    assert.equal(await child.exited, 1);
    assert.match(child.output(), /--headless needs XDG_RUNTIME_DIR/);
    assert.doesNotMatch(child.output(), /--no-desktop/);

    // A relative runtime directory is refused the same way.
    const relative = startChild(
      process.execPath,
      listenerArguments(machine.config, ['--headless']),
      {
        ...machine.env,
        XDG_RUNTIME_DIR: 'run',
      },
    );
    assert.equal(await relative.exited, 1);
    assert.match(relative.output(), /--headless needs XDG_RUNTIME_DIR: the absolute path/);

    // So is a runtime directory other users may reach.
    const shared = join(machine.directory, 'shared-runtime');
    await mkdir(shared);
    await chmod(shared, 0o770);
    const open = startChild(process.execPath, listenerArguments(machine.config, ['--headless']), {
      ...machine.env,
      XDG_RUNTIME_DIR: shared,
    });
    assert.equal(await open.exited, 1);
    assert.match(open.output(), /--headless needs a private XDG_RUNTIME_DIR: .*chmod 700/);

    // And a private one below a directory others may write to (the whole
    // rule is tested in private-directory-path.test.ts).
    const openParent = join(machine.directory, 'open-parent');
    await mkdir(join(openParent, 'run'), { recursive: true });
    await chmod(join(openParent, 'run'), 0o700);
    await chmod(openParent, 0o777);
    const below = startChild(process.execPath, listenerArguments(machine.config, ['--headless']), {
      ...machine.env,
      XDG_RUNTIME_DIR: join(openParent, 'run'),
    });
    assert.equal(await below.exited, 1);
    assert.match(
      below.output(),
      /--headless needs a private XDG_RUNTIME_DIR: .*open-parent is writable/,
    );
  },
);

test(
  'without a desktop: conversations work through the gateway, desktop abilities are refused with their reason',
  { timeout: 120_000 },
  async (context) => {
    const machine = await headlessMachine(context);

    for (const program of desktopPrograms) {
      const lookup = startChild('/usr/bin/which', [program], machine.env);
      assert.notEqual(await lookup.exited, 0, `${program} must not be on the test PATH`);
    }

    // The listener and gateway, as the running Companion on a server starts them.
    const { listener, gateway, port, origin, pairingCode } = await startHeadlessCompanion(
      context,
      machine,
    );

    // Pair as a user would: a code from `companion-remote pair`, then the
    // browser's exchange for a device token.
    const paired = await fetch(`${origin}/api/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: origin },
      body: JSON.stringify({ code: await pairingCode(), name: 'Synthetic browser' }),
    });
    assert.equal(paired.status, 200);
    const { token } = (await paired.json()) as { token: string };

    const phone = await connectPhone(`ws://127.0.0.1:${port}/api/socket`, token, origin);
    context.after(async () => {
      phone.socket.terminate();
    });

    // Speech that follows its device selects a conversation in the tab that
    // spoke (`agent-select`). Nothing is spoken here, so none ever arrives.
    let agentSelects = 0;
    phone.socket.on('message', (data) => {
      if (JSON.parse(String(data)).type === 'agent-select') {
        agentSelects++;
      }
    });

    // The honest state: listening (browsers may listen), no microphone of the
    // computer, no sound, no media pause, no typing intents.
    const state = await phone.engine('state');
    assert.equal(state.ready, true);
    assert.equal(state.paused, false);
    assert.equal(state.soundsEnabled, false);
    assert.deepEqual(state.microphones, {
      computer: false,
      computerAvailable: false,
      listening: [],
      streams: true,
    });
    const intents = (state.intents as { name: string }[]).map((intent) => intent.name);
    assert.ok(intents.includes('TYPING_WITHOUT_DESKTOP'));
    assert.ok(!intents.includes('SEND_TEXT_TO_APPLICATION'));

    // Pause and Resume work; Listen here opens a stream (the voice rows are
    // in headless-voice.test.ts).
    assert.equal((await remote(phone, { action: 'toggle-pause' })).result, 'paused');
    assert.equal((await remote(phone, { action: 'toggle-pause' })).result, 'listening');
    const stream = await remote(phone, { action: 'audio-start' });
    assert.equal(stream.type, 'result', JSON.stringify(stream));
    assert.equal((await remote(phone, { action: 'audio-stop' })).result, 'stopped');

    // Desktop abilities, asked for by the paired browser.
    const remoteRefusals: Array<[Record<string, unknown>, RegExp]> = [
      [{ action: 'toggle-sounds' }, /has no sound feedback/],
      [{ action: 'set-computer-microphone', enabled: true }, /has no microphone of its own/],
    ];
    for (const [request, reason] of remoteRefusals) {
      const reply = await remote(phone, request);
      assert.equal(reply.type, 'error', String(request.action));
      assert.match(String(reply.message), reason, String(request.action));
    }

    // The same abilities and the local-only ones, asked for by a local client.
    const local = await controlClient(machine.controlSocket);
    context.after(async () => {
      local.socket.destroy();
    });

    // Its first snapshot already offers the browsers' microphones; no cleanup
    // switch is offered.
    await waitFor(() => local.messages.some((message) => message.type === 'state'), 5000);
    const firstState = local.messages.find((message) => message.type === 'state')!;
    assert.equal(firstState.paused, false);
    assert.equal(
      (firstState.microphones as { computerAvailable?: boolean }).computerAvailable,
      false,
    );
    assert.equal(firstState.transcriptionCleanup, null);

    const localRefusals: Array<[Record<string, unknown>, RegExp]> = [
      [{ action: 'toggle-sounds' }, /has no sound feedback/],
      [{ action: 'set-computer-microphone', enabled: true }, /has no microphone of its own/],
      [{ action: 'start-recording', id: randomUUID(), draftLength: 0 }, /no microphone to record/],
      [{ action: 'stop-recording' }, /no microphone to record/],
      [{ action: 'recording-append-result', recordingId: 'x' }, /no microphone to record/],
      [{ action: 'paste', id: randomUUID(), target: '0x1' }, /cannot type into applications/],
      [
        { action: 'submit-utterance', text: 'Synthetic', target: '0x1' },
        /cannot type into applications/,
      ],
      [{ action: 'media-playback', playing: true }, /does not pause for media playback/],
    ];
    for (const [request, reason] of localRefusals) {
      const reply = await local.request(request);
      assert.equal(reply.type, 'error', String(request.action));
      assert.match(String(reply.message), new RegExp(withoutDesktop), String(request.action));
      assert.match(String(reply.message), reason, String(request.action));
    }

    // Nothing above changed the state.
    const after = await local.request({ action: 'toggle-sounds' });
    assert.equal(after.type, 'error');
    const latest = [...local.messages].reverse().find((message) => message.type === 'state');
    assert.equal(latest?.paused, false);
    assert.equal(latest?.soundsEnabled, false);
    assert.equal(latest?.mediaPauseAvailable, false);

    // A typed conversation, answered by the synthetic Claude Code.
    const started = await remote(phone, {
      action: 'start-agent',
      text: 'Plan the synthetic trip',
      profile: 'coding',
    });
    assert.equal(started.type, 'result');
    const id = (started.result as { id: string }).id;
    // Session events are incremental: a finished turn is `completed`, and the
    // history counts the user's messages and the agent's answers.
    const answered = (historyTotal: number) =>
      phone.engine(
        'agent-session',
        (event) =>
          event.session.id === id &&
          event.session.status === 'completed' &&
          event.session.history.total === historyTotal,
      );
    const first = await answered(2);
    assert.equal(first.session.harness, 'claude-code');
    await printed(listener, 'answer       ## Answer **42**');

    // A follow-up in the same conversation.
    const followUp = await remote(phone, { action: 'send-agent', id, text: 'And the way back?' });
    assert.equal(followUp.result, 'submitted');
    await answered(4);

    // Stop a turn that keeps running.
    phone.messages.length = 0;
    assert.equal((await remote(phone, { action: 'panel-state', id })).type, 'result');
    assert.equal((await remote(phone, { action: 'send-agent', id, text: 'stall' })).type, 'result');
    const running = await phone.engine(
      'remote-agent-actions',
      (event) => event.actions.sessionId === id && event.actions.stopRunId !== '',
    );
    // Stop once the agent streams, as a reader would: a Stop before Claude Code
    // has answered its settings leaves a startup deadline behind that keeps
    // the listener alive for a minute after Ctrl+C (an existing fault of the
    // Claude Code backend, recorded in the handoff, not this mode's).
    await phone.engine(
      'agent-session',
      (event) =>
        event.session.id === id &&
        event.session.messages.some((message: { text: string }) => message.text === 'Partial'),
    );
    const stoppedRun = await remote(phone, {
      action: 'stop-agent-run',
      id,
      runId: running.actions.stopRunId,
    });
    assert.equal(stoppedRun.result, 'stopped');
    // Selecting the conversation above may republish its earlier `completed`
    // state, so wait for the stopped turn's own outcome.
    await phone.engine(
      'agent-session',
      (event) => event.session.id === id && event.session.status === 'cancelled',
    );

    // Close, then reopen from Previous sessions. Earlier events are dropped,
    // so only the reopened conversation's own event can match.
    assert.match(String((await remote(phone, { action: 'close-agent', id })).result), /^closed/);
    await phone.engine('agent-removed', (event) => event.id === id);
    phone.messages.length = 0;
    assert.equal((await remote(phone, { action: 'reopen-agent', id })).result, 'reopened');
    await phone.engine('agent-restored', (event) => event.session.id === id);

    assert.equal(agentSelects, 0);

    // Nothing in the listener's log is an error; it stops cleanly on SIGINT.
    assert.doesNotMatch(listener.output(), / error /);
    assert.equal(await interrupt(gateway), 0);
    local.socket.destroy();
    assert.equal(await interrupt(listener), 0);
    assert.match(listener.output(), /stopped\s+Capture and processing stopped/);
  },
);

/**
 * A conversation whose turn holds its tool lease open while the test calls
 * its tools, the runtime started headless, and a local client that claims to
 * be a panel with a browser and pop-out windows (so the tools would reach it
 * on a desktop).
 */
async function agentToolFixture(context: { after(callback: () => Promise<unknown>): void }) {
  const directory = await mkdtemp(join(tmpdir(), 'companion-headless-tools-'));
  let desktop: Awaited<ReturnType<typeof desktopFixture>> | undefined;
  let releaseTurn: () => void = () => {};
  context.after(async () => {
    releaseTurn();
    await Promise.allSettled([desktop?.close()]);
    await rm(directory, { recursive: true, force: true });
  });

  await writeFile(join(directory, 'companion-agent.json'), JSON.stringify(defaultAgentSettings));
  let lease: { endpoint: string; token: string; capabilities?: readonly string[] } | undefined;
  const sessions = new AgentSessions(
    {
      pi: {
        id: 'headless-tool-fixture',
        label: 'Headless tool fixture',
        dependencies: {},
        async run(request) {
          if (request.prompt.text === 'Requester') {
            lease = request.sessionTools;
            await new Promise<void>((resolve) => {
              releaseTurn = resolve;
            });
          }
        },
      },
    },
    () => {},
    directory,
  );
  desktop = await desktopFixture(async () => assert.fail('No desktop commands'), sessions, {
    headless: true,
  });

  const other = sessions.start({ ...frame, utterance: 'Other' }, signal());
  await sessions.idle();
  desktop.send({
    action: 'panel-state',
    id: other,
    composerFocused: false,
    visible: true,
    draftHost: true,
    browserHost: true,
    popoutHost: true,
    rail: 'full',
    popouts: [],
  });
  assert.equal((await desktop.reply('panel-state')).result, 'panel-recorded');

  sessions.start({ ...frame, utterance: 'Requester' }, signal());
  await waitFor(() => lease !== undefined);
  const tools = sessionTools(lease!.endpoint, lease!.token, lease!.capabilities);

  return {
    desktop,
    async call(name: string, parameters: Record<string, unknown>) {
      const tool = tools.find((candidate) => candidate.name === name);
      assert.ok(tool, `${name} is offered`);
      try {
        await tool.execute(randomUUID(), parameters as never);
        return '';
      } catch (error) {
        return (error as Error).message;
      }
    },
  };
}

test('without a desktop an agent hears why the panel browser and pop-out windows are absent', async (context) => {
  const f = await agentToolFixture(context);

  const cases: Array<[string, Record<string, unknown>, RegExp]> = [
    [
      'companion_browser_open',
      { url: 'https://example.com/' },
      /This Companion runs without a desktop; it has no panel browser\. \[unsupported\]$/,
    ],
    [
      'companion_session_present',
      { presentation: 'window' },
      /This Companion runs without a desktop; it has no conversation windows\. \[unsupported\]$/,
    ],
  ];
  for (const [name, parameters, reason] of cases) {
    assert.match(await f.call(name, parameters), reason, name);
  }

  // Neither request reached the panel.
  assert.ok(
    !f.desktop.messages.some(
      (message) => message.type === 'agent-browser-open' || message.type === 'agent-present',
    ),
  );
});

test('with a desktop the same runtime keeps Pause, Resume and sound feedback', async (context) => {
  const desktop = await desktopFixture(async () => assert.fail('No desktop commands'));
  context.after(() => desktop.close());

  desktop.send({ action: 'toggle-pause' });
  assert.equal((await desktop.reply('toggle-pause')).result, 'paused');
  desktop.send({ action: 'toggle-pause' });
  assert.equal((await desktop.reply('toggle-pause')).result, 'listening');
  desktop.send({ action: 'toggle-sounds' });
  assert.equal((await desktop.reply('toggle-sounds')).result, 'sounds-enabled');
});
