/**
 * "insert …" and "enter …" on a linked desktop whose link is down.
 *
 * On a linked desktop (`--headless --linked-desktop HOST`) these commands
 * type into the application in front on the device, through the link
 * (SEND_TEXT_TO_APPLICATION, ENTER_TEXT_TO_APPLICATION with the link's
 * programs). They need the screenshot taken at the end of speech: it names
 * the window the text is for. When the link was not connected at that
 * moment, or dropped during the capture, the frame has no screenshot and
 * the router gives the prefix to this processor instead (a prefix shared by
 * screenshot, see `UserSensorRouter`). It answers as TypingWithoutDesktop
 * does without a desktop: nothing is typed, nothing is delivered elsewhere,
 * and the Activity entry gives the reason through this processor's label.
 * It has no instruction, so an intent model can never choose it.
 *
 * When the link is connected but the device refused the screenshot because
 * its screen switch is off (the link remembers the latest answer to a
 * request that looks), the refusal says so instead: "Not typed: the screen
 * is switched off on the linked device", recorded as
 * TYPING_SCREEN_SWITCHED_OFF (switched-off-outcome.ts). Typing needs the
 * screenshot's window, so dictation needs both switches.
 *
 * Input: a frame without a screenshot, routed by its prefix.
 * Output: the outcome `skipped`.
 */

import type { Activity } from '../../core/activity.ts';
import type { Log, ScreenlessProcessor, SensorFrame } from '../../core/frame.ts';
import type { UserSensorRouter } from '../../core/router.ts';
import { linkNotConnected, screenSwitchedOff } from '../../linked-desktop/errors.ts';
import type { DesktopLink } from '../../linked-desktop/link.ts';
import { screenSwitchedOffIntent } from './switched-off-outcome.ts';

export class TypingWithoutLink implements ScreenlessProcessor {
  readonly id = 'typing-without-link';
  readonly label = `Not typed: ${linkNotConnected}`;
  readonly name = 'TYPING_WITHOUT_LINK';
  readonly screenless = true;
  // Shares "insert" and "enter" with the typing processors (router.ts).
  readonly sharesPrefixesWithoutScreenshot = true;
  readonly prefixes = ['insert', 'enter'];
  // "insert" alone is refused with the same reason, not as an empty command.
  readonly acceptsEmptyPrefix = true;
  readonly dependencies = {};

  constructor(
    private readonly log: Log,
    private readonly activity: Activity = {},
    private readonly link?: Pick<DesktopLink, 'connected' | 'screenSwitchedOff'>,
  ) {}

  subscribe(router: UserSensorRouter): void {
    router.register(this);
  }

  async process(frame: SensorFrame, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    if (this.link?.connected === true && this.link.screenSwitchedOff) {
      this.log('skipped', `Not typed: ${screenSwitchedOff}`, frame.id);
      this.activity.intentRecognized?.(frame.id, screenSwitchedOffIntent);
      this.activity.outcome?.(frame.id, 'skipped');
      return;
    }
    this.log('skipped', `Not typed: ${linkNotConnected}`, frame.id);
    this.activity.outcome?.(frame.id, 'skipped');
  }
}
