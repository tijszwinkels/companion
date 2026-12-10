/**
 * The Activity entries for speech that was not typed because a switch is
 * off on the linked device (integrations/linked-desktop/README.md, "The
 * switches"): "Not typed: input is switched off on the linked device" and
 * "Not typed: the screen is switched off on the linked device".
 *
 * Activity shows an utterance's intent by the label of the processor of
 * that name. These two processors exist only to give the two refusals their
 * own label: they own no prefix and no instruction, so the router never
 * chooses them (`namesAnOutcomeOnly`). TypingThroughLink and
 * TypingWithoutLink record their names when the device refused.
 *
 * Input: none (never routed). Output: none.
 */

import type { Activity } from '../../core/activity.ts';
import type { Log, ScreenlessProcessor, SensorFrame } from '../../core/frame.ts';
import type { UserSensorRouter } from '../../core/router.ts';
import {
  inputSwitchedOff,
  LinkedDeviceError,
  screenSwitchedOff,
} from '../../linked-desktop/errors.ts';

export const inputSwitchedOffIntent = 'TYPING_INPUT_SWITCHED_OFF';
export const screenSwitchedOffIntent = 'TYPING_SCREEN_SWITCHED_OFF';

/** A refusal because of a switch: the intent to record and the reason. */
export interface SwitchedOffRefusal {
  intent: string;
  reason: string;
  /** The device's own message. */
  detail: string;
}

/**
 * The switch refusal behind `error` (or behind its cause, as typeText wraps
 * a failed keyboard request), or undefined for any other error.
 */
export function switchedOffRefusal(error: unknown): SwitchedOffRefusal | undefined {
  let deviceError: LinkedDeviceError | undefined;
  if (error instanceof LinkedDeviceError) {
    deviceError = error;
  } else if (error instanceof Error && error.cause instanceof LinkedDeviceError) {
    deviceError = error.cause;
  }

  if (deviceError === undefined || !deviceError.switchedOff) {
    return undefined;
  }

  // The device's focus check (activewindow) looks at the screen; typing
  // and Return act.
  const detail = deviceError.message;
  if (deviceError.request === 'activewindow') {
    return { intent: screenSwitchedOffIntent, reason: screenSwitchedOff, detail };
  }
  return { intent: inputSwitchedOffIntent, reason: inputSwitchedOff, detail };
}

/** One of the two label-only processors. */
export class SwitchedOffOutcome implements ScreenlessProcessor {
  readonly id: string;
  readonly label: string;
  readonly name: string;
  readonly screenless = true;
  readonly namesAnOutcomeOnly = true;
  readonly dependencies = {};

  constructor(
    switchName: 'input' | 'screen',
    private readonly log: Log,
    private readonly activity: Activity = {},
  ) {
    if (switchName === 'input') {
      this.id = 'typing-input-switched-off';
      this.name = inputSwitchedOffIntent;
      this.label = `Not typed: ${inputSwitchedOff}`;
    } else {
      this.id = 'typing-screen-switched-off';
      this.name = screenSwitchedOffIntent;
      this.label = `Not typed: ${screenSwitchedOff}`;
    }
  }

  subscribe(router: UserSensorRouter): void {
    router.register(this);
  }

  /** Never routed (no prefix, no instruction); refuses like its label says. */
  async process(frame: SensorFrame, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    this.log('skipped', this.label, frame.id);
    this.activity.outcome?.(frame.id, 'skipped');
  }
}
