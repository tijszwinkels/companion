/**
 * Demonstration of the switches and the agents' desktop tools on a linked
 * desktop: `npm run linked-desktop:agent-demo`.
 *
 * Plays the user's path and prints what an agent gets at each step:
 *
 *   1. Nothing is switched on: every tool is refused, with the switch named.
 *   2. `companion-link allow screen` on the device: the agent lists the
 *      windows and takes a screenshot; acting is still refused.
 *   3. `companion-link allow input 15m`: focus, click, typing and a key
 *      combination are carried out on the device.
 *   4. The end time passes: acting is refused again.
 *
 * The pieces are the real ones, in one process: the tools as Claude Code's
 * MCP bridge offers them (src/agents/claude/parity/desktop/linked-tools.ts),
 * the listener's session-tool endpoint with a real per-turn lease, the
 * listener's link (a real shared SSH connection) and the device's real
 * entry script and `companion-link` command. The device's desktop programs
 * (hyprctl, grim, wtype, the pointer helper) are stand-ins that log what
 * they are asked, behind a real OpenSSH server started for the demo on
 * loopback with its own keys. Nothing reads personal data, uses ~/.ssh,
 * calls a model or binds a non-loopback address. Everything is removed at
 * the end.
 */

import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { bridgeTools, type BridgeTool } from '../../src/agents/claude/bridge-tools.ts';
import { parseClaudeToolSettings } from '../../src/agents/claude/parity/settings.ts';
import type { ToolOutput } from '../../src/agents/claude/tool-output.ts';
import {
  SessionToolService,
  type SessionToolHost,
} from '../../src/agents/session-tools-service.ts';
import { serveAgentDesktopRequest } from '../../src/linked-desktop/agent-service.ts';
import { DesktopLink } from '../../src/linked-desktop/link.ts';
import { eventually, linkedHost, linkedRig, linkName } from '../../test/linked-desktop-rig.ts';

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

/** The first line of a text, shortened, for printing. */
function short(text: string, length = 150): string {
  const line = text.split('\n')[0];
  return line.length > length ? line.slice(0, length) + '…' : line;
}

async function main(): Promise<void> {
  say('Starting a stand-in device behind a real SSH server on this machine (loopback only).');
  const rig = await linkedRig(context, { switchesOn: false });
  detail(
    'Its desktop programs are stand-ins; the entry script and companion-link are the real ones.',
  );
  detail(`The server's key line on the device ends with companion-link:${linkName}.`);

  say('Starting the listener side: the link and the session-tool endpoint.');
  const runtime = await mkdtemp(join(rig.directory, 'rt-'));
  const link = new DesktopLink({
    host: linkedHost,
    runtimeDirectory: runtime,
    ssh: rig.ssh,
    log: (line) => detail(`Listener log: ${line}`),
  });
  context.after(() => link.close());
  await link.start();
  await eventually(async () => link.connected, 20_000, 'the link to connect');

  const host = {
    title: () => 'demo conversation',
    directory: () => ({ open: [], previous: [], previousMatches: 0 }),
    linkedDesktopAvailable: () => true,
    linkedDesktop: (call: Record<string, unknown>, signal: AbortSignal) =>
      serveAgentDesktopRequest(link, call, signal),
  } as unknown as SessionToolHost;
  const service = new SessionToolService(host);
  context.after(() => service.close());

  const turn = new AbortController();
  context.after(async () => turn.abort());
  const lease = await service.lease(
    '00000000-0000-4000-8000-000000000001',
    'demo-turn',
    0,
    turn.signal,
    // As AgentSessions grants it to a Claude Code turn whose
    // claude-tools.json says linkedDevice.
    { linkedDesktop: true },
  );
  const settings = parseClaudeToolSettings({ desktop: { linkedDevice: true } });
  const tools = bridgeTools({ sessionTools: lease }, settings);
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  detail('claude-tools.json: { "desktop": { "linkedDevice": true } }');
  detail(`The turn's lease announces: ${lease.capabilities.join(', ')}`);
  detail(
    `The agent's desktop tools: ${tools
      .map((tool) => tool.name)
      .filter((name) => /window/.test(name))
      .join(', ')}`,
  );

  let callNumber = 0;
  const call = async (name: string, parameters: Record<string, unknown>) => {
    const tool = byName.get(name) as BridgeTool;
    try {
      // Each call its own tool-use ID, as Claude Code gives them: the
      // listener answers a repeated acting call with its first reply.
      callNumber += 1;
      const toolUseId = `toolu_demo_${callNumber}`;
      const result = await tool.execute(toolUseId, parameters, new AbortController().signal);
      if (typeof result === 'string') {
        detail(`${name} → ${short(result)}`);
        return result;
      }
      const output = result as ToolOutput;
      const images = output.images?.length ?? 0;
      detail(`${name} → ${short(output.text)} (+${images} image)`);
      return output.text;
    } catch (error) {
      detail(`${name} → refused: ${short((error as Error).message, 220)}`);
      return undefined;
    }
  };

  const window = '0x5a5a5a5a';
  const region = '100,80 800x600';
  const acting: [string, Record<string, unknown>][] = [
    [
      'focus_window',
      { window_address: window, expected_app: 'stand-in-editor', expected_pid: 4242 },
    ],
    ['click_active_window', { x: 40, y: 30, window_address: window, expected_region: region }],
    ['type_text_active_window', { text: 'hello from the agent', window_address: window }],
    ['press_keys_active_window', { keys: 'ctrl+l', window_address: window }],
  ];

  say('Nothing is switched on yet (as after every login). The agent tries to look.');
  detail(`companion-link status → ${(await rig.switches('status')).stdout.toString().trim()}`);
  await call('list_windows', {});
  await call('screenshot_active_window', {});

  say('The user runs on the device: companion-link allow screen');
  detail((await rig.switches('allow', 'screen')).stdout.toString().trim());
  await call('list_windows', {});
  await call('screenshot_active_window', {});
  await call('type_text_active_window', { text: 'not yet', window_address: window });
  detail(`Typed on the device so far: "${await rig.typed()}"`);

  say('The user runs on the device: companion-link allow input 15m');
  detail((await rig.switches('allow', 'input', '15m')).stdout.toString().trim());
  for (const [name, parameters] of acting) {
    await call(name, parameters);
  }
  const calls = await rig.calls();
  detail('On the device, through the link (the acting programs):');
  for (const entry of calls) {
    if (entry.program === 'wtype' || entry.program === 'companion-link-pointer') {
      detail(`  ${entry.program} ${entry.args.join(' ')}`);
    }
    if (entry.program === 'hyprctl' && entry.args[0] === 'dispatch') {
      detail(`  hyprctl dispatch '${entry.args[1]}'`);
    }
  }
  detail(`Typed on the device: "${await rig.typed()}"`);
  detail(
    `Clicked on the device: ${(await readFile(join(rig.device.device, 'clicks.txt'), 'utf8')).trim()}`,
  );

  say('Fifteen minutes later: the end time has passed.');
  // The demo cannot wait 15 minutes: it changes only the stored end time
  // (the file's input line) to one second ago, which is what the file
  // holds once the time is up.
  const file = join(rig.runtime, 'companion-link', 'permissions', linkName);
  const past = Math.floor(Date.now() / 1000) - 1;
  const stored = await readFile(file, 'utf8');
  await writeFile(file, stored.replace(/^input until [0-9]+$/m, `input until ${past}`));
  detail(`companion-link status → ${(await rig.switches('status')).stdout.toString().trim()}`);
  await call('type_text_active_window', { text: 'too late', window_address: window });
  await call('list_windows', {});
  detail(`Typed on the device: "${await rig.typed()}" (nothing more)`);

  say('Removing everything.');
}

try {
  await main();
  console.log('\nDone.');
} finally {
  for (const cleanup of cleanups.reverse()) {
    await cleanup().catch(() => {});
  }
}
