/**
 * What may cross the link: the listener's half of the allow-list.
 *
 * SECURITY BOUNDARY. Read together with the device's entry script
 * (integrations/linked-desktop/companion-link-entry), which checks the same
 * rules again on the device.
 *
 * The screenshot code (src/sensors/screen/capture.ts) and the typing code
 * (src/system/type-text.ts) run desktop programs through an injected
 * `RunCommand`: a program name and its arguments. On a linked desktop that
 * function is the link's, and this module turns each call into a request
 * for the device, or refuses it. Nothing else is ever sent.
 *
 * The rule for text (SSH joins a command's words into one string that a
 * shell on the device parses, so no variable text may be part of it):
 *
 * 1. The SSH command is always exactly one word from `linkRequestWords`.
 *    It never contains anything that came from speech, a window or a model.
 * 2. Every value travels on standard input: the screenshot's scale and
 *    rectangle as one line of numbers; for a keyboard request first the
 *    address of the window it is for (the device checks the window in front
 *    against it right before typing), then for typing the text's byte
 *    length on one line followed by exactly that many bytes.
 * 3. Each value is checked here against a fixed pattern before it is sent,
 *    and again by the entry script before it becomes one argument of the
 *    program. Neither side ever evaluates it.
 *
 * Answers from the device (window titles in particular) are parsed as JSON
 * by the caller and never sent back to the device.
 *
 * Input: the program and arguments the desktop code asked for.
 * Output: a `LinkRequest`, or an Error naming the refused call.
 */

/**
 * The only words the SSH command line ever carries (besides `hold`, see
 * link.ts). The first five serve the listener's own screenshot and typing
 * (this file); the others only the agents' desktop tools
 * (agent-requests.ts).
 */
export const linkRequestWords = [
  'activewindow',
  'monitors',
  'screenshot',
  'type',
  'key-return',
  'clients',
  'focus',
  'click',
  'key',
] as const;

export type LinkRequestWord = (typeof linkRequestWords)[number];

/**
 * The requests that look at the device's screen: the device allows them
 * only while its `screen` switch is on. All others but `hold` act and need
 * its `input` switch (integrations/linked-desktop/README.md, "The switches").
 */
export const screenRequestWords: ReadonlySet<LinkRequestWord> = new Set([
  'activewindow',
  'monitors',
  'screenshot',
  'clients',
]);

/** The keep-alive request that holds the shared connection open (link.ts). */
export const holdRequestWord = 'hold';

/**
 * The longest text the device accepts in one `type` request, in UTF-8
 * bytes. Well below Linux's limit for one program argument (128 KiB);
 * dictation is far shorter.
 */
export const maximumTypedBytes = 65_536;

export interface LinkRequest {
  word: LinkRequestWord;

  /** Bytes written to the request's standard input. */
  input: Buffer;

  /**
   * Keep standard input open until the device answers. Always true: the
   * entry script stops (or does not start) its program when its input ends
   * early, which is how the device learns that the listener gave up or the
   * link dropped. Kept as a field so the rule stays visible here.
   */
  keepInputOpen: boolean;

  /**
   * The link's own upper bound for this request, in milliseconds. The
   * caller's signal usually ends it sooner; this bound holds even when a
   * caller passes no deadline.
   */
  timeLimitMs: number;
}

/** The typing delay the existing code passes to wtype (type-text.ts). */
const keyDelayArgument = '1';

/** Bounds for a hyprctl or grim request: they answer in well under a second. */
const queryTimeLimitMs = 10_000;

/**
 * Typing: a fixed allowance for the link plus 10 ms per character, twice
 * the per-character budget of type-text.ts, so the caller's own deadline
 * normally decides.
 */
function typingTimeLimitMs(text: string): number {
  return 10_000 + text.length * 10;
}

/** A finite decimal scale in (0, 1], as `String(Math.min(1, …))` writes it. */
const scalePattern = /^(?:1|0\.[0-9]{0,19}[1-9])$/;

/** grim's geometry as capture.ts writes it: "X,Y WxH", at most 16384 a side. */
const geometryPattern = /^(-?[0-9]{1,5}),(-?[0-9]{1,5}) ([1-9][0-9]{0,4})x([1-9][0-9]{0,4})$/;

/** The longest side capture.ts asks for after scaling, with room for rounding. */
const maximumScaledSide = 1280.5;

/** Hyprland's window address, as hyprctl reports it. */
const windowPattern = /^0x[0-9a-fA-F]{1,16}$/;

/**
 * Text may hold any character except control characters (C0, DEL and C1).
 * type-text.ts has already replaced C0 and DEL with spaces; a control
 * character here means a caller that does not follow that rule (a newline
 * would press Enter). C1 characters do not occur in recognised speech; text
 * with one is refused rather than typed.
 */
const controlCharacterPattern = /[\u0000-\u001f\u007f-\u009f]/;

function refuse(file: string, args: readonly string[]): never {
  // The arguments may hold dictated text: name only their count.
  throw Error(`Not available through the linked desktop: ${file} with ${args.length} arguments`);
}

/**
 * Turn one desktop-program call into a request for the device, or refuse it.
 * `window` is the address of the window a keyboard action is for; without
 * it, typing and Return are refused.
 */
export function linkRequestFor(
  file: string,
  args: readonly string[],
  window?: string,
): LinkRequest {
  const empty = Buffer.alloc(0);

  if (file === 'hyprctl') {
    if (args.length === 2 && args[0] === '-j' && args[1] === 'activewindow') {
      return {
        word: 'activewindow',
        input: empty,
        keepInputOpen: true,
        timeLimitMs: queryTimeLimitMs,
      };
    }
    if (args.length === 2 && args[0] === '-j' && args[1] === 'monitors') {
      return {
        word: 'monitors',
        input: empty,
        keepInputOpen: true,
        timeLimitMs: queryTimeLimitMs,
      };
    }
    refuse(file, args);
  }

  if (file === 'grim') {
    // Exactly: grim -t png -s SCALE -g "X,Y WxH" -
    const fixedPartsMatch =
      args.length === 7 &&
      args[0] === '-t' &&
      args[1] === 'png' &&
      args[2] === '-s' &&
      args[4] === '-g' &&
      args[6] === '-';
    if (!fixedPartsMatch) {
      refuse(file, args);
    }

    const scale = args[3];
    const geometry = geometryPattern.exec(args[5]);
    if (!scalePattern.test(scale) || geometry === null) {
      refuse(file, args);
    }

    const [, x, y, width, height] = geometry;
    const longest = Math.max(Number(width), Number(height));
    if (longest > 16_384 || Number(scale) * longest > maximumScaledSide) {
      refuse(file, args);
    }
    const line = `${scale} ${x} ${y} ${width} ${height}\n`;
    return {
      word: 'screenshot',
      input: Buffer.from(line, 'ascii'),
      keepInputOpen: true,
      timeLimitMs: queryTimeLimitMs,
    };
  }

  if (file === 'wtype') {
    if (window === undefined || !windowPattern.test(window)) {
      throw Error('Not typed through the linked desktop: no window to type into');
    }
    const windowLine = Buffer.from(`${window}\n`, 'ascii');

    // Exactly: wtype -d 1 -- TEXT
    if (args.length === 4 && args[0] === '-d' && args[1] === keyDelayArgument && args[2] === '--') {
      const text = args[3];
      if (controlCharacterPattern.test(text)) {
        throw Error('Not typed through the linked desktop: the text holds a control character');
      }

      const textBytes = Buffer.from(text, 'utf8');
      if (textBytes.length > maximumTypedBytes) {
        throw Error(
          `Not typed through the linked desktop: the text is longer than ${maximumTypedBytes} bytes`,
        );
      }

      // The window, the byte count on its own line, then exactly those bytes.
      const header = Buffer.from(`${textBytes.length}\n`, 'ascii');
      return {
        word: 'type',
        input: Buffer.concat([windowLine, header, textBytes]),
        keepInputOpen: true,
        timeLimitMs: typingTimeLimitMs(text),
      };
    }

    // Exactly: wtype -k Return
    if (args.length === 2 && args[0] === '-k' && args[1] === 'Return') {
      return {
        word: 'key-return',
        input: windowLine,
        keepInputOpen: true,
        timeLimitMs: queryTimeLimitMs,
      };
    }
    refuse(file, args);
  }

  refuse(file, args);
}
