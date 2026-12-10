/**
 * Errors of the linked desktop (`--headless --linked-desktop HOST`, see
 * "Linked desktop" in src/desktop/README.md).
 *
 * `LinkUnavailableError` means the link itself could not carry a request:
 * it was not connected when the request was made, it dropped while the
 * request ran, or it did not answer within the request's time bound. The
 * device was not reached, or its answer was lost. Callers that can do
 * without the device (the screen sensor) treat it like "no desktop"; the
 * reason starts with `linkNotConnected` so the user reads the same words in
 * the log whatever went wrong on the way.
 *
 * `LinkedDeviceError` means the device answered and refused or failed: the
 * entry script refused the request, there was no graphical session, or the
 * desktop program itself failed. Callers treat it like the same program
 * failing on a local desktop.
 */

/** The reason shown while the link is down (the brief's wording). */
export const linkNotConnected = 'the linked device is not connected';

export class LinkUnavailableError extends Error {
  /**
   * The request that failed, when one was under way. A `key-return` that
   * failed this way may still have pressed Return on the device: the
   * answer, not necessarily the keystroke, was lost.
   */
  request?: string;

  constructor(detail?: string) {
    const message = detail ? `${linkNotConnected} (${detail})` : linkNotConnected;
    super(message);
    this.name = 'LinkUnavailableError';
  }
}

/**
 * The entry script's exit status when the switch a request needs is off on
 * the device, or cannot be told there (integrations/linked-desktop/README.md,
 * "The switches"). The person at the device switches it on with the
 * `companion-link` command; the server can neither change nor bypass it.
 */
export const switchedOffStatus = 77;

/**
 * Entry-script statuses that mean nothing was typed, pressed, clicked or
 * focused: 64 (refused), 65 (another window in front, the keyboard taken,
 * no pointer helper), 69 (no graphical session) and 77 (switched off).
 */
export const statusesBeforeAnyInput: ReadonlySet<number> = new Set([64, 65, 69, switchedOffStatus]);

/** The reasons the listener shows for a switch that is off on the device. */
export const screenSwitchedOff = 'the screen is switched off on the linked device';
export const inputSwitchedOff = 'input is switched off on the linked device';

export class LinkedDeviceError extends Error {
  /** The request the device refused or failed. */
  request?: string;

  /**
   * The entry script's exit status. 64 (refused), 65 (another window in
   * front), 69 (no graphical session) and 77 (switched off) mean no
   * keystroke was made (`statusesBeforeAnyInput`).
   */
  status?: number;

  /** Whether the device refused because a switch is off (or cannot be told). */
  get switchedOff(): boolean {
    return this.status === switchedOffStatus;
  }

  constructor(message: string) {
    super(message);
    this.name = 'LinkedDeviceError';
  }
}
