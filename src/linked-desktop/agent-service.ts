/**
 * The listener's side of the agents' desktop tools on a linked desktop: one
 * call from Claude Code's MCP bridge, checked, carried through the link and
 * answered.
 *
 * The bridge (src/agents/claude/parity/desktop/linked-tools.ts) sends each
 * call to the listener's session-tool endpoint (method `linked-desktop`);
 * the endpoint hands it here. The call reaches the device only through the
 * listener's one shared connection (`DesktopLink.carry`); the bridge never
 * opens a connection of its own.
 *
 * Timing and cancellation: the call ends when the link request's own time
 * limit runs out, when the agent's turn ends, or when the bridge gives up
 * (the HTTP request closes); `signal` carries the last two. The device stops
 * its program when the request's input ends (entry script).
 *
 * Input: the call object (`request` plus its values) and that signal.
 * Output: the device's answer as base64, or a refusal with a stable code and
 * a message for the agent.
 */

import { AgentRequestError, agentLinkRequest } from './agent-requests.ts';
import { LinkedDeviceError, LinkUnavailableError, statusesBeforeAnyInput } from './errors.ts';
import type { DesktopLink } from './link.ts';
import { screenRequestWords } from './requests.ts';

/** The largest answer to a request that looks: a screenshot of 1280 pixels a side, a long window list. */
const maximumAnswerBytes = 4 * 1024 * 1024;

/**
 * The largest answer to a request that acts: its programs print a word at
 * most ("ok"). Kept small, because the listener remembers each acting
 * call's reply for the whole turn (session-tools-service.ts).
 */
const maximumActingAnswerBytes = 16 * 1024;

/** What the endpoint answers, as its HTTP status and JSON body. */
export type AgentDesktopReply =
  | { ok: true; answer: string }
  | {
      ok: false;
      /**
       * `invalid`: the listener refused the call's values.
       * `not-connected`: the link could not carry it (never connected, lost,
       * or no answer in time), and nothing was sent or only a request that
       * looks was lost.
       * `unconfirmed`: an acting request had left when the link was lost:
       * it may or may not have happened.
       * `switched-off`: the switch is off on the device (or cannot be told).
       * `refused`: the device refused before doing anything (another window
       * in front, a locked screen, …).
       * `device-failed`: the device's program failed or was stopped.
       */
      code:
        'invalid' | 'not-connected' | 'unconfirmed' | 'switched-off' | 'refused' | 'device-failed';
      message: string;
      httpStatus: number;
    };

/**
 * What the agent is told about a switch that is off. The device's refusal
 * already names the command for this link ("companion-link NAME allow …");
 * the advice says who has to run it and that retrying does not help.
 */
const cannotTellAdvice =
  ' The linked device cannot tell whether access is allowed (its reason is above): the user has to fix that on their own computer (see the linked desktop guide; companion-link deny all rewrites damaged switches). ' +
  'Tell the user; do not retry until they say it is fixed.';

const switchAdvice =
  ' Only the user can switch it on, on their own computer (the linked device), with the command named above (15m may also be 1h, 8h or session). ' +
  'Tell the user; do not retry until they say it is on.';

export async function serveAgentDesktopRequest(
  link: DesktopLink,
  call: Record<string, unknown>,
  signal: AbortSignal,
): Promise<AgentDesktopReply> {
  let request;
  try {
    request = agentLinkRequest(call);
  } catch (error) {
    if (error instanceof AgentRequestError) {
      return { ok: false, code: 'invalid', message: error.message, httpStatus: 400 };
    }
    throw error;
  }

  try {
    const bound = screenRequestWords.has(request.word)
      ? maximumAnswerBytes
      : maximumActingAnswerBytes;
    const answer = await link.carry(request, signal, bound, request.word);
    return { ok: true, answer: answer.toString('base64') };
  } catch (error) {
    // The turn ended or the bridge gave up: the caller answers that.
    if (signal.aborted) {
      throw error;
    }
    if (error instanceof LinkUnavailableError) {
      // A request that acts and left for the device before the link was
      // lost: its answer, not necessarily the action, was lost.
      const sent = error.request !== undefined;
      const unknownOutcome = sent && !screenRequestWords.has(request.word);
      const message = unknownOutcome
        ? `Delivery unconfirmed: ${error.message}. The link was lost during the request, so it may or may not have happened: take a fresh screenshot before anything else. Do not retry in a loop.`
        : `Not done: ${error.message}. Do not retry in a loop.`;
      return {
        ok: false,
        code: unknownOutcome ? 'unconfirmed' : 'not-connected',
        message,
        httpStatus: 503,
      };
    }
    if (error instanceof LinkedDeviceError) {
      if (error.switchedOff) {
        // A switch that is off names its command; "cannot tell" (a key
        // without a link name, a damaged switch file) names what is wrong.
        const advice = /switched off on this computer/.test(error.message)
          ? switchAdvice
          : cannotTellAdvice;
        return {
          ok: false,
          code: 'switched-off',
          message: error.message + '.' + advice,
          httpStatus: 403,
        };
      }
      if (error.status !== undefined && statusesBeforeAnyInput.has(error.status)) {
        return { ok: false, code: 'refused', message: error.message, httpStatus: 409 };
      }
      return { ok: false, code: 'device-failed', message: error.message, httpStatus: 502 };
    }
    throw error;
  }
}
