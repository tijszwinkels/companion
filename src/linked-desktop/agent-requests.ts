/**
 * What the agents' desktop tools may send through the link: the listener's
 * half of the allow-list for them.
 *
 * SECURITY BOUNDARY. Read together with requests.ts (the rule for text) and
 * the device's entry script (integrations/linked-desktop/companion-link-entry),
 * which checks every value again.
 *
 * The tools run in Claude Code's MCP bridge, a separate process. The bridge
 * sends each call as JSON to the listener's session-tool endpoint (method
 * `linked-desktop`, see src/agents/session-tools-service.ts); its values come
 * from the model and are untrusted. `agentLinkRequest` checks the whole call
 * against fixed shapes and turns it into one link request: one fixed word on
 * the SSH command line, every value on standard input. Anything else is
 * refused before the link is used.
 *
 * Input: the JSON object the bridge sent (`request` plus its values).
 * Output: a `LinkRequest`, or an `AgentRequestError` saying what was wrong.
 */

import { linkRequestFor, type LinkRequest } from './requests.ts';

/** A call the listener refuses: its message goes back to the agent. */
export class AgentRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AgentRequestError';
  }
}

/** The requests an agent tool may make, by their link request word. */
export const agentRequestNames = [
  'activewindow',
  'monitors',
  'clients',
  'screenshot',
  'focus',
  'click',
  'key',
  'type',
] as const;

export type AgentRequestName = (typeof agentRequestNames)[number];

/**
 * The longest text `type_text_active_window` types in one call, in
 * characters (UTF-16 code units). Well inside the session endpoint's 32 KiB
 * request bound even when every character is escaped in JSON.
 */
export const maximumAgentTextLength = 4000;

/** Hyprland's window address, as hyprctl reports it (not the empty 0x0). */
const windowPattern = /^0x[0-9a-fA-F]{1,15}$/;
const emptyWindowPattern = /^0x0+$/;

/**
 * One key or combination: up to three different modifiers joined by "+",
 * then one key from a fixed list. The device has the same pattern and maps
 * each part to wtype arguments from its own table.
 */
const modifierPattern = '(?:ctrl|shift|alt|super)';
const keyPattern =
  '(?:[a-z0-9]|F[1-9]|F1[0-2]|Return|Tab|Escape|BackSpace|Delete|Insert|Home|End|Page_Up|Page_Down|' +
  'Up|Down|Left|Right|space|minus|equal|comma|period|slash|semicolon|apostrophe|bracketleft|' +
  'bracketright|backslash|grave)';
export const keysPattern = new RegExp(`^(?:${modifierPattern}\\+){0,3}${keyPattern}$`);

/**
 * A window's region as the tools write it ("X,Y WxH"): coordinates without
 * leading zeros, a positive size, at most five digits each.
 */
const regionPattern =
  /^(0|-?[1-9][0-9]{0,4}),(0|-?[1-9][0-9]{0,4}) ([1-9][0-9]{0,4})x([1-9][0-9]{0,4})$/;

/** The largest coordinate either side accepts (five digits). */
const maximumCoordinate = 99_999;

/** Bounds of a query, a click or a key on the device; typing has its own (requests.ts). */
const actionTimeLimitMs = 10_000;

/** The keys of the call object that each request accepts besides `request`. */
const allowedFields: Record<AgentRequestName, readonly string[]> = {
  activewindow: [],
  monitors: [],
  clients: [],
  screenshot: ['scale', 'region'],
  focus: ['window'],
  click: ['window', 'x', 'y', 'region'],
  key: ['window', 'keys'],
  type: ['window', 'text'],
};

function isAgentRequestName(value: unknown): value is AgentRequestName {
  return typeof value === 'string' && (agentRequestNames as readonly string[]).includes(value);
}

function windowOf(value: unknown): string {
  if (typeof value !== 'string' || !windowPattern.test(value) || emptyWindowPattern.test(value)) {
    throw new AgentRequestError('window must be a window address such as 0x55d5c3a1b2c0');
  }
  return value;
}

function coordinateOf(value: unknown, name: string): number {
  if (!Number.isSafeInteger(value) || Math.abs(value as number) > maximumCoordinate) {
    throw new AgentRequestError(`${name} must be an integer of at most five digits`);
  }
  return value as number;
}

/** The input of a request that names only its window. */
function windowLine(window: string): Buffer {
  return Buffer.from(`${window}\n`, 'ascii');
}

/**
 * Check one call from the bridge and build its link request. The call is a
 * parsed JSON object; `method` and `requestId` (the session endpoint's own
 * fields) are ignored here, every other unknown key is refused.
 */
export function agentLinkRequest(call: Record<string, unknown>): LinkRequest {
  const name = call.request;
  if (!isAgentRequestName(name)) {
    throw new AgentRequestError('Unknown linked desktop request');
  }

  const allowed = ['method', 'requestId', 'request', ...allowedFields[name]];
  for (const key of Object.keys(call)) {
    if (!allowed.includes(key)) {
      throw new AgentRequestError(`Unknown value for ${name}: ${key.slice(0, 40)}`);
    }
  }

  // The four requests the listener's own code also makes keep exactly its
  // checks (requests.ts): the same program form, the same patterns.
  if (name === 'activewindow' || name === 'monitors') {
    return linkRequestFor('hyprctl', ['-j', name]);
  }

  if (name === 'screenshot') {
    if (typeof call.scale !== 'string' || typeof call.region !== 'string') {
      throw new AgentRequestError('screenshot needs a scale and a region');
    }
    try {
      return linkRequestFor('grim', ['-t', 'png', '-s', call.scale, '-g', call.region, '-']);
    } catch {
      throw new AgentRequestError('screenshot: invalid scale or region');
    }
  }

  if (name === 'type') {
    const window = windowOf(call.window);
    const text = call.text;
    if (typeof text !== 'string' || text.length === 0 || text.length > maximumAgentTextLength) {
      throw new AgentRequestError(`text must hold 1 to ${maximumAgentTextLength} characters`);
    }
    try {
      return linkRequestFor('wtype', ['-d', '1', '--', text], window);
    } catch (error) {
      throw new AgentRequestError((error as Error).message);
    }
  }

  const empty = Buffer.alloc(0);

  if (name === 'clients') {
    return { word: 'clients', input: empty, keepInputOpen: true, timeLimitMs: actionTimeLimitMs };
  }

  if (name === 'focus') {
    const window = windowOf(call.window);
    return {
      word: 'focus',
      input: windowLine(window),
      keepInputOpen: true,
      timeLimitMs: actionTimeLimitMs,
    };
  }

  if (name === 'click') {
    const window = windowOf(call.window);
    const x = coordinateOf(call.x, 'x');
    const y = coordinateOf(call.y, 'y');

    // The window's region in the screenshot the point was chosen on, as
    // "X,Y WxH"; the device clicks only while the window is exactly there.
    const region = typeof call.region === 'string' ? regionPattern.exec(call.region) : null;
    if (region === null) {
      throw new AgentRequestError(
        'click needs the region of the screenshot, such as 100,20 800x600',
      );
    }
    const left = Number(region[1]);
    const top = Number(region[2]);
    const width = Number(region[3]);
    const height = Number(region[4]);
    if (x < left || y < top || x >= left + width || y >= top + height) {
      throw new AgentRequestError('The point is outside the window');
    }

    // Safe integers as text: decimal digits after an optional minus sign,
    // never a leading zero (-0 is written as "0").
    const lines = `${x} ${y}\n${left} ${top} ${width} ${height}\n`;
    return {
      word: 'click',
      input: Buffer.concat([windowLine(window), Buffer.from(lines, 'ascii')]),
      keepInputOpen: true,
      timeLimitMs: actionTimeLimitMs,
    };
  }

  // name === 'key'
  const window = windowOf(call.window);
  const keys = call.keys;
  if (typeof keys !== 'string' || !keysPattern.test(keys) || repeatsAModifier(keys)) {
    throw new AgentRequestError(
      'keys must be one key or combination, such as Return, ctrl+l or ctrl+shift+t',
    );
  }
  return {
    word: 'key',
    input: Buffer.concat([windowLine(window), Buffer.from(`${keys}\n`, 'ascii')]),
    keepInputOpen: true,
    timeLimitMs: actionTimeLimitMs,
  };
}

/** Whether a combination names one modifier twice (ctrl+ctrl+l). */
function repeatsAModifier(keys: string): boolean {
  const modifiers = keys.split('+').slice(0, -1);
  return new Set(modifiers).size !== modifiers.length;
}
