import type { InteractionContext, Log, Screenshot, SensorFrame } from './frame.ts';
import type { UserSensorRouter } from './router.ts';
import type { Activity, TranscriptSource } from './activity.ts';
import { notAdmitted, type CaptureAdmission } from '../capture-storage/policy.ts';
import { failureOutcome } from './delivery-error.ts';
import type { InspectableModule } from './module.ts';
import { ScreenUnavailableError, type ScreenSensor } from '../sensors/screen/sensor.ts';
import type { SpeechTranscriber, TranscriptionDiagnostic } from '../sensors/audio/transcriber.ts';
import { VAD_SETTINGS } from '../sensors/audio/segmenter.ts';
import { MIN_SPEECH_WINDOW_RMS } from '../sensors/audio/levels.ts';
import { MAX_DIRECT_USER_MESSAGE_LENGTH } from '../agents/message-limits.ts';
import {
  MAX_UTTERANCE_SAMPLES,
  ProvisionalAttempt,
  systemClock,
  type CommitClock,
  type TranscriptChain,
} from './utterance-continuation.ts';

/**
 * The computer's own microphone. Speech calls that name no microphone belong
 * to it, so callers from before several microphones existed (the listener of
 * the computer's microphone, file replay, tests) behave exactly as before.
 */
export const computerMicrophone = 'computer';

/** The exact objects used for capture, transcription, and dispatch. */
export type PipelineDependencies = {
  /**
   * The computer's screen. Absent without a desktop (`--headless`): frames
   * then carry no screenshot (see `SensorFrame`), and nothing stands in for one.
   * On a linked desktop it is the device's screen, which may have no screen
   * at a given moment (`ScreenUnavailableError`): that frame then carries no
   * screenshot either.
   */
  readonly screen?: ScreenSensor;
  readonly transcriber: SpeechTranscriber;
  readonly router: UserSensorRouter;
};

// Capture starts before its job reaches the worker. Store failures as values so
// an early rejection cannot become an unhandled promise while the job is queued.
// Without a screen sensor, or when the sensor has no screen right now (a
// linked desktop whose link is down), nothing is captured: `noScreen`,
// neither a screenshot nor an error.
type CaptureResult = (
  | { screenshot: Screenshot; error?: never; noScreen?: never }
  | { error: unknown; screenshot?: never; noScreen?: never }
  | {
      noScreen: true;
      /** Why, when a screen sensor said so (ScreenUnavailableError.kind). */
      reason?: 'not-connected' | 'screen-switched-off';
      screenshot?: never;
      error?: never;
    }
) & { application?: Screenshot['window'] };

/** Spoken or typed input plus the already-running capture for a future frame. */
interface Job {
  id: number;
  observedAt: number;
  samples?: Float32Array;
  text?: string;
  capture: Promise<CaptureResult>;
  /** Pause and shutdown. ASR uses only this signal (see `routeSignal`). */
  signal: AbortSignal;
  /**
   * `signal` plus supersession by resumed speech. Used for capture, recording,
   * inference and dispatch. ASR deliberately ignores supersession: aborting a
   * request kills the resident worker, and restarting it costs far more than
   * letting a short request finish and discarding its result.
   */
  routeSignal: AbortSignal;
  interaction?: InteractionContext;
  /** Speech only: hold and commitment state for this provisional attempt. */
  attempt?: ProvisionalAttempt;
  /** Speech only: shared by every attempt of one spoken utterance. */
  chain?: TranscriptChain;
  /** Speech only: the microphone that heard it (`computerMicrophone` or a stream's ID). */
  microphone?: string;
  /**
   * Whether this observation's audio/screenshot may be archived. Decided at
   * admission; a continuation keeps the admission of the attempt that began
   * the utterance, so speech that straddles an opt-in is never archived.
   */
  storage: CaptureAdmission;
  /** Set when processing has ended, before the sample buffer is cleared. */
  settled: boolean;
  /** Resolves once its cleanup has finished (`activity.finished` was called). */
  finished: Promise<void>;
  markFinished(): void;
}

/**
 * Input for admission. Speech carries the silence measured after its last
 * voiced frame (see `submit`); a continuation also names the attempt it replaces.
 */
type JobInput =
  | {
      samples: Float32Array;
      trailingSilenceMs: number;
      capturedFrom?: number;
      captureAdmission?: CaptureAdmission;
      microphone: string;
      text?: never;
      replaces?: Job;
    }
  | {
      text: string;
      samples?: never;
      trailingSilenceMs?: never;
      capturedFrom?: never;
      captureAdmission?: never;
      microphone?: never;
      replaces?: never;
    };

/**
 * Audio/VAD continues independently; one worker routes frames in speech order.
 *
 * Several microphones may feed it at once (the computer's and one per
 * listening browser, see src/sensors/audio/README.md). Recognition, intent
 * requests and routing are one queue for all of them, in order of arrival.
 * Only the continuation of an utterance is kept per microphone: speech that
 * resumes on one microphone can hold or join only that microphone's newest
 * attempt, never another microphone's. With one microphone this is exactly
 * the behavior from before several microphones existed.
 */
export class SensorPipeline implements InspectableModule {
  readonly label = 'Sensor pipeline';

  private readonly pending: Job[] = [];
  private worker?: Promise<void>;
  private nextId = 0;

  // Per microphone, its most recently admitted speech job. Only it can be
  // continued by speech that resumes on the same microphone. Typed input is
  // a boundary for every microphone: it empties this map. Speech from
  // another microphone is not a boundary.
  private readonly newest = new Map<string, Job>();

  // Per microphone, the attempt held by its open VAD candidate, until that
  // candidate resolves.
  private readonly held = new Map<string, Job>();

  // Every admitted job whose cleanup has not finished yet (see
  // `idleForComputer`).
  private readonly unfinished = new Set<Job>();

  // The last job ID admitted before the latest Pause (`pauseStarted`).
  private pauseCutoff?: number;

  // Cleanup of superseded jobs that never reached the worker. Tracked so that
  // idle() and shutdown wait for their capture and activity callbacks.
  private readonly retiring = new Set<Promise<void>>();

  // The single ASR worker accepts one request at a time. This worker and
  // manual recording (core/dictation) take turns through `transcribeInTurn`.
  // The most recent turn, settling when it has finished (it never rejects);
  // undefined while the ASR worker is free.
  private asrTurn?: Promise<void>;

  /** Reported by the CLI as a nonzero exit status, without stopping later jobs. */
  failures = 0;

  constructor(
    readonly dependencies: PipelineDependencies,
    private readonly log: Log,
    private readonly signal: AbortSignal,
    private readonly activity: Activity = {},
    readonly id = 'pipeline',
    // Monotonic time for the commitment deadlines of speech attempts. Tests
    // substitute a controlled clock; production uses performance.now().
    private readonly clock: CommitClock = systemClock,
  ) {}

  /**
   * Accept ownership of a complete utterance without blocking microphone input.
   * If this segment resumed speech during a held provisional attempt, it is
   * merged with that attempt's audio instead of starting a new request. The
   * optional lead-in is the pause between the two that the segment's preroll
   * could not hold (Segment.leadIn); it is used only for a merge, so the
   * combined audio keeps the real pause up to the legacy endpoint.
   *
   * `trailingSilenceMs` is the silence the segmenter measured at the end of
   * this segment (Segment.trailingSilenceMs). Contract: call `submit` in the
   * same tick as the segment closes, as the listener does. The speech then
   * ended that long before now, and the attempt's commitment floor counts from
   * there. A caller that submitted later would anchor the floor late (a longer
   * wait, never a shorter one); no caller does. Delay after admission, such as
   * waiting in the queue, counts as quiet time. A merged attempt ends in the
   * new segment, so the same value applies. Callers without VAD pass nothing:
   * no silence is assumed, and the full floor counts from admission.
   *
   * `capturedFrom` is a lower bound, on the capture-storage clock
   * (Activity.captureClock), for when the first of these samples was
   * acquired. It decides whether the utterance may be archived; see
   * docs/capture-storage.md.
   * File replay and browser streams instead pass `captureAdmission`,
   * retained when the input starts. File samples can arrive faster than a
   * realtime clock, and a later opt-in must not admit any segment of that
   * earlier replay.
   *
   * `microphone` names the microphone that heard the segment; the computer's
   * by default. It may continue only that microphone's held attempt.
   */
  submit(
    samples: Float32Array,
    signal = this.signal,
    leadIn: Float32Array = new Float32Array(0),
    trailingSilenceMs = 0,
    capturedFrom?: number,
    captureAdmission?: CaptureAdmission,
    microphone = computerMicrophone,
  ): boolean {
    const held = this.held.get(microphone);
    this.held.delete(microphone);

    if (held && this.continuable(held, microphone, leadIn.length + samples.length)) {
      const combined = concatenate([held.samples!, leadIn, samples]);
      return this.enqueue(
        {
          samples: combined,
          trailingSilenceMs,
          capturedFrom,
          captureAdmission,
          microphone,
          replaces: held,
        },
        signal,
      );
    }

    // Not a continuation (or not mergeable): the held attempt proceeds with
    // its own deadlines, because this speech can no longer join it.
    held?.attempt!.release();
    return this.enqueue(
      { samples, trailingSilenceMs, capturedFrom, captureAdmission, microphone },
      signal,
    );
  }

  /**
   * The listener of `microphone` opened a new VAD candidate. Hold that
   * microphone's newest attempt if it has not committed yet, so it cannot act
   * until the candidate is resolved by `submit` (speech) or `speechDiscarded`
   * (too short, or listening ended). Other microphones' attempts are not held.
   */
  speechResumed(microphone = computerMicrophone): void {
    this.releaseHold('Resumed sound was not speech; continuing', undefined, microphone);

    const job = this.newest.get(microphone);
    if (!job?.attempt || job.settled) {
      return;
    }

    if (job.attempt.hold()) {
      this.held.set(microphone, job);
      this.log('hold', 'Speech resumed before dispatch; holding this attempt', job.id);
    }
  }

  /**
   * The open candidate did not become speech, or can no longer continue the
   * held attempt. Idempotent; safe on every exit path.
   *
   * The listener passes `burstTrailingSilenceMs` for a candidate rejected as
   * too short, including a too-short tail at the end of the input: that sound
   * ended this long ago, and the held attempt's quiet period restarts from it.
   * Without it (pause, capture or VAD failure, shutdown), listening has stopped,
   * no later sound can continue the attempt, and its deadlines are unchanged.
   *
   * Only `microphone`'s hold is released (the computer's by default).
   */
  speechDiscarded(burstTrailingSilenceMs?: number, microphone = computerMicrophone): void {
    this.releaseHold(
      'Resumed sound was not speech; continuing',
      burstTrailingSilenceMs,
      microphone,
    );
  }

  private releaseHold(
    reason: string,
    burstTrailingSilenceMs: number | undefined,
    microphone: string,
  ): void {
    const job = this.held.get(microphone);
    this.held.delete(microphone);

    if (job) {
      job.attempt!.release(burstTrailingSilenceMs);
      if (!job.settled) {
        this.log('release', reason, job.id);
      }
    }
  }

  /** Whether a finished candidate can be merged into the attempt it held. */
  private continuable(held: Job, microphone: string, addedSamples: number): boolean {
    // Anything admitted since on this microphone, or typed input, separates the two.
    if (
      held !== this.newest.get(microphone) ||
      held.settled ||
      !held.attempt ||
      held.attempt.committed
    ) {
      return false;
    }

    if (held.samples!.length + addedSamples > MAX_UTTERANCE_SAMPLES) {
      this.log('continuation', 'Combined audio would exceed 60 s; starting a new request', held.id);
      return false;
    }

    return true;
  }

  /** Typed observations share speech ordering, capture, history and routing. */
  submitText(text: string, signal = this.signal, target?: string): boolean {
    if (!text.trim() || text.length > MAX_DIRECT_USER_MESSAGE_LENGTH) {
      throw Error(`Enter between 1 and ${MAX_DIRECT_USER_MESSAGE_LENGTH} characters`);
    }
    const admitted = this.enqueue({ text }, signal, target);

    // Typed input is a boundary for every microphone, whether admitted or
    // dropped as overload: speech after it can no longer continue an earlier
    // attempt (see `continuable`). A hold from a VAD candidate that is still
    // open therefore cannot change that attempt's outcome any more; release
    // it now, so neither the attempt nor this text waits for the candidate to
    // close. The attempt keeps its own deadline; typed input adds no speech
    // timer. Order is unchanged: attempt, text, then the resumed speech.
    for (const [microphone, held] of [...this.held]) {
      if (held !== this.newest.get(microphone)) {
        this.releaseHold('Typed input ends the continuation; continuing', undefined, microphone);
      }
    }

    return admitted;
  }

  private enqueue(input: JobInput, signal: AbortSignal, target?: string): boolean {
    const {
      replaces,
      trailingSilenceMs,
      capturedFrom,
      captureAdmission,
      microphone,
      ...observation
    } = input;

    if (signal.aborted || this.signal.aborted) {
      replaces?.attempt!.release();
      return false;
    }

    const id = ++this.nextId;

    // One job can be active and two waiting. Bound memory and make overload
    // visible rather than silently accumulating increasingly stale utterances.
    // A continuation replaces its attempt in place, so it never counts twice
    // and can never be dropped here.
    if (!replaces && this.pending.length >= 2) {
      this.log('dropped', 'Two utterances already queued; this utterance was not processed', id);

      // Later speech must not skip over the dropped audio into an older
      // attempt of the same microphone. Dropped typed input is a boundary
      // for every microphone, as admitted typed input is.
      this.setNewest(microphone, undefined);
      return false;
    }

    const observedAt = Date.now();
    const jobSignal = AbortSignal.any([signal, this.signal]);
    // Speech is a provisional attempt. Its quiet periods start now, at the
    // provisional endpoint, and its speech ended `trailingSilenceMs` earlier.
    const attempt = observation.samples
      ? new ProvisionalAttempt({ trailingSilenceMs, clock: this.clock })
      : undefined;
    const routeSignal = attempt ? AbortSignal.any([jobSignal, attempt.signal]) : jobSignal;

    // Capture storage is decided once per spoken utterance, from when its
    // earliest sample was acquired. The listener passes a conservative bound
    // from its recorder position (`capturedFrom`), which does not move later
    // when VAD or the queue falls behind. Other callers (supplied audio,
    // tests) fall back to now minus the audio span. A continuation inherits
    // the original decision and its later revocation. Typed text starts now.
    let storage: CaptureAdmission;
    if (replaces) {
      // A continuation cannot strengthen either the original admission or
      // an explicit source admission. This also covers a replay continuing
      // an earlier attempt across an Off boundary.
      storage =
        captureAdmission &&
        (!captureAdmission.eligible || captureAdmission.generation !== replaces.storage.generation)
          ? notAdmitted
          : replaces.storage;
    } else if (captureAdmission) {
      storage = captureAdmission;
    } else if (observation.samples) {
      const spanMs = (observation.samples.length / 16000) * 1000 + (trailingSilenceMs ?? 0);
      const from = capturedFrom ?? (this.activity.captureClock?.() ?? 0) - spanMs;
      storage = this.activity.admitCapture?.(from) ?? notAdmitted;
    } else {
      storage = this.activity.admitCapture?.() ?? notAdmitted;
    }

    // Supersede before admitting the replacement: the old attempt's routing is
    // aborted now, and its samples were already copied into the combined buffer.
    if (replaces) {
      replaces.attempt!.supersede();
      replaces.chain!.supersededAttempts.push(replaces.id);
      this.activity.attemptSuperseded?.(replaces.id);
      this.log('superseded', `Speech resumed; continued as ${id}`, replaces.id);
    }

    // Every provisional endpoint, including a merged one, is a speech end.
    this.activity.processing?.(id);
    // The view of the microphone that heard it: the desktop for the
    // computer's microphone and typed text, the owning tab for a browser.
    const interaction = this.activity.interactionContext?.(microphone);

    let capture: Promise<CaptureResult>;
    const screen = this.dependencies.screen;
    if (screen) {
      this.log('capture', 'Capturing active window', id);

      // Capture at speech end, even if ASR is busy. Handle rejection immediately.
      let application: Screenshot['window'] | undefined;
      capture = screen
        .capture(routeSignal, (window) => {
          application = window;
        })
        .then(
          (screenshot): CaptureResult => {
            if (target && screenshot.window.address !== target) {
              return { error: Error('Application focus changed before capture'), application };
            }
            this.log(
              'screen',
              `${JSON.stringify(screenshot.window.app)} ${screenshot.width}x${screenshot.height}`,
              id,
            );
            return { screenshot, application: screenshot.window };
          },
          (error): CaptureResult => {
            // A linked desktop whose link is down: no screen, as without a
            // desktop. No other sensor throws this, so every other failed
            // capture still fails the frame below.
            if (error instanceof ScreenUnavailableError) {
              this.log('screen', `No screenshot: ${error.message}`, id);
              return { noScreen: true, reason: error.kind };
            }
            return { error, application };
          },
        );
    } else {
      // No desktop: there is no screen to capture (see PipelineDependencies).
      capture = Promise.resolve({ noScreen: true });
    }

    let markFinished!: () => void;
    const finished = new Promise<void>((resolve) => {
      markFinished = resolve;
    });
    const job: Job = {
      id,
      observedAt,
      ...observation,
      capture,
      signal: jobSignal,
      routeSignal,
      interaction,
      attempt,
      chain: attempt ? (replaces?.chain ?? { supersededAttempts: [] }) : undefined,
      microphone,
      storage,
      settled: false,
      finished,
      markFinished,
    };
    this.unfinished.add(job);
    this.setNewest(microphone, job);

    // Replace a waiting attempt at its queue position. An active attempt was
    // admitted before everything that waits, so its replacement runs next:
    // with one microphone nothing waits behind it at all; with several,
    // another microphone's later utterances keep waiting behind it.
    const waitingIndex = replaces ? this.pending.indexOf(replaces) : -1;
    if (waitingIndex >= 0) {
      this.pending.splice(waitingIndex, 1, job);
      this.retire(replaces!);
    } else if (replaces) {
      this.pending.unshift(job);
    } else {
      this.pending.push(job);
    }

    this.log(
      'queued',
      observation.samples
        ? `${(observation.samples.length / 16000).toFixed(2)} s audio` +
            (replaces ? ` (continues ${replaces.id})` : '')
        : 'Typed utterance',
      id,
    );

    // At most one worker runs; it preserves speech order through ASR and routing.
    this.worker ??= this.drain().finally(() => {
      this.worker = undefined;
    });

    return true;
  }

  /**
   * Transcribe on the shared ASR worker, after every earlier turn has
   * finished. The resident worker refuses concurrent requests, so the sensor
   * worker below and manual recording queue here in FIFO order instead. Each
   * caller has at most one request in flight, so at most one turn waits.
   *
   * A caller whose `signal` aborts while it waits leaves the queue without
   * sending anything. Its own turn still ends only after the previous one,
   * so a later caller can never overtake a request that is still running.
   * The ASR timeout starts when the request is sent, not while it waits.
   */
  async transcribeInTurn(
    samples: Float32Array,
    signal: AbortSignal,
    observe?: (diagnostic: TranscriptionDiagnostic) => void,
  ): Promise<string> {
    const previous = this.asrTurn;
    let settle!: () => void;
    const turn = new Promise<void>((resolve) => {
      settle = resolve;
    });
    this.asrTurn = turn;

    const endTurn = () => {
      if (this.asrTurn === turn) {
        this.asrTurn = undefined;
      }
      settle();
    };

    let sent = false;
    try {
      // A free worker is used in the same tick, exactly as before turns
      // existed, so ordinary listening keeps its timing and cancellation.
      if (previous) {
        await waitForTurn(previous, signal);
      }
      sent = true;
      return await this.dependencies.transcriber.transcribe(samples, signal, observe);
    } finally {
      if (sent || !previous) {
        endTurn();
      } else {
        // Cancelled while waiting: hand over only once the earlier turn ends.
        void previous.then(endTurn);
      }
    }
  }

  /**
   * Record `job` (or nothing) as the newest job of `microphone`. Typed input
   * (no microphone) is a boundary for every microphone, so it forgets them all.
   */
  private setNewest(microphone: string | undefined, job: Job | undefined): void {
    if (microphone === undefined) {
      this.newest.clear();
      return;
    }

    if (job) {
      this.newest.set(microphone, job);
    } else {
      this.newest.delete(microphone);
    }
  }

  /**
   * A settled job can never be continued (see `continuable` and
   * `speechResumed`), so its microphone no longer needs to remember it.
   * Forgetting it releases its buffers and screenshot at once, also for a
   * browser stream that has ended: every stream is a microphone of its own
   * and would otherwise keep its last job for the rest of the run.
   */
  private forgetNewest(job: Job): void {
    if (job.microphone !== undefined && this.newest.get(job.microphone) === job) {
      this.newest.delete(job.microphone);
    }
  }

  private jobFinished(job: Job): void {
    this.unfinished.delete(job);
    job.markFinished();
  }

  /**
   * Listening was paused: remember which jobs were admitted before it (see
   * `idleForComputer`). Called by the listener's owner on every Pause.
   */
  pauseStarted(): void {
    this.pauseCutoff = this.nextId;
  }

  /**
   * What the computer's microphone loop waits for after a pause (see
   * microphone-loop.ts): accepted work to settle before its next period.
   * Like `idle()`, it waits until every admitted job has finished its
   * cleanup, including typed text admitted while it waits; but speech from a
   * listening browser admitted after the latest Pause (`pauseStarted`) is not
   * waited for. After Resume a browser may speak at once, also while the
   * computer's old period is still unwinding, and its new utterances must not
   * keep the computer's microphone closed. Without browser speech the jobs
   * waited for are exactly those `idle()` waits for, whatever the cutoff.
   */
  async idleForComputer(): Promise<void> {
    // Without a recorded Pause, everything admitted so far counts as earlier.
    const admittedAtEntry = this.nextId;

    // Re-check after each round: typed text may have been admitted meanwhile,
    // and a further Pause may have moved the cutoff (the latest one counts).
    while (true) {
      const firstLater = (this.pauseCutoff ?? admittedAtEntry) + 1;
      const waitedFor = (job: Job) =>
        job.id < firstLater ||
        job.microphone === undefined ||
        job.microphone === computerMicrophone;

      const waiting = [...this.unfinished].filter(waitedFor);
      if (!waiting.length) {
        return;
      }
      await Promise.all(waiting.map((job) => job.finished));
    }
  }

  /** Used by file playback and shutdown to wait for accepted work to settle. */
  async idle(): Promise<void> {
    while (this.worker || this.retiring.size) {
      await Promise.all([this.worker, ...this.retiring]);
    }
  }

  /**
   * Finish a superseded attempt that was still waiting: it never reached ASR,
   * so it only reports its outcome, releases its samples and settles capture,
   * exactly like the worker's own cleanup.
   */
  private retire(job: Job): void {
    const cleanup = (async () => {
      job.settled = true;
      job.samples?.fill(0);
      this.activity.outcome?.(job.id, 'superseded');
      await job.capture;
      this.activity.finished?.(job.id);
      this.jobFinished(job);
    })().finally(() => {
      this.retiring.delete(cleanup);
    });

    this.retiring.add(cleanup);
  }

  /**
   * The final attempt of a continued utterance, still holding the combined
   * samples (cleared only in `finally`). Single utterances are not affected:
   * a failed single attempt still records nothing, as before.
   */
  private recoverable(job: Job): boolean {
    const chain = job.chain;
    return (
      chain !== undefined &&
      job.samples !== undefined &&
      !job.attempt!.superseded &&
      chain.supersededAttempts.length > 0
    );
  }

  /**
   * Record a failed final attempt of a continued utterance, with the combined
   * audio and only this attempt's own screenshot (an earlier screen is never
   * substituted). The text is the latest usable earlier text, marked
   * `earlier-attempt`; if no part of the utterance yielded usable text, the
   * record is `audio-only` with an empty transcript (Tijs, 2026-09-27): no
   * words are invented. It is recorded, not routed. Writes are awaited before
   * `finally` clears the samples; they take no cancellation signal, because
   * pause and shutdown are exactly when the record is needed, and the CLI
   * waits for the pipeline to be idle before closing desktop storage. A failed
   * write is logged and counted; the job's own failure is still reported by
   * the caller.
   */
  private async recordRecoveredFailure(job: Job): Promise<void> {
    const capture = await job.capture;
    const earlierText = job.chain!.latestTranscript;

    try {
      if (earlierText !== undefined) {
        this.log('recovered', 'Final attempt failed; recording the earlier words', job.id);
      } else {
        this.log(
          'recovered',
          'Final attempt failed with no usable text; recording audio only',
          job.id,
        );
      }
      this.activity.transcribed?.({
        id: job.id,
        observedAt: job.observedAt,
        utterance: earlierText ?? '',
        application: capture.application ?? capture.screenshot?.window,
        source: earlierText !== undefined ? 'earlier-attempt' : 'audio-only',
        input: 'speech',
        storage: job.storage,
        ...otherMicrophone(job),
      });

      const recordings = await Promise.allSettled([
        this.activity.audioCaptured?.(job.id, job.samples!),
        capture.screenshot
          ? this.activity.screenshotCaptured?.(job.id, capture.screenshot)
          : undefined,
      ]);
      for (const recording of recordings) {
        if (recording.status === 'rejected') {
          throw recording.reason;
        }
      }
    } catch (error) {
      this.failures++;
      const message = error instanceof Error ? error.message : String(error);
      this.log('error', `recording: ${message}`, job.id);
    }
  }

  private async drain(): Promise<void> {
    while (this.pending.length) {
      const job = this.pending.shift()!;
      let stage = 'transcription';
      // Whether this job has handed a transcript to the history observer.
      let recorded = false;

      try {
        // A superseded attempt that has not started ASR needs no transcription.
        job.routeSignal.throwIfAborted();
        if (job.samples) {
          this.log('transcribe', 'Recognizing speech', job.id);
        }
        const started = performance.now();
        let transcription: TranscriptionDiagnostic | undefined;

        // Capture is already in progress. Await both halves of the same frame;
        // a new screenshot taken after transcription could show another app.
        const [transcript, capture] = await Promise.all([
          job.samples
            ? this.transcribeInTurn(job.samples, job.signal, (diagnostic) => {
                transcription = diagnostic;
                this.log('asr', JSON.stringify(diagnostic), job.id);
              })
            : job.text!,
          job.capture,
        ]);

        let utterance = transcript;
        // Set only when the text is not this attempt's own ASR result (D2).
        let source: TranscriptSource | undefined;

        this.log(
          'transcript',
          `${JSON.stringify(utterance)} (${Math.round(performance.now() - started)} ms including capture)`,
          job.id,
        );

        // Remember usable text for a later, combined attempt of this utterance.
        const fallback = job.chain?.latestTranscript;
        if (job.chain && utterance.trim()) {
          job.chain.latestTranscript = utterance;
        }

        // Resumed speech replaced this attempt while ASR was running. Its text
        // is superseded too: no history row, recording or empty-clip retention.
        if (job.attempt?.superseded) {
          throw job.routeSignal.reason;
        }

        if (!utterance.trim()) {
          // An empty attempt takes no action, but it may be a fragment that the
          // decoder cannot read alone, such as speech cut by a pause mid-word.
          // It has no inference time in which speech can resume, so keep it
          // continuable for EMPTY_QUIET_MS. A continuation then retranscribes
          // it together with the new audio.
          if (!fallback && job.attempt) {
            try {
              await job.attempt.commit('empty', job.routeSignal);
            } catch (error) {
              if (job.attempt.superseded) {
                throw error;
              }
              // Pause or shutdown: keep the existing empty-result handling.
            }
          }

          // Live candidates already passed VAD's voiced-duration gate. Reuse
          // its duration floor and the ASR energy floor for direct callers too.
          // Only a confirmed empty decoder response qualifies: silence,
          // punctuation, transport failures and untranscribed jobs do not.
          if (
            job.samples &&
            transcription?.outcome === 'empty' &&
            transcription.audioMs >= VAD_SETTINGS.minSpeechMs &&
            transcription.speechWindowRms >= MIN_SPEECH_WINDOW_RMS &&
            this.activity.emptyAudioCaptured
          ) {
            stage = 'recording';

            // Like successful transcript recordings, a completed ASR result
            // remains useful after cancellation. Await storage before finally
            // clears this job's samples or shutdown releases desktop services.
            try {
              const clipId = await this.activity.emptyAudioCaptured({
                id: job.id,
                observedAt: job.observedAt,
                samples: job.samples,
                diagnostic: transcription,
                storage: job.storage,
              });
              if (clipId) {
                this.log('asr-recorded', `Empty transcript audio saved (${clipId})`, job.id);
              } else {
                this.log(
                  'asr-not-saved',
                  'Empty transcript audio not saved (capture storage off)',
                  job.id,
                );
              }
            } catch (error) {
              // Without earlier text this remains a failed job, as before. With
              // earlier text (D2), the diagnostic clip is optional: report the
              // failed write, but still route the words the user already said.
              if (!fallback) {
                throw error;
              }
              this.failures++;
              const message = error instanceof Error ? error.message : String(error);
              this.log('error', `recording: ${message}`, job.id);
            }
          }

          // Product choice D2: a combined retranscription can come back empty
          // even though an earlier attempt of the same utterance had words.
          // Keep that earlier content instead of dropping the utterance.
          if (!fallback) {
            this.log('filtered', 'No speech text', job.id);
            continue;
          }

          utterance = fallback;
          source = 'earlier-attempt';
          this.log('fallback', 'Combined audio had no text; using the earlier transcript', job.id);
        }

        // Save text before classification, including when capture failed. A late
        // ASR result is retained, but cancellation still prevents its delivery.
        stage = 'recording';
        this.activity.transcribed?.({
          id: job.id,
          observedAt: job.observedAt,
          utterance,
          application: capture.application ?? capture.screenshot?.window,
          source,
          input: job.samples ? 'speech' : 'typed',
          storage: job.storage,
          ...otherMicrophone(job),
        });
        recorded = true;

        // Preserve each available input independently, including a late ASR
        // result after cancellation. One failed write must not discard the
        // other recording. Await both before reporting a failure or clearing
        // this job's samples in finally; Promise.all would return too early.
        const audioWrite = job.samples
          ? this.activity.audioCaptured?.(job.id, job.samples)
          : undefined;
        const screenshotWrite = capture.screenshot
          ? this.activity.screenshotCaptured?.(job.id, capture.screenshot)
          : undefined;
        const recordings = await Promise.allSettled([audioWrite, screenshotWrite]);

        for (const recording of recordings) {
          if (recording.status === 'rejected') {
            throw recording.reason;
          }
        }

        job.routeSignal.throwIfAborted();

        if (!capture.screenshot && !capture.noScreen) {
          stage = 'capture';
          throw capture.error;
        }

        stage = 'routing';
        let frame: SensorFrame;
        if (capture.screenshot) {
          this.log('frame', 'Utterance + screenshot', job.id);
          frame = {
            id: job.id,
            observedAt: job.observedAt,
            utterance,
            screenshot: capture.screenshot,
            interaction: job.interaction,
            storage: job.storage,
          };
        } else {
          // Without a desktop: the utterance alone, no screenshot. A linked
          // desktop's frame also says why it has none.
          this.log('frame', 'Utterance without a screen', job.id);
          frame = {
            id: job.id,
            observedAt: job.observedAt,
            utterance,
            interaction: job.interaction,
            storage: job.storage,
          };
          if (capture.noScreen && capture.reason !== undefined) {
            frame.screenUnavailable = capture.reason;
          }
        }
        await this.dependencies.router.route(frame, job.routeSignal, job.attempt);

        this.log('done', `${Date.now() - job.observedAt} ms since speech end`, job.id);
      } catch (error) {
        // The final attempt of a continued utterance failed before recording
        // anything (ASR error, pause or shutdown). Record the earlier words, or
        // audio only if there were none, with the combined audio, so the
        // utterance still ends in one record, with its true outcome below.
        // This record is never routed.
        if (!recorded && this.recoverable(job)) {
          await this.recordRecoveredFailure(job);
        }

        // A failed frame should not stop listening. A requested shutdown is
        // expected control flow and does not count as a processing failure.
        this.activity.outcome?.(job.id, failureOutcome(error, job.routeSignal));

        if (job.attempt?.superseded && !job.signal.aborted) {
          this.log('superseded', 'Replaced by the resumed utterance before dispatch', job.id);
        } else if (!job.routeSignal.aborted) {
          this.failures++;
          const message = error instanceof Error ? error.message : String(error);
          this.log('error', `${stage}: ${message}`, job.id);
        }
      } finally {
        // From here on the attempt cannot be continued: a merge needs intact
        // samples, and this job owns the audio buffer, which is cleared now.
        job.settled = true;
        job.samples?.fill(0);
        this.forgetNewest(job);

        await job.capture; // Settle capture before shutdown releases the job.

        // The final attempt of a continued utterance names the attempts it
        // replaced. The worker is serial, so each of them that reached ASR has
        // already finished, and none can record anything any more.
        const chain = job.chain;
        if (chain && !job.attempt!.superseded && chain.supersededAttempts.length) {
          this.activity.continuationSettled?.(job.id, [...chain.supersededAttempts]);
        }

        this.activity.finished?.(job.id);
        this.jobFinished(job);
      }
    }
  }
}

/**
 * `{ microphone }` for speech that another microphone than the computer's
 * heard, else nothing: records of the computer's speech and of typed text
 * stay exactly as they were before several microphones existed.
 */
function otherMicrophone(job: Job): { microphone?: string } {
  if (job.microphone === undefined || job.microphone === computerMicrophone) {
    return {};
  }
  return { microphone: job.microphone };
}

/**
 * Resolve once `previous` (a turn that never rejects) has settled, or reject
 * with the abort reason if `signal` aborts first. Listeners are removed either way.
 */
function waitForTurn(previous: Promise<void>, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();

  return new Promise<void>((resolve, reject) => {
    const aborted = () => {
      reject(signal.reason);
    };

    signal.addEventListener('abort', aborted, { once: true });

    void previous.then(() => {
      signal.removeEventListener('abort', aborted);
      resolve();
    });
  });
}

/** Join the raw audio of a provisional attempt, the pause and its continuation. */
function concatenate(parts: Float32Array[]): Float32Array {
  let length = 0;
  for (const part of parts) {
    length += part.length;
  }

  const combined = new Float32Array(length);
  let offset = 0;
  for (const part of parts) {
    combined.set(part, offset);
    offset += part.length;
  }

  return combined;
}
