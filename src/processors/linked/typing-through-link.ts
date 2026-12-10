/**
 * "insert …" and "enter …" on a linked desktop whose link is up: the text is
 * typed into the application in front on the linked device.
 *
 * The intent's identity, label, prefix and the user's instruction are those
 * of SendTextToApplication and EnterTextToApplication (`template`), and the
 * delivery is the same shared code (`typeIntoCapturedWindow`, with its
 * delivery queue, focus checks and Enter rule). The one difference: each
 * frame's keyboard requests go through `link.runFor(window)`, where
 * `window` is the window captured with the frame's screenshot. The device
 * checks that this window is still in front right before it types or
 * presses Return, so a window switch while a request is on its way cannot
 * send the text elsewhere.
 *
 * Needs the frame's screenshot (it names the window). Frames without one
 * (the link was down at the end of speech) go to TypingWithoutLink instead,
 * which shares the prefixes (see `UserSensorRouter`).
 *
 * When the link is found down before anything was sent to the keyboard
 * (the listener's own focus check could not reach the device), nothing was
 * typed and that is known: the utterance is recorded as TYPING_WITHOUT_LINK,
 * skipped, exactly as when the link was down at the end of speech.
 *
 * When the device refuses because a switch is off there (input, or the
 * screen for the focus check; integrations/linked-desktop/README.md, "The
 * switches"), nothing was typed and that is known too: skipped, recorded as
 * TYPING_INPUT_SWITCHED_OFF or TYPING_SCREEN_SWITCHED_OFF, whose labels give
 * the reason (switched-off-outcome.ts).
 *
 * Input: a frame with the device's screenshot. Output: the outcomes of
 * `typeIntoCapturedWindow` (sent, skipped, interrupted or an error), or
 * skipped as above.
 */

import type { Activity } from '../../core/activity.ts';
import type { DeliveryControl } from '../../core/delivery-control.ts';
import { DeliveryInterruptedError } from '../../core/delivery-error.ts';
import {
  LinkedDeviceError,
  LinkUnavailableError,
  linkNotConnected,
  statusesBeforeAnyInput,
} from '../../linked-desktop/errors.ts';
import type { Log, UserSensorFrame, UserSensorProcessor } from '../../core/frame.ts';
import type { UserSensorRouter } from '../../core/router.ts';
import type { DesktopLink } from '../../linked-desktop/link.ts';
import { typeIntoCapturedWindow } from '../../system/text-input.ts';
import type { EnterTextToApplication } from '../enter-text-to-application.ts';
import type { SendTextToApplication } from '../send-text-to-application.ts';
import { switchedOffRefusal } from './switched-off-outcome.ts';

export class TypingThroughLink implements UserSensorProcessor {
  readonly id: string;
  readonly label: string;
  readonly name: string;
  readonly prefixes: readonly string[] | undefined;
  readonly instruction: string | undefined;
  readonly dependencies: { readonly delivery: DeliveryControl };

  constructor(
    template: SendTextToApplication | EnterTextToApplication,
    private readonly pressEnter: boolean,
    private readonly link: DesktopLink,
    private readonly log: Log,
    private readonly activity: Activity = {},
  ) {
    const registration: UserSensorProcessor = template;
    this.id = registration.id;
    this.label = registration.label;
    this.name = registration.name;
    this.prefixes = registration.prefixes;
    this.instruction = registration.instruction;
    this.dependencies = template.dependencies;
  }

  subscribe(router: UserSensorRouter): void {
    router.register(this);
  }

  async process(frame: UserSensorFrame, signal: AbortSignal): Promise<void> {
    // Whether a Return request went out and no answer from the device came
    // back: then Return may have been pressed, whatever ended the wait (the
    // link dropped, or the listener's own deadline or a pause ended it).
    let returnUnanswered = false;
    // Whether any keyboard request has left for the device. Until one has,
    // a link that is down means nothing was typed, even after typeText has
    // marked the delivery as started.
    let keyboardRequestSent = false;
    // Whether a keyboard request was carried out (the text was typed): a
    // later refusal then no longer means that nothing was typed.
    let keyboardRequestDone = false;
    const linkRun = this.link.runFor(frame.screenshot.window.address);
    const run = async (
      file: string,
      args: string[],
      callSignal: AbortSignal,
      maxBuffer?: number,
    ) => {
      const isReturn = file === 'wtype' && args[0] === '-k';
      const isKeyboard = file === 'wtype';
      if (isReturn) {
        returnUnanswered = true;
      }
      try {
        const answer = await linkRun(file, args, callSignal, maxBuffer);
        if (isKeyboard) {
          keyboardRequestSent = true;
          keyboardRequestDone = true;
        }
        if (isReturn) {
          returnUnanswered = false;
        }
        return answer;
      } catch (error) {
        // The device refused before any keystroke (a refused value, another
        // window in front, no graphical session): known not pressed. Or the
        // request never left (the link was down already). Any other device
        // failure (wtype failed, timed out, was stopped) may come after the
        // keystroke: still uncertain.
        const answered =
          error instanceof LinkedDeviceError &&
          error.status !== undefined &&
          statusesBeforeAnyInput.has(error.status);
        const neverSent = error instanceof LinkUnavailableError && error.request === undefined;
        if (isReturn && (answered || neverSent)) {
          returnUnanswered = false;
        }
        if (isKeyboard && !neverSent) {
          keyboardRequestSent = true;
        }
        throw error;
      }
    };

    try {
      await typeIntoCapturedWindow(frame, signal, {
        log: this.log,
        preview: false,
        run,
        activity: this.activity,
        delivery: this.dependencies.delivery,
        pressEnter: this.pressEnter,
      });
    } catch (error) {
      // A switch is off on the device: refused there before anything was
      // typed. Skipped, with the switch named in Activity and the log.
      const refusal = switchedOffRefusal(error);
      if (refusal !== undefined && !keyboardRequestDone && !signal.aborted) {
        // The label says which switch; the log keeps the device's own words
        // (for example why it cannot tell).
        this.log('skipped', `Not typed: ${refusal.reason} (${refusal.detail})`, frame.id);
        this.activity.intentRecognized?.(frame.id, refusal.intent);
        this.activity.outcome?.(frame.id, 'skipped');
        return;
      }

      // Before any keyboard request (typeText's first focus check): nothing
      // was typed, and the link is down. Not an error: refused, with the
      // reason, as for a frame without a screenshot (TypingWithoutLink).
      // The same when the link went down between that check and the first
      // keyboard request, which then never left (typeText reports it as
      // interrupted, but nothing crossed the link).
      const unsentFirstRequest =
        error instanceof DeliveryInterruptedError &&
        error.cause instanceof LinkUnavailableError &&
        error.cause.request === undefined &&
        !keyboardRequestSent;
      if ((error instanceof LinkUnavailableError || unsentFirstRequest) && !signal.aborted) {
        this.log('skipped', `Not typed: ${linkNotConnected}`, frame.id);
        this.activity.intentRecognized?.(frame.id, 'TYPING_WITHOUT_LINK');
        this.activity.outcome?.(frame.id, 'skipped');
        return;
      }

      // An interrupted delivery is logged by the pipeline with its general
      // message only ("some text may have been inserted"). Say what the
      // device or the link reported, for example that another window was in
      // front and nothing was typed, or that Return may have been pressed.
      if (error instanceof DeliveryInterruptedError && error.cause instanceof Error) {
        let detail = error.cause.message;
        if (returnUnanswered) {
          detail += '; Return may already have been pressed';
        }
        this.log('linked', `Typing on the linked device: ${detail}`, frame.id);
      }
      throw error;
    }
  }
}
