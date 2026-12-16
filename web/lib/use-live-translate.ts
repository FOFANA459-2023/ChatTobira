"use client";

/** The browser half of live translation: microphone in, readable text out,
 * while the speaker is still talking.
 *
 * It is deliberately NOT the speaking hook with a different prompt. The two
 * share their plumbing — the socket, the token, the 16kHz capture, all from
 * live-voice.ts — and nothing else, because they are doing opposite things.
 * Speaking practice is a conversation: it plays audio back, it interrupts,
 * it waits its turn. This listens and never speaks, so there is no playback
 * path, no barge-in, and no turn to take. Keeping them apart is also what
 * stops them fighting over the microphone, which is the one resource neither
 * can share.
 *
 * WHAT A SEGMENT IS. The model decides where speech stops, and each stretch
 * it decides about produces two things: a transcription of what was heard,
 * and a translation of it. Those two arrive interleaved and finish together
 * at `turnComplete`, so a segment is "everything between one turnComplete and
 * the next". Up to that point it is PROVISIONAL and is shown as such; after
 * it, it is finished and never rewritten. That rule is what keeps the screen
 * from flickering: finished text is never touched again, and only the last
 * line on screen is still moving.
 */

import { useCallback, useEffect, useRef, useState } from "react";

import {
  bytesToBase64,
  downsample,
  floatToPcm16,
  freshDownsample,
  INPUT_RATE,
  LIVE_SOCKET_URL,
  type DownsampleState,
} from "./live-voice";
import { isPermanentRefusal, PROVIDER_REFUSED_TEXT } from "./provider-refusal";
import type { LanguageCode, SourceLanguage } from "./translate";

/* ------------------------------------------------------------------------ */
/* Capture                                                                    */
/* ------------------------------------------------------------------------ */

/** Its own processor name, so registering it cannot collide with the speaking
 * page's worklet if both have ever been opened in this tab. */
const CAPTURE_WORKLET = `
class TobiraTranslateCapture extends AudioWorkletProcessor {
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
registerProcessor("tobira-translate-capture", TobiraTranslateCapture);
`;

/* ------------------------------------------------------------------------ */
/* Wire shapes                                                                */
/* ------------------------------------------------------------------------ */

interface ServerMessage {
  setupComplete?: unknown;
  serverContent?: {
    /** Spoken audio of the translation. Deliberately ignored — see
     * translateSetup for why this session has to ask for speech. */
    modelTurn?: { parts?: { inlineData?: unknown }[] };
    /** What the microphone heard. */
    inputTranscription?: { text?: string };
    /** THE TRANSLATION. With responseModalities AUDIO this is where the text
     * is; there is no text part to read. */
    outputTranscription?: { text?: string };
    turnComplete?: boolean;
  };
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

function sendAudio(socket: WebSocket, data: string) {
  socket.send(
    JSON.stringify({
      realtimeInput: { audio: { mimeType: `audio/pcm;rate=${INPUT_RATE}`, data } },
    }),
  );
}

/** Whether the microphone is already allowed, so opening it cannot stop to
 * ask. Only then is the token minted at the same time as the microphone is
 * opened: a token has thirty seconds to open its socket, and a permission
 * prompt left sitting on screen would run that out and spend a minute of
 * allowance on a session that never happened. A browser with no Permissions
 * API — Safari — answers no and keeps the old, strictly ordered path. */
async function micAlreadyAllowed(): Promise<boolean> {
  try {
    const status = await navigator.permissions?.query({
      name: "microphone" as PermissionName,
    });
    return status?.state === "granted";
  } catch {
    return false;
  }
}

export interface Segment {
  seq: number;
  /** What the microphone heard. */
  source: string;
  /** What it means. */
  translated: string;
  /** Milliseconds from the start of the session. */
  offsetMs: number;
}

export type TranslatePhase =
  | "idle"
  | "connecting"
  | "listening"
  | "paused"
  | "ended"
  | "error";

export interface TranslateError {
  kind: "microphone" | "quota" | "network" | "config" | "provider" | "unknown";
  message: string;
}

/** Above this many seconds left, the account is unmetered (the admin's) and
 * no countdown is shown. */
const UNMETERED_SECONDS = 24 * 60 * 60;
/** Move onto the next token this long before the current one expires. */
const RENEW_LEAD_MS = 6_000;
/** How many times a reconnection is tried, and the first pause between tries
 * (doubling after each). */
const RECONNECT_ATTEMPTS = 5;
const RECONNECT_BACKOFF_MS = 500;
/** How many times a session may be rebuilt after the server drops it.
 *
 * There was no limit here, and the path had no counter: a server that closed
 * the connection as soon as it opened produced mint, open, close, mint, ...
 * as fast as the network allowed. Every mint SPENDS A MINUTE of the
 * student's allowance, so fifty minutes could go in seconds while the screen
 * said the connection had dropped.
 *
 * The budget is restored whenever a session actually produces a line, since
 * that proves the setup works and the next drop is a fresh problem — a
 * ninety-minute lecture through a bad wifi is allowed its reconnections. */
const REBUILD_BUDGET = 4;
/** Finished segments are written in batches: whichever of these comes first.
 * Small enough that a browser that dies loses a sentence, not a lecture. */
const SAVE_EVERY_SEGMENTS = 5;
const SAVE_EVERY_MS = 15_000;
/** The server refuses more than this in one write. */
const MAX_BATCH = 50;
/** How many 40ms frames of audio are held while the connection comes up.
 * Seventy-five is three seconds: longer than opening a socket takes, and
 * short enough that the model is never handed speech old enough to have
 * stopped being the sentence in progress. */
const PRE_ROLL_FRAMES = 75;

type Minted =
  | { ok: true; token: string; model: string; expiresAt: number; remainingSeconds: number }
  | { ok: false; status: number; message?: string };

async function requestToken(body: object): Promise<Minted> {
  try {
    const response = await fetch("/api/translate/session", {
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
      expiresAt: minted.expiresAt ?? Date.now() + 60_000,
      remainingSeconds: minted.remainingSeconds ?? Number.MAX_SAFE_INTEGER,
    };
  } catch {
    return { ok: false, status: 0 };
  }
}

type Opened = { ok: true; socket: WebSocket } | { ok: false; code: number; reason: string };

/** The provider read the session's setup and will not run it — a model or a
 * setting it no longer accepts. The next token carries the same setup, so
 * trying again only spends the student's minutes on the same answer. */
function isSetupRefused({ code, reason }: { code: number; reason: string }): boolean {
  return code === 1007 || /not supported|not found|invalid argument/i.test(reason);
}

const SETUP_REFUSED_TEXT =
  "Live translation could not start: the translation service has changed and this app needs an update. This is not your connection. Please tell the course administrator at fvarlee@gmail.com.";

function openSocket(
  token: string,
  model: string,
  onMessage: (message: ServerMessage) => void,
  // A connection that was UP and went down. One that never came up is this
  // function's return value instead: it used to be reported both ways, so a
  // single refusal was retried twice over, each retry minting a token and
  // each token costing the student a minute.
  onClose: (socket: WebSocket, event: { code: number; reason: string }) => void,
): Promise<Opened> {
  return new Promise((resolve) => {
    let settled = false;
    const socket = new WebSocket(`${LIVE_SOCKET_URL}?access_token=${encodeURIComponent(token)}`);
    socket.binaryType = "arraybuffer";
    const give = (value: Opened) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => {
      give({ ok: false, code: 0, reason: "timed out" });
      socket.onclose = null;
      socket.close();
    }, 8_000);
    socket.onopen = () => socket.send(JSON.stringify({ setup: { model: `models/${model}` } }));
    socket.onmessage = (event) => {
      const message = decode(event.data);
      if (!message) return;
      if (message.setupComplete) give({ ok: true, socket });
      onMessage(message);
    };
    // No onerror: it carries nothing, and the close that always follows it
    // carries the reason.
    socket.onclose = (event) => {
      const detail = { code: event.code, reason: String(event.reason ?? "") };
      if (settled) onClose(socket, detail);
      else give({ ok: false, ...detail });
    };
  });
}

export interface LiveTranslation {
  phase: TranslatePhase;
  /** Finished segments, oldest first. Never rewritten once here. */
  segments: Segment[];
  /** The segment still being spoken, or null between segments. */
  pending: { source: string; translated: string } | null;
  error: TranslateError | null;
  /** Seconds of translation left, or null when the account is unmetered. */
  remainingSeconds: number | null;
  /** The conversation these segments are being saved into, once there is one. */
  conversationId: number | null;
  /** True between pressing End and the last segment reaching the server. The
   * screen is cleared on the far side of this, so it is what tells a student
   * their lecture is being written rather than discarded. */
  saving: boolean;
  /** The session is over and its last lines could not be written yet. They
   * are still here and still being retried, so the page must stay open. */
  saveFailed: boolean;
  start: (options: { source: SourceLanguage; target: LanguageCode; subject?: string }) => void;
  pause: () => void;
  resume: () => void;
  end: () => void;
}

/** Sentence endings in every language this translates into, plus the CJK
 * full stops, since a target language may be Japanese or Chinese. */
/** A sentence ending, in any language this translates into. The CJK stops
 * are here because the TARGET may be Japanese or Chinese, not only the
 * source. Deliberately contains no backslash escapes — an earlier version
 * lost them in transit and silently matched nothing. */
const SENTENCE_END = /[.!?。．！？।]["'”’)]?[ 	]*$/;

/** A full stop that ends no sentence. Two shapes, because they are two
 * different things:
 *
 *   e.g.  i.e.  a.m.  U.S.     a stop INSIDE the word, so at least two of them
 *   Dr.   Prof.  Mr.   vs.     a title, which is a short and closed list
 *
 * What stood here was "one or two letters then a stop", which is also the
 * shape of an ordinary sentence ending in a short word: "Please do it.",
 * "I think so.", "the difference between wa and ga." None of those closed, so
 * the line stayed open until the NEXT sentence finished and the student got
 * two sentences at once, one of them late. For a reader that is the single
 * most visible delay on the page, and it was self-inflicted.
 *
 * Where the two rules disagree, closing wins. Splitting one sentence in two
 * costs a line break; failing to close costs a sentence's worth of waiting.
 * So "etc." and "No." are deliberately absent — both end sentences far more
 * often than they sit inside one. */
const ABBREVIATION = /(?:^|[ ("])(?:[A-Za-z][.]){2,}$/;
const TITLE = /(?:^|[ ("])(?:Mr|Mrs|Ms|Dr|Prof|St|Sr|Jr|vs)[.]$/;

/** Below this, a 'sentence' is a fragment. Eight characters clears every
 * abbreviation and still admits a short real sentence in any script. */
const MIN_SEGMENT_CHARS = 8;

/** A segment long enough to close on its own with no full stop in sight.
 * A lecturer who does not pause produces one unbroken clause, and a line
 * that never settles is a line that never gets saved. */
const RUNAWAY_CHARS = 320;

/** Nothing new for this long and the line is finished, full stop or not. Thai
 * has no full stop at all, and the last thing said before a pause otherwise
 * stayed provisional, unsaved, until somebody spoke again. */
const IDLE_CLOSE_MS = 3_000;

export function shouldClose(translated: string): boolean {
  const text = translated.trimEnd();
  if (!text) return false;
  if (text.length >= RUNAWAY_CHARS) return true;
  if (!SENTENCE_END.test(text)) return false;
  if (ABBREVIATION.test(text) || TITLE.test(text)) return false;
  // Counting WORDS here would have been the obvious guard and is wrong:
  // Japanese and Chinese have no spaces, so a finished sentence counts as
  // one word and would never close. Length works in every script.
  return text.length >= MIN_SEGMENT_CHARS;
}

export function useLiveTranslation(): LiveTranslation {
  const [phase, setPhase] = useState<TranslatePhase>("idle");
  const [segments, setSegments] = useState<Segment[]>([]);
  const [pending, setPending] = useState<{ source: string; translated: string } | null>(null);
  const [error, setError] = useState<TranslateError | null>(null);
  const [remainingSeconds, setRemaining] = useState<number | null>(null);
  const [conversationId, setConversationId] = useState<number | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);

  /* Everything below is a ref rather than state: it changes on every audio
   * block or socket frame, and re-rendering a ninety-minute transcript at
   * that rate is the one thing that would make this unusable. */
  const socketRef = useRef<WebSocket | null>(null);
  const contextRef = useRef<AudioContext | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const downsampleRef = useRef<DownsampleState>(freshDownsample());
  const renewTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const saveTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  /** The live session's own state, read inside callbacks that must not close
   * over a stale render. */
  const optionsRef = useRef<{ source: SourceLanguage; target: LanguageCode; subject?: string }>({
    source: "auto",
    target: "en",
  });
  const resumeHandleRef = useRef<string | undefined>(undefined);
  const startedAtRef = useRef<number>(0);
  const seqRef = useRef(0);
  const draftRef = useRef<{ source: string; translated: string }>({ source: "", translated: "" });
  const unsavedRef = useRef<Segment[]>([]);
  const conversationRef = useRef<number | null>(null);
  /** Set while deliberately stopping, so an expected close is not reported as
   * a dropped connection. */
  /** Which run of the connection is current. Start, pause, resume, end and a
   * fatal error each begin a new one, and anything still in flight for an
   * older one — a token on its way, a retry asleep in its backoff — sees the
   * number has moved on and stops, instead of opening a connection for a
   * session that has ended. */
  const runRef = useRef(0);
  /** The run a connection is being made for, so that a renewal, a drop and
   * the server's own warning arriving together make one connection, not
   * three, and spend one minute, not three. */
  const connectingRef = useRef<number | null>(null);
  /** Set when the allowance ran out with a paid minute still running: what to
   * say when that minute ends. */
  const outOfTimeRef = useRef<string | null>(null);
  const idleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** The save in progress, so that there is only ever one. */
  const flushingRef = useRef<Promise<void>>(Promise.resolve());
  /** Keeps a phone's screen on: a phone that sleeps stops the microphone,
   * and a lecture is ninety minutes of nobody touching it. */
  const wakeLockRef = useRef<{ release: () => Promise<void> } | null>(null);
  const pausedRef = useRef(false);
  /** Audio captured before the socket was ready, oldest first. */
  const preRollRef = useRef<string[]>([]);
  /** Rebuilds left before the session gives up. */
  const rebuildsLeftRef = useRef(REBUILD_BUDGET);

  /* ---------------------------------------------------------------- saving */

  /** Write one batch. False when it did not land; it is then still unsaved. */
  const saveBatch = useCallback(async (): Promise<boolean> => {
    // Copied, and only removed once the server has it. A lecture must survive
    // a network blip without losing what it already heard, and the upsert on
    // (conversation_id, seq) makes a re-send harmless.
    const batch = unsavedRef.current.slice(0, MAX_BATCH);
    try {
      const response = await fetch("/api/translate/segments", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        // Outlives the page when the tab is closed mid-lecture.
        keepalive: true,
        body: JSON.stringify({
          conversationId: conversationRef.current ?? undefined,
          sourceLang: optionsRef.current.source === "auto" ? undefined : optionsRef.current.source,
          targetLang: optionsRef.current.target,
          segments: batch.map((s) => ({
            seq: s.seq,
            source: s.source,
            translated: s.translated,
            offsetMs: s.offsetMs,
          })),
        }),
      });
      if (!response.ok) throw new Error(String(response.status));
      const { conversationId: id } = (await response.json()) as { conversationId?: number };
      if (id && conversationRef.current === null) {
        conversationRef.current = id;
        setConversationId(id);
      }
      unsavedRef.current.splice(0, batch.length);
      return true;
    } catch {
      return false;
    }
  }, []);

  /** Write everything unsaved, one batch after another, and never two saves
   * at once. Two that overlapped before the first had an answer each found no
   * conversation yet and each made one, splitting a lecture across two chats;
   * and one still in the air when End was pressed came back to write its
   * conversation into the NEXT lecture. */
  const flush = useCallback((): Promise<void> => {
    flushingRef.current = flushingRef.current.then(async () => {
      while (unsavedRef.current.length > 0 && (await saveBatch())) {
        /* the next batch */
      }
    });
    return flushingRef.current;
  }, [saveBatch]);

  /* ------------------------------------------------------------- the socket */

  // Defined up here rather than beside openMicrophone: connect() has to be
  // able to shut the microphone down when the provider refuses the session,
  // and it is declared before the microphone section.
  const closeMicrophone = useCallback(() => {
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
    void contextRef.current?.close().catch(() => {});
    contextRef.current = null;
    downsampleRef.current = freshDownsample();
  }, []);

  const teardownSocket = useCallback(() => {
    if (renewTimerRef.current) clearTimeout(renewTimerRef.current);
    renewTimerRef.current = null;
    outOfTimeRef.current = null;
    const socket = socketRef.current;
    socketRef.current = null;
    if (socket) {
      socket.onclose = null;
      socket.onmessage = null;
      try {
        socket.close();
      } catch {
        /* already gone */
      }
    }
  }, []);

  const releaseScreen = useCallback(() => {
    void wakeLockRef.current?.release().catch(() => {});
    wakeLockRef.current = null;
  }, []);

  const holdScreen = useCallback(async () => {
    const run = runRef.current;
    const { wakeLock } = navigator as Navigator & {
      wakeLock?: { request: (type: "screen") => Promise<{ release: () => Promise<void> }> };
    };
    // Not offered, or refused on a low battery: the session runs regardless.
    const lock = await wakeLock?.request("screen").catch(() => null);
    if (!lock) return;
    if (run !== runRef.current) void lock.release().catch(() => {});
    else wakeLockRef.current = lock;
  }, []);

  /** Close the current segment and move it to the finished list. */
  const finishSegment = useCallback(() => {
    if (idleTimerRef.current) clearTimeout(idleTimerRef.current);
    idleTimerRef.current = null;
    const draft = draftRef.current;
    draftRef.current = { source: "", translated: "" };
    setPending(null);
    if (!draft.source.trim() && !draft.translated.trim()) return;
    const segment: Segment = {
      seq: seqRef.current++,
      source: draft.source.trim(),
      translated: draft.translated.trim(),
      offsetMs: Math.max(0, Date.now() - startedAtRef.current),
    };
    setSegments((previous) => [...previous, segment]);
    // A line on the screen is proof the connection is good, so the allowance
    // for rebuilding it is given back.
    rebuildsLeftRef.current = REBUILD_BUDGET;
    unsavedRef.current.push(segment);
    if (unsavedRef.current.length >= SAVE_EVERY_SEGMENTS) void flush();
  }, [flush]);

  /** End the session because it cannot go on, saying why. Everything is let
   * go: a page that says it has stopped with the microphone still open, or
   * "Translating live" with nothing connected, are both lies, and the second
   * is what running out of minutes used to look like. */
  const fail = useCallback(
    (reason: TranslateError) => {
      runRef.current += 1;
      finishSegment();
      teardownSocket();
      closeMicrophone();
      releaseScreen();
      preRollRef.current = [];
      void flush();
      setError(reason);
      setPhase("error");
    },
    [finishSegment, teardownSocket, closeMicrophone, releaseScreen, flush],
  );

  /** Reached through a ref: a message can ask for a new connection, and the
   * function that makes one is built on the function that reads them. */
  const connectRef = useRef<() => Promise<boolean>>(async () => false);

  const handleMessage = useCallback(
    (message: ServerMessage) => {
      // Google is about to close this connection. Moved off now, with the old
      // one still carrying the lecture, there is no gap.
      if (message.goAway) void connectRef.current();
      if (message.sessionResumptionUpdate?.newHandle) {
        resumeHandleRef.current = message.sessionResumptionUpdate.newHandle;
      }
      const content = message.serverContent;
      if (!content) return;

      const heard = content.inputTranscription?.text;
      // The translation arrives on outputTranscription in fragments, a few
      // hundred milliseconds behind the matching fragment of the source.
      // modelTurn carries audio nobody plays and is dropped on the floor.
      const meant = content.outputTranscription?.text ?? "";
      if (!heard && !meant) {
        if (content.turnComplete) finishSegment();
        return;
      }
      draftRef.current = {
        source: draftRef.current.source + (heard ?? ""),
        translated: draftRef.current.translated + meant,
      };
      setPending({ ...draftRef.current });
      if (idleTimerRef.current) clearTimeout(idleTimerRef.current);
      idleTimerRef.current = setTimeout(() => {
        if (draftRef.current.translated.trim()) finishSegment();
      }, IDLE_CLOSE_MS);

      // WHERE A SEGMENT ENDS.
      //
      // The translate model never sends turnComplete. It is not answering
      // turns; it is interpreting a stream, and the stream does not stop
      // until the student does. Waiting for a turn that never comes would
      // leave one segment growing for ninety minutes, saved only at the end
      // and lost entirely if the tab closed.
      //
      // So a sentence ending in the TRANSLATION closes a segment, with
      // whatever source has arrived by then. The two run about a third of a
      // second apart, so the pairing is close but not exact — a word of the
      // source occasionally lands in the next segment. That is a cosmetic
      // cost in the smaller, secondary line, and the alternative is aligning
      // two streams that nothing promises are alignable.
      if (content.turnComplete || shouldClose(draftRef.current.translated)) {
        finishSegment();
      }
    },
    [finishSegment],
  );

  /** Open a connection, replacing the one before it if there was one. False
   * when the session cannot continue, or is no longer the one that asked. */
  const connect = useCallback(async (): Promise<boolean> => {
    const run = runRef.current;
    const stale = () => run !== runRef.current;
    if (connectingRef.current === run) return true;
    connectingRef.current = run;
    try {
      for (let attempt = 0; attempt <= RECONNECT_ATTEMPTS; attempt += 1) {
        if (attempt > 0) {
          await new Promise((r) => setTimeout(r, RECONNECT_BACKOFF_MS * 2 ** (attempt - 1)));
          if (stale()) return false;
        }
        const resume = resumeHandleRef.current;
        const minted = await requestToken({
          source: optionsRef.current.source,
          target: optionsRef.current.target,
          subject: optionsRef.current.subject,
          resume,
        });
        if (stale()) return false;

        if (!minted.ok) {
          if (minted.status === 429) {
            const message = minted.message ?? "You have used your live translation time for now.";
            // The minute in progress is paid for. It runs out, and the
            // session ends with it, rather than being cut off here.
            if (socketRef.current?.readyState === WebSocket.OPEN) {
              outOfTimeRef.current = message;
              return true;
            }
            fail({ kind: "quota", message });
            return false;
          }
          if (minted.status === 401) {
            fail({ kind: "config", message: "Please sign in again to keep translating." });
            return false;
          }
          // The server knows the feature is not switched on. Retrying cannot
          // help, and retrying silently is how this looked like a quota
          // problem in the first place.
          if (minted.status === 503) {
            fail({
              kind: "config",
              message: minted.message ?? "Live translation is not switched on for this server yet.",
            });
            return false;
          }
          continue;
        }
        setRemaining(
          minted.remainingSeconds >= UNMETERED_SECONDS ? null : minted.remainingSeconds,
        );

        const opened = await openSocket(
          minted.token,
          minted.model,
          (message) => {
            if (!stale()) handleMessage(message);
          },
          (socket, event) => {
            // Only the connection in use matters, and only to its own run.
            if (stale() || socket !== socketRef.current) return;
            socketRef.current = null;
            if (outOfTimeRef.current) {
              fail({ kind: "quota", message: outOfTimeRef.current });
              return;
            }
            // The server will refuse the next token too — it is out of
            // credit, or the key is bad. Reconnecting would mint again and
            // spend another minute for another immediate close.
            if (isPermanentRefusal(event.reason)) {
              fail({ kind: "provider", message: PROVIDER_REFUSED_TEXT });
              return;
            }
            // An unexpected close mid-lecture: get back on, carrying the
            // handle so the new session still knows the lecture — but only
            // while there is budget for it, because each one costs a minute.
            if (rebuildsLeftRef.current <= 0) {
              fail({
                kind: "network",
                message:
                  "The connection kept dropping, so the session was ended rather than spend more of your time on it. What you have is saved.",
              });
              return;
            }
            rebuildsLeftRef.current -= 1;
            void connectRef.current();
          },
        );
        if (stale()) {
          if (opened.ok) opened.socket.close();
          return false;
        }

        if (!opened.ok) {
          console.warn(`live translation refused: ${opened.code} ${opened.reason}`);
          if (isPermanentRefusal(opened.reason)) {
            fail({ kind: "provider", message: PROVIDER_REFUSED_TEXT });
            return false;
          }
          // A remembered session that Google will not take back is worth one
          // try without it: a fresh session has forgotten the lecture, and is
          // still a translation.
          if (resume) {
            resumeHandleRef.current = undefined;
            continue;
          }
          if (isSetupRefused(opened)) {
            fail({ kind: "config", message: SETUP_REFUSED_TEXT });
            return false;
          }
          continue;
        }

        const { socket } = opened;
        // Came up and went straight down again, before it was in use and so
        // before its close could be noticed by anything else.
        if (socket.readyState !== WebSocket.OPEN) continue;
        const previous = socketRef.current;
        socketRef.current = socket;
        // Whatever was captured while this connection was coming up goes
        // first, in the order it was spoken. Doing it here rather than waiting
        // for the next frame of audio means the opening words are on their way
        // the instant the socket is usable — and it is the same path that
        // recovers the gap when a connection drops mid-lecture.
        const held = preRollRef.current;
        preRollRef.current = [];
        for (const frame of held) sendAudio(socket, frame);
        // Only now close the one being replaced, so no audio falls between.
        if (previous && previous !== socket) previous.close();

        if (renewTimerRef.current) clearTimeout(renewTimerRef.current);
        renewTimerRef.current = setTimeout(
          () => void connectRef.current(),
          Math.max(1_000, minted.expiresAt - Date.now() - RENEW_LEAD_MS),
        );
        return true;
      }
      fail({
        kind: "network",
        message:
          seqRef.current > 0
            ? "Lost the connection and could not get it back. What you have is saved."
            : "Could not reach the translation service. Please check your connection and try again.",
      });
      return false;
    } finally {
      if (connectingRef.current === run) connectingRef.current = null;
    }
  }, [handleMessage, fail]);
  connectRef.current = connect;

  /* -------------------------------------------------------------- the mic  */

  /** Open the microphone. A sentence when it could not be, null when it is. */
  const openMicrophone = useCallback(async (): Promise<string | null> => {
    const run = runRef.current;
    const context = contextRef.current;
    if (!context || !navigator.mediaDevices?.getUserMedia) {
      return "This browser cannot reach a microphone.";
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          echoCancellation: false,
          // A lecture is one voice across a room, not a phone call. Browser
          // noise suppression is tuned for the latter and eats a speaker at
          // the far end of a lecture theatre.
          noiseSuppression: false,
          autoGainControl: true,
        },
      });
      // Ended while the browser was still asking: nobody is listening, and the
      // red dot in the browser's tab must not say otherwise.
      if (run !== runRef.current) {
        stream.getTracks().forEach((track) => track.stop());
        return null;
      }
      streamRef.current = stream;
      void context.resume?.().catch(() => {});

      const blob = new Blob([CAPTURE_WORKLET], { type: "application/javascript" });
      const url = URL.createObjectURL(blob);
      await context.audioWorklet.addModule(url);
      URL.revokeObjectURL(url);

      const source = context.createMediaStreamSource(stream);
      const capture = new AudioWorkletNode(context, "tobira-translate-capture");
      capture.port.onmessage = (event) => {
        // Paused is the one state that discards audio, because that is what
        // pausing means. Everything else is kept.
        if (pausedRef.current) return;
        const { samples, state } = downsample(
          event.data as Float32Array,
          context.sampleRate,
          INPUT_RATE,
          downsampleRef.current,
        );
        downsampleRef.current = state;
        if (samples.length === 0) return;
        const pcm = floatToPcm16(samples);
        const bytes = new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength);
        const frame = bytesToBase64(bytes);

        const socket = socketRef.current;
        if (!socket || socket.readyState !== WebSocket.OPEN) {
          // WHY THE START USED TO FEEL SLOW.
          //
          // The microphone opens in a few tens of milliseconds; minting a
          // token and getting setupComplete back takes most of a second.
          // Audio captured in between used to be thrown away, so a student
          // who pressed Start and spoke straight away had their opening words
          // deleted and waited for the NEXT sentence to appear. Holding those
          // frames and sending them the moment the socket opens means the
          // session effectively begins on the click.
          preRollRef.current.push(frame);
          if (preRollRef.current.length > PRE_ROLL_FRAMES) preRollRef.current.shift();
          return;
        }

        const held = preRollRef.current;
        if (held.length > 0) {
          preRollRef.current = [];
          for (const earlier of held) sendAudio(socket, earlier);
        }
        sendAudio(socket, frame);
      };
      source.connect(capture);
      // Connected to the destination through a silent gain node: without a
      // path to the output some browsers never run the worklet at all, and
      // with a loud one the lecture comes back out of the laptop speakers.
      const mute = context.createGain();
      mute.gain.value = 0;
      capture.connect(mute).connect(context.destination);
      return null;
    } catch (cause) {
      const name = (cause as DOMException | null)?.name;
      return name === "NotFoundError"
        ? "No microphone was found. Plug one in or check your system settings."
        : name === "NotReadableError"
          ? "Another app is using the microphone. Close it, then try again."
          : "ChatTobira needs permission to use the microphone. Allow it in your browser settings, then try again.";
    }
  }, []);


  /* ------------------------------------------------------------- controls  */

  const start = useCallback(
    (options: { source: SourceLanguage; target: LanguageCode; subject?: string }) => {
      if (phase === "connecting" || phase === "listening" || phase === "paused") return;
      const run = (runRef.current += 1);
      // A remembered session keeps the languages it was made with.
      if (
        options.target !== optionsRef.current.target ||
        options.source !== optionsRef.current.source
      ) {
        resumeHandleRef.current = undefined;
      }
      optionsRef.current = options;
      pausedRef.current = false;
      startedAtRef.current = Date.now();
      setError(null);
      setPhase("connecting");
      // Lines still on this page — after an error, or a save that never
      // landed — are carried on from, in their own chat, not written over.
      setConversationId(conversationRef.current);
      setSaving(false);
      setSaveFailed(false);
      preRollRef.current = [];
      rebuildsLeftRef.current = REBUILD_BUDGET;
      closeMicrophone();
      // Made here, inside the press of the button and before anything is
      // waited for. Made any later, Safari on an iPhone leaves it suspended:
      // the page says it is listening and not one sample arrives.
      if (typeof AudioContext !== "undefined") {
        contextRef.current = new AudioContext();
        void contextRef.current.resume?.().catch(() => {});
      }
      void (async () => {
        // Two independent waits — a microphone and a minted token — that used
        // to run one after the other for no reason beyond the order they were
        // written in.
        let refused: string | null;
        let online = true;
        if (await micAlreadyAllowed()) {
          [refused, online] = await Promise.all([openMicrophone(), connect()]);
        } else {
          refused = await openMicrophone();
          if (!refused && run === runRef.current) online = await connect();
        }
        // Ended, or failed and already said why, while this was waiting.
        if (run !== runRef.current) return;
        if (refused) {
          fail({ kind: "microphone", message: refused });
          return;
        }
        if (!online) return;
        if (saveTimerRef.current) clearInterval(saveTimerRef.current);
        saveTimerRef.current = setInterval(() => void flush(), SAVE_EVERY_MS);
        void holdScreen();
        setPhase("listening");
      })();
    },
    [phase, openMicrophone, connect, closeMicrophone, fail, flush, holdScreen],
  );

  const pause = useCallback(() => {
    if (phase !== "listening") return;
    pausedRef.current = true;
    runRef.current += 1;
    releaseScreen();
    // The segment in flight is closed rather than abandoned: whatever has
    // already been heard and translated is kept.
    finishSegment();
    // The socket is let go rather than held. Holding it would keep renewing
    // tokens and spend a lecture's allowance on silence; the resumption handle
    // is what makes resuming the same session rather than a new one.
    teardownSocket();
    // Anything captured between the last frame sent and this click belongs to
    // the part of the lecture being skipped, so it is dropped rather than
    // played into the session on resume.
    preRollRef.current = [];
    void flush();
    setPhase("paused");
  }, [phase, finishSegment, teardownSocket, flush, releaseScreen]);

  const resume = useCallback(() => {
    if (phase !== "paused") return;
    const run = (runRef.current += 1);
    pausedRef.current = false;
    setError(null);
    setPhase("connecting");
    void contextRef.current?.resume?.().catch(() => {});
    void (async () => {
      // connect() says why itself when it cannot.
      if (!(await connect()) || run !== runRef.current) return;
      void holdScreen();
      setPhase("listening");
    })();
  }, [phase, connect, holdScreen]);

  /** Clear the screen for the next lecture, once everything on it is written.
   *
   * In that order and never the other way round: a student who presses End
   * watches a lecture's worth of text disappear, and the one thing that must
   * be true at that moment is that it is already saved. */
  const settle = useCallback(
    async (run: number) => {
      await flush();
      if (run !== runRef.current) return;
      setSaving(false);
      const failed = unsavedRef.current.length > 0;
      setSaveFailed(failed);
      if (failed) return;
      if (saveTimerRef.current) clearInterval(saveTimerRef.current);
      saveTimerRef.current = null;
      setSegments([]);
      setPending(null);
      draftRef.current = { source: "", translated: "" };
      // The next session is a new lecture: its own conversation, numbered
      // from the start. Segments key on (conversation, seq), so carrying
      // either of these over would write the new lecture into the old one.
      seqRef.current = 0;
      conversationRef.current = null;
      resumeHandleRef.current = undefined;
    },
    [flush],
  );

  const end = useCallback(() => {
    if (phase === "idle" || phase === "ended") return;
    const run = (runRef.current += 1);
    pausedRef.current = true;
    finishSegment();
    teardownSocket();
    closeMicrophone();
    releaseScreen();
    preRollRef.current = [];
    setPhase("ended");
    setSaving(unsavedRef.current.length > 0);
    // Kept going until everything is down. This timer used to be stopped
    // here, so a save that failed at the last moment was never tried again.
    if (saveTimerRef.current) clearInterval(saveTimerRef.current);
    saveTimerRef.current = setInterval(() => void settle(run), SAVE_EVERY_MS);
    void settle(run);
  }, [phase, finishSegment, teardownSocket, closeMicrophone, releaseScreen, settle]);

  /** A tab closed mid-lecture still saves what it has. */
  useEffect(() => {
    const save = () => {
      if (unsavedRef.current.length > 0) void flush();
    };
    // Coming back to the tab: the browser let the screen lock go when it was
    // hidden, and an iPhone will have stopped the audio with it.
    const shown = () => {
      if (document.visibilityState !== "visible" || !socketRef.current) return;
      void contextRef.current?.resume?.().catch(() => {});
      void holdScreen();
    };
    window.addEventListener("pagehide", save);
    document.addEventListener("visibilitychange", shown);
    return () => {
      window.removeEventListener("pagehide", save);
      document.removeEventListener("visibilitychange", shown);
      runRef.current += 1;
      if (idleTimerRef.current) clearTimeout(idleTimerRef.current);
      releaseScreen();
      teardownSocket();
      closeMicrophone();
      if (saveTimerRef.current) clearInterval(saveTimerRef.current);
    };
  }, [flush, teardownSocket, closeMicrophone, holdScreen, releaseScreen]);

  return {
    phase,
    segments,
    pending,
    error,
    remainingSeconds,
    conversationId,
    saving,
    saveFailed,
    start,
    pause,
    resume,
    end,
  };
}
