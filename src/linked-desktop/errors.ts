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

export class LinkedDeviceError extends Error {
  /** The request the device refused or failed. */
  request?: string;

  /**
   * The entry script's exit status. 64 (refused), 65 (another window in
   * front) and 69 (no graphical session) mean no keystroke was made.
   */
  status?: number;

  constructor(message: string) {
    super(message);
    this.name = 'LinkedDeviceError';
  }
}
