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
 * Input: a frame with the device's screenshot. Output: the outcomes of
 * `typeIntoCapturedWindow` (sent, skipped, interrupted or an error).
 */

import type { Activity } from '../../core/activity.ts';
import type { DeliveryControl } from '../../core/delivery-control.ts';
import { DeliveryInterruptedError } from '../../core/delivery-error.ts';
import type { Log, UserSensorFrame, UserSensorProcessor } from '../../core/frame.ts';
import type { UserSensorRouter } from '../../core/router.ts';
import type { DesktopLink } from '../../linked-desktop/link.ts';
import { typeIntoCapturedWindow } from '../../system/text-input.ts';
import type { EnterTextToApplication } from '../enter-text-to-application.ts';
import type { SendTextToApplication } from '../send-text-to-application.ts';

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
    try {
      await typeIntoCapturedWindow(frame, signal, {
        log: this.log,
        preview: false,
        run: this.link.runFor(frame.screenshot.window.address),
        activity: this.activity,
        delivery: this.dependencies.delivery,
        pressEnter: this.pressEnter,
      });
    } catch (error) {
      // An interrupted delivery is logged by the pipeline with its general
      // message only ("some text may have been inserted"). Say what the
      // device or the link reported, for example that another window was in
      // front and nothing was typed.
      if (error instanceof DeliveryInterruptedError && error.cause instanceof Error) {
        this.log('linked', `Typing on the linked device: ${error.cause.message}`, frame.id);
      }
      throw error;
    }
  }
}
