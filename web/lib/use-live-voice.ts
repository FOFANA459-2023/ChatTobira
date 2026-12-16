"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { conversationLanguage, type ConversationLanguage } from "./conversation";
import { isWrittenInJapanese } from "./language";
import {
  base64ToBytes,
  bytesToBase64,
  bytesToPcm16,
  downsample,
  floatToPcm16,
  freshDownsample,
  INPUT_RATE,
  LIVE_SILENCE_MS,
  LIVE_SOCKET_URL,
  LOOKUP_TOOL,
  OPENING_CUE,
  OUTPUT_RATE,
  pcm16ToFloat,
  type DownsampleState,
  type LiveTurn,
} from "./live-voice";
import { isPermanentRefusal } from "./provider-refusal";
import { VOICE_HANDOVER_MS } from "./allowance";
import type { SpeakingMode } from "./speech";
import type { VoiceError, VoicePhase } from "./use-voice";

/* ------------------------------------------------------------------------ */
/* Microphone capture                                                        */
/* ------------------------------------------------------------------------ */

/** The capture worklet, as source, because a worklet module has to be a URL
 * and this one is small enough that a separate file would be the harder
 * thing to ship. It does nothing but batch the microphone into ~40ms pieces
 * and hand them to the page; resampling and encoding happen there, in code
 * that has tests. */
const CAPTURE_WORKLET = `
class TobiraCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.size = Math.round(sampleRate * 0.04);
    this.buffer = new Float32Array(this.size);
    this.filled = 0;
  }
  process(inputs) {
    const channel = inputs[0] && inputs[0][0];
    if (channel) {
      for (let i = 0; i < channel.length; i++) {
        this.buffer[this.filled++] = channel[i];
        if (this.filled === this.size) {
          this.port.postMessage(this.buffer.slice(0));
          this.filled = 0;
        }
      }
    }
    return true;
  }
}
registerProcessor("tobira-capture", TobiraCapture);
`;

/** Loudness thresholds, on the same 0–1 scale as the classic endpointer so
 * the orb behaves identically. These only drive what the SCREEN says; when a
 * turn ends is decided by the model's own voice activity detection. */
const SPEECH_LEVEL = 0.12;
/** Quiet for this long after speech, the screen says "thinking". Matched to
 * the model's own end-of-speech window (LIVE_SILENCE_MS): any shorter and a
 * pause after 「すみません、」 flickers the screen to "thinking" mid-sentence. */
const HEARING_HOLD_MS = LIVE_SILENCE_MS;
/** At most this much speech is held while connecting: 15s of 40ms pieces. */
const MAX_QUEUED = 375;

/* ------------------------------------------------------------------------ */
/* Playback                                                                   */
/* ------------------------------------------------------------------------ */

/** Plays the reply as it arrives, gaplessly.
 *
 * Every chunk the model sends is scheduled to start exactly where the last
 * one ends, on the audio clock rather than a timer, so there are no seams
 * between chunks however they arrive. The first chunk of a reply is given a
 * few tens of milliseconds of lead so that normal network jitter never
 * starves it. */
class PcmPlayer {
  private next = 0;
  private sources = new Set<AudioBufferSourceNode>();
  constructor(
    private context: AudioContext,
    private onIdle: () => void,
  ) {}

  get playing(): boolean {
    return this.sources.size > 0;
  }

  play(pcm: Int16Array): void {
    if (pcm.length === 0) return;
    const samples = pcm16ToFloat(pcm);
    const buffer = this.context.createBuffer(1, samples.length, OUTPUT_RATE);
    buffer.getChannelData(0).set(samples);
    const source = this.context.createBufferSource();
    source.buffer = buffer;
    source.connect(this.context.destination);
    const at = Math.max(this.context.currentTime + 0.04, this.next);
    source.start(at);
    this.next = at + buffer.duration;
    this.sources.add(source);
    source.onended = () => {
      this.sources.delete(source);
      if (this.sources.size === 0) this.onIdle();
    };
  }

  /** Stop at once — the student started talking over it. */
  flush(): void {
    for (const source of this.sources) {
      source.onended = null;
      try {
        source.stop();
      } catch {
        /* already stopped */
      }
    }
    this.sources.clear();
    this.next = 0;
  }
}

/* ------------------------------------------------------------------------ */
/* The conversation                                                           */
/* ------------------------------------------------------------------------ */

/** What starting a live conversation came to. `fallback` means the live
 * service could not be reached and the classic voice loop should take over;
 * the others are final. */
export type LiveStart = "live" | "fallback" | "failed";

export interface LiveConversation {
  active: boolean;
  phase: VoicePhase;
  level: number;
  /** What the student is saying, or last said, as the model heard it. */
  heard: string | null;
  error: VoiceError | null;
  /** The server's own words for an error, when it has some — for "quota",
   * the time more conversation becomes available. */
  notice: string | null;
  /** Conversation time left in this five-hour window, in seconds; null when
   * the account is unmetered or no call is running. */
  secondsLeft: number | null;
  start: (options: {
    language: ConversationLanguage;
    history: LiveTurn[];
    /** What kind of practice this is. Omitted by the chat's microphone,
     * which always opens a free conversation. */
    mode?: SpeakingMode;
    /** The topic, grammar point or scene the student chose. */
    subject?: string;
    /** Have the tutor take the first turn and greet the student. */
    opening?: boolean;
  }) => Promise<LiveStart>;
  stop: () => void;
  /** Stop the current reply without ending the conversation. */
  interrupt: () => void;
}

interface ServerMessage {
  setupComplete?: unknown;
  serverContent?: {
    modelTurn?: { parts?: { inlineData?: { data?: string; mimeType?: string } }[] };
    inputTranscription?: { text?: string };
    outputTranscription?: { text?: string };
    interrupted?: boolean;
    turnComplete?: boolean;
  };
  toolCall?: { functionCalls?: { id: string; name: string; args?: { query?: string } }[] };
  toolCallCancellation?: { ids?: string[] };
  sessionResumptionUpdate?: { newHandle?: string; resumable?: boolean };
  goAway?: { timeLeft?: string };
}

function decode(data: unknown): ServerMessage | null {
  try {
    const text = typeof data === "string" ? data : new TextDecoder().decode(data as ArrayBuffer);
    return JSON.parse(text) as ServerMessage;
  } catch {
    return null;
  }
}

type Minted =
  | {
      ok: true;
      token: string;
      model: string;
      /** When this token's call ends (epoch ms). */
      expiresAt: number;
      /** Seconds of conversation left after this minute. */
      remainingSeconds: number;
    }
  | { ok: false; status: number; message?: string };

/** Ask the server for a token — one charged minute of conversation. The
 * status decides what the caller does next. */
async function requestToken(body: object): Promise<Minted> {
  try {
    const response = await fetch("/api/voice/session", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!response.ok) {
      const detail = (await response.json().catch(() => ({}))) as { message?: string };
      return { ok: false, status: response.status, message: detail.message };
    }
    const minted = (await response.json()) as {
      token: string;
      model: string;
      expiresAt?: number;
      remainingSeconds?: number;
    };
    return {
      ok: true,
      token: minted.token,
      model: minted.model,
      expiresAt: minted.expiresAt ?? Date.now() + 30 * 60_000,
      remainingSeconds: minted.remainingSeconds ?? Number.MAX_SAFE_INTEGER,
    };
  } catch {
    return { ok: false, status: 0 };
  }
}

/** The language one spoken turn was in. Shorter than a written question has to
 * be: 「はい」 is a whole turn in Japanese, and has no Latin letters to weigh. */
function spokenIn(text: string): ConversationLanguage {
  return isWrittenInJapanese(text) || !/[A-Za-z]/.test(text) ? "ja" : "en";
}

/** Above this many seconds left, the account is unmetered (the admin's) and
 * no countdown is shown. */
const UNMETERED_SECONDS = 24 * 60 * 60;
/** Hard stop for the handover: move to the next token by now even if the
 * student is mid-sentence, rather than let this one expire under them. */
const HANDOVER_DEADLINE_MS = 700;
/** How many times moving the call onto a new connection is tried before it
 * gives up, and the first pause between tries (doubling after each): 0.5s,
 * 1s, 2s, 4s — about eight seconds in all, the length of the overlap a
 * minute's token already allows for its handover. */
const RENEW_ATTEMPTS = 5;
const RENEW_BACKOFF_MS = 500;
/** Turns of conversation a new session is seeded with; the session route
 * accepts at most this many. */
const MAX_HISTORY = 40;

/** Open a socket with a token and wait for the model to say it is ready. */
function openSocket(
  token: string,
  model: string,
  onMessage: (socket: WebSocket, message: ServerMessage) => void,
  onClose: (socket: WebSocket, event: CloseEvent) => void,
): Promise<WebSocket | null> {
  return new Promise((resolve) => {
    let settled = false;
    const socket = new WebSocket(`${LIVE_SOCKET_URL}?access_token=${encodeURIComponent(token)}`);
    socket.binaryType = "arraybuffer";
    const give = (value: WebSocket | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => {
      socket.close();
      give(null);
    }, 8000);
    // The token already fixes everything; the setup message only has to name
    // the model it was minted for.
    socket.onopen = () => socket.send(JSON.stringify({ setup: { model: `models/${model}` } }));
    socket.onmessage = (event) => {
      const message = decode(event.data);
      if (!message) return;
      if (message.setupComplete) give(socket);
      onMessage(socket, message);
    };
    socket.onerror = () => give(null);
    socket.onclose = (event) => {
      // Closed before it was ever ready: the provider turned the session
      // down, and this is the only place its reason is ever seen. It went
      // unlogged, which is how a setting the model had stopped accepting
      // looked like nothing more than "the live service is unavailable".
      if (!settled) console.warn(`live voice refused: ${event.code} ${event.reason}`);
      give(null);
      onClose(socket, event);
    };
  });
}

/** One spoken conversation over a live connection.
 *
 * `onTurn` receives each finished exchange — what the student said and what
 * the tutor said back, as the model transcribed both — so the caller can put
 * it in the transcript and save it.
 */
export function useLiveConversation(options: {
  onTurn: (turn: { user: string; assistant: string }) => void;
}): LiveConversation {
  const [active, setActive] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [speaking, setSpeaking] = useState(false);
  const [hearing, setHearing] = useState(false);
  const [awaiting, setAwaiting] = useState(false);
  const [lookingUp, setLookingUp] = useState(false);
  const [level, setLevel] = useState(0);
  const [heard, setHeard] = useState<string | null>(null);
  const [error, setError] = useState<VoiceError | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [secondsLeft, setSecondsLeft] = useState<number | null>(null);

  const onTurnRef = useRef(options.onTurn);
  onTurnRef.current = options.onTurn;

  const socketRef = useRef<WebSocket | null>(null);
  const contextRef = useRef<AudioContext | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const playerRef = useRef<PcmPlayer | null>(null);
  const downsampleRef = useRef<DownsampleState>(freshDownsample());
  const activeRef = useRef(false);
  const handleRef = useRef<string | null>(null);
  const reconnectingRef = useRef(false);
  const languageRef = useRef<ConversationLanguage>("ja");
  /** The exchange in progress: what the student has said and what the tutor
   * has said back, as the transcriptions arrive. */
  const pendingRef = useRef({ user: "", assistant: "" });
  /** Audio of the current reply is being dropped: the student pressed Skip. */
  const mutedRef = useRef(false);
  const cancelledCallsRef = useRef(new Set<string>());
  /** The model's current turn is a tool call. It completes like any other
   * turn, but with nothing said — the answer is a turn of its own after the
   * tool result goes back — so its completion must not end "thinking". It can
   * arrive before or after the tool result, depending on how fast the lookup
   * was. */
  const callTurnRef = useRef(false);
  /** Reached through a ref because the socket handlers are created before it
   * and must call the current one. */
  const reconnectRef = useRef<() => Promise<void>>(async () => {});
  // Voice activity on the page side, for the screen and for the latency log.
  const loudAtRef = useRef(0);
  const speechStartRef = useRef<number | null>(null);
  const speechEndRef = useRef<number | null>(null);
  /** Microphone audio captured before the connection is up, sent the moment
   * it is. Connecting takes a second or more — a token from our server, then
   * the model's own setup — and a student who starts talking as soon as they
   * press the button must not lose their first sentence to it. */
  const queuedRef = useRef<string[]>([]);
  /** The conversation is metered a minute at a time. When the current
   * minute's token ends, how many seconds are left after it, and the timer
   * that moves the call onto the next token before this one runs out. */
  const expiresAtRef = useRef(0);
  const remainingRef = useRef(0);
  const rotateTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** No minutes left: this is the last one, and the call ends with it. */
  const outOfTimeRef = useRef(false);
  const historyRef = useRef<LiveTurn[]>([]);
  /** What the student chose to practise, held for every minute of the call. */
  const modeRef = useRef<SpeakingMode | undefined>(undefined);
  const subjectRef = useRef<string | undefined>(undefined);
  const openingRef = useRef(false);
  /** This call follows the student's language instead of holding one. */
  const followRef = useRef(false);
  const awaitingRef = useRef(false);
  awaitingRef.current = awaiting;

  /** Hand the finished exchange to the transcript — and to the history the
   * next minute's session is seeded with. */
  const flushExchange = useCallback(() => {
    const { user, assistant } = pendingRef.current;
    if (user.trim() || assistant.trim()) {
      onTurnRef.current({ user: user.trim(), assistant: assistant.trim() });
      const turns: LiveTurn[] = [];
      if (user.trim()) turns.push({ role: "user", text: user.trim() });
      if (assistant.trim()) turns.push({ role: "assistant", text: assistant.trim() });
      historyRef.current = [...historyRef.current, ...turns].slice(-MAX_HISTORY);
    }
    pendingRef.current = { user: "", assistant: "" };
  }, []);

  const teardown = useCallback(() => {
    activeRef.current = false;
    reconnectingRef.current = false;
    outOfTimeRef.current = false;
    if (rotateTimerRef.current) clearTimeout(rotateTimerRef.current);
    rotateTimerRef.current = null;
    const socket = socketRef.current;
    socketRef.current = null;
    if (socket && socket.readyState <= WebSocket.OPEN) socket.close(1000);
    playerRef.current?.flush();
    playerRef.current = null;
    for (const track of streamRef.current?.getTracks() ?? []) track.stop();
    streamRef.current = null;
    void contextRef.current?.close().catch(() => {});
    contextRef.current = null;
    downsampleRef.current = freshDownsample();
    queuedRef.current = [];
    setActive(false);
    setConnecting(false);
    setSpeaking(false);
    setHearing(false);
    setAwaiting(false);
    setLookingUp(false);
    setLevel(0);
    setSecondsLeft(null);
  }, []);

  useEffect(() => teardown, [teardown]);

  /** Run the tutor's tool call: the same retrieval the typed chat uses. */
  const answerToolCall = useCallback(
    async (socket: WebSocket, calls: NonNullable<ServerMessage["toolCall"]>["functionCalls"]) => {
      setLookingUp(true);
      const responses = await Promise.all(
        (calls ?? []).map(async (call) => {
          if (call.name !== LOOKUP_TOOL) {
            return { id: call.id, name: call.name, response: { error: "unknown tool" } };
          }
          try {
            const response = await fetch("/api/voice/lookup", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ query: call.args?.query ?? "" }),
            });
            const body = (await response.json()) as object;
            return { id: call.id, name: call.name, response: body };
          } catch {
            return { id: call.id, name: call.name, response: { passages: [] } };
          }
        }),
      );
      setLookingUp(false);
      const live = responses.filter((r) => !cancelledCallsRef.current.has(r.id));
      if (live.length > 0 && socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify({ toolResponse: { functionResponses: live } }));
        // The tutor is composing its answer now. The turn that carried the
        // call has already completed, so without this the screen would show
        // "listening" for the half second before the answer's audio arrives.
        setAwaiting(true);
      }
    },
    [],
  );

  const handleMessage = useCallback(
    (socket: WebSocket, message: ServerMessage) => {
      // A message from a socket that has been replaced is ignored, except the
      // one that tells us a replacement is needed.
      if (socket !== socketRef.current && !message.setupComplete) return;

      if (message.sessionResumptionUpdate?.newHandle && message.sessionResumptionUpdate.resumable !== false) {
        handleRef.current = message.sessionResumptionUpdate.newHandle;
      }

      const content = message.serverContent;
      if (content) {
        if (content.inputTranscription?.text) {
          // The student is talking again while the last reply is still in
          // hand: that reply is finished, whatever else happens.
          if (pendingRef.current.assistant.trim()) flushExchange();
          pendingRef.current.user += content.inputTranscription.text;
          setHeard(pendingRef.current.user.trim());
        }
        if (content.outputTranscription?.text) {
          pendingRef.current.assistant += content.outputTranscription.text;
        }
        for (const part of content.modelTurn?.parts ?? []) {
          const data = part.inlineData?.data;
          if (!data || mutedRef.current) continue;
          if (speechEndRef.current !== null) {
            console.info(
              `live turn: ${Math.round(performance.now() - speechEndRef.current)}ms from end of speech to first audio`,
            );
            speechEndRef.current = null;
          }
          setAwaiting(false);
          callTurnRef.current = false;
          setSpeaking(true);
          playerRef.current?.play(bytesToPcm16(base64ToBytes(data)));
        }
        if (content.interrupted) {
          // The model heard the student start talking. Stop now, not at the
          // end of the audio already queued.
          playerRef.current?.flush();
          setSpeaking(false);
          mutedRef.current = false;
          if (pendingRef.current.assistant.trim()) flushExchange();
        }
        if (content.turnComplete) {
          mutedRef.current = false;
          if (callTurnRef.current) callTurnRef.current = false;
          else setAwaiting(false);
          // Only a turn with a reply ends the exchange. The turn that carries
          // a tool call completes too, with nothing said yet.
          if (pendingRef.current.assistant.trim()) flushExchange();
        }
      }

      if (message.toolCall?.functionCalls?.length) {
        callTurnRef.current = true;
        setAwaiting(true);
        void answerToolCall(socket, message.toolCall.functionCalls);
      }
      for (const id of message.toolCallCancellation?.ids ?? []) cancelledCallsRef.current.add(id);

      if (message.goAway) void reconnectRef.current();
    },
    [answerToolCall, flushExchange],
  );

  const handleClose = useCallback((socket: WebSocket, event: CloseEvent) => {
    if (socket !== socketRef.current || !activeRef.current) return;
    // The last minute has run out: the call ends here, as the student was
    // told it would.
    if (outOfTimeRef.current) {
      flushExchange();
      setError("quota");
      teardown();
      return;
    }
    // A replacement is already being opened; it takes over when it is up,
    // and what the student says meanwhile is queued for it.
    if (reconnectingRef.current) return;
    // The provider will refuse the replacement too, and asking for one is
    // what spends the next minute. Five renewals against an account with no
    // credit cost the student five minutes and told them their network had
    // dropped; this ends the call and names the real cause instead.
    if (isPermanentRefusal(event.reason)) {
      flushExchange();
      setError("provider");
      teardown();
      return;
    }
    // The server ended the connection underneath a live conversation. Carry
    // it on — a minute's token ending before the handover ran (a throttled
    // tab, a slow network) is the common case.
    if (remainingRef.current > 0 || handleRef.current) {
      void reconnectRef.current();
      return;
    }
    console.warn(`live voice closed: ${event.code} ${event.reason}`);
    setError("network");
    teardown();
  }, [flushExchange, teardown]);

  /** Conversation time left: the minutes not yet started, plus what is left
   * of this one before the handover. Nothing until a minute is known — the
   * microphone opens before the first token arrives, and "0:00 left" in amber
   * while it connects would read as having no time at all. */
  const refreshLeft = useCallback(() => {
    if (expiresAtRef.current === 0 || remainingRef.current >= UNMETERED_SECONDS) {
      setSecondsLeft(null);
      return;
    }
    const thisMinute = Math.max(0, expiresAtRef.current - VOICE_HANDOVER_MS - Date.now()) / 1000;
    setSecondsLeft(Math.max(0, Math.round(remainingRef.current + thisMinute)));
  }, []);

  /** Arrange to move onto the next minute's token shortly before this one
   * ends — or, with no minutes left, to let this one be the last. */
  const scheduleHandover = useCallback(() => {
    refreshLeft();
    if (rotateTimerRef.current) clearTimeout(rotateTimerRef.current);
    rotateTimerRef.current = null;
    if (remainingRef.current <= 0) {
      outOfTimeRef.current = true;
      return;
    }
    const wait = Math.max(0, expiresAtRef.current - VOICE_HANDOVER_MS - Date.now());
    rotateTimerRef.current = setTimeout(() => void reconnectRef.current(), wait);
  }, [refreshLeft]);

  /** Move the conversation onto a fresh connection — the next minute's
   * token, or a replacement for one the server closed — keeping its context.
   *
   * The new connection is opened while the old one is still carrying the
   * conversation, and the switch waits for a quiet moment: not while the
   * tutor is talking, not while the student is, not while a reply is being
   * composed. A switch mid-sentence would cut the tutor off or split what the
   * student said between two sessions. The old token's expiry is the one
   * deadline that overrides the wait. */
  const reconnect = useCallback(async () => {
    if (reconnectingRef.current || !activeRef.current) return;
    reconnectingRef.current = true;
    // Two ways to carry the conversation over, and which one depends on
    // whether the old connection is still up.
    //
    // Resuming by handle keeps the session's own memory, but Google refuses
    // to resume a session whose connection is still open (measured: "1011
    // Internal error encountered"), and once it is closed a resumed session
    // took 3.4s to set up — dead air in the middle of a conversation, every
    // minute. So a planned handover does not resume: it opens a FRESH session
    // alongside the old one, seeded with the transcript so far, and switches
    // with no gap at all.
    //
    // Resume is kept for when the connection is already gone — the server
    // dropped it, or the tab was asleep past the handover — where there is
    // no old session left to overlap with, and memory is worth the wait.
    const stillUp = socketRef.current?.readyState === WebSocket.OPEN;
    const pending: LiveTurn[] = [];
    if (pendingRef.current.user.trim()) pending.push({ role: "user", text: pendingRef.current.user.trim() });
    if (pendingRef.current.assistant.trim()) {
      pending.push({ role: "assistant", text: pendingRef.current.assistant.trim() });
    }
    const soFar = [...historyRef.current, ...pending];
    const history = soFar.slice(-MAX_HISTORY);
    // What language the next minute starts in is read off the conversation,
    // not remembered from the first minute: a call that opened in English and
    // moved into Japanese must not be handed back to English sixty seconds
    // later.
    const lastSaid = soFar.filter((turn) => turn.role === "user").at(-1)?.text;
    if (followRef.current) {
      if (lastSaid) languageRef.current = spokenIn(lastSaid);
    } else {
      const held = conversationLanguage(soFar);
      if (held.source !== "default") languageRef.current = held.language;
    }
    const practice = {
      language: languageRef.current,
      follow: followRef.current || undefined,
      mode: modeRef.current,
      subject: subjectRef.current,
    };

    // One failed attempt used to end the call. A token request that timed
    // out, a 502 from Google, a socket that did not finish its setup — each
    // hung up on the student mid-conversation, once a minute gave it ten
    // chances in a ten-minute call, and the minute they had already paid for
    // was usually still running on the old connection. So a renewal is tried
    // several times over, with a growing pause between, and the call only
    // ends if every attempt fails. The old connection carries on meanwhile;
    // once it is gone, what the student says is queued for the new one.
    let useResume = !stillUp && Boolean(handleRef.current);
    let minted: Extract<Minted, { ok: true }> | null = null;
    let next: WebSocket | null = null;
    for (let attempt = 0; attempt < RENEW_ATTEMPTS && !next; attempt += 1) {
      if (attempt > 0) {
        await new Promise((resolve) => setTimeout(resolve, RENEW_BACKOFF_MS * 2 ** (attempt - 1)));
      }
      if (!activeRef.current) {
        reconnectingRef.current = false;
        return;
      }
      const result = await requestToken(
        useResume && handleRef.current
          ? { resume: handleRef.current, ...practice }
          : { history, ...practice },
      );
      if (!activeRef.current) {
        reconnectingRef.current = false;
        return;
      }
      if (!result.ok) {
        if (result.status === 429) {
          // Out of minutes. The minute in progress is paid for and carries
          // on; the call ends when it does.
          reconnectingRef.current = false;
          outOfTimeRef.current = true;
          setNotice(result.message ?? null);
          if (socketRef.current?.readyState !== WebSocket.OPEN) {
            flushExchange();
            setError("quota");
            teardown();
          }
          return;
        }
        // Signed out mid-call: no retry can fix that.
        if (result.status === 401) break;
        console.warn(`live voice renewal ${attempt + 1}/${RENEW_ATTEMPTS}: token ${result.status}`);
        continue;
      }
      minted = result;
      next = await openSocket(result.token, result.model, handleMessage, handleClose);
      if (!activeRef.current) {
        reconnectingRef.current = false;
        next?.close(1000);
        return;
      }
      if (!next) {
        console.warn(`live voice renewal ${attempt + 1}/${RENEW_ATTEMPTS}: socket did not open`);
        // A resumed session that will not set up is not worth a second try:
        // start fresh from the transcript instead.
        useResume = false;
      }
    }
    if (!next || !minted) {
      reconnectingRef.current = false;
      // Whatever the old connection still carries is kept on screen.
      flushExchange();
      setError("network");
      teardown();
      return;
    }

    const deadline = expiresAtRef.current - HANDOVER_DEADLINE_MS;
    const quiet = () =>
      !playerRef.current?.playing && speechStartRef.current === null && !awaitingRef.current;
    while (
      activeRef.current &&
      socketRef.current?.readyState === WebSocket.OPEN &&
      !quiet() &&
      Date.now() < deadline
    ) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    reconnectingRef.current = false;
    if (!activeRef.current) {
      next.close(1000);
      return;
    }
    // The new connection dropped while it waited for a quiet moment. Its
    // close was ignored — it was not the live one yet — so switching to it now
    // would leave the call silent. Renew again instead.
    if (next.readyState !== WebSocket.OPEN) {
      void reconnectRef.current();
      return;
    }

    const previous = socketRef.current;
    socketRef.current = next;
    previous?.close(1000);
    // Anything said while neither connection was open, in order.
    for (const message of queuedRef.current) next.send(message);
    queuedRef.current = [];
    expiresAtRef.current = minted.expiresAt;
    remainingRef.current = minted.remainingSeconds;
    scheduleHandover();
  }, [flushExchange, handleClose, handleMessage, scheduleHandover, teardown]);
  reconnectRef.current = reconnect;

  // A noise the model decided was not speech gets no reply at all, and the
  // screen must not sit on "thinking" forever waiting for one.
  useEffect(() => {
    if (!awaiting) return;
    const timer = setTimeout(() => setAwaiting(false), 6000);
    return () => clearTimeout(timer);
  }, [awaiting]);

  // The countdown on the voice screen ticks once a second while a call runs.
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(refreshLeft, 1000);
    return () => clearInterval(timer);
  }, [active, refreshLeft]);

  /** One batch of microphone audio: meter it, resample it, send it. */
  const onCapture = useCallback((samples: Float32Array) => {
    const context = contextRef.current;
    if (!context) return;

    let peak = 0;
    for (let i = 0; i < samples.length; i++) peak = Math.max(peak, Math.abs(samples[i]));
    const loudness = Math.min(1, peak * 2);
    setLevel(loudness);

    const now = performance.now();
    const player = playerRef.current;
    // The tutor's own voice can reach the microphone; while it is talking,
    // the screen trusts the model's barge-in signal instead of the meter.
    if (!player?.playing) {
      if (loudness > SPEECH_LEVEL) {
        loudAtRef.current = now;
        speechStartRef.current ??= now;
        setHearing(true);
      } else if (speechStartRef.current !== null && now - loudAtRef.current > HEARING_HOLD_MS) {
        setHearing(false);
        setAwaiting(true);
        speechEndRef.current = loudAtRef.current;
        speechStartRef.current = null;
      }
    }

    const { samples: resampled, state } = downsample(
      samples,
      context.sampleRate,
      INPUT_RATE,
      downsampleRef.current,
    );
    downsampleRef.current = state;
    if (resampled.length === 0) return;
    const pcm = floatToPcm16(resampled);
    const message = JSON.stringify({
      realtimeInput: {
        audio: {
          data: bytesToBase64(new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength)),
          mimeType: `audio/pcm;rate=${INPUT_RATE}`,
        },
      },
    });
    const socket = socketRef.current;
    if (socket && socket.readyState === WebSocket.OPEN) {
      socket.send(message);
    } else if (queuedRef.current.length < MAX_QUEUED) {
      queuedRef.current.push(message);
    }
  }, []);

  const start = useCallback(
    async ({
      language,
      history,
      mode,
      subject,
      opening,
    }: {
      language: ConversationLanguage;
      history: LiveTurn[];
      mode?: SpeakingMode;
      subject?: string;
      opening?: boolean;
    }) => {
      if (activeRef.current) return "live" as const;
      if (
        typeof window === "undefined" ||
        typeof WebSocket === "undefined" ||
        typeof AudioContext === "undefined" ||
        !navigator.mediaDevices?.getUserMedia
      ) {
        return "fallback" as const;
      }
      setError(null);
      setNotice(null);
      setHeard(null);
      languageRef.current = language;
      historyRef.current = history;
      // Held for the whole call, not just its first minute: every minute mints
      // a fresh token with a fresh system prompt, and a reconnect that forgot
      // the topic would quietly drop the student back into free conversation.
      modeRef.current = mode;
      subjectRef.current = subject;
      openingRef.current = Boolean(opening);
      followRef.current = Boolean(opening);
      expiresAtRef.current = 0;
      remainingRef.current = 0;
      handleRef.current = null;
      pendingRef.current = { user: "", assistant: "" };
      activeRef.current = true;
      setActive(true);
      setConnecting(true);

      // Created before the first await, inside the click that started this:
      // Safari will not let audio play from a context created any later.
      const context = new AudioContext();
      contextRef.current = context;
      void context.resume().catch(() => {});

      const began = performance.now();
      let tokenAt = 0;
      // The token is asked for first and not waited on: it is the slowest
      // thing here, and nothing about the microphone depends on it.
      const token = requestToken({ language, history, mode, subject, opening }).then((minted) => {
        tokenAt = performance.now();
        return minted;
      });

      const [microphone, worklet] = await Promise.all([
        navigator.mediaDevices
          .getUserMedia({
            audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
          })
          .then(
            (stream) => ({ stream }) as const,
            (cause: unknown) => ({ failure: (cause as DOMException | null)?.name ?? "" }) as const,
          ),
        (async () => {
          const url = URL.createObjectURL(new Blob([CAPTURE_WORKLET], { type: "text/javascript" }));
          try {
            await context.audioWorklet.addModule(url);
            return true;
          } catch {
            return false;
          } finally {
            URL.revokeObjectURL(url);
          }
        })(),
      ]);

      if (!activeRef.current) {
        if ("stream" in microphone) for (const track of microphone.stream.getTracks()) track.stop();
        return "failed" as const;
      }
      if (!("stream" in microphone)) {
        const name = microphone.failure;
        setError(
          name === "NotAllowedError" || name === "SecurityError"
            ? "permission"
            : name === "NotFoundError"
              ? "no_microphone"
              : "recording_failed",
        );
        teardown();
        return "failed" as const;
      }
      streamRef.current = microphone.stream;
      if (!worklet) {
        teardown();
        return "fallback" as const;
      }

      // The microphone is live from here: the student can start talking now,
      // and whatever they say before the connection is up is queued for it.
      queuedRef.current = [];
      playerRef.current = new PcmPlayer(context, () => setSpeaking(false));
      const source = context.createMediaStreamSource(microphone.stream);
      const capture = new AudioWorkletNode(context, "tobira-capture");
      capture.port.onmessage = (event: MessageEvent<Float32Array>) => onCapture(event.data);
      // A muted path to the output keeps the graph pulling on every browser.
      const sink = context.createGain();
      sink.gain.value = 0;
      source.connect(capture).connect(sink).connect(context.destination);
      const micAt = performance.now();
      setConnecting(false);

      const minted = await token;
      if (!activeRef.current) return "failed" as const;
      if (!minted.ok) {
        if (minted.status === 429) {
          setNotice(minted.message ?? null);
          setError("quota");
          teardown();
          return "failed" as const;
        }
        // Not configured, not reachable: the classic loop still works.
        teardown();
        return "fallback" as const;
      }

      const socket = await openSocket(minted.token, minted.model, handleMessage, handleClose);
      if (!activeRef.current) {
        socket?.close(1000);
        return "failed" as const;
      }
      if (!socket) {
        teardown();
        return "fallback" as const;
      }
      socketRef.current = socket;
      expiresAtRef.current = minted.expiresAt;
      remainingRef.current = minted.remainingSeconds;
      scheduleHandover();
      // Everything said while connecting, in order, then live from here on.
      for (const message of queuedRef.current) socket.send(message);
      const caughtUp = queuedRef.current.length;
      queuedRef.current = [];
      // The tutor opens the conversation, unless the student got there first.
      // Somebody who pressed the button and started talking straight away has
      // already taken the first turn, and greeting them over it would talk
      // across the very sentence they came to say.
      if (openingRef.current && caughtUp === 0) {
        socket.send(
          JSON.stringify({
            clientContent: {
              turns: [{ role: "user", parts: [{ text: OPENING_CUE }] }],
              turnComplete: true,
            },
          }),
        );
      }
      const connectedAt = performance.now();
      console.info(
        `live voice: mic ${Math.round(micAt - began)}ms, token ${Math.round(tokenAt - began)}ms, ` +
          `connected ${Math.round(connectedAt - began)}ms (${caughtUp} pieces of early speech sent on)`,
      );

      return "live" as const;
    },
    [handleClose, handleMessage, onCapture, scheduleHandover, teardown],
  );

  const stop = useCallback(() => {
    if (pendingRef.current.user.trim() || pendingRef.current.assistant.trim()) flushExchange();
    teardown();
    setHeard(null);
  }, [flushExchange, teardown]);

  const interrupt = useCallback(() => {
    playerRef.current?.flush();
    mutedRef.current = true;
    setSpeaking(false);
  }, []);

  const phase: VoicePhase = !active
    ? "idle"
    : connecting
      ? "idle"
      : speaking
        ? "speaking"
        : hearing
          ? "hearing"
          : awaiting || lookingUp
            ? "thinking"
            : "listening";

  return { active, phase, level, heard, error, notice, secondsLeft, start, stop, interrupt };
}
