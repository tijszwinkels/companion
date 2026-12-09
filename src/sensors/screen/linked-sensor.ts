/**
 * The screen of a linked desktop (`--headless --linked-desktop HOST`): the
 * window in front on the linked device, captured at the end of speech with
 * the same code as on a local desktop (capture.ts), whose programs run
 * through the link (src/linked-desktop/link.ts).
 *
 * While the link is not connected, or when it drops or stops answering
 * during the capture, there is no screen: `ScreenUnavailableError`, and the
 * frame goes on without a screenshot exactly as without a desktop. The
 * reason ("the linked device is not connected …") goes to the log.
 *
 * The same when the device refuses because its screen switch is off (or
 * cannot be told there; integrations/linked-desktop/README.md, "The
 * switches"): no screenshot, and the log says "the screen is switched off
 * on the linked device" with the device's own words.
 *
 * Everything else fails as it does on a local desktop: the device answered
 * but had no visible window, focus changed during the capture, the image
 * was invalid, or the device refused the request. The caller's own
 * cancellation (pause, shutdown, resumed speech) passes through unchanged.
 */

import type { Screenshot } from '../../core/frame.ts';
import {
  LinkedDeviceError,
  LinkUnavailableError,
  linkNotConnected,
  screenSwitchedOff,
} from '../../linked-desktop/errors.ts';
import type { DesktopLink } from '../../linked-desktop/link.ts';
import { captureActiveWindow } from './capture.ts';
import { ScreenUnavailableError, type ScreenSensor } from './sensor.ts';

export class LinkedScreenSensor implements ScreenSensor {
  readonly label = 'Active window on the linked desktop';
  readonly dependencies = {};

  constructor(
    private readonly link: DesktopLink,
    readonly id = 'screen',
  ) {}

  async capture(
    signal: AbortSignal,
    observed?: (window: Screenshot['window']) => void,
  ): Promise<Screenshot> {
    signal.throwIfAborted();

    if (!this.link.connected) {
      throw new ScreenUnavailableError(linkNotConnected);
    }

    try {
      return await captureActiveWindow(signal, this.link.run, observed);
    } catch (error) {
      if (signal.aborted) {
        throw error;
      }

      if (error instanceof LinkUnavailableError) {
        throw new ScreenUnavailableError(error.message);
      }

      if (error instanceof LinkedDeviceError && error.switchedOff) {
        throw new ScreenUnavailableError(
          `${screenSwitchedOff} (${error.message})`,
          'screen-switched-off',
        );
      }

      // capture.ts bounds the whole capture by five seconds. Reaching that
      // bound here means the link or the device was too slow to answer.
      if (error instanceof DOMException && error.name === 'TimeoutError') {
        throw new ScreenUnavailableError(`${linkNotConnected} (no answer in time)`);
      }

      throw error;
    }
  }
}
