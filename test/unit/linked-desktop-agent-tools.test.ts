// The agents' desktop tools on a linked desktop, from the bridge's tool
// call to the device and back: the bridge's tools
// (src/agents/claude/parity/desktop/linked-tools.ts) call the listener's
// real session-tool endpoint (src/agents/session-tools-service.ts) with a
// real per-turn lease; the listener's handler
// (src/linked-desktop/agent-service.ts) carries each call through a real
// DesktopLink and a real sshd to the stand-in device
// (test/linked-desktop-rig.ts), whose real entry script applies the
// switches.
//
// Tables:
//   which tools exist: claude-tools.json × the listener's capability;
//   each tool × switch state (off, screen only, both) → what the agent gets
//     and what the device did;
//   each tool × link state (never connected, lost before the call, lost
//     during the call) → what the agent gets;
//   the turn ending during a call → the device's program is stopped.

import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import { bridgeTools, type BridgeTool } from '../../src/agents/claude/bridge-tools.ts';
import { parseClaudeToolSettings } from '../../src/agents/claude/parity/settings.ts';
import type { ToolOutput } from '../../src/agents/claude/tool-output.ts';
import {
  SessionToolService,
  type SessionToolHost,
} from '../../src/agents/session-tools-service.ts';
import { serveAgentDesktopRequest } from '../../src/linked-desktop/agent-service.ts';
import { DesktopLink } from '../../src/linked-desktop/link.ts';
import { eventually, linkedHost, linkedRig, type LinkedRig } from '../linked-desktop-rig.ts';

const window = '0x5a5a5a5a';
const region = '100,80 800x600';

/** The six tools of the linked desktop group, in the order the bridge offers them. */
const linkedToolNames = [
  'list_windows',
  'focus_window',
  'click_active_window',
  'screenshot_active_window',
  'type_text_active_window',
  'press_keys_active_window',
];

/**
 * The listener's side: a link to the rig's device and a session-tool
 * service whose host serves the linked desktop through it (as cli.ts and
 * AgentSessions wire it). `withLink: false` is a listener without one.
 */
async function listenerSide(context: TestContext, rig: LinkedRig, withLink = true) {
  const runtime = await mkdtemp(join(rig.directory, 'rt-'));
  const link = new DesktopLink({
    host: linkedHost,
    runtimeDirectory: runtime,
    ssh: rig.ssh,
    log: () => {},
    retryDelaysMs: [200, 400],
  });
  context.after(() => link.close());
  await link.start();

  const host = {
    title: () => 'conversation',
    directory: () => ({ open: [], previous: [], previousMatches: 0 }),
    ...(withLink
      ? {
          linkedDesktopAvailable: () => true,
          linkedDesktop: (call: Record<string, unknown>, signal: AbortSignal) =>
            serveAgentDesktopRequest(link, call, signal),
        }
      : {}),
  } as unknown as SessionToolHost;
  const service = new SessionToolService(host);
  context.after(() => service.close());
  return { link, service };
}

/** One turn's bridge tools, from a fresh lease, as mcp-server.ts builds them. */
/**
 * One turn's bridge tools, from a fresh lease, as mcp-server.ts builds them.
 * The lease allows the linked desktop as AgentSessions grants it: for a
 * Claude Code turn whose claude-tools.json says linkedDevice (`harness`
 * "pi" never).
 */
async function turnTools(
  context: TestContext,
  service: SessionToolService,
  settings: Record<string, unknown>,
  harness: 'claude-code' | 'pi' = 'claude-code',
) {
  const turn = new AbortController();
  context.after(() => turn.abort());
  const parsed = parseClaudeToolSettings(settings);
  const lease = await service.lease(
    '00000000-0000-4000-8000-000000000001',
    'turn-1',
    0,
    turn.signal,
    { linkedDesktop: harness === 'claude-code' && parsed.desktop?.linkedDevice === true },
  );
  const tools = bridgeTools(
    {
      sessionTools: {
        endpoint: lease.endpoint,
        token: lease.token,
        capabilities: lease.capabilities,
      },
    },
    parsed,
  );
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  return { tools, byName, lease, turn };
}

/** A request straight to the endpoint with a lease, as any holder of it could send. */
async function post(lease: { endpoint: string; token: string }, body: Record<string, unknown>) {
  const response = await fetch(lease.endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${lease.token}` },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

let callNumber = 0;

/** Run one tool; the result's text, or the error's message. */
async function call(
  tools: Map<string, BridgeTool>,
  name: string,
  parameters: Record<string, unknown>,
  signal = new AbortController().signal,
): Promise<{ ok: boolean; text: string; images: number }> {
  try {
    // Each call its own tool-use ID, as Claude Code gives them.
    callNumber += 1;
    const result = await tools.get(name)!.execute(`toolu_${callNumber}`, parameters, signal);
    if (typeof result === 'string') {
      return { ok: true, text: result, images: 0 };
    }
    const output = result as ToolOutput;
    return { ok: true, text: output.text, images: output.images?.length ?? 0 };
  } catch (error) {
    return { ok: false, text: (error as Error).message, images: 0 };
  }
}

/** One call of each of the six tools, with the stand-in window's values. */
const everyTool: [string, Record<string, unknown>][] = [
  ['list_windows', {}],
  ['screenshot_active_window', {}],
  ['focus_window', { window_address: window, expected_app: 'stand-in-editor', expected_pid: 4242 }],
  ['click_active_window', { x: 10, y: 20, window_address: window, expected_region: region }],
  ['type_text_active_window', { text: 'from the agent', window_address: window }],
  ['press_keys_active_window', { keys: 'ctrl+l', window_address: window }],
];

const looks = new Set(['list_windows', 'screenshot_active_window']);

test('the linked tools exist only when switched on and announced by the listener', async (context) => {
  const rig = await linkedRig(context);
  const withLink = await listenerSide(context, rig);
  const withoutLink = await listenerSide(context, rig, false);

  // A listener with a link announces it; one without does not.
  let turn = await turnTools(context, withLink.service, { desktop: { linkedDevice: true } });
  assert.ok(turn.lease.capabilities.includes('linked-desktop'));
  assert.deepEqual(
    turn.tools.map((tool) => tool.name).filter((name) => linkedToolNames.includes(name)),
    linkedToolNames,
  );
  for (const tool of turn.tools.filter((tool) => linkedToolNames.includes(tool.name))) {
    assert.match(tool.description, /the user's own computer/, tool.name);
    assert.match(tool.description, /companion-link NAME allow screen/, tool.name);
    assert.match(tool.description, /do not retry/i, tool.name);
  }

  turn = await turnTools(context, withoutLink.service, { desktop: { linkedDevice: true } });
  assert.ok(!turn.lease.capabilities.includes('linked-desktop'));
  assert.deepEqual(
    turn.tools.filter((tool) => linkedToolNames.includes(tool.name)),
    [],
    'linkedDevice without a link: no desktop tools at all',
  );

  // Without linkedDevice: exactly the local group, as before (four tools,
  // not acting through the link), even on a listener with a link.
  turn = await turnTools(context, withLink.service, { desktop: {} });
  assert.deepEqual(
    turn.tools.map((tool) => tool.name).filter((name) => linkedToolNames.includes(name)),
    ['list_windows', 'focus_window', 'click_active_window', 'screenshot_active_window'],
  );
  assert.doesNotMatch(turn.byName.get('list_windows')!.description, /own computer/);

  // A lease without the linked desktop (no linkedDevice, or a Pi turn):
  // the capability is not announced, and the endpoint refuses the method
  // even when asked directly with that lease's token.
  for (const [settings, harness] of [
    [{ desktop: {} }, 'claude-code'],
    [{ desktop: { linkedDevice: true } }, 'pi'],
  ] as const) {
    turn = await turnTools(context, withLink.service, settings, harness);
    assert.ok(!turn.lease.capabilities.includes('linked-desktop'), harness);
    const direct = await post(turn.lease, {
      method: 'linked-desktop',
      requestId: 'direct',
      request: 'activewindow',
    });
    assert.equal(direct.status, 403, JSON.stringify(direct.body));
  }
  assert.deepEqual(
    (await rig.calls()).filter((entry) => entry.program !== 'systemctl'),
    [],
    'nothing reached the device',
  );

  // No desktop section: no desktop tools.
  turn = await turnTools(context, withLink.service, {});
  assert.deepEqual(
    turn.tools.filter((tool) => linkedToolNames.includes(tool.name)),
    [],
  );

  // The settings: linkedDevice is a boolean and excludes a local helper.
  assert.throws(() => parseClaudeToolSettings({ desktop: { linkedDevice: 'yes' } }));
  assert.throws(() =>
    parseClaudeToolSettings({ desktop: { linkedDevice: true, pointerHelper: '/usr/bin/x' } }),
  );
});

test('each tool × the switches: carried out only as far as the device allows', async (context) => {
  const rig = await linkedRig(context, { switchesOn: false });
  const listener = await listenerSide(context, rig);
  await eventually(async () => listener.link.connected, 20_000, 'the link to connect');
  const { byName, lease } = await turnTools(context, listener.service, {
    desktop: { linkedDevice: true },
  });

  // Nothing switched on: every tool refused, the switch named, the user's
  // command and "do not retry" in the message; nothing ran on the desktop.
  for (const [name, parameters] of everyTool) {
    const result = await call(byName, name, parameters);
    assert.equal(result.ok, false, name);
    assert.match(result.text, /switched off on this computer/, name);
    assert.match(result.text, /companion-link test allow/, name);
    assert.match(result.text, /do not retry/, name);
  }
  const programs = async () =>
    (await rig.calls()).filter((entry) => entry.program !== 'systemctl').length;
  assert.equal(await programs(), 0);

  // The screen only: looking works, acting is refused.
  assert.equal((await rig.switches('allow', 'screen')).status, 0);
  for (const [name, parameters] of everyTool) {
    const result = await call(byName, name, parameters);
    if (looks.has(name)) {
      assert.equal(result.ok, true, `${name}: ${result.text}`);
    } else {
      assert.equal(result.ok, false, name);
      assert.match(result.text, /input is switched off on this computer/, name);
    }
  }
  assert.equal(await rig.typed(), '');
  // A refused focus is reported as not focused, not as "may have changed".
  const refusedFocus = await call(byName, 'focus_window', everyTool[2][1]);
  assert.match(refusedFocus.text, /^Not focused: /);
  assert.doesNotMatch(refusedFocus.text, /may have changed/);
  // A window that is no longer in the list: not focused either.
  const goneWindow = await call(byName, 'focus_window', {
    window_address: '0x1234',
    expected_app: 'stand-in-editor',
    expected_pid: 4242,
  });
  assert.match(goneWindow.text, /^Not focused: Window closed/);

  // Both: every tool does its work on the device.
  assert.equal((await rig.switches('allow', 'input', '15m')).status, 0);
  const results = new Map<string, { ok: boolean; text: string; images: number }>();
  for (const [name, parameters] of everyTool) {
    results.set(name, await call(byName, name, parameters));
    assert.equal(results.get(name)!.ok, true, `${name}: ${results.get(name)!.text}`);
  }
  const listed = JSON.parse(results.get('list_windows')!.text);
  assert.equal(listed.windows[0].address, window);
  assert.equal(listed.windows[0].app, 'stand-in-editor');

  const shot = results.get('screenshot_active_window')!;
  assert.equal(shot.images, 1);
  const described = JSON.parse(shot.text);
  assert.equal(described.address, window);
  assert.equal(described.region, region);
  assert.equal(described.image_scale, 1);

  assert.match(results.get('click_active_window')!.text, /global \(110, 100\)/);
  assert.equal(await readFile(join(rig.device.device, 'clicks.txt'), 'utf8'), 'click 110,100\n');
  assert.equal(await rig.typed(), 'from the agent[-M ctrl -k l -m ctrl]');

  // A large window comes back scaled to 1280 pixels a side.
  await rig.control({
    window: {
      address: window,
      mapped: true,
      at: [0, 0],
      size: [2560, 1440],
      class: 'stand-in-browser',
      title: 'big',
      pid: 4242,
    },
  });
  const large = await call(byName, 'screenshot_active_window', {});
  assert.equal(large.ok, true, large.text);
  assert.equal(JSON.parse(large.text).image_scale, 0.5);

  // Too many bytes even at 1280 pixels (a photo): taken once more, smaller.
  await rig.control({
    largePngAboveScale: 0.4,
    window: {
      address: window,
      mapped: true,
      at: [0, 0],
      size: [2560, 1440],
      class: 'stand-in-browser',
      title: 'big',
      pid: 4242,
    },
  });
  const detailed = await call(byName, 'screenshot_active_window', {});
  assert.equal(detailed.ok, true, detailed.text);
  assert.equal(JSON.parse(detailed.text).image_scale, 0.3);
  assert.equal(detailed.images, 1);

  // The same acting call delivered twice (the same tool-use ID): done once.
  await rig.control({});
  const typedBefore = await rig.typed();
  const typeTool = byName.get('type_text_active_window')!;
  const once = { text: 'once', window_address: window };
  const signal = new AbortController().signal;
  await typeTool.execute('toolu_repeated', once, signal);
  await typeTool.execute('toolu_repeated', once, signal);
  assert.equal(await rig.typed(), typedBefore + 'once');
  await typeTool.execute('toolu_another', once, signal);
  assert.equal(await rig.typed(), typedBefore + 'onceonce');

  // An acting call must name its tool call.
  const unnamed = await post(lease, {
    method: 'linked-desktop',
    request: 'key',
    window,
    keys: 'Return',
  });
  assert.equal(unnamed.status, 400);

  // An acting call cancelled while it runs (the bridge went away): a
  // repeated delivery hears that it may or may not have happened, never
  // that it was not performed.
  await rig.control({ typeDelayMs: 50 });
  const typedBeforeCancel = (await rig.typed()).length;
  const cancel = new AbortController();
  const cancelled = fetch(lease.endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${lease.token}` },
    body: JSON.stringify({
      method: 'linked-desktop',
      requestId: 'toolu_cancelled',
      request: 'type',
      window,
      text: 'c'.repeat(100),
    }),
    signal: cancel.signal,
  }).catch(() => undefined);
  await eventually(
    async () => (await rig.typed()).length > typedBeforeCancel,
    20_000,
    'typing to start',
  );
  cancel.abort();
  await cancelled;
  await eventually(async () => (await rig.programsRunning()).length === 0, 20_000, 'wtype to stop');
  const repeated = await post(lease, {
    method: 'linked-desktop',
    requestId: 'toolu_cancelled',
    request: 'type',
    window,
    text: 'c'.repeat(100),
  });
  assert.equal(repeated.status, 409, JSON.stringify(repeated.body));
  assert.equal(repeated.body.code, 'unconfirmed');
  assert.match(String(repeated.body.error), /may or may not have happened/);
  await rig.control({});

  // More calls at once than the listener carries: the rest are refused as
  // busy, with nothing done.
  await rig.control({ slowMs: { hyprctl: 1500 } });
  const burst = await Promise.all(
    Array.from({ length: 6 }, () =>
      post(lease, { method: 'linked-desktop', requestId: 'burst', request: 'monitors' }),
    ),
  );
  const statuses = burst.map((reply) => reply.status).sort();
  assert.deepEqual(statuses, [200, 200, 200, 200, 429, 429]);
  assert.match(String(burst.find((reply) => reply.status === 429)!.body.error), /busy/);
  await rig.control({});

  // Hostile values from the model are refused by the bridge or the listener.
  for (const [name, parameters] of [
    ['type_text_active_window', { text: 'line\nbreak', window_address: window }],
    ['press_keys_active_window', { keys: 'Return;id', window_address: window }],
    ['press_keys_active_window', { keys: 'ctrl+l', window_address: '$(id)' }],
    ['click_active_window', { x: -1, y: 0, window_address: window, expected_region: region }],
  ] as const) {
    const result = await call(byName, name, parameters);
    assert.equal(result.ok, false, `${name} ${JSON.stringify(parameters)}`);
  }
});

test('each tool × the link: not connected, lost before and during a call', async (context) => {
  const rig = await linkedRig(context, { startCut: true });
  const listener = await listenerSide(context, rig);
  const { byName, turn } = await turnTools(context, listener.service, {
    desktop: { linkedDevice: true },
  });

  // Never connected: every tool says so, without retrying.
  for (const [name, parameters] of everyTool) {
    const result = await call(byName, name, parameters);
    assert.equal(result.ok, false, name);
    assert.match(result.text, /the linked device is not connected/, name);
    assert.match(result.text, /Do not retry in a loop/, name);
    // Nothing was focused, and the agent is told so plainly.
    if (name === 'focus_window') {
      assert.match(result.text, /^Not focused: /);
    }
  }

  // Connected, then lost: the same.
  await rig.relay.restore();
  await eventually(async () => listener.link.connected, 20_000, 'the link to connect');
  assert.equal((await call(byName, 'list_windows', {})).ok, true);
  await rig.relay.cut();
  await eventually(async () => !listener.link.connected, 30_000, 'the link to drop');
  const lost = await call(byName, 'list_windows', {});
  assert.match(lost.text, /the linked device is not connected/);

  // ssh cannot be started on the server for a request: nothing left this
  // machine, so an acting call reads "not done", never "unconfirmed".
  await rig.relay.restore();
  await eventually(async () => listener.link.connected, 20_000, 'the link to connect again');
  const { rename } = await import('node:fs/promises');
  await rename(rig.ssh, rig.ssh + '.away');
  const unstarted = await call(byName, 'press_keys_active_window', {
    keys: 'Return',
    window_address: window,
  });
  await rename(rig.ssh + '.away', rig.ssh);
  assert.equal(unstarted.ok, false);
  assert.match(unstarted.text, /^Not done: /);
  assert.doesNotMatch(unstarted.text, /may or may not have happened/);
  await rig.relay.cut();
  await eventually(async () => !listener.link.connected, 30_000, 'the link to drop again');

  // A silent link (bytes held back): the listener's bound decides, and the
  // agent hears that the device is not connected, not a bare timeout.
  await rig.relay.restore();
  await eventually(async () => listener.link.connected, 20_000, 'the link to connect again');
  rig.relay.freeze();
  const silent = await call(byName, 'list_windows', {});
  assert.equal(silent.ok, false);
  assert.match(silent.text, /the linked device is not connected/);
  rig.relay.thaw();
  await rig.relay.cut();
  await eventually(async () => !listener.link.connected, 30_000, 'the silent link to drop');

  // Lost during typing: the agent is told it may or may not have happened.
  await rig.relay.restore();
  await eventually(async () => listener.link.connected, 20_000, 'the link to connect again');
  await rig.control({ typeDelayMs: 50 });
  const typing = call(byName, 'type_text_active_window', {
    text: 'a'.repeat(200),
    window_address: window,
  });
  await eventually(async () => (await rig.typed()).length > 0, 20_000, 'typing to start');
  await rig.relay.cut();
  const cut = await typing;
  assert.equal(cut.ok, false);
  assert.match(cut.text, /may or may not have happened|not connected|stopped/);
  // The device stopped typing when its request's input ended.
  await eventually(async () => (await rig.programsRunning()).length === 0, 20_000, 'wtype to stop');

  // The turn ends during a call: the call ends, and so does the device's program.
  await rig.relay.restore();
  await eventually(async () => listener.link.connected, 20_000, 'the link to connect again');
  const before = (await rig.typed()).length;
  const ending = call(byName, 'type_text_active_window', {
    text: 'b'.repeat(200),
    window_address: window,
  });
  await eventually(
    async () => (await rig.typed()).length > before,
    20_000,
    'the second typing to start',
  );
  turn.abort();
  const ended = await ending;
  assert.equal(ended.ok, false);
  await eventually(async () => (await rig.programsRunning()).length === 0, 20_000, 'wtype to stop');
  assert.ok((await rig.typed()).length < before + 200);
});
