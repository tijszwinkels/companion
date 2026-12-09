import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, styleText, stripVTControlCharacters } from 'node:util';

import { loadConfig } from './config.ts';
import { IntentDetector } from './core/intent-detector.ts';
import { FixedRouteCleaner } from './core/transcription-cleanup/fixed-route-cleaner.ts';
import { TranscriptionCleanupSetting } from './core/transcription-cleanup/setting.ts';
import { UserSensorRouter } from './core/router.ts';
import { Ignore } from './processors/ignore.ts';
import { EnterTextToApplication } from './processors/enter-text-to-application.ts';
import { SendTextToApplication } from './processors/send-text-to-application.ts';
import { StartCodingAgentSession } from './processors/start-coding-agent-session.ts';
import { QuickQuestion } from './processors/quick-question.ts';
import { StartClaudeCodeSession } from './processors/start-claude-code-session.ts';
import { StartPiSession } from './processors/start-pi-session.ts';
import { GoToSession } from './processors/go-to-session.ts';
import { PopOutSession } from './processors/pop-out-session.ts';
import { ContinueOpenAgentConversation } from './processors/continue-open-agent-conversation.ts';
import { CloseAgentSession } from './processors/close-agent-session.ts';
import { LabelPreviousCorrect } from './processors/label-previous-correct.ts';
import { LabelPreviousIncorrect } from './processors/label-previous-incorrect.ts';
import { subscribeHeadlessProcessors } from './processors/headless/subscribe.ts';
import { NoIntentModel } from './core/no-intent-model.ts';
import type { Detector } from './core/router.ts';
import { ExternalSessionServer } from './agents/external/server.ts';
import { externalSocketPath } from './agents/external/paths.ts';
import { AgentSessions } from './agents/sessions.ts';
import { HarnessLiveStateReporter, parseAgentHarnessUrl } from './agents/harness-live-state.ts';
import { agentDirectory } from './agents/settings.ts';
import { userWidgetLibrary } from './widgets/library-path.ts';
import { PiBackend } from './agents/pi-backend.ts';
import { ClaudeCodeBackend } from './agents/claude/claude-backend.ts';
import { AgentChoiceIntents } from './agents/choice-intents.ts';
import { ActiveWindowSensor } from './sensors/screen/sensor.ts';
import { LinkedScreenSensor } from './sensors/screen/linked-sensor.ts';
import { serveAgentDesktopRequest } from './linked-desktop/agent-service.ts';
import { DesktopLink } from './linked-desktop/link.ts';
import { checkHostAlias } from './linked-desktop/ssh-arguments.ts';
import { Transcriber } from './sensors/audio/transcriber.ts';
import type { VoiceActivityDetector } from './sensors/audio/vad.ts';
import { listen } from './sensors/audio/listener.ts';
import { listenToMicrophone } from './sensors/audio/microphone-loop.ts';
import {
  ComputerMicrophoneSwitch,
  listenWhileSwitchedOn,
} from './sensors/audio/computer-microphone.ts';
import { BrowserMicrophones } from './sensors/audio/browser-microphones.ts';
import { SpeechIndicator } from './sensors/audio/speech-indicator.ts';
import { computerMicrophone, SensorPipeline } from './core/pipeline.ts';
import { PauseControl } from './core/pause-control.ts';
import { DictationController } from './core/dictation/controller.ts';
import { DeliveryControl } from './core/delivery-control.ts';
import { failureOutcome } from './core/delivery-error.ts';
import { createGraph } from './core/graph.ts';
import { graphToMermaid } from './core/graph-mermaid.ts';
import { DesktopRuntime, defaultDatabasePath, desktopPaths } from './desktop/runtime.ts';
import { CaptureStoragePolicy } from './capture-storage/policy.ts';
import { CaptureStoragePreference } from './capture-storage/preference.ts';
import { PhoneAccessHook } from './remote/service/desktop-hook.ts';
import { assertPrivateDirectoryPath } from './remote/private-directory.ts';
import { command } from './system/command.ts';
import type { Log } from './core/frame.ts';
import type { Transcript } from './core/activity.ts';

/** Keep each event on one line, with frame IDs connecting concurrent stages. */
const log: Log = (stage, detail, id) => {
  const timestamp = new Date().toLocaleTimeString('en-GB');
  const frameLabel = id === undefined ? '   ' : `#${id}`;
  const label = `${timestamp} ${frameLabel} ${stage.padEnd(12)}`;
  const prefix = process.stdout.isTTY ? styleText('cyan', label) : label;

  // Transcripts and subprocess errors can contain line breaks or terminal codes.
  const message = stripVTControlCharacters(detail).replace(/[\r\n]/g, ' ');

  console.log(`${prefix} ${message}`);
};

/**
 * Speech for a listener without a desktop (`--headless`): the intent router
 * with the headless processors, the recogniser (loaded now, so a missing
 * worker or model stops the start with its reason, as with a desktop), and
 * the listening browsers, each with its own voice detector. No screen
 * sensor: frames carry no screenshot. No computer microphone and no manual
 * recording.
 *
 * With a linked desktop (`link`, from `--linked-desktop`) the screen is the
 * linked device's, captured through the link at the end of speech, and
 * "insert …" / "enter …" type on the device through the link; while the
 * link is down both answer as without a desktop (src/desktop/README.md,
 * "Linked desktop").
 *
 * The caller owns the returned objects and closes them in its `finally`,
 * exactly as in microphone mode. If loading fails, the transcriber is closed
 * here before the error is passed on.
 */
async function startHeadlessSpeech(options: {
  desktop: DesktopRuntime;
  agents: AgentSessions;
  config: Awaited<ReturnType<typeof loadConfig>>;
  pause: PauseControl;
  intentModel: boolean;
  link?: DesktopLink;
  signal: AbortSignal;
}): Promise<{ transcriber: Transcriber; pipeline: SensorPipeline; browsers: BrowserMicrophones }> {
  const { desktop, config, signal } = options;
  const activity = desktop.activity;

  // Without a model, the fixed rule of NoIntentModel; with one, the model
  // classifies the utterance without a screenshot.
  let detector: Detector;
  if (options.intentModel) {
    detector = new IntentDetector(config.llm, undefined, 'detector', activity);
  } else {
    detector = new NoIntentModel();
  }
  const router = new UserSensorRouter({ detector }, log, activity, 'router');
  subscribeHeadlessProcessors(router, {
    sessions: options.agents,
    log,
    activity,
    intentModel: options.intentModel,
    linkedDesktop: options.link,
  });
  // Attached during `desktop.start()`, once the runtime has moved legacy
  // settings (the intent switches among them) into place, and before it
  // reports itself ready (DesktopRuntime.connectRouterAtStart).
  desktop.connectRouterAtStart(router);

  const transcriber = new Transcriber(config.asr);
  let pipeline: SensorPipeline;
  if (options.link) {
    const screen = new LinkedScreenSensor(options.link);
    pipeline = new SensorPipeline({ screen, transcriber, router }, log, signal, activity);
  } else {
    pipeline = new SensorPipeline({ transcriber, router }, log, signal, activity);
  }

  // Loaded only here, as in microphone mode: other modes need no ONNX runtime.
  const { VoiceActivityDetector } = await import('./sensors/audio/vad.ts');
  const vadModel = config.vadModel;

  try {
    log('asr-start', 'Loading Parakeet transcription worker');
    await transcriber.start(signal);

    // Each stream creates its own detector when it starts. Load the model
    // once now, so a missing model fails the start instead of every
    // Listen here.
    const check = await VoiceActivityDetector.create(vadModel);
    await check.close();
  } catch (error) {
    await transcriber.close();
    throw error;
  }

  // "Hearing speech" is on while any browser hears speech. There is no
  // computer microphone, so no pause bookkeeping for its loop either
  // (SensorPipeline.pauseStarted is only for the computer's loop).
  const speech = new SpeechIndicator((speaking) => activity.speechChanged?.(speaking));
  const browsers = new BrowserMicrophones({
    pipeline,
    pause: options.pause,
    signal,
    createVad: () => VoiceActivityDetector.create(vadModel),
    activity,
    speech,
    log,
  });
  desktop.connectMicrophones({ browsers });

  log('registered', 'Without a desktop: ' + [...router.processors.keys()].join(', '));
  return { transcriber, pipeline, browsers };
}

/** Compose the modules, run the chosen input mode, and own their shared lifetime. */
async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      help: { type: 'boolean', short: 'h' },
      config: { type: 'string' },
      graph: { type: 'string' },
      text: { type: 'string' },
      wav: { type: 'string' },
      device: { type: 'string' },
      preview: { type: 'boolean', default: false },
      seconds: { type: 'string' },
      'no-sounds': { type: 'boolean', default: false },
      'no-desktop': { type: 'boolean', default: false },
      headless: { type: 'boolean', default: false },
      'linked-desktop': { type: 'string' },
      'intent-model': { type: 'boolean', default: false },
      'external-sessions': { type: 'boolean', default: false },
      'external-socket': { type: 'string' },
      'widget-library': { type: 'string' },
      'agent-harness-url': { type: 'string' },
      paused: { type: 'boolean', default: false },
      'no-startup-capture': { type: 'boolean', default: false },
      phone: { type: 'boolean', default: false },
    },
  });

  if (values.help) {
    console.log(`Companion — microphone + active-window intent routing

Usage: npm start -- [options]
  --preview          Log actions instead of typing or starting agents
  --text "utterance" Route one supplied utterance with a live screenshot
  --wav file.wav     Run an audio file through VAD, ASR, and intent routing
  --device name      PipeWire capture node (default: system microphone)
  --seconds N        Stop microphone capture after N seconds
  --config path      JSON configuration (default: companion.config.json)
  --graph format     Print pipeline connections as json or mermaid, then exit
  --no-sounds        Start with audible feedback muted
  --no-desktop       Disable history, sounds, and desktop control
  --headless         Run without a desktop (a server or VM): conversations, agents,
                     widgets and the control socket for the gateway; paired
                     browsers listen ("Listen here"); no microphone of the
                     computer, screenshots, typing, sounds or pop-out windows
  --linked-desktop HOST
                     Experimental, with --headless: take the screenshot at the end
                     of speech and type "insert …"/"enter …" on another computer,
                     through the SSH connection it holds to this one (HOST is a
                     Host entry of ~/.ssh/config; see integrations/linked-desktop)
  --intent-model     With --headless: classify speech with the configured intent
                     model (llm in the config); without it, speech that is not a
                     command goes to the conversation the listening tab shows
  --external-sessions Enable the same-user Unix session API (off by default)
  --external-socket PATH Override its private socket path; requires --external-sessions
  --widget-library PATH  Widget source directory (default: COMPANION_WIDGET_LIBRARY,
                     else ~/companion/widget-library)
  --agent-harness-url URL  Opt-in: report busy Pi conversations to a local
                     agent-harness, e.g. http://127.0.0.1:8877 (default:
                     COMPANION_AGENT_HARNESS_URL, else off; loopback only)
  --paused           Start paused; resume through the desktop control
  --no-startup-capture
                     Skip the startup screenshot check, e.g. at login before
                     any window is open; the first input captures as usual
  --phone            Opt-in: also run 'bin/companion-phone start' once the desktop is up,
                     and 'companion-phone stop' when this listener stops
                     (see docs/mobile-startup.md)

Live mode types detected dictation into the same focused window. Ctrl+C stops.
"insert …" types directly; "enter …" types and presses Enter. Both bypass the LLM.
"new session …" asks the coding harness (codingDefaultHarness, Pi by default);
"new claude session …" uses Claude Code; "new pi session …" uses Pi's coding model.
"quick question …" uses local Qwen.
"continue session …" continues the currently open agent conversation.
"close session" closes the selected conversation, keeping it in Previous sessions.
"label previous correct" / "label previous incorrect" records intent feedback.
Other dictation never presses Enter. Start inside your Hyprland desktop session.`);
    return;
  }

  // Validate CLI input before opening the microphone or contacting the model.
  if (values.headless) {
    const desktopOptions = [
      ['text', values.text !== undefined],
      ['wav', values.wav !== undefined],
      ['device', values.device !== undefined],
      ['seconds', values.seconds !== undefined],
      ['preview', values.preview],
      ['graph', values.graph !== undefined],
      ['paused', values.paused],
      ['no-desktop', values['no-desktop']],
      ['no-startup-capture', values['no-startup-capture']],
      ['phone', values.phone],
    ] as const;
    const conflicting = desktopOptions.filter(([, given]) => given).map(([name]) => `--${name}`);
    if (conflicting.length > 0) {
      throw Error(`--headless cannot be combined with ${conflicting.join(', ')}`);
    }

    // A server started outside a login session may have no runtime
    // directory. The default message would suggest --no-desktop, which
    // conflicts with --headless. A relative path would put the control
    // socket under the working directory, where a gateway started elsewhere
    // does not look, and the widget socket requires an absolute path.
    // It must also be private, and so must the way to it: the control
    // socket's own directory below it is made 0700, but whoever may write to
    // this directory or one above it could replace it and redirect the
    // gateway (on a shared server). See assertPrivateDirectoryPath.
    const runtimeDirectory = process.env.XDG_RUNTIME_DIR;
    if (!runtimeDirectory || !isAbsolute(runtimeDirectory)) {
      throw Error(
        '--headless needs XDG_RUNTIME_DIR: the absolute path of a private directory for ' +
          'the control socket, the same one the gateway is started with',
      );
    }
    try {
      await assertPrivateDirectoryPath(runtimeDirectory);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw Error(`--headless needs a private XDG_RUNTIME_DIR: ${reason}`);
    }
  }
  if (values['linked-desktop'] !== undefined) {
    if (!values.headless) {
      throw Error('--linked-desktop applies only to --headless');
    }
    checkHostAlias(values['linked-desktop']);
  }
  if (values['intent-model'] && !values.headless) {
    throw Error(
      '--intent-model applies only to --headless (with a desktop the model is always used)',
    );
  }
  if (values.graph !== undefined && !['json', 'mermaid'].includes(values.graph)) {
    throw Error('--graph requires json or mermaid');
  }
  if (values.text !== undefined && values.wav) {
    throw Error('Choose --text or --wav');
  }
  if (values.paused && (values.text !== undefined || values.wav || values['no-desktop'])) {
    throw Error('--paused requires microphone mode with desktop control');
  }
  if (values.text !== undefined && (!values.text.trim() || values.text.length > 4000)) {
    throw Error('--text requires 1–4000 characters');
  }
  if (values['no-startup-capture'] && (values.text !== undefined || values.graph)) {
    throw Error('--no-startup-capture applies only to microphone and WAV modes');
  }

  if (values['external-socket'] && !values['external-sessions']) {
    throw Error('--external-socket requires --external-sessions');
  }
  if (
    values['external-sessions'] &&
    (values.preview || values.graph || values.text !== undefined || values.wav)
  ) {
    throw Error('--external-sessions requires ordinary listener mode');
  }

  if (
    values.phone &&
    (values['no-desktop'] ||
      values.preview ||
      values.graph ||
      values.text !== undefined ||
      values.wav)
  ) {
    throw Error('--phone requires ordinary listener mode with desktop control');
  }

  const seconds = values.seconds === undefined ? undefined : Number(values.seconds);
  if (seconds !== undefined && (!Number.isFinite(seconds) || seconds <= 0)) {
    throw Error('--seconds must be positive');
  }

  // Resolved once here so every widget discovery and publication in this
  // listener uses the same directory. It may not exist yet; that is not fatal.
  const widgetLibrary = userWidgetLibrary(values['widget-library']);

  const config = await loadConfig(values.config);

  // Every asynchronous stage observes this signal, so Ctrl+C cancels the whole
  // session, including an in-flight transcription or intent request.
  const controller = new AbortController();
  // Opt-in: tell a local agent-harness which Pi conversations are busy, so
  // its session status (and the Omarchy indicator) stays right while Pi is
  // silently thinking or running tools. Off unless a URL is configured.
  const harnessUrl = values['agent-harness-url'] ?? process.env.COMPANION_AGENT_HARNESS_URL;
  let liveState: HarnessLiveStateReporter | undefined;
  if (harnessUrl !== undefined && harnessUrl !== '') {
    liveState = new HarnessLiveStateReporter({ url: parseAgentHarnessUrl(harnessUrl), log });
  }

  // Saving captured audio and screenshots is off unless the user turned it
  // on (~/companion/capture-storage.json, beside the utterance database).
  // Load the choice before anything can capture or start an agent turn, in
  // every mode, including --no-desktop: agent conversations save their
  // screenshots independently of the desktop service.
  const captureStorage = new CaptureStoragePolicy(
    new CaptureStoragePreference(join(dirname(defaultDatabasePath()), 'capture-storage.json')),
  );
  await captureStorage.load();
  if (!values.graph) {
    const { enabled, warning } = captureStorage.state;
    log(
      'capture-storage',
      warning || (enabled ? 'Saving captured audio and screenshots' : 'Captures are not saved'),
    );
  }

  const agents = new AgentSessions(
    { pi: new PiBackend(), 'claude-code': new ClaudeCodeBackend() },
    log,
    agentDirectory(),
    widgetLibrary,
    liveState,
    captureStorage,
  );
  const stop = () => {
    controller.abort();
    void agents.close();
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);

  let timer: ReturnType<typeof setTimeout> | undefined;
  let vad: VoiceActivityDetector | undefined;
  let transcriber: Transcriber | undefined;
  let pipeline: SensorPipeline | undefined;
  let dictation: DictationController | undefined;
  let browsers: BrowserMicrophones | undefined;
  let desktop: DesktopRuntime | undefined;
  let external: ExternalSessionServer | undefined;
  let phone: PhoneAccessHook | undefined;
  let link: DesktopLink | undefined;
  const pause = new PauseControl();

  // Automatic transcription cleanup: off unless the desktop loads a saved
  // "on" choice (~/companion/transcription-cleanup.json) or the user clicks
  // the switch. Without the desktop service it stays off.
  const cleanup = new TranscriptionCleanupSetting();

  if (values.paused) {
    pause.toggle();
  }

  try {
    if (!values.graph) {
      if (values.headless) {
        // The configured model name is shown only when it is used.
        const model = values['intent-model'] ? config.llm.model : 'no intent model';
        const linkedHost = values['linked-desktop'];
        if (linkedHost === undefined) {
          log('start', `Companion · ${model} · headless: browsers listen, no desktop`);
        } else {
          log('start', `Companion · ${model} · headless: browsers listen, linked desktop`);
        }
      } else {
        const mode = values.preview ? 'preview' : 'type into focused application';
        log('start', `Companion · ${config.llm.model} · ${mode}`);
      }
      log('widgets', `Library ${widgetLibrary}`);
    }

    if (!values['no-desktop'] && !values.graph) {
      await agents.loadPrevious();
      desktop = new DesktopRuntime(pause, log, controller.signal, {
        ...desktopPaths(),
        preview: values.preview,
        sounds: !values['no-sounds'] && !values.preview && !values.headless,
        mediaPause: values.text === undefined && !values.wav && !values.headless,
        headless: values.headless,
        agents,
        // Transcription cleanup only applies to speech; without a desktop it
        // is neither loaded nor offered.
        cleanup: values.headless ? undefined : cleanup,
        captureStorage,
      });

      // Without a desktop, speech is attached before the control socket
      // opens: the runtime decides at start whether anything can listen
      // (DesktopRuntime.nothingCanListen), and the first snapshot a browser
      // gets must already offer Listen here. The router is attached during
      // start, once legacy settings have been moved into place and before
      // the runtime reports itself ready.
      if (values.headless) {
        // A second listener stops here, before loading the recogniser.
        await desktop.claimDatabase();

        // The linked desktop's link starts connecting now and keeps
        // reconnecting in the background; nothing waits for the device.
        // Its socket goes in the private runtime directory checked above.
        const linkedHost = values['linked-desktop'];
        if (linkedHost !== undefined) {
          link = new DesktopLink({
            host: linkedHost,
            runtimeDirectory: process.env.XDG_RUNTIME_DIR!,
            log: (detail) => log('link', detail),
          });
          await link.start();

          // The agents' desktop tools reach the device through this same
          // link, never through a connection of their own.
          const agentLink = link;
          agents.setLinkedDesktopHost((call, signal) =>
            serveAgentDesktopRequest(agentLink, call, signal),
          );
        }

        const speech = await startHeadlessSpeech({
          desktop,
          agents,
          config,
          pause,
          intentModel: values['intent-model'],
          link,
          signal: controller.signal,
        });
        transcriber = speech.transcriber;
        pipeline = speech.pipeline;
        browsers = speech.browsers;
      }

      await desktop.start();
    }

    if (values['external-sessions']) {
      if (!desktop) {
        await agents.loadPrevious();
      }
      external = new ExternalSessionServer(
        agents.sessionTools,
        externalSocketPath(values['external-socket']),
      );
      await external.start();
      log('external', 'Same-user session API enabled');
    }

    // Without a desktop the listener serves conversations and the speech of
    // listening browsers: the control socket (for the gateway), the
    // conversations and their store, widgets, agents and their wake timers,
    // and the speech built above. Nothing below is built: no screenshots,
    // no computer microphone, no manual recording. Runs until Ctrl+C or
    // SIGTERM; the finally block closes everything as in the other modes.
    if (values.headless) {
      log('listening', 'Without a desktop: paired browsers listen · Ctrl+C to stop');
      await new Promise<void>((resolveStop) => {
        if (controller.signal.aborted) {
          resolveStop();
          return;
        }
        controller.signal.addEventListener('abort', () => resolveStop(), { once: true });
      });
      return;
    }

    // Opt-in only: phone access follows this listener. Started once the
    // control socket answers, in the background, so the desktop never waits
    // for it or depends on it. This checkout's companion-phone is used; the
    // gateway code it runs is the pinned one from its own config.
    if (values.phone && desktop) {
      phone = new PhoneAccessHook({
        executable: join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'companion-phone'),
        log: (detail) => log('phone', detail),
      });
      phone.start();
    }

    // Without the desktop nothing writes Activity captures, but frames still
    // carry their capture-storage admission to agent conversations.
    const activity = desktop?.activity ?? {
      delivery: new DeliveryControl(),
      captureClock: () => captureStorage.time(),
      admitCapture: (capturedFrom?: number) => captureStorage.admit(capturedFrom),
    };

    // Subscriptions provide prefix shortcuts and/or the detector's prompt entries.
    const detector = new IntentDetector(config.llm, undefined, 'detector', activity);
    const cleaner = new FixedRouteCleaner(config.llm);
    const router = new UserSensorRouter({ detector, cleaner }, log, activity, 'router', cleanup);
    new SendTextToApplication(log, values.preview, command, activity).subscribe(router);
    new EnterTextToApplication(log, values.preview, command, activity).subscribe(router);
    new Ignore(log, activity).subscribe(router);
    new StartCodingAgentSession({ sessions: agents }, log, values.preview, activity).subscribe(
      router,
    );
    new QuickQuestion({ sessions: agents }, log, values.preview, activity).subscribe(router);
    new StartClaudeCodeSession({ sessions: agents }, log, values.preview, activity).subscribe(
      router,
    );
    new StartPiSession({ sessions: agents }, log, values.preview, activity).subscribe(router);
    new GoToSession(log, values.preview, activity).subscribe(router);
    new PopOutSession(log, values.preview, activity).subscribe(router);
    new ContinueOpenAgentConversation(
      { sessions: agents },
      log,
      values.preview,
      activity,
    ).subscribe(router);

    new CloseAgentSession({ sessions: agents }, log, values.preview, activity).subscribe(router);

    new LabelPreviousCorrect(log, values.preview, activity).subscribe(router);
    new LabelPreviousIncorrect(log, values.preview, activity).subscribe(router);
    new AgentChoiceIntents({ sessions: agents }, log, values.preview, activity).subscribe(router);

    await desktop?.connectRouter(router);

    // These constructors are inert. Named dependencies are both the actual
    // objects used for processing and the connections visible to inspection.
    const screen = new ActiveWindowSensor(command);
    transcriber = new Transcriber(config.asr);
    pipeline = new SensorPipeline(
      { screen, transcriber, router },
      log,
      controller.signal,
      activity,
    );

    if (values.text === undefined) {
      desktop?.connectPipeline(pipeline);
    }

    // Export the same wiring as normal execution, before acquiring any audio,
    // screen, native VAD, or desktop resources. stdout contains only the graph.
    if (values.graph) {
      const graph = createGraph(pipeline);
      const output =
        values.graph === 'json' ? JSON.stringify(graph, null, 2) + '\n' : graphToMermaid(graph);
      process.stdout.write(output);
      return;
    }

    log(
      'registered',
      'SEND_TEXT_TO_APPLICATION (insert), ENTER_TEXT_TO_APPLICATION (enter), IGNORE, START_CODING_AGENT_SESSION (new session), QUICK_QUESTION (quick question), START_CLAUDE_CODE_SESSION (new claude session), START_PI_SESSION (new pi session), CONTINUE_OPEN_AGENT_CONVERSATION (continue session / visible conversation), CLOSE_AGENT_SESSION (close session), LABEL_PREVIOUS_CORRECT, LABEL_PREVIOUS_INCORRECT',
    );

    // Supplied text enters the same routing path but needs no audio resources.
    if (values.text !== undefined) {
      const transcript: Transcript = {
        id: 1,
        observedAt: Date.now(),
        utterance: values.text,
        input: 'typed',
        storage: activity.admitCapture?.(),
      };
      activity.processing?.(1);
      const interaction = activity.interactionContext?.();

      try {
        log('capture', 'Capturing active window', 1);
        const screenshot = await screen.capture(controller.signal, (application) => {
          transcript.application = application;
        });
        activity.transcribed?.(transcript);
        await activity.screenshotCaptured?.(1, screenshot);
        log('frame', 'Supplied utterance + screenshot', 1);
        await router.route({ ...transcript, screenshot, interaction }, controller.signal);
      } catch (error) {
        // Like audio input, supplied text is retained even if capture fails.
        activity.transcribed?.(transcript);
        activity.outcome?.(1, failureOutcome(error, controller.signal));
        throw error;
      } finally {
        activity.finished?.(1);
      }

      await agents.idle();
      return;
    }

    // Only audio mode owns a native ASR worker. Finish model loading before
    // capture starts; successful utterances then reuse this session's model.
    log('asr-start', 'Loading Parakeet transcription worker');
    await transcriber.start(controller.signal);

    // One screenshot checks that capture works before any audio is accepted. It
    // is neither routed nor stored. A login service may start before any window
    // is open, when this check would fail, so it can opt out explicitly; every
    // later utterance still captures and reports its own failures.
    if (values['no-startup-capture']) {
      log('capture', 'Startup screenshot check skipped; the first input captures the window');
    } else {
      await screen.capture(controller.signal);
    }

    // Load the native runtime only when audio processing actually needs it.
    // Help, graph export, and supplied-text mode need no ONNX installation.
    const { VoiceActivityDetector } = await import('./sensors/audio/vad.ts');
    vad = await VoiceActivityDetector.create(config.vadModel);

    // Manual recording into a conversation's text box needs the live
    // microphone and a desktop panel to hold the draft. It shares this VAD and
    // takes turns with ordinary listening for the microphone (loop below) and
    // with the sensor worker for the ASR worker (transcribeInTurn).
    if (desktop && !values.wav) {
      const sensorPipeline = pipeline;
      dictation = new DictationController(
        (samples, signal) => sensorPipeline.transcribeInTurn(samples, signal),
        pause,
        log,
        controller.signal,
      );
      desktop.connectDictation(dictation);
    }

    if (seconds !== undefined) {
      timer = setTimeout(stop, seconds * 1000);
    }

    log(
      'listening',
      values.wav ? `Audio file: ${values.wav}` : 'Desktop control ready · Ctrl+C to stop',
    );

    if (values.wav) {
      // A file is listened to once. It ends at EOF, and its failures are not
      // retried. Pausing cancels the replay, and nothing more is read from it.
      await pause.waitUntilResumed(controller.signal);
      const listeningSignal = AbortSignal.any([controller.signal, pause.signal]);

      try {
        await listen(vad, pipeline, log, listeningSignal, { file: values.wav }, activity);
      } catch (error) {
        if (!listeningSignal.aborted || controller.signal.aborted) {
          throw error;
        }

        // Pause killed the decoder and pending work. Wait for cancellation to settle.
        await pipeline.idle();
      }
    } else {
      // The live microphone: ordinary listening and manual recordings take
      // turns, and lost capture is recovered in this process. Ends only by
      // throwing, on shutdown or a failure that is not lost capture.
      const listeningVad = vad;
      const sensorPipeline = pipeline;

      // Several microphones (src/sensors/audio/README.md): the computer's,
      // behind its own switch, and with the desktop one per listening
      // browser. "Hearing speech" is on while any of them hears speech.
      const computer = new ComputerMicrophoneSwitch();
      const speech = new SpeechIndicator((speaking) => activity.speechChanged?.(speaking));
      const computerActivity = { ...activity, speechChanged: speech.reporter(computerMicrophone) };

      if (desktop) {
        const vadModel = config.vadModel;
        browsers = new BrowserMicrophones({
          pipeline,
          pause,
          signal: controller.signal,
          createVad: () => VoiceActivityDetector.create(vadModel),
          activity,
          speech,
          log,
        });
        desktop.connectMicrophones({ computer, browsers });
      }

      // The jobs admitted before each Pause are the ones the computer's loop
      // waits for after it (SensorPipeline.idleForComputer).
      const pauseStarted = () => {
        if (pause.paused) {
          sensorPipeline.pauseStarted();
        }
      };
      pause.on('change', pauseStarted);

      await listenToMicrophone({
        signal: controller.signal,
        pause,
        dictation,
        vad: listeningVad,
        device: values.device,
        listen: (listeningSignal, handoff) =>
          listenWhileSwitchedOn(computer, listeningSignal, handoff, (periodEnd) =>
            listen(
              listeningVad,
              sensorPipeline,
              log,
              listeningSignal,
              { device: values.device, handoff: periodEnd },
              computerActivity,
            ),
          ),
        // After a pause: wait for earlier work, not for a browser's new speech.
        idle: () => sensorPipeline.idleForComputer(),
        log,
      }).finally(() => {
        pause.off('change', pauseStarted);
      });
    }

    await pipeline.idle();
    await agents.idle();
  } catch (error) {
    // A requested stop is normal. Other failures reach the top-level error log.
    if (!controller.signal.aborted) {
      throw error;
    }
  } finally {
    // Stop producers and pending work before releasing VAD's native resources.
    controller.abort();
    clearTimeout(timer);

    // Phone access goes first, while the control socket still exists, so
    // phones are never left connected to a gateway without its listener.
    // Usually about a second. Bounded even when a start must be cancelled
    // (see desktop-hook.ts); a failure is logged and shutdown continues.
    await phone?.stop();

    // Shutdown abandons a recording; its last chunk settles promptly.
    await dictation?.idle();
    dictation?.close();
    // Every browser's period ends with shutdown; wait for their detectors.
    await browsers?.close();
    await pipeline?.idle();
    // No request runs any more: end the linked desktop's connection.
    await link?.close();
    await transcriber?.close();
    await external?.close();
    await agents.close();
    await vad?.close();
    await desktop?.close();

    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);

    if (pipeline?.failures) {
      process.exitCode = 1;
    }

    if (!values.graph) {
      log('stopped', 'Capture and processing stopped');
    }
  }
}

main().catch((error) => {
  log('error', error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
