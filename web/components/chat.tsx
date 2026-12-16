"use client";

import { useChat } from "@ai-sdk/react";
import { DefaultChatTransport, type UIMessage } from "ai";
import { Fragment, useEffect, useLayoutEffect, useRef, useState } from "react";

import { Answer } from "@/components/answer";
import { AppShell } from "@/components/app-shell";
import { FeedbackButtons } from "@/components/feedback-buttons";
import { AuthPrompt } from "@/components/auth-card";
import { VoiceInput } from "@/components/voice-input";
import { VoiceSession } from "@/components/voice-session";
import { UploadButton } from "@/components/upload-button";
import { attachFile, MAX_FILES, pastedFiles, type AttachedFile } from "@/lib/attach-file";
import { TRIALS } from "@/lib/trial";
import { conversationLanguage, type ConversationLanguage } from "@/lib/conversation";
import { tidyMessage, titleFrom, type ChatUpload, type ConversationSummary } from "@/lib/history";
import type { ShellUser } from "@/lib/shell";
import type { Citation } from "@/lib/retrieval";
import type { CourseLevel } from "@/lib/uploads";
import { useAutoScroll } from "@/lib/use-autoscroll";
import {
  useSpeechToText,
  useTextToSpeech,
  voicePhase,
  type SpeechToText,
} from "@/lib/use-voice";
import { useLiveConversation } from "@/lib/use-live-voice";

interface MessageMeta {
  citations?: Citation[];
  model?: string;
  conversationId?: number;
  /** The conversation's language as the server settled it. The client derives
   * the same value from the same pure function for the turns it already has;
   * this is the authority once a reply has come back. */
  language?: ConversationLanguage;
  languageLocked?: boolean;
}

/** What the student sees between pressing Send and the first word arriving.
 *
 * That gap is not instant — the question is embedded, the corpus is searched
 * across every book, and only then does a model start writing — and the chat
 * used to show nothing at all for it, which reads as a broken app rather than
 * a working one. The label says what is actually happening, and moves on when
 * the work does. */
function Thinking() {
  const [phase, setPhase] = useState(0);

  useEffect(() => {
    // Long enough that a fast answer never shows the second label; short
    // enough that a slow one does not sit under a stale word.
    const timer = setTimeout(() => setPhase(1), 1800);
    return () => clearTimeout(timer);
  }, []);

  return (
    <div
      role="status"
      aria-live="polite"
      className="flex max-w-[95%] items-center gap-2.5 rounded-2xl rounded-bl-sm border border-stone-200 bg-white px-4 py-3 text-sm text-stone-500 shadow-sm"
    >
      <span className="inline-flex gap-1" aria-hidden="true">
        {[0, 1, 2].map((dot) => (
          <span
            key={dot}
            className="h-1.5 w-1.5 animate-bounce rounded-full bg-stone-400 motion-reduce:animate-none"
            style={{ animationDelay: `${dot * 0.15}s` }}
          />
        ))}
      </span>
      {phase === 0 ? "Looking through your textbooks and class materials…" : "Writing your answer…"}
    </div>
  );
}

export function Chat({
  firstName,
  isAdmin = false,
  authenticated = true,
  level = null,
  conversations: initialConversations = [],
  initial = null,
  user,
}: {
  firstName?: string | null;
  isAdmin?: boolean;
  authenticated?: boolean;
  level?: CourseLevel | null;
  /** The student's saved chats, newest first. */
  conversations?: ConversationSummary[];
  /** The chat to open with, when the address named one (/?c=12). */
  initial?: { id: number; messages: UIMessage[]; uploads: ChatUpload[] } | null;
  /** Who the sidebar belongs to. Derived from the props above when absent. */
  user?: ShellUser | null;
}) {
  const shellUser: ShellUser | null =
    user !== undefined
      ? user
      : authenticated
        ? { name: firstName ?? null, email: null, isAdmin }
        : null;
  const [input, setInput] = useState("");
  // Voice is a way of taking a turn, not a mode the student configures. The
  // dropdown that used to ask whether this was free conversation, topic
  // practice, role play or grammar practice is gone: a conversation partner
  // works that out from what is being said, and asking the student to
  // declare it up front is the opposite of a conversation.
  const [voiceLive, setVoiceLive] = useState(false);
  // Which user turns arrived by voice, so the transcript is shown as the
  // spoken message it was rather than looking like something they typed.
  const [spokenTurns, setSpokenTurns] = useState<Set<string>>(() => new Set());
  const awaitingSpokenId = useRef(false);
  // Read inside the transport body, which is built once.
  const voiceLiveRef = useRef(false);
  voiceLiveRef.current = voiceLive;
  // Whether the turn now being answered came by voice, so only those replies
  // are spoken. A typed question in the middle of a spoken conversation gets
  // a written answer, which is what typing one means.
  const replyShouldSpeak = useRef(false);
  // onFinish closes over the render that created it.
  const authenticatedRef = useRef(authenticated);
  authenticatedRef.current = authenticated;
  // The assistant message the voice is part way through speaking. The reply is
  // now fed to the voice AS IT STREAMS, so there has to be something that says
  // which reply is being fed: without it, the first token of the next answer
  // would be appended to the last one's queue.
  const spokenReplyId = useRef<string | null>(null);
  // Files are part of the chat: each sits in the transcript where it was
  // added, and every later turn in the chat can still read it — a student
  // asks several questions about one page, and re-adding it for each would
  // be absurd.
  const [uploads, setUploads] = useState<ChatUpload[]>(initial?.uploads ?? []);
  const uploadsRef = useRef<ChatUpload[]>([]);
  uploadsRef.current = uploads;
  /** Files picked but not sent yet. They wait in the composer, the way an
   * attachment does in any messaging app, and go out WITH the question the
   * student writes about them. A file dropped straight into the transcript
   * could be asked about before it had been read, and the question then went
   * out without it — the tutor answered as if nothing was attached. */
  const [staged, setStaged] = useState<AttachedFile[]>([]);
  const stagedReading = staged.some((f) => f.status === "uploading" || f.status === "reading");
  const stagedReady = staged.filter((f) => f.status === "ready");
  /** How many more files this question can carry. One that failed does not
   * count: it is not going anywhere. */
  const room = MAX_FILES - staged.filter((f) => f.status !== "failed").length;
  /** Why a pasted or dropped file was not taken. */
  const [attachError, setAttachError] = useState("");
  const [dragging, setDragging] = useState(false);
  const composerRef = useRef<HTMLTextAreaElement | null>(null);
  /** The files that went out with the message being sent, so the tutor is told
   * which ones "this" means. Read once, like the flag below. */
  const newUploadsRef = useRef<number[]>([]);
  const takeNewUploads = () => {
    const ids = newUploadsRef.current;
    newUploadsRef.current = [];
    return ids.length > 0 ? ids : undefined;
  };
  /** Set for the one request that carries a file with nothing written. */
  const attachmentOnlyRef = useRef(false);
  const takeAttachmentOnly = () => {
    const only = attachmentOnlyRef.current;
    attachmentOnlyRef.current = false;
    return only || undefined;
  };
  // Set by the first answer's metadata; later turns append to the same
  // conversation row so history and feedback attach correctly.
  const conversationRef = useRef<number | undefined>(initial?.id);
  // Mirrors conversationRef for rendering: which chat the history list marks.
  const [currentId, setCurrentId] = useState<number | undefined>(initial?.id);
  const [conversations, setConversations] =
    useState<ConversationSummary[]>(initialConversations);
  const [opening, setOpening] = useState(false);
  /** Chats already in hand, by id: the ones prefetched on hover and the ones
   * the student has left. Opening one of them costs no request at all. */
  type SavedChat = { id: number; messages: UIMessage[]; uploads: ChatUpload[] };
  const chatCache = useRef(new Map<number, Promise<SavedChat | null>>());
  // useChat keeps the callbacks of its first render, so what they read about
  // the transcript has to come through a ref.
  const messagesRef = useRef<UIMessage[]>(initial?.messages ?? []);
  // The last thing the microphone heard, shown on the voice screen so a
  // mishearing is catchable. One turn, not a transcript.
  const [heard, setHeard] = useState<string | null>(null);
  // The transcript follows new content unless the student has scrolled up to
  // read something. See lib/use-autoscroll.ts.
  const scroll = useAutoScroll<HTMLDivElement>();

  // The two halves of the loop refer to each other, so each reaches the
  // other through a ref rather than a closure over a value that does not
  // exist yet.
  const voiceRef = useRef<SpeechToText | null>(null);

  const tts = useTextToSpeech({
    // The turn is over and the student is expected to reply, so the
    // microphone opens itself. This is the whole difference between a
    // conversation and a walkie-talkie: nobody presses anything between
    // turns. It stops the moment they leave voice — by typing, or by
    // pressing the button again.
    onDone: () => {
      if (voiceLiveRef.current) void voiceRef.current?.start();
    },
  });

  /** A chat has just been saved for the first time, or reopened: remember it,
   * put it in the address so a reload comes back to it, and list it. */
  function adoptConversation(id: number, title?: string) {
    const isNew = conversationRef.current !== id;
    conversationRef.current = id;
    setCurrentId(id);
    if (!isNew) return;
    window.history.replaceState(null, "", `/?c=${id}`);
    setConversations((all) =>
      all.some((c) => c.id === id)
        ? all
        : [
            {
              id,
              title: titleFrom(title ?? "") || "Untitled chat",
              createdAt: new Date().toISOString(),
            },
            ...all,
          ],
    );
  }

  const { messages, sendMessage, setMessages, status, error, clearError } = useChat({
    messages: initial?.messages,
    transport: new DefaultChatTransport({
      api: "/api/chat",
      // Read from a ref so the id set mid-conversation applies immediately.
      body: () => ({
        conversationId: conversationRef.current,
        // The one thing voice changes about the request: it tells the tutor
        // it is being listened to rather than read. Retrieval, history and
        // grounding are untouched, which is what keeps a spoken turn and a
        // typed one in the same conversation.
        speaking: voiceLiveRef.current ? { mode: "free" as const, level } : undefined,
        // Only files that actually extracted carry context; one still
        // uploading would just be an id the server finds nothing for. The
        // newest four, which is what the route accepts.
        uploadIds: uploadsRef.current
          .filter((f) => f.status === "ready")
          .map((f) => f.id)
          .slice(-MAX_FILES),
        // Which of them came with this very message, and which are recent
        // enough that a follow-up is probably still about them: those the
        // tutor looks at directly, rather than only reading what was
        // transcribed from them.
        newUploadIds: takeNewUploads(),
        viewUploadIds: uploadsRef.current
          .filter((f) => f.status === "ready" && f.after >= messagesRef.current.length - 6)
          .map((f) => f.id)
          .slice(-MAX_FILES),
        // Read once and cleared: only the request that carried the file alone
        // is flagged, never the student's next, written message.
        attachmentOnly: takeAttachmentOnly(),
      }),
    }),
    onFinish: ({ message }) => {
      const meta = (message.metadata ?? {}) as MessageMeta;
      if (meta.conversationId) adoptConversation(meta.conversationId, firstQuestion(messagesRef.current));
      // The other half of the conversation. Only turns that arrived by voice
      // are spoken back, and a failure to speak is silent by design: the
      // answer is already on screen, and the useTextToSpeech fallback has
      // tried the browser's own voice before giving up.
      if (!replyShouldSpeak.current) {
        // A typed answer: nobody is listening yet, but the Listen button under
        // it should play the moment it is pressed. Synthesising the first
        // clause now, while the student reads, is the only way to make that
        // instant — the synthesis itself takes 2.5-4.4 seconds and no model
        // on this key is faster.
        //
        // Signed-in students only. A trial visitor's /api/speak answers 401,
        // and the browser voice they fall back to is local and already
        // instant, so for them this would be a request that can only fail.
        if (authenticatedRef.current) {
          tts.prefetch(
            message.parts
              .filter((part): part is { type: "text"; text: string } => part.type === "text")
              .map((part) => part.text)
              .join(""),
          );
        }
        return;
      }
      replyShouldSpeak.current = false;
      spokenReplyId.current = null;
      const said = message.parts
        .filter((part): part is { type: "text"; text: string } => part.type === "text")
        .map((part) => part.text)
        .join("");
      // The LAST feed of this turn, not the first. Most of this answer has
      // already been handed to the voice while it streamed, and clauses are
      // taken by position, so this adds only the final clause — the one that
      // could not be sent earlier because it was still being written.
      //
      // Calling `speak` here instead would start the whole answer again from
      // its first clause, which is what this route did when the voice waited
      // for onFinish to say anything at all.
      //
      // Spoken in the conversation's language, not the reply's script. The
      // server has just told us which one it settled on; the local derivation
      // is the same function over the same turns and covers the first reply
      // of a conversation, before any metadata exists.
      if (said.trim()) {
        tts.speakAsItArrives(said, true);
      }
    },
  });

  messagesRef.current = messages;

  /** Fetch a saved chat once; every later ask for it shares the answer. */
  function fetchChat(id: number): Promise<SavedChat | null> {
    let pending = chatCache.current.get(id);
    if (!pending) {
      pending = fetch(`/api/conversations?id=${id}`)
        .then((response) => (response.ok ? (response.json() as Promise<SavedChat>) : null))
        .catch(() => null);
      chatCache.current.set(id, pending);
      // A failure is not remembered: the next ask tries again.
      void pending.then((chat) => chat || chatCache.current.delete(id));
    }
    return pending;
  }

  /** Keep the chat being left exactly as it stands, so going back to it is
   * instant and shows the turns just added. */
  function stashCurrent() {
    const id = conversationRef.current;
    if (!id) return;
    chatCache.current.set(
      id,
      Promise.resolve({ id, messages: messagesRef.current, uploads: uploadsRef.current }),
    );
  }

  /** Open a saved chat in place of the current one. */
  async function openConversation(id: number) {
    setOpening(true);
    stashCurrent();
    try {
      const chat = await fetchChat(id);
      if (!chat) return; // the chat on screen stays; nothing half-loaded replaces it
      tts.stop();
      clearError();
      setMessages(chat.messages);
      setUploads(chat.uploads);
      setSpokenTurns(new Set());
      conversationRef.current = chat.id;
      setCurrentId(chat.id);
      window.history.replaceState(null, "", `/?c=${chat.id}`);
      requestAnimationFrame(() => scroll.scrollToBottom());
    } finally {
      setOpening(false);
    }
  }

  /** Start a clean chat. The old one is already saved and stays in the list. */
  function newChat() {
    stashCurrent();
    tts.stop();
    clearError();
    setMessages([]);
    setUploads([]);
    setSpokenTurns(new Set());
    setInput("");
    // With the text that was going to ask about them. They used to stay
    // behind, and go out with the first question of the new chat.
    setStaged([]);
    setAttachError("");
    conversationRef.current = undefined;
    setCurrentId(undefined);
    window.history.replaceState(null, "", "/");
  }

  function renameChat(id: number, title: string) {
    const previous = conversations.find((c) => c.id === id)?.title;
    setConversations((all) => all.map((c) => (c.id === id ? { ...c, title } : c)));
    void fetch("/api/conversations", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id, title }),
    })
      .then((response) => {
        if (!response.ok) throw new Error(String(response.status));
      })
      .catch(() => {
        // Put the old name back rather than show one that was never saved.
        if (previous !== undefined) {
          setConversations((all) => all.map((c) => (c.id === id ? { ...c, title: previous } : c)));
        }
      });
  }

  function deleteChat(id: number) {
    const before = conversations;
    setConversations((all) => all.filter((c) => c.id !== id));
    chatCache.current.delete(id);
    if (conversationRef.current === id) newChat();
    void fetch("/api/conversations", {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id }),
    })
      .then((response) => {
        if (!response.ok) throw new Error(String(response.status));
      })
      .catch(() => setConversations(before));
  }

  /** The language this conversation is being held in.
   *
   * Derived here rather than remembered, for the same reason it is derived on
   * the server: the turns are the truth, so a reload, a modality switch or a
   * resumed conversation all arrive at the same answer instead of at whatever
   * a piece of component state happened to be holding.
   */
  const language: ConversationLanguage = conversationLanguage(
    messages.map((message) => ({
      role: message.role,
      text: message.parts
        .filter((part): part is { type: "text"; text: string } => part.type === "text")
        .map((part) => part.text)
        .join("\n"),
    })),
  ).language;
  // onFinish closes over the render that created it; a ref keeps it honest.
  const languageRef = useRef<ConversationLanguage>(language);
  languageRef.current = language;

  const voice = useSpeechToText(
    (text) => {
      // Straight into the same pipeline a typed question uses. No separate
      // conversation, no separate retrieval — sendMessage is the identical
      // call the form makes, so history and context carry across freely.
      if (busyRef.current) return;
      awaitingSpokenId.current = true;
      replyShouldSpeak.current = voiceLiveRef.current;
      spokenReplyId.current = null;
      setHeard(text);
      tts.stop();
      void sendMessage({ text });
    },
    {
      // Barge-in. The student starting to talk is the end of the tutor's
      // turn, exactly as it would be with a person.
      //
      // Stopping the audio is no longer enough on its own. A reply is fed to
      // the voice while it streams, so a turn talked over half way through is
      // still arriving — and without this the next token would open a fresh
      // job and start the tutor talking again over a student who had just
      // interrupted it. Clearing the flag ends the feed, and onFinish reads
      // the same flag, so the tail of that answer stays silent too.
      onSpeechStart: () => {
        tts.stop();
        replyShouldSpeak.current = false;
        spokenReplyId.current = null;
      },
    },
  );
  voiceRef.current = voice;

  /** Which engine the spoken conversation is running on. "live" is one open
   * connection that listens and speaks at once — under a second from the
   * student going quiet to the reply starting. "classic" is the older
   * record → transcribe → answer → synthesise loop, kept as the fallback for
   * when the live service cannot be reached. */
  const [voiceEngine, setVoiceEngine] = useState<"live" | "classic">("live");

  const live = useLiveConversation({
    // A finished spoken exchange goes into the transcript the student gets
    // back, and into the same saved conversation as a typed one.
    onTurn: ({ user, assistant }) => {
      const stamp = Date.now().toString(36);
      const turn: typeof messages = [];
      if (user) {
        const id = `live-user-${stamp}`;
        turn.push({ id, role: "user", parts: [{ type: "text", text: user }] });
        setSpokenTurns((all) => new Set(all).add(id));
      }
      if (assistant) {
        turn.push({
          id: `live-assistant-${stamp}`,
          role: "assistant",
          parts: [{ type: "text", text: assistant }],
          metadata: { model: "live" },
        });
      }
      setMessages((all) => [...all, ...turn]);
      void fetch("/api/voice/turn", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ conversationId: conversationRef.current, user, assistant }),
      })
        .then((response) => (response.ok ? response.json() : null))
        .then((body: { conversationId?: number } | null) => {
          if (body?.conversationId) adoptConversation(body.conversationId, user);
        })
        .catch(() => {
          /* the transcript is on screen either way */
        });
    },
  });

  // The live call opened and was then refused — the Google account behind it
  // cannot pay, which only shows once the model is asked to speak. Carry on
  // in the classic loop, which does not need it, rather than leaving the
  // student on a message about the server's bill.
  // Derived rather than stored: the refusal stays on the live hook until the
  // next call starts, which is exactly as long as this should hold.
  const liveRefused = voiceLive && voiceEngine === "live" && live.error === "provider";
  const engine = liveRefused ? "classic" : voiceEngine;
  const startClassicVoice = voice.start;
  useEffect(() => {
    if (!liveRefused) return;
    console.warn("live voice refused by the provider; using the classic voice loop");
    void startClassicVoice();
  }, [liveRefused, startClassicVoice]);

  /** Start talking. Live first; the classic loop if live cannot open. Called
   * straight from the button's click so the audio can start on Safari. */
  function startVoice() {
    setVoiceLive(true);
    setVoiceEngine("live");
    setHeard(null);
    const history = messages
      .map((message) => ({
        role: message.role === "user" ? ("user" as const) : ("assistant" as const),
        text: message.parts
          .filter((part): part is { type: "text"; text: string } => part.type === "text")
          .map((part) => part.text)
          .join(" "),
      }))
      .filter((turn) => turn.text.trim());
    void live.start({ language, history }).then((result) => {
      if (result !== "fallback" || !voiceLiveRef.current) return;
      console.warn("live voice unavailable; using the classic voice loop");
      setVoiceEngine("classic");
      void voice.start();
    });
  }

  const busy = status === "submitted" || status === "streaming";
  // The transcript callback closes over its first render; a ref keeps it
  // honest about whether a request is already in flight.
  const busyRef = useRef(false);
  busyRef.current = busy;
  const last = messages.at(-1);
  const answerStarted =
    last?.role === "assistant" &&
    last.parts.some((part) => part.type === "text" && part.text.length > 0);
  const pending = busy && !answerStarted;
  const trialExhausted =
    !authenticated && /trial_exhausted/.test(error?.message ?? "");

  // One value for what the voice loop is doing, so the voice screen, the
  // microphone button and the status line cannot describe it differently.
  const phase = voicePhase({
    live: voiceLive,
    listenState: voice.state,
    hearing: voice.hearing,
    replying: busy,
    answerStarted,
    speaking: tts.speaking,
    loadingAudio: tts.loading,
  });

  /** Leave the spoken conversation and hand the student their transcript.
   *
   * Nothing about the conversation itself ends here: every spoken turn was
   * written to the same conversation as a typed one while the voice screen
   * was up, so this only puts the transcript back on screen — at the bottom,
   * where the newest turn is. */
  function endVoice() {
    setVoiceLive(false);
    live.stop();
    voice.cancel();
    tts.stop();
    setHeard(null);
    // After the transcript has been rendered again, not before it.
    requestAnimationFrame(() => scroll.scrollToBottom());
  }

  /** Speak the reply while it is still being written.
   *
   * The voice used to start at onFinish, which is by definition the moment
   * generation ends — so a spoken turn spent the whole of generation in
   * silence and then spent another three seconds in silence having its first
   * clause synthesised. The two are unrelated and both slow, and running them
   * one after the other spends the sum of them.
   *
   * Feeding on every render is safe and is the reason this is so short:
   * `speakAsItArrives` takes clauses by position and only ever sends the ones
   * that have become final since the last call, so handing it the same answer
   * twice sends nothing twice.
   */
  const { speakAsItArrives } = tts;
  useEffect(() => {
    if (!replyShouldSpeak.current) return;
    const reply = messages.at(-1);
    if (reply?.role !== "assistant") return;
    // One reply at a time. The id is pinned on first sight so a late render
    // for a superseded turn cannot append to the queue of the current one.
    if (spokenReplyId.current === null) spokenReplyId.current = reply.id;
    if (spokenReplyId.current !== reply.id) return;
    const text = reply.parts
      .filter((part): part is { type: "text"; text: string } => part.type === "text")
      .map((part) => part.text)
      .join("");
    if (!text.trim()) return;
    speakAsItArrives(text, false);
  }, [messages, speakAsItArrives]);

  // The transcript's message id is only knowable once useChat has added it,
  // so the turn is tagged on the render after it appears.
  useEffect(() => {
    if (!awaitingSpokenId.current) return;
    const spoken = [...messages].reverse().find((message) => message.role === "user");
    if (!spoken) return;
    awaitingSpokenId.current = false;
    setSpokenTurns((all) => new Set(all).add(spoken.id));
  }, [messages]);

  function updateStaged(id: number, patch: Partial<AttachedFile>) {
    setStaged((all) => all.map((f) => (f.id === id ? { ...f, ...patch } : f)));
  }

  /** Files that were pasted or dropped rather than picked. */
  async function takeFiles(files: File[]) {
    setAttachError("");
    if (!authenticated) {
      setAttachError("Sign in to attach photos, screenshots and PDFs.");
      return;
    }
    const problems = await Promise.all(
      files.slice(0, Math.max(0, room)).map((file) =>
        attachFile(file, {
          level,
          onAttached: (added) => setStaged((all) => [...all, added]),
          onUpdate: updateStaged,
        }),
      ),
    );
    setAttachError(
      problems.find(Boolean) ??
        (files.length > room ? `You can send up to ${MAX_FILES} files with one question.` : ""),
    );
  }

  // On the document, not the box: a student who takes a screenshot comes back
  // to a page where nothing has focus, and presses paste.
  const takeFilesRef = useRef(takeFiles);
  takeFilesRef.current = takeFiles;
  useEffect(() => {
    const onPaste = (event: ClipboardEvent) => {
      if (voiceLiveRef.current) return;
      const files = pastedFiles(event.clipboardData);
      if (files.length === 0) return; // text: the box takes it, lines and all
      event.preventDefault();
      composerRef.current?.focus();
      void takeFilesRef.current(files);
    };
    document.addEventListener("paste", onPaste);
    return () => document.removeEventListener("paste", onPaste);
  }, []);

  // As tall as what is in it, up to the limit its class sets, and then it
  // scrolls. Measured from nothing each time, so that it also shrinks.
  useLayoutEffect(() => {
    const box = composerRef.current;
    if (!box) return;
    box.style.height = "auto";
    // Two for the border, which scrollHeight leaves out.
    if (box.scrollHeight > 0) box.style.height = `${box.scrollHeight + 2}px`;
  }, [input, voiceLive]);

  function onComposerKey(event: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key !== "Enter" || event.shiftKey) return;
    // The Enter that accepts a kanji conversion is not a Send. Safari reports
    // it after composing has ended, and 229 is how it marks it.
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    // A phone's keyboard has no Shift+Enter, so there Enter is the new line
    // and the button is what sends.
    if (window.matchMedia?.("(hover: none) and (pointer: coarse)").matches) return;
    submit(event);
  }

  const carriesFiles = (event: React.DragEvent) => event.dataTransfer.types.includes("Files");

  function submit(event: React.SyntheticEvent) {
    event.preventDefault();
    const typed = tidyMessage(input);
    if (busy || stagedReading) return;
    if (!typed && stagedReady.length === 0) return;
    // A file sent on its own goes out as just its name, flagged, so the tutor
    // knows there is no instruction yet and opens the conversation about the
    // file rather than answering a request nobody made.
    const text = typed || stagedReady.map((f) => f.filename).join(", ");
    attachmentOnlyRef.current = !typed;
    newUploadsRef.current = stagedReady.map((f) => f.id);
    setAttachError("");
    if (stagedReady.length > 0) {
      // The files join the transcript just above the question they came
      // with, and join the chat's context from this turn on. Written to the
      // ref as well as to state: the request body reads the ref, and it is
      // built before React has rendered the new state.
      const sent = stagedReady.map((f) => ({ ...f, after: messagesRef.current.length }));
      uploadsRef.current = [...uploadsRef.current, ...sent];
      setUploads(uploadsRef.current);
      setStaged((all) => all.filter((f) => f.status !== "ready"));
    }
    setInput("");
    // Sending is an unambiguous "I am done reading the old thing", so it
    // re-pins the view even if the student had scrolled up.
    scroll.scrollToBottom();
    void sendMessage({ text });
  }

  /** The files that sit after the first `count` messages. A file placed past
   * the end of the transcript sits at the end of it. */
  function uploadCards(count: number) {
    return uploads
      .filter((file) => Math.min(file.after, messages.length) === count)
      .map((file) => (
        <UploadCard
          key={`upload-${file.id}`}
          file={file}
          onRemove={() => {
            setUploads((all) => all.filter((f) => f.id !== file.id));
            void fetch("/api/upload", {
              method: "DELETE",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ id: file.id }),
            });
          }}
        />
      ));
  }

  return (
    <AppShell
      page="chat"
      user={shellUser}
      conversations={conversations}
      fullHeight
      chat={{
        currentId,
        disabled: busy || opening || voiceLive,
        onOpen: (id) => void openConversation(id),
        onPrefetch: (id) => void fetchChat(id),
        onNew: newChat,
        onRename: renameChat,
        onDelete: deleteChat,
      }}
    >
    <div
      className="relative mx-auto flex h-full min-h-0 w-full min-w-0 max-w-3xl flex-1 flex-col"
      // Taken over the whole chat, because nobody aims at a text box. And
      // always taken, even when the file is then refused: left to itself the
      // browser opens a dropped file in place of the page.
      onDragOver={(event) => {
        if (!carriesFiles(event)) return;
        event.preventDefault();
        if (!voiceLive) setDragging(true);
      }}
      onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false);
      }}
      onDrop={(event) => {
        if (!carriesFiles(event)) return;
        event.preventDefault();
        setDragging(false);
        if (!voiceLive) void takeFiles([...event.dataTransfer.files]);
      }}
    >
      {dragging && (
        <div className="pointer-events-none absolute inset-2 z-10 flex items-center justify-center rounded-2xl border-2 border-dashed border-stone-400 bg-white/90 text-sm font-medium text-stone-700">
          Drop photos, screenshots or PDFs here
        </div>
      )}
      {/* While a spoken conversation is running, voice takes the screen. The
          transcript is still being written underneath — every turn goes to the
          same conversation — and comes back whole when the student finishes. */}
      {voiceLive ? (
        <VoiceSession
          phase={engine === "live" ? live.phase : phase}
          level={engine === "live" ? live.level : voice.level}
          language={language}
          heard={engine === "live" ? live.heard : heard}
          error={engine === "live" ? live.error : voice.error}
          realtime={engine === "live"}
          secondsLeft={engine === "live" ? live.secondsLeft : null}
          errorDetail={engine === "live" ? live.notice : null}
          onEnd={endVoice}
          onInterrupt={engine === "live" ? live.interrupt : tts.stop}
        />
      ) : (
      <div ref={scroll.ref} className="relative flex-1 space-y-4 overflow-y-auto px-4 py-6">
        {messages.length === 0 && uploads.length === 0 && (
          <div className="mx-auto mt-16 max-w-xl text-center text-stone-500">
            <p className="text-xl font-medium text-stone-700">
              {firstName
                ? `Welcome to ChatTobira, ${firstName}!`
                : "Welcome to ChatTobira"}
            </p>
            <p lang="ja" className="mt-1 text-lg">
              {firstName
                ? `${firstName}さん、ChatTobiraへようこそ！`
                : "ChatTobiraへようこそ"}
            </p>
            <p className="mt-4 text-sm leading-relaxed">
              ChatTobira is built to help you with your Japanese homework and
              any question from Foundation 1 &amp; 2, Foundation 3, and
              Intermediate grammar and kanji, as well as your other class
              materials at Ritsumeikan Asia Pacific University (APU). Because
              these materials are copyright-protected, ChatTobira is open only
              to APU students.
            </p>
            <p className="mt-2 text-sm leading-relaxed">
              You are welcome to take notes or save your own study materials
              for personal review later.
            </p>
            {!authenticated && (
              <p className="mt-3 text-xs text-stone-400">
                You can try {TRIALS.chat.limit} questions free — after that,
                create a free account.
              </p>
            )}
          </div>
        )}

        {uploadCards(0)}
        {messages.map((message, index) => {
          const meta = (message.metadata ?? {}) as MessageMeta;
          return (
            <Fragment key={message.id}>
            <div
              className={
                message.role === "user"
                  ? "ml-auto max-w-[85%] break-words rounded-2xl rounded-br-sm bg-stone-900 px-4 py-2.5 text-sm text-white"
                  // Wider than a question bubble: an answer carries word
                  // lists and conjugation tables, and two columns of
                  // vocabulary inside 85% of the column wrap to shreds.
                  : "max-w-[95%] break-words rounded-2xl rounded-bl-sm border border-stone-200 bg-white px-4 py-3 text-sm shadow-sm"
              }
            >
              {message.role === "user" && spokenTurns.has(message.id) && (
                // What the app heard, shown as what it heard it as. A
                // mishearing is the student's to catch, and they can only
                // catch it if it is on the screen.
                <p className="mb-1 flex items-center gap-1 text-[11px] text-white/60">
                  <MicGlyph />
                  spoken
                </p>
              )}
              {message.parts.map((part, index) =>
                part.type === "text" ? (
                  message.role === "assistant" ? (
                    // Laid out like a page of the textbook. A question is
                    // the student's own words and stays exactly as typed.
                    <Answer key={index} text={part.text} />
                  ) : (
                    <p key={index} className="whitespace-pre-wrap leading-relaxed">
                      {part.text}
                    </p>
                  )
                ) : null,
              )}
              {message.role === "assistant" && !busy && (
                <div className="mt-1 flex flex-wrap items-center gap-2">
                  <SpeakButton
                    text={message.parts
                      .filter((part): part is { type: "text"; text: string } => part.type === "text")
                      .map((part) => part.text)
                      .join("")}
                    tts={tts}
                  />
                  {message.id === messages.at(-1)?.id && (
                    <FeedbackButtons conversationId={meta.conversationId} />
                  )}
                </div>
              )}
            </div>
            {uploadCards(index + 1)}
            </Fragment>
          );
        })}

        {pending && <Thinking />}

        {error && !trialExhausted && (
          <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-2 text-sm text-red-700">
            {failureMessage(error.message)}
          </div>
        )}
      </div>
      )}

      {/* Only while they have scrolled away from it. A button that is always
          there is a button that means nothing. */}
      {!voiceLive && !scroll.pinned && messages.length > 0 && (
        <div className="pointer-events-none relative">
          <button
            type="button"
            onClick={() => scroll.scrollToBottom("smooth")}
            className="pointer-events-auto absolute bottom-2 left-1/2 -translate-x-1/2 rounded-full border border-stone-300 bg-white px-4 py-1.5 text-xs font-medium text-stone-600 shadow-md hover:bg-stone-100"
          >
            Jump to latest ↓
          </button>
        </div>
      )}

      {trialExhausted ? (
        <div className="border-t border-stone-200 bg-white px-4 py-5">
          <div className="mx-auto max-w-sm">
            <AuthPrompt message="You are out of free trial. Create an account or sign in to keep studying." />
          </div>
        </div>
      ) : (
        <form
          onSubmit={submit}
          className="border-t border-stone-200 bg-white px-4 py-3"
        >
          {!voiceLive && staged.length > 0 && (
            <ul aria-label="Attached files" className="mb-2 flex flex-wrap gap-2">
              {staged.map((file) => (
                <PendingFile
                  key={file.id}
                  file={file}
                  onRemove={() => {
                    setStaged((all) => all.filter((f) => f.id !== file.id));
                    // Unsent, so there is no chat to take it out of; the file
                    // itself is kept for the admin like every upload.
                    void fetch("/api/upload", {
                      method: "DELETE",
                      headers: { "Content-Type": "application/json" },
                      body: JSON.stringify({ id: file.id }),
                    }).catch(() => {});
                  }}
                />
              ))}
            </ul>
          )}

          {!voiceLive && attachError && (
            <p role="alert" className="mb-2 text-xs text-red-700">
              {attachError}
            </p>
          )}

          {/* On a phone the box has a row to itself: beside three buttons it
              was four words wide, which is no way to write a paragraph. */}
          <div className="flex flex-wrap items-end gap-2 sm:flex-nowrap">
          <textarea
            ref={composerRef}
            rows={1}
            value={input}
            onKeyDown={onComposerKey}
            title="Enter to send, Shift+Enter for a new line"
            onChange={(e) => {
              setInput(e.target.value);
              // Typing IS the switch back to text: the loop stops listening
              // and stops talking, and the conversation carries on unbroken —
              // same conversation, same history, now on the screen.
              if (e.target.value && voiceLiveRef.current) endVoice();
            }}
            placeholder={
              voiceLive
                ? "話しかけてください — or type to switch back"
                : "質問をどうぞ — ask in Japanese or English"
            }
            // min-w-0 because flex-1 alone does not let an input shrink: a
            // flex item's min-width defaults to auto, and for an input that
            // resolves to its own intrinsic width, around 208px. On a phone
            // signed in — where the upload and microphone buttons sit in this
            // row too — that held the row 16px wider than the screen and
            // pushed Send off the right edge.
            className="max-h-48 min-w-0 flex-1 basis-full resize-none sm:basis-0 overflow-y-auto rounded-xl border border-stone-300 px-4 py-2.5 text-sm outline-none focus:border-stone-500"
          />
          {/* Everything except the input is hidden while a spoken
              conversation is running. The controls that matter then are on the
              voice screen; these would be a second set of them competing for
              the same attention. The input stays because typing into it is how
              a student goes back to writing. */}
          {authenticated && !voiceLive && (
            <UploadButton
              defaultLevel={level}
              disabled={busy}
              room={room}
              onAttached={(file) => setStaged((all) => [...all, file])}
              onUpdate={updateStaged}
            />
          )}
          {authenticated && !voiceLive && (
            <VoiceInput
              voice={voice}
              live={voiceLive}
              onLiveChange={setVoiceLive}
              replying={busy}
              speaking={tts.speaking}
              onStopSpeaking={tts.stop}
              onStart={startVoice}
            />
          )}
          {!voiceLive && (
            <button
              type="submit"
              disabled={busy || stagedReading || (tidyMessage(input) === "" && stagedReady.length === 0)}
              title={stagedReading ? "Wait until your file has been read" : undefined}
              className="ml-auto shrink-0 rounded-xl bg-stone-900 px-5 py-2.5 text-sm font-medium text-white hover:bg-stone-700 disabled:opacity-50 sm:ml-0"
            >
              {busy ? "…" : "Send"}
            </button>
          )}
          </div>
        </form>
      )}
    </div>
    </AppShell>
  );
}

/** The first thing the student asked, which names a new chat in the list —
 * the same sixty characters the server titles it with. */
function firstQuestion(messages: UIMessage[]): string | undefined {
  const first = messages.find((m) => m.role === "user");
  return first?.parts
    .filter((part): part is { type: "text"; text: string } => part.type === "text")
    .map((part) => part.text)
    .join(" ");
}

/** What to show the student when a turn fails.
 *
 * The route names every failure it can and sends its own sentence with it, so
 * those words win: a provider with no credit left and a model that was busy
 * for a moment are not the same news, and both used to arrive here as the same
 * four words with an invitation to retry. useChat hands over the response body
 * as the error message, which is where that sentence is. */
function failureMessage(raw: string): string {
  try {
    const body = JSON.parse(raw) as { message?: string };
    if (body.message) return body.message;
  } catch {
    /* Not JSON — a gateway's own error page, or a dropped connection. */
  }
  return /quota/i.test(raw)
    ? "You have used your questions and practice tests for now. More are available within 5 hours."
    : "Something went wrong answering that. Please try again.";
}

/** A file the student added, shown in the transcript as their own turn: the
 * page is part of the conversation, not something parked beside it. */
function UploadCard({
  file,
  onRemove,
}: {
  file: ChatUpload;
  onRemove: () => void;
}) {
  const failed = file.status === "failed";
  const state =
    file.status === "uploading"
      ? "Uploading…"
      : file.status === "reading"
        ? "Reading…"
        : failed
          ? (file.detail ?? "Could not be read")
          : (file.detail ?? "Ready — ask about it");
  return (
    <div className="ml-auto flex w-fit max-w-[85%] min-w-0 flex-col items-end gap-1.5">
    {file.status === "ready" && file.preview && (
      <a
        href={`/api/upload/view?id=${file.id}`}
        target="_blank"
        rel="noopener noreferrer"
        aria-label={`View ${file.filename}`}
      >
        <FilePicture
          src={file.preview}
          className="max-h-64 max-w-full rounded-2xl border border-stone-200 object-contain"
        />
      </a>
    )}
    <div
      className={`flex w-fit max-w-full min-w-0 items-center gap-3 rounded-2xl rounded-br-sm border px-3 py-2.5 text-sm shadow-sm ${
        failed ? "border-red-200 bg-red-50 text-red-800" : "border-stone-200 bg-white text-stone-800"
      }`}
    >
      <span
        className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-lg ${
          failed ? "bg-red-100 text-red-600" : "bg-stone-100 text-stone-500"
        }`}
        aria-hidden="true"
      >
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
          <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" />
          <path d="M14 3v5h5" />
        </svg>
      </span>
      <span className="min-w-0">
        {file.status === "ready" ? (
          // Opens in a new tab, in the browser's own viewer: the view route
          // hands back a short-lived link that Storage serves inline.
          <a
            href={`/api/upload/view?id=${file.id}`}
            target="_blank"
            rel="noopener noreferrer"
            title={`Open ${file.filename}`}
            className="block truncate font-medium underline decoration-stone-300 underline-offset-2 hover:decoration-stone-700"
          >
            {file.filename}
          </a>
        ) : (
          <span className="block truncate font-medium">{file.filename}</span>
        )}
        <span className={`block text-xs ${failed ? "text-red-700" : "text-stone-500"}`}>
          {file.status === "ready" && !file.detail ? "Ready — tap to view, or ask about it" : state}
        </span>
      </span>
      <button
        type="button"
        aria-label={`Remove ${file.filename} from this chat`}
        title="Remove from this chat"
        onClick={onRemove}
        className="shrink-0 self-start text-stone-400 hover:text-stone-700"
      >
        ×
      </button>
    </div>
    </div>
  );
}

/** The picture itself, so a student can see which screenshot is which. Shows
 * the fallback, or nothing, when this browser cannot draw it: only Safari
 * draws an iPhone's .heic. */
function FilePicture({
  src,
  className,
  fallback = null,
}: {
  src: string;
  className: string;
  fallback?: React.ReactNode;
}) {
  const [broken, setBroken] = useState(false);
  if (broken) return fallback;
  return (
    // Not next/image: these are private, short-lived and already small.
    // eslint-disable-next-line @next/next/no-img-element
    <img src={src} alt="" className={className} onError={() => setBroken(true)} />
  );
}

/** A file waiting in the composer to go out with the next question. */
function PendingFile({ file, onRemove }: { file: AttachedFile; onRemove: () => void }) {
  const reading = file.status === "uploading" || file.status === "reading";
  const failed = file.status === "failed";
  const icon = (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="shrink-0">
      <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" />
      <path d="M14 3v5h5" />
    </svg>
  );
  return (
    <li
      className={`flex max-w-full min-w-0 items-center gap-2 rounded-xl border px-2.5 py-1.5 text-xs ${
        failed ? "border-red-200 bg-red-50 text-red-800" : "border-stone-200 bg-stone-50 text-stone-700"
      }`}
    >
      {file.preview ? (
        <FilePicture
          src={file.preview}
          className="h-10 w-10 shrink-0 rounded-lg object-cover"
          fallback={icon}
        />
      ) : (
        icon
      )}
      <span className="min-w-0 truncate font-medium">{file.filename}</span>
      <span className={`shrink-0 ${failed ? "text-red-700" : "text-stone-500"}`}>
        {file.status === "uploading"
          ? "uploading…"
          : file.status === "reading"
            ? "reading…"
            : failed
              ? (file.detail ?? "could not be read")
              : (file.detail ?? "ready")}
      </span>
      {reading && (
        <span
          aria-hidden="true"
          className="h-3 w-3 shrink-0 animate-spin rounded-full border-2 border-stone-300 border-t-stone-600 motion-reduce:animate-none"
        />
      )}
      <button
        type="button"
        onClick={onRemove}
        aria-label={`Remove ${file.filename}`}
        className="shrink-0 text-stone-400 hover:text-stone-700"
      >
        ×
      </button>
    </li>
  );
}

/** A small mic glyph for the "this turn was spoken" label. */
function MicGlyph() {
  return (
    <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" aria-hidden="true">
      <rect x="9" y="2" width="6" height="12" rx="3" />
      <path d="M5 11a7 7 0 0 0 14 0M12 18v3" />
    </svg>
  );
}

/** Play any answer aloud, whether or not it arrived by voice.
 *
 * Separate from the conversation loop on purpose: a student reading a written
 * explanation often wants to HEAR the Japanese in it — that is most of what
 * listening practice is — and they should not have to re-ask by voice to get
 * it. The button is also the manual control the auto-play needs to be
 * acceptable: anything that starts talking on its own must be stoppable.
 */
function SpeakButton({
  text,
  tts,
}: {
  text: string;
  tts: ReturnType<typeof useTextToSpeech>;
}) {
  if (!text.trim()) return null;
  const busy = tts.speaking || tts.loading;
  return (
    <button
      type="button"
      onClick={() => (busy ? tts.stop() : void tts.speak(text))}
      className="flex items-center gap-1 rounded-lg px-1.5 py-1 text-xs text-stone-400 hover:bg-stone-100 hover:text-stone-700"
      aria-label={busy ? "Stop reading this answer" : "Read this answer aloud"}
      title={busy ? "Stop" : "Read aloud"}
    >
      {busy ? (
        <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
          <rect x="5" y="5" width="14" height="14" rx="2" />
        </svg>
      ) : (
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M11 5 6 9H2v6h4l5 4V5Z" />
          <path d="M15.5 8.5a5 5 0 0 1 0 7" />
        </svg>
      )}
      {busy ? "Stop" : "Listen"}
    </button>
  );
}
