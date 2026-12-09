import type { Screenshot } from '../../core/frame.ts';
import type { InspectableModule } from '../../core/module.ts';
import { captureActiveWindow, type RunCommand } from './capture.ts';
import { command } from '../../system/command.ts';

/**
 * A screen sensor that has no screen to capture right now: the frame goes on
 * without a screenshot, exactly as without a desktop (see `SensorFrame`),
 * instead of failing. Only the linked desktop's sensor throws it (its link is
 * down, see linked-sensor.ts); a local desktop never does, so its failed
 * captures fail the frame as before.
 */
export class ScreenUnavailableError extends Error {
  /**
   * Why there is no screen: `not-connected` (the link is down or did not
   * answer) or `screen-switched-off` (the device refused: its screen switch
   * is off or cannot be told). The pipeline keeps it with the frame, so a
   * processor can name the reason for this utterance.
   */
  constructor(
    reason: string,
    readonly kind: 'not-connected' | 'screen-switched-off' = 'not-connected',
  ) {
    super(reason);
    this.name = 'ScreenUnavailableError';
  }
}

/** The named screen dependency used by the pipeline, including test sensors. */
export interface ScreenSensor extends InspectableModule {
  capture(
    signal: AbortSignal,
    observed?: (window: Screenshot['window']) => void,
  ): Promise<Screenshot>;
}

/**
 * Give the existing capture function an inspectable identity. Constructing the
 * sensor is inert; capture retains its original focus checks and cancellation.
 */
export class ActiveWindowSensor implements ScreenSensor {
  readonly label = 'Active window';
  readonly dependencies = {};

  constructor(
    private readonly run: RunCommand = command,
    readonly id = 'screen',
  ) {}

  capture(
    signal: AbortSignal,
    observed?: (window: Screenshot['window']) => void,
  ): Promise<Screenshot> {
    return captureActiveWindow(signal, this.run, observed);
  }
}
