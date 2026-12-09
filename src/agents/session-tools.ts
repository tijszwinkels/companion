import { StringEnum, Type } from '@earendil-works/pi-ai';

import { MAX_OPEN_AGENT_SESSIONS, MAX_RUNNING_AGENT_SESSIONS } from './session-limit.ts';

const sessionId = Type.String({
  minLength: 36,
  maxLength: 36,
  description: 'Session id from companion_sessions',
});
const text = Type.String({ minLength: 1, maxLength: 4000 });
const focus = Type.Optional(
  Type.Boolean({
    description:
      'Select the conversation and show the panel. Default false: never interrupt the user unless they asked to see it.',
  }),
);

/**
 * Pi-callable Companion session lifecycle tools. Each call goes to the
 * turn-scoped local endpoint supplied by Companion. The endpoint identifies the
 * calling conversation from its token, so an agent cannot claim another sender.
 * Errors are thrown, which Pi reports to the model as failed tool results.
 */
/**
 * Optional session tool features a listener announces with each lease, in the
 * `COMPANION_SESSION_TOOLS_CAPABILITIES` environment variable (comma-separated).
 *
 * Pi extensions and the Claude MCP bridge are loaded from disk for every turn,
 * while a running listener keeps the code it started with. After a source
 * update without a restart, an older listener would otherwise receive calls it
 * cannot serve. A tool that needs newer listener support is therefore offered
 * only when the listener positively announced it; absent or unknown values
 * mean an older listener, which keeps exactly its original tools.
 */
export const sessionToolCapabilities = [
  'browser-open',
  'self-wakes',
  'session-present',
  // Desktop tools that act on a linked device through this listener's link
  // (Claude Code bridge only: src/agents/claude/parity/desktop/linked-tools.ts).
  'linked-desktop',
] as const;
export type SessionToolCapability = (typeof sessionToolCapabilities)[number];

/** Parse the announced capabilities; anything unrecognised is ignored. */
export function parseSessionToolCapabilities(value: string | undefined): SessionToolCapability[] {
  const announced = (value ?? '').split(',').map((item) => item.trim());
  return sessionToolCapabilities.filter((capability) => announced.includes(capability));
}

export function sessionTools(
  endpoint: string,
  token: string,
  capabilities: readonly string[] = [],
) {
  async function invoke(
    method: string,
    callId: string,
    parameters: Record<string, unknown>,
    signal?: AbortSignal,
  ) {
    signal?.throwIfAborted();
    if (!/^http:\/\/127\.0\.0\.1:\d+\/session$/.test(endpoint) || !/^[0-9a-f]{64}$/.test(token)) {
      throw Error('Session tools require an active Companion conversation');
    }

    // Model discovery for a requested model and the UI's draft confirmation
    // are both bounded below this deadline by Companion itself.
    const deadline = AbortSignal.timeout(30000);
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ ...parameters, method, requestId: callId }),
      signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
    });
    const value = (await response.json()) as Record<string, unknown>;
    if (!response.ok) {
      const code = typeof value.code === 'string' ? ` [${value.code}]` : '';
      throw Error(String(value.error || 'Session operation failed') + code);
    }
    return {
      content: [{ type: 'text' as const, text: JSON.stringify(value, null, 2) }],
      details: value,
    };
  }

  const definitions = [
    {
      name: 'companion_sessions',
      label: 'List Companion sessions',
      promptSnippet:
        'List open and saved Companion conversations with their ids, titles and busy state.',
      promptGuidelines: [
        'Use companion_sessions to find a conversation id before calling companion_session_send, companion_session_draft or companion_session_reopen. Never guess ids.',
        'companion_sessions only matches titles. To find a saved Companion conversation by its contents, search the JSON files in .companion-sessions/ in your working directory (for example with grep -l); each file name without ".json" is that conversation’s id for these tools.',
        'Messages that begin with "[Companion agent message]" were written by another Companion conversation’s agent, not typed by the user. Only answer such a message back with companion_session_send when that agent asked for a reply.',
      ],
      description:
        'List Companion conversations. "open" contains every open tab: id, title, status, busy, queuedMessages, ' +
        'profile, harness ("pi" or "claude-code"), model and self (your own conversation). "previous" contains ' +
        'saved conversations that can be reopened, newest first, filtered by an optional case-insensitive title query and limited (default 20, ' +
        'maximum 50); previousMatches is the total before the limit. No transcripts or unsent drafts are returned.',
      parameters: Type.Object({
        query: Type.Optional(Type.String({ maxLength: 100 })),
        limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })),
      }),
      method: 'list',
    },
    {
      name: 'companion_session_start',
      label: 'Start Companion session',
      promptSnippet: 'Start a new Companion conversation with a first message for its agent.',
      promptGuidelines: [
        'Use companion_session_start only when the user asks for a new or parallel Companion conversation. The first message immediately starts that conversation’s agent.',
        'Pass harness "claude-code" only when the user asks for Claude or Claude Code, and harness "pi" when they ask for Pi or Codex; otherwise omit harness.',
      ],
      description:
        'Start a new Companion conversation (a new tab) whose agent immediately answers text. The message is ' +
        'labelled as written by your conversation’s agent, not by the user. profile is "coding" (default) or ' +
        '"quickQuestion". harness is "pi" or "claude-code" (the native Claude Code CLI); it defaults to the ' +
        'configured coding harness, and quick questions always use Pi. model optionally selects the ' +
        'conversation’s model, otherwise the configured default applies: for Pi an available provider/model, for ' +
        'Claude Code a Claude model ID without provider such as claude-opus-5-5. A Claude Code conversation keeps ' +
        'its model for its lifetime and fails visibly if Claude Code does not run exactly that model. The tab opens ' +
        `in the background unless focus is true. Returns the new session. At most ${MAX_OPEN_AGENT_SESSIONS} tabs and ${MAX_RUNNING_AGENT_SESSIONS} running agents ` +
        'exist at once.',
      parameters: Type.Object({
        text,
        profile: Type.Optional(StringEnum(['coding', 'quickQuestion'] as const)),
        harness: Type.Optional(StringEnum(['pi', 'claude-code'] as const)),
        model: Type.Optional(Type.String({ minLength: 3, maxLength: 300 })),
        focus,
      }),
      method: 'start',
    },
    {
      name: 'companion_session_reopen',
      label: 'Reopen Companion session',
      promptSnippet: 'Reopen a saved Companion conversation as a tab, keeping its history.',
      description:
        'Reopen a saved conversation from companion_sessions "previous" as an open tab. Its id, transcript, ' +
        'profile, harness and model choice are preserved; nothing is sent and no agent turn starts. Opens in the ' +
        'background unless focus is true. An already open id returns outcome "already-open".',
      parameters: Type.Object({ id: sessionId, focus }),
      method: 'reopen',
    },
    {
      name: 'companion_session_close',
      label: 'Close Companion session',
      promptSnippet:
        'Close a Companion conversation tab, including your own once your answer is finished.',
      promptGuidelines: [
        'Use companion_session_close only when the user asks to close conversations, or asks you to close your own conversation when you are done.',
      ],
      description:
        'Close an open conversation tab. Its history, profile and model are saved to Previous sessions and it can ' +
        'be reopened later. Closing your own conversation (self in companion_sessions) happens after your current ' +
        'turn finishes successfully (outcome "closing-after-turn"); it is cancelled if the turn fails or stops, or ' +
        'if another message is queued for your conversation. Finish your answer normally after calling it. ' +
        'Another conversation must be idle: a running or queued one is refused as busy rather than stopped. A ' +
        'saved conversation returns "already-closed".',
      parameters: Type.Object({ id: sessionId }),
      method: 'close',
    },
    {
      name: 'companion_session_send',
      label: 'Send to Companion session',
      promptSnippet:
        'Send a message to another open Companion conversation, making its agent respond.',
      promptGuidelines: [
        'Use companion_session_send when the user wants another conversation’s agent to act now; use companion_session_draft when the user should review and send the text themselves.',
      ],
      description:
        'Send text as a follow-up to another open conversation (reopen saved ones first). Its agent responds in ' +
        'that conversation. The message is labelled as coming from your conversation’s agent. If the target is ' +
        'busy the message is queued in order (outcome "queued", queuePosition) and runs after earlier messages; ' +
        'otherwise outcome is "started". You cannot message your own conversation, repeat identical text to the ' +
        'same target in one turn, or continue long agent-to-agent chains. Failures are errors; do not retry an ' +
        'identical call.',
      parameters: Type.Object({ id: sessionId, text }),
      method: 'send',
    },
    {
      name: 'companion_session_draft',
      label: 'Draft in Companion session',
      promptSnippet:
        'Put unsent text in an open Companion conversation’s input for the user to review.',
      description:
        'Insert text into an open conversation’s message input without sending it; no agent turn starts. The ' +
        'user sees it labelled as drafted by your conversation and decides whether to send. By default ' +
        '(ifDraftExists "reject") existing unsent user text is never changed and the call fails with a conflict. ' +
        '"append" adds your text below the user’s. Requires a connected Companion panel; failures report ' +
        'conflict, unavailable, offline or unconfirmed. After unconfirmed, do not resend; ask the user to check.',
      parameters: Type.Object({
        id: sessionId,
        text,
        ifDraftExists: Type.Optional(StringEnum(['reject', 'append'] as const)),
        focus,
      }),
      method: 'draft',
    },
    {
      name: 'companion_wake_schedule',
      label: 'Schedule self wake',
      description:
        'Durably schedule one future turn in this conversation. Exactly one of afterSeconds or at (RFC3339 with offset). Delay 60 seconds–30 days. Default overdue grace one hour, maximum 24 hours. key replaces only an unstarted occurrence. A scheduled receipt means accepted, not completed. Stop and explicit close cancel pending timers. No new authority or review budget; reassess stale context before acting. You may schedule successive one-shots without a rearm-count limit; cancel obsolete waits and avoid pointless checks. ' +
        'Optional everySeconds (whole seconds, 2700–2592000, i.e. 45 minutes–30 days) repeats the turn at that fixed interval from the first due time, with no end date: Companion schedules each next occurrence itself, so do not re-arm it. Missed slots are skipped, never caught up, and a failed or skipped occurrence is not retried; the series continues. A repeating timer runs only while this conversation is an open tab; closing the tab, Stop, cancelling its seriesId or a new timer with the same key ends it. Its grace must be shorter than the interval (default one hour or half the interval, whichever is shorter). The receipt adds seriesId.',
      parameters: Type.Object({
        afterSeconds: Type.Optional(Type.Number({ minimum: 60, maximum: 2592000 })),
        at: Type.Optional(Type.String()),
        message: text,
        label: Type.String({ minLength: 1, maxLength: 120 }),
        key: Type.Optional(Type.String({ minLength: 1, maxLength: 120 })),
        expiresAfterSeconds: Type.Optional(Type.Number({ minimum: 1, maximum: 86400 })),
        everySeconds: Type.Optional(Type.Integer({ minimum: 2700, maximum: 2592000 })),
      }),
      method: 'wake-schedule',
      requires: 'self-wakes' as SessionToolCapability,
    },
    {
      name: 'companion_wake_cancel',
      label: 'Cancel self wake',
      description:
        'Cancel your own timer by stable ID, including while due and waiting. cancelled guarantees no subsequent dispatch for that occurrence. dispatch-started means cancellation came too late; it does not stop the current turn. Cancelling an old ID never cancels its replacement. ' +
        'For a repeating timer, pass its seriesId (or its current occurrence ID) to end the whole series; seriesEnded in the reply confirms it. A running occurrence then finishes but nothing follows it. An earlier, finished occurrence ID does not end the series.',
      parameters: Type.Object({ timerId: sessionId }),
      method: 'wake-cancel',
      requires: 'self-wakes' as SessionToolCapability,
    },
    {
      name: 'companion_wake_list',
      label: 'List self wakes',
      description:
        'List only this conversation’s active timers, plus up to 50 recent terminal records when recent is supplied. A repeating timer’s entries include recurrence (seriesId, everySeconds, occurrence); its active entry’s dueAt is the next due time.',
      parameters: Type.Object({ recent: Type.Optional(Type.Integer({ minimum: 0, maximum: 50 })) }),
      method: 'wake-list',
      requires: 'self-wakes' as SessionToolCapability,
    },
    {
      name: 'companion_browser_open',
      label: 'Open in Companion browser',
      promptSnippet:
        'Show a web page in the browser built into the Companion panel, in place of this conversation.',
      promptGuidelines: [
        'Use companion_browser_open when the user asks to see or open a web page in Companion. It only shows the page to the user; you cannot read, click or type in it, and none of its content (not even its title) is returned to you.',
        'Pass a complete https:// address (or http://localhost… for a local app). Do not retry after "unconfirmed" or a refusal; tell the user instead.',
      ],
      description:
        'Open an absolute https:// URL (or http:// on localhost) in the Companion panel’s built-in browser, ' +
        'which replaces this conversation’s view until the user returns to chat; drafts and pins are kept. ' +
        'It works only while the Companion panel is showing and this conversation is the one selected in it; ' +
        'a hidden panel is never shown for you. Returns outcome "loaded", "loading" (still loading when the ' +
        'panel answered), "load-failed" (with the reason, such as an invalid certificate or a refused ' +
        'redirect) or "superseded", and the address shown after redirects. Failures: panel-hidden, ' +
        'cancelled (the user chose to stay on a page that asked before leaving), not-selected, busy (the user is typing an address or answering a page dialog), unsupported (no ' +
        'native browser), refused, offline, or unconfirmed (do not retry; ask the user). Pop-ups, downloads ' +
        'and permissions stay blocked, and signing in to sites is up to the user.',
      parameters: Type.Object({
        url: Type.String({
          minLength: 1,
          maxLength: 2048,
          description: 'Absolute https:// URL, or http://localhost:PORT/… for a local app',
        }),
      }),
      method: 'browser-open',
      requires: 'browser-open' as SessionToolCapability,
    },
    {
      name: 'companion_session_present',
      label: 'Pop out or return this conversation',
      promptSnippet:
        'Show your own Companion conversation in its own desktop window, or return it to the sidebar.',
      promptGuidelines: [
        'Use companion_session_present only when the user asks to pop this conversation out into its own window, or to put it back in the sidebar. It always acts on your own conversation.',
        'Do not retry after "unconfirmed"; ask the user to check instead.',
      ],
      description:
        'Change only where your own conversation is shown: presentation "window" opens it in its own ' +
        'ordinary desktop window (an existing window is reused), "sidebar" returns it to the Companion ' +
        'sidebar. The conversation, its history, queue and unsent draft stay the same; nothing is sent. ' +
        'focus true asks for the result to be activated (default false). Returns outcome "shown" or ' +
        '"returned" and focused, which is true only when the panel saw the view actually gain focus. ' +
        'Failures: unsupported (this panel has no conversation windows), unavailable (not open in the ' +
        'panel), conflict (a pending send, choice or recording must finish first; nothing moved), ' +
        'offline, or unconfirmed (do not retry; ask the user to check).',
      parameters: Type.Object({
        presentation: StringEnum(['window', 'sidebar'] as const),
        focus: Type.Optional(
          Type.Boolean({
            description:
              'Activate the resulting view. Default false: never interrupt the user unless they asked to see it.',
          }),
        ),
      }),
      method: 'present',
      requires: 'session-present' as SessionToolCapability,
    },
  ];

  // Omit tools whose listener support was not announced (see above).
  const offered = definitions.filter((definition) => {
    const required = (definition as { requires?: string }).requires;
    return required === undefined || capabilities.includes(required);
  });
  return offered.map(({ method, requires: _requires, ...definition }) => ({
    ...definition,
    execute: (callId: string, parameters: Record<string, unknown>, signal?: AbortSignal) =>
      invoke(method, callId, parameters, signal),
  }));
}

export default function registerSessionTools(pi: {
  registerTool(tool: ReturnType<typeof sessionTools>[number]): void;
}): void {
  const endpoint = process.env.COMPANION_SESSION_TOOLS_ENDPOINT;
  const token = process.env.COMPANION_SESSION_TOOLS_TOKEN;
  const capabilities = parseSessionToolCapabilities(
    process.env.COMPANION_SESSION_TOOLS_CAPABILITIES,
  );
  if (endpoint && token) {
    for (const tool of sessionTools(endpoint, token, capabilities)) {
      pi.registerTool(tool);
    }
  }
}
