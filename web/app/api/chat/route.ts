import { createDeepSeek } from "@ai-sdk/deepseek";
import { createGroq } from "@ai-sdk/groq";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import {
  convertToModelMessages,
  createUIMessageStreamResponse,
  streamText,
  type UIMessage,
  type ModelMessage,
  type UIMessageChunk,
} from "ai";
import { z } from "zod";

import { exhaustedMessage, spendAllowance } from "@/lib/allowance";
import { withoutLanguageRequest } from "@/lib/language";
import { conversationState, languageModeFor } from "@/lib/conversation";
import { routeModels, routeReason } from "@/lib/router";
import { conversationKey, recallContext, rememberContext } from "@/lib/recent-context";
import { pageSpellings } from "@/lib/pages";
import { isPermanentRefusal, PROVIDER_REFUSED_TEXT } from "@/lib/provider-refusal";
import { contextSizeFor } from "@/lib/intent";
import { aspectOf, wantsEverything } from "@/lib/topics";
import { tidyMessage, titleFrom, turnRows } from "@/lib/history";
import { contextBlock, recentTurns, systemPrompt, type AttachedUpload } from "@/lib/prompt";
import {
  acceptBudgetMs,
  estimateTokens,
  firstAnswerChunk,
  noteProviderFailure,
  noteProviderSuccess,
  withDeadline,
} from "@/lib/providers";
import { serviceClient } from "@/lib/supabase/service";
import { Stopwatch } from "@/lib/timing";
import { trialCookie, trialUsed, TRIALS } from "@/lib/trial";
import {
  broadenQuery,
  buildCitations,
  embedQuery,
  grammarPatterns,
  isThinResult,
  resolveQuery,
  retrieve,
  retrieveByTopic,
  retrieveByKeywords,
  retrieveByPage,
  retrieveExact,
  selectContext,
  tokensForQuery,
  type Citation,
  type RetrievedChunk,
  type StudyScope,
  type Turn,
} from "@/lib/retrieval";
import { createClient, isSupabaseConfigured } from "@/lib/supabase/server";
import { UPLOAD_BUCKET } from "@/lib/uploads";

export const maxDuration = 60;

/** The options `toUIMessageStream` takes, named so they can be built once per
 * tier instead of inline — the metadata has to name the model that answered,
 * and which model that is, is only known inside the cascade. */
type StreamOptions = NonNullable<
  Parameters<ReturnType<typeof streamText>["toUIMessageStream"]>[0]
>;

const BodySchema = z.object({
  messages: z.array(z.custom<UIMessage>()),
  scope: z
    .object({
      level: z.enum(["F2", "F3", "INT"]).optional(),
      topic: z.string().regex(/^T\d{1,2}$/).optional(),
    })
    .default({}),
  conversationId: z.number().int().positive().optional(),
  // What to call the chat if this turn starts one. Speaking practice names
  // each call for when it happened ("Speaking practice 11/12 14:05"); left
  // out, a chat is named for its first question as it always was.
  title: z.string().trim().min(1).max(60).optional(),
  // Files the student attached to this turn. Their extracted text becomes
  // context; the files themselves never leave Storage.
  uploadIds: z.array(z.number().int().positive()).max(4).optional(),
  // Of those, the ones that came with this very message, which is what "this"
  // means in it; and the ones recent enough to be worth looking at again.
  newUploadIds: z.array(z.number().int().positive()).max(4).optional(),
  viewUploadIds: z.array(z.number().int().positive()).max(4).optional(),
  // The student sent a file and wrote nothing. Their message is just the
  // file's name, so the tutor is told there is no instruction to follow and
  // the corpus is searched with what the file says rather than what it is
  // called.
  attachmentOnly: z.boolean().optional(),
  // Set when the turn arrived by voice. It changes the SHAPE of the reply —
  // a conversation partner rather than a tutor writing an explanation — and
  // nothing else: the same retrieval, the same conversation, the same
  // history, so a spoken turn and a typed one sit in one thread.
  speaking: z
    .object({
      mode: z.enum(["free", "topic", "roleplay", "grammar"]).default("free"),
      level: z.enum(["F2", "F3", "INT"]).nullable().optional(),
      subject: z.string().trim().max(120).optional(),
    })
    .optional(),
});

/** The most of a message that is searched with. */
const MAX_SEARCH_CHARS = 1_500;

/** How much of an attached file goes into the search: its title, its
 * instructions, its first questions. */
const FILE_SEARCH_CHARS = 800;

/** The most that is sent to the model as files, before base64 adds a third.
 * The Worker holds all of it in memory at once. */
const MAX_VIEW_BYTES = 9 * 1024 * 1024;

/** What one image adds to the prompt. Measured: about 1,100 tokens. */
const FILE_TOKENS = 1_200;

function rawText(message: UIMessage): string {
  return message.parts
    .filter((p): p is { type: "text"; text: string } => p.type === "text")
    .map((p) => p.text)
    .join("\n");
}

function textOf(message: UIMessage): string {
  return rawText(message).trim();
}

/** The conversation, flattened to what retrieval and the language rule read. */
function turnsOf(messages: UIMessage[]): Turn[] {
  return messages.map((m) => ({ role: m.role, text: textOf(m) }));
}

export async function POST(request: Request) {
  // Fail closed and name the problem, the way middleware does for every
  // non-public route. createClient() throws on construction without
  // credentials, and that throw is outside any try here.
  if (!isSupabaseConfigured()) {
    return Response.json({ error: "supabase_not_configured" }, { status: 503 });
  }

  // The body is parsed before anything reaches the network, because the
  // question inside it is what the embedding call needs and that call is the
  // longest single hop in the route. Firing it here rather than after
  // authentication lets the two overlap instead of queueing.
  const clock = new Stopwatch();
  const parsed = BodySchema.safeParse(await request.json());
  if (!parsed.success) {
    return Response.json({ error: "bad_request" }, { status: 400 });
  }
  const { messages, scope, uploadIds, speaking } = parsed.data;
  const newUploads = new Set(parsed.data.newUploadIds);
  const viewUploads = new Set([...newUploads, ...(parsed.data.viewUploadIds ?? [])]);
  const attachmentOnly = Boolean(parsed.data.attachmentOnly && uploadIds?.length);
  let { conversationId } = parsed.data;

  // Retrieval used to search on the last message alone, so "what about the
  // past tense?" searched the textbooks for those five words. The model was
  // given the whole conversation and the corpus was searched for a fragment
  // of it, which is how a student ends up asking the same thing three times.
  const turns = turnsOf(messages);
  // The conversation, before anything is stripped out of it: an explicit
  // "let's speak Japanese" is exactly the phrase `withoutLanguageRequest`
  // removes, so reading the language off the cleaned turns would read it off
  // turns with the request deleted.
  const conversation = conversationState(turns, { spoken: Boolean(speaking) });
  const language = languageModeFor(conversation.language, Boolean(speaking));
  let query = resolveQuery(
    turns.map((t) =>
      t.role === "user" ? { ...t, text: withoutLanguageRequest(t.text) } : t,
    ),
  );
  // What the student wrote, as they wrote it. The query has had its request
  // for a language taken out and its lines run together, which is right for a
  // search and wrong for the record: a chat reopened the next day showed
  // their pasted paragraphs as one, with words missing.
  const question = tidyMessage(
    messages.filter((message) => message.role === "user").map(rawText).at(-1) ?? "",
  );
  // A question that arrives with a file is about the file, not about whatever
  // the chat was on before it. Read as a follow-up, "what does this say?"
  // searched the books for the previous question.
  const broughtFile = newUploads.size > 0;
  if (broughtFile) query = { ...query, isFollowUp: false, text: query.asked };
  // Long enough for any question, and for the opening of whatever was pasted
  // under one. The whole of a pasted essay searches for nothing in particular.
  query = { ...query, text: query.text.slice(0, MAX_SEARCH_CHARS) };
  if (!question) {
    return Response.json({ error: "empty_question" }, { status: 400 });
  }

  if (!process.env.GOOGLE_API_KEY || !process.env.GROQ_API_KEY) {
    // Misconfiguration must be nameable from the outside, not a bare 500.
    return Response.json({ error: "model_keys_not_configured" }, { status: 503 });
  }

  // Small talk skips the whole retrieval stack — no embedding round-trip, no
  // cache probe, no vector search. Faster first token, and no absurd
  // textbook citation under "hello".
  // What this turn is for, and therefore whether it needs the corpus at all.
  // Retrieval used to be unconditional, which cost a casual spoken sentence
  // ten seconds: it searched every book, filled the prompt with 8,000
  // characters of textbook, and pushed the request past the fast model's
  // ceiling so the slow tier had to answer it.
  // Classified once, on the whole conversation, rather than twice on the same
  // sentence: the state above already asked this question and asking it again
  // would be a second answer free to disagree with the first.
  const intent = conversation.intent;
  // A turn that continues the exchange is answerable from the exchange. The
  // corpus is for turns that reach outside it — and a follow-up that DOES
  // need the corpus still says so through its own intent, so this only ever
  // silences retrieval for "なるほど", "why?", "say that again".
  // A file sent with no message always reaches for the corpus: its name
  // classifies as nothing, but its contents are coursework.
  let trivial = !intent.needsRetrieval && !attachmentOnly;
  // When the question arrived, so the stored turn keeps its real order even
  // though it is written after the answer has finished streaming.
  const askedAt = new Date().toISOString();

  /** Why the last embedding call failed, if one did. */
  let embedFailure: string | null = null;
  const noteEmbedFailure = (error: unknown): null => {
    embedFailure = error instanceof Error ? error.message : String(error);
    console.error("chat embed failed:", embedFailure);
    return null;
  };
  // In flight while the auth round trip below happens. Nothing about an
  // embedding depends on who is asking; the only cost of starting early is
  // one wasted embed when a trial visitor turns out to be past their limit,
  // paid on the highest-quota model in the stack.
  // Embedded on the RESOLVED query, so a follow-up searches the corpus for
  // what it is actually about rather than for the pronoun it was typed with.
  // A file sent on its own is embedded once its text is in hand, below.
  //
  // The failure is swallowed so a dead embedding cannot take the request down
  // with it: the corpus is then searched by its words instead (see
  // keywordOnly below). The reason is kept for the log.
  const embedding = trivial || attachmentOnly || broughtFile
    ? Promise.resolve(null)
    : clock.time("embed", embedQuery(query.text).catch(noteEmbedFailure));

  const supabase = await createClient();
  let user = null;
  try {
    ({
      data: { user },
    } = await supabase.auth.getUser());
  } catch {
    // Auth backend unreachable is indistinguishable from signed out for the
    // caller, and must never surface as a 500.
  }
  // Anonymous visitors get a short trial; past it, the client shows sign-in.
  let setCookie: string | null = null;
  if (!user) {
    const used = trialUsed(request, "chat");
    if (used >= TRIALS.chat.limit) {
      return Response.json({ error: "trial_exhausted" }, { status: 401 });
    }
    setCookie = trialCookie("chat", used + 1);
  }

  /** Both message rows for this turn, written once the answer is complete.
   *
   * Neither row is on the path to a first token: nothing the student sees
   * depends on them, and inserting the question before answering it only
   * spent a round trip in front of the model. One statement for the pair
   * costs one round trip instead of two, and the explicit timestamps keep
   * the question ahead of its answer in history. */
  async function persistTurn(
    answer: string,
    citations: Citation[],
    model: string,
  ): Promise<void> {
    if (!conversationId || !answer) return;
    // A file added to a chat belongs to it, so reopening the chat brings the
    // file back. Only files not yet claimed: an upload stays with the chat it
    // was first used in. Unchecked — before migration 0013 the column does
    // not exist, and the turn must still be saved.
    const linkUploads =
      uploadIds && uploadIds.length > 0
        ? Promise.resolve(
            supabase
              .from("uploads")
              .update({ conversation_id: conversationId })
              .in("id", uploadIds)
              .is("conversation_id", null),
          ).catch(() => undefined)
        : undefined;
    const { error: saveError } = await supabase.from("messages").insert(
      turnRows({
        conversationId,
        question,
        askedAt,
        answer,
        answeredAt: new Date().toISOString(),
        citations,
        model,
      }),
    );
    // Checked, and said out loud. It used to be neither, and every turn
    // failed to save for as long as nobody looked: a chat that reopens empty
    // is what a silently failed write looks like from the student's side.
    if (saveError) {
      console.error(`chat turn not saved to conversation ${conversationId}: ${saveError.message}`);
    }
    await linkUploads;
  }

  // Signed-in students read under their own RLS; trial visitors read through
  // the service client. A trial without the service key still answers, just
  // ungrounded — a degraded taster beats an error page.
  const db = user ? supabase : serviceClient();

  // Everything the answer is waiting on runs concurrently instead of as a
  // waterfall: at ~100ms per Supabase round trip and 200–400ms for an
  // embedding, this is the cheapest half-second of first-token latency in
  // the route.
  //
  // The conversation row is the one write that cannot wait — its id rides
  // out with the answer's metadata, and the client needs it to keep the next
  // turn in the same conversation.
  const ensureConversation = async (): Promise<number | undefined> => {
    if (!user || conversationId) return conversationId;
    const { data: conversation } = await supabase
      .from("conversations")
      .insert({ user_id: user.id, scope, title: parsed.data.title ?? titleFrom(question) })
      .select("id")
      .single();
    return (conversation as { id: number } | null)?.id;
  };

  // Files the student attached to this turn. Read under their own RLS, so
  // one student can never attach another's upload by guessing an id.
  interface Attached extends AttachedUpload {
    id: number;
    contentType: string;
    size: number;
    path: string;
  }
  const fetchAttached = async (): Promise<Attached[]> => {
    if (!user || !uploadIds || uploadIds.length === 0) return [];
    const { data: rows } = await supabase
      .from("uploads")
      .select("id, filename, extracted, content_type, size_bytes, storage_path")
      .in("id", uploadIds)
      .not("extracted", "is", null);
    return (
      (rows ?? []) as {
        id: number;
        filename: string;
        extracted: string;
        content_type: string;
        size_bytes: number;
        storage_path: string;
      }[]
    )
      .map((r) => ({
        id: r.id,
        filename: r.filename,
        extracted: r.extracted,
        contentType: r.content_type,
        size: r.size_bytes,
        path: r.storage_path,
        isNew: newUploads.has(r.id),
      }))
      // The database returns them in no order at all. The ones this message
      // brought come first, in the order they were attached — "the second
      // photo" — and then the rest, newest first.
      .sort((a, b) =>
        a.isNew !== b.isNew ? (a.isNew ? -1 : 1) : a.isNew ? a.id - b.id : b.id - a.id,
      );
  };

  /** The files themselves, for the model that can look at them. The text taken
   * from a page is most of it and never quite all of it: which word is
   * circled, what the picture shows, the scribble in the margin. Never worth
   * failing an answer over — without them it is answered from the text. */
  const fetchFiles = async (
    files: Attached[],
  ): Promise<{ filename: string; mediaType: string; data: Uint8Array }[]> => {
    const service = serviceClient();
    if (!service || speaking) return [];
    let room = MAX_VIEW_BYTES;
    const wanted = files.filter((file) => {
      if (!viewUploads.has(file.id) || file.size > room) return false;
      room -= file.size;
      return true;
    });
    const got = await Promise.all(
      wanted.map(async (file) => {
        try {
          const { data: blob } = await withDeadline(
            service.storage.from(UPLOAD_BUCKET).download(file.path),
            4_000,
            "file_timeout",
          );
          if (!blob || blob.size === 0) return null;
          return {
            filename: file.filename,
            mediaType: file.contentType,
            data: new Uint8Array(await blob.arrayBuffer()),
          };
        } catch (error) {
          console.error(
            `chat: upload ${file.id} could not be opened to look at:`,
            error instanceof Error ? error.message : error,
          );
          return null;
        }
      }),
    );
    return got.filter((file) => file !== null);
  };

  // Atomic in SQL, so parallel requests cannot double-spend. An exhausted
  // student still costs zero GENERATION calls — the embedding may have been
  // spent by the time the verdict lands, which trades a cheap, high-quota
  // call in the rare exhausted case for latency in the common one. Trial
  // visitors are metered by the cookie above instead.
  const checkQuota = async (): Promise<Response | null> => {
    if (!user) return null;
    // One of the student's 20 requests for this five-hour window.
    const spent = await spendAllowance(supabase, "chat", 1);
    if (spent.ok) return null;
    if (!spent.exhausted) {
      return Response.json({ error: "quota_check_failed" }, { status: 500 });
    }
    return Response.json(
      {
        error: "quota_exhausted",
        resetsAt: spent.resetsAt,
        message: exhaustedMessage("chat", spent.resetsAt),
      },
      { status: 429 },
    );
  };

  const [persistedId, quotaVerdict, earlyVector, attached] = await clock.time(
    "session",
    Promise.all([ensureConversation(), checkQuota(), embedding, fetchAttached()]),
  );
  conversationId = persistedId ?? conversationId;
  if (quotaVerdict) return quotaVerdict;
  // Started now so that it overlaps the search instead of following it.
  const opening = fetchFiles(attached);

  /** What the ranked search looks for, which is the question unless a file
   * came with it. */
  let searchText = query.text;
  // Search the corpus with what the file says. Its opening lines — a
  // worksheet's title, its instructions, its first questions — name the
  // topic and the grammar far better than "IMG_2041.jpg" does.
  let fileVector: number[] | null = null;
  if (attachmentOnly || broughtFile) {
    const fileText = attached
      .filter((upload) => attachmentOnly || upload.isNew)
      .map((upload) => upload.extracted.slice(0, FILE_SEARCH_CHARS))
      .join(" ")
      .replace(/[#*|>`_-]+/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, FILE_SEARCH_CHARS);
    // What was asked leads, when something was: "explain this" finds nothing
    // by itself, and with the page beside it finds the grammar on the page.
    const search = attachmentOnly ? fileText : `${query.text}\n${fileText}`.trim();
    if (search) {
      if (attachmentOnly) query = { ...query, text: fileText };
      searchText = search;
      trivial = false;
      fileVector = await clock.time("embed", embedQuery(search).catch(noteEmbedFailure));
    } else {
      // Nothing readable came out of it: answer from the file alone.
      trivial = true;
    }
  }
  const queryVector = fileVector ?? earlyVector;


  // Which conversation's recent grounding to reuse. Available for trial
  // visitors too, who have no conversation row for the id to come from.
  const contextKey = conversationKey(
    conversationId,
    turns.find((turn) => turn.role === "user")?.text ?? "",
  );

  // An answer built from a private file must never enter the shared answer
  // cache: qa_cache is keyed by question embedding and study scope only, so
  // a classmate asking something similar in the same scope would be served
  // the contents of a document they have no right to see. Attachments turn
  // the cache off in both directions for this turn.
  //
  // A resolved follow-up is uncacheable for a second reason: "why?" embeds to
  // roughly the same vector every time anyone types it, so a cache keyed on
  // the question alone would answer this student's "why?" with the answer to
  // a classmate's, from a conversation they never had.
  //
  // Asked for, not found: a file that could not be fetched still means the
  // question was about a file, and "what does this say?" answered without one
  // is the last thing a classmate should be served.
  const cacheable = !uploadIds?.length && !query.isFollowUp;

  let vectorLiteral: string | null = null;
  let chunks: RetrievedChunk[] = [];
  /** The question could not be embedded, so the corpus is searched by its
   * words alone. Only Google can embed a question against this index, and a
   * Google account that cannot pay used to take every course question down
   * with it — "the server's AI service is unavailable" — while the model
   * that writes the answer was working the whole time. A keyword search is a
   * worse search and a far better reply than that. */
  let keywordOnly = false;

  if (!trivial && db) {
    if (queryVector) {
      vectorLiteral = `[${queryVector.join(",")}]`;
    } else {
      keywordOnly = true;
      console.warn(
        `chat: answering from keyword search — ${
          isPermanentRefusal(embedFailure) ? "the embedding provider refused" : "embedding failed"
        }: ${(embedFailure ?? "no reason").slice(0, 200)}`,
      );
    }

    // Cache probe and vector retrieval both need only the embedding, so they
    // run together: a hit discards the retrieval, a miss — the common case as
    // the corpus grows — has its chunks already in hand instead of paying a
    // second round-trip.
    // What the student named by name is looked up literally, alongside the
    // ranked search: a grammar pattern, and a course division. Two arms rank;
    // these two refuse to lose a page. Both search the WHOLE corpus — a
    // division is a fact about the course, not about whichever document the
    // conversation happened to touch first.
    const patterns = grammarPatterns(query.text);
    const divisions = query.topics;
    const aspect = aspectOf(query.text);

    // How many pages of EACH division to bring back. Four was a fixed cap,
    // and for a question naming one topic it was the binding one: the context
    // budget allowed eleven passages and the arm only ever offered four, so
    // "list all the Topic 7 vocabulary" was answered from a quarter of the
    // room it had. Divided among the divisions named, because a seven-topic
    // range wants breadth across them rather than depth in the first.
    const perDivision = Math.max(
      4,
      Math.ceil(
        contextSizeFor(intent.intent, Boolean(speaking), {
          divisions: divisions.length,
          exhaustive: wantsEverything(query.text),
        }) / Math.max(divisions.length, 1),
      ),
    );

    // The page arm. Runs alongside the ranked ones rather than instead of
    // them: a student who names a page usually wants something explained
    // from it, and the explanation may live elsewhere in the book.
    const pageQuery = query.pageQuery;

    const [{ data: cached }, retrieval, exact, byTopic, byPage] = await clock.time(
      "retrieve",
      Promise.all([
      // The cache is keyed by the question's embedding; without one there is
      // nothing to look up, and nothing will be written back either.
      cacheable && vectorLiteral
        ? db.rpc("cache_get", {
            query_embedding: vectorLiteral,
            query_scope: scope,
          })
        : Promise.resolve({ data: null }),
      // More candidates than the prompt can hold, because selectContext
      // below drops what is not about the question and keeps one page per
      // passage. Same round trip either way.
      (queryVector
        ? retrieve(db, queryVector, tokensForQuery(searchText), scope, 14)
        : retrieveByKeywords(db, tokensForQuery(searchText), scope, 14)
      ).then(
        (rows) => ({ ok: true as const, rows }),
        () => ({ ok: false as const, rows: [] as RetrievedChunk[] }),
      ),
      // Best-effort: the ranked arms are the answer's backbone, and a failure
      // in a supplementary arm should cost a page, not the reply.
      retrieveExact(db, patterns).catch(() => [] as RetrievedChunk[]),
      retrieveByTopic(db, divisions, aspect, perDivision).catch(() => [] as RetrievedChunk[]),
      retrieveByPage(db, pageQuery, scope).catch(() => [] as RetrievedChunk[]),
      ]),
    );

    // Semantic cache: 100 students ask the same ~30 grammar questions, and a
    // hit here costs no Groq/Gemini quota at all.
    if (cached && cached.length > 0) {
      const hit = cached[0] as { answer: string; citations: Citation[] };
      await persistTurn(hit.answer, hit.citations, "cache");
      return cachedAnswerResponse(hit.answer, hit.citations, conversationId, setCookie);
    }

    if (!retrieval.ok) {
      return Response.json(
        {
          error: "retrieval_failed",
          message: "The textbook search did not answer just now. Please send your question again.",
        },
        { status: 502 },
      );
    }
    // One entry per chunk: a page can be both the closest match and a literal
    // hit, and the literal flag is the one that matters for selection.
    const merge = (...arms: RetrievedChunk[][]) => {
      const byId = new Map<number, RetrievedChunk>();
      for (const chunk of arms.flat()) {
        if (!byId.has(chunk.chunk_id)) byId.set(chunk.chunk_id, chunk);
      }
      return [...byId.values()];
    };
    // Ordered by how specific the arm is. A page number is the most specific
    // thing a student can say, so those chunks lead — and they carry the
    // exact flag, which is what keeps selectContext from dropping them for
    // scoring below a similarity floor they were never ranked against.
    chunks = merge(byPage, byTopic, exact, retrieval.rows);

    // Nothing convincing came back. A ranked search always returns SOMETHING,
    // so this is the moment the app used to mistake a missed search for a gap
    // in the corpus and tell the student to go and open the book themselves.
    // Instead, ask again in the corpus's own words before drawing any
    // conclusion — one embedding, on the minority of turns that need it.
    // Not without an embedding: the second ask is a second embed, and the
    // provider that refused the first will refuse it too.
    if (!keywordOnly && !broughtFile && !byPage.length && isThinResult(chunks)) {
      const broadened = broadenQuery(query.text, divisions, aspect);
      if (broadened && broadened !== query.text) {
        const retry = await clock.time(
          "broaden",
          embedQuery(broadened)
            .then((vector) => retrieve(db, vector, tokensForQuery(broadened), scope, 14))
            .catch(() => [] as RetrievedChunk[]),
        );
        chunks = merge(byPage, byTopic, exact, retry, retrieval.rows);
      }
    }

    // Still nothing convincing, and the turn continues an exchange that WAS
    // grounded. The pages the last answer was built from are a better guess
    // than a thin search: the student is still asking about the same thing,
    // which is what "follow-up" means. Appended, never prepended — a fresh
    // hit that did convince still outranks it.
    if (conversation.dependsOnHistory && !broughtFile && isThinResult(chunks)) {
      chunks = merge(chunks, recallContext(contextKey));
    }
  }

  // Retrieval was skipped — a conversational turn, an acknowledgement, a
  // request to repeat. That was always right about the SEARCH and wrong about
  // the grounding: the turn before it may have had six passages of textbook
  // in front of the model, and "why?" was answered with none. The pages cost
  // nothing to keep and are exactly what the follow-up is about.
  if (chunks.length === 0 && conversation.dependsOnHistory && !broughtFile) {
    chunks = recallContext(contextKey);
  }

  // What the model actually reads: on topic, one page per passage, closest
  // first. Citations come from that same set rather than from every
  // candidate — a page the answer was never built from is not a page the
  // answer can honestly offer to send the student to.
  // How much the question actually asked for. A span of topics and a request
  // for ALL of something both mean the answer is a list the student will
  // check against their book, and a list cut short is worse than slow.
  const demand = {
    divisions: query.topics.length,
    exhaustive: wantsEverything(query.text),
  };
  const contextLimit = contextSizeFor(intent.intent, Boolean(speaking), demand);
  const context = selectContext(chunks, {
    limit: contextLimit,
    // One book legitimately owns a division-scoped answer; see selectContext.
    // One book owns a division-scoped answer, and "every te-form verb in
    // Foundation 3" is just as much a one-book question without naming a
    // topic at all; only a general question benefits from the spread.
    perDocument: demand.divisions > 0 ? Math.max(4, contextLimit) : demand.exhaustive ? 8 : 3,
    // Keyword hits carry no similarity at all, so the floor that keeps
    // off-topic passages out would keep every one of them out. Their order
    // already says how much of the question each contains.
    ...(keywordOnly ? { minSimilarity: 0 } : {}),
  });
  const citations = buildCitations(context);

  // Kept for the next turn, and it is the SELECTED context rather than every
  // candidate: what the model actually read is what a follow-up to it is
  // about. Costs nothing — these chunks are already in memory and already
  // paid for.
  rememberContext(contextKey, context);

  // Did the page the student named actually make it into what the model
  // reads? Not "was it retrieved" — retrieved and then dropped by the context
  // budget is the same as missing, and the prompt rule that forbids inventing
  // an exercise has to key on what is genuinely there.
  const askedPage = query.pageQuery.pages[0]?.page ?? null;
  const pageInContext =
    askedPage !== null &&
    context.some((chunk) => pageSpellings(askedPage).includes(chunk.book_page ?? ""));

  // Retrieval diagnostics, for the worker log and nobody else. A page query
  // that comes back empty is either an ingestion gap, a metadata problem or a
  // parse failure, and without this the three are indistinguishable from the
  // outside — which is how "I don't have page 85" went unexplained for a
  // page that was indexed correctly the whole time.
  if (askedPage !== null) {
    console.info(
      "page query:",
      JSON.stringify({
        asked: query.asked.slice(0, 120),
        page: askedPage,
        book: query.pageQuery.level ?? scope.level ?? "any textbook",
        sections: query.pageQuery.sections,
        topics: query.topics.map((t) => t.marker),
        pageChunks: chunks.filter((c) =>
          pageSpellings(askedPage).includes(c.book_page ?? ""),
        ).length,
        totalCandidates: chunks.length,
        inContext: pageInContext,
        contextPages: context.map((c) => c.book_page),
      }),
    );
  }

  // Whether the tutor may write questions the student answers on the screen
  // — see questionRules in lib/prompt.ts. On by default, because a student
  // asks to be tested in more ways than a pattern can list: "quiz me", "ask
  // me five", "another one", "harder", "now in Japanese". What the questions
  // ARE is theirs to say; this only decides whether the tutor can write them
  // at all.
  //
  // Off for exactly one case. "The practice questions on p. 122" is a
  // request for what the book prints, and invented questions in its place
  // are indistinguishable from the real exercise to the student revising
  // from them — the failure the page rules above exist to stop.
  const canAskQuestions = askedPage === null;

  const system = `${systemPrompt(scope as StudyScope, {
    language,
    isFollowUp: query.isFollowUp,
    canPointToBook: citations.length > 0,
    hasUploads: attached.length > 0,
    fileWithoutInstruction: attachmentOnly && attached.length > 0,
    hasPastPapers: context.some((chunk) => chunk.doc_type === "past_paper"),
    canAskQuestions,
    conversation,
    page: askedPage !== null ? { asked: askedPage, retrieved: pageInContext } : undefined,
    speaking: speaking
      ? { mode: speaking.mode, level: speaking.level ?? null, subject: speaking.subject }
      : undefined,
  })}\n\n=== SOURCE MATERIAL ===\n${contextBlock(context, attached)}`;
  const modelMessages = await convertToModelMessages(recentTurns(messages));
  const files = await opening;

  const groq = createGroq({ apiKey: process.env.GROQ_API_KEY });
  const google = createGoogleGenerativeAI({ apiKey: process.env.GOOGLE_API_KEY });

  // Provider cascade. The ORDER is not decided here — lib/router.ts measures
  // it per task and PREFERENCE is the list that wins. This comment used to
  // claim Gemini was last and rarely reached; it has led every chat cascade
  // since the Google key moved to a paid plan, which is why a key with no
  // credit left takes chat down rather than slowing it.
  const tiers: {
    provider: string;
    /** What health is recorded against — the tier, not the provider. */
    key: string;
    label: string;
    start: (signal: AbortSignal) => ReturnType<typeof streamText>;
  }[] = [];
  const chatOptions = { system, temperature: 0.3 };

  // What this turn will cost, so a tier that cannot take it is skipped rather
  // than discovered. Measured: an oversized prompt costs seven seconds to be
  // refused by Groq, on a turn where the answer was always going to come from
  // somewhere else.
  const promptTokens =
    estimateTokens(system) +
    modelMessages.reduce(
      (total, message) => total + estimateTokens(JSON.stringify(message.content)),
      files.length * FILE_TOKENS,
    );

  // Which models, in which order, for this KIND of turn. A spoken turn and a
  // typed one used to get the same cascade, which was right for neither: the
  // spoken one wants the fastest tier because a student is waiting in silence
  // for it, and the typed one wants the tier that can actually hold six
  // passages of textbook. See lib/router.ts for the measurements.
  // A list, or a span of topics: the questions whose answers are a lesson
  // rather than a sentence, and the ones flash-lite flattens.
  const deepAnswer =
    !speaking && (wantsEverything(query.text) || query.topics.length > 0);

  // The same goes for a question about a page the student has attached, which
  // is a page to be read closely whatever the question is.
  const careful = deepAnswer || files.length > 0;

  const task = speaking ? "voice_turn" : careful ? "chat_deep" : "chat_answer";
  const route = routeModels(task, {
    promptTokens,
    hasDeepSeek: Boolean(process.env.DEEPSEEK_API_KEY),
    // Keyed by tier, not by provider. Chat has one Google tier so the two
    // spellings coincide here; the quiz route has two and does not.
    models: {
      groq: process.env.CHAT_MODEL,
      deepseek: process.env.DEEPSEEK_MODEL,
      // Two Gemini models do the chat job, and which one depends on what was
      // asked. flash-lite answers a short question in four seconds, and it is
      // the right tier for "what is the difference between に and で".
      //
      // It is the wrong tier for "list all the vocab for topic 12". Measured
      // on that question, with the same prompt and the same pages: flash-lite
      // returns the words as one flat A-to-Z glossary and drops every
      // instruction about teaching them — the book's own grouping, the line
      // saying what the topic is for, the note on how a counter attaches.
      // Asked three times with those rules made progressively more explicit,
      // it dropped them three times. gemini-3.8-flash follows them, and so
      // does deepseek-v4-flash behind it; both take around 27 seconds where
      // flash-lite takes six. That is the trade, and it is only worth making
      // on the questions that need it.
      google: careful ? process.env.CHAT_DEEP_MODEL : process.env.FALLBACK_MODEL,
    },
  });

  const clientFor = {
    groq: (model: string) => groq(model),
    deepseek: (model: string) => {
      const deepseek = createDeepSeek({ apiKey: process.env.DEEPSEEK_API_KEY! });
      return deepseek(model);
    },
    google: (model: string) => google(model),
  } as const;

  for (const { provider, key, model, thinkingBudget } of route) {
    tiers.push({
      provider,
      key,
      label: model,
      start: (abortSignal) =>
        streamText({
          model: clientFor[provider](model),
          ...chatOptions,
          // Only Google looks at files. The others are given the text taken
          // from them, which is in the prompt either way.
          messages: provider === "google" ? withFiles(modelMessages, files) : modelMessages,
          // Only ever set where the router measured it to matter. The chat
          // tiers leave it undefined: flash-lite spends 0-97 tokens reasoning
          // on these prompts anyway, and pinning a budget it does not need
          // would be a number nobody had measured.
          ...(provider === "google" && thinkingBudget !== undefined
            ? {
                providerOptions: {
                  google: { thinkingConfig: { thinkingBudget, includeThoughts: false } },
                },
              }
            : {}),
          abortSignal,
        }),
    });
  }

  /** Why the last tier declined, for the message the student gets if they all
   *  do. A busy provider and a refused key read the same from here otherwise. */
  let lastTierFailure: string | null = null;

  /** What the client gets with the answer, built per tier because the
   * metadata names the model that wrote it. */
  const streamOptions = (label: string): StreamOptions => ({
    // A provider can refuse INSIDE a 200 stream, and by default the SDK
    // replaces whatever it said with "An error occurred." — which is how a
    // dead key reached students as four words that named nothing. The real
    // reason is kept here for the cascade and the log; the student gets a
    // sentence, never a provider's internals.
    onError: (error) => {
      lastTierFailure = error instanceof Error ? error.message : String(error);
      console.error(`chat stream error on ${label}:`, lastTierFailure);
      return isPermanentRefusal(lastTierFailure)
        ? PROVIDER_REFUSED_TEXT
        : "The answer stopped partway. Please send your question again.";
    },
    messageMetadata: ({ part }) => {
      if (part.type === "finish") {
        // The conversation's language rides out with the answer so the voice
        // UI can say which language it is listening in, and so a reload does
        // not silently start a new conversation in a different one.
        return {
          citations,
          model: label,
          conversationId,
          language: conversation.language.language,
          languageLocked: conversation.language.locked,
        };
      }
    },
    onFinish: async ({ responseMessage }) => {
      const answer = responseMessage.parts
        .filter((p): p is { type: "text"; text: string } => p.type === "text")
        .map((p) => p.text)
        .join("");
      if (!answer) return;
      await persistTurn(answer, citations, label);
      // Cache fire-and-forget: a failed write must not break the reply.
      // Small talk is never cached — it has no embedding and no reuse value.
      if (vectorLiteral && db && cacheable) {
        try {
          await db.rpc("cache_put", {
            q_question: question,
            q_embedding: vectorLiteral,
            q_answer: answer,
            q_citations: citations,
            q_scope: scope,
          });
        } catch {
          /* cache is best-effort */
        }
      }
    },
  });

  let answerStream: ReadableStream<UIMessageChunk> | undefined;
  let modelUsed = "";
  // A tier that neither accepts nor refuses gets the same treatment as one
  // that refuses. See ACCEPT_BUDGET_MS: a stalled provider used to hold the
  // whole turn until the route's own 60s ceiling killed it, and the student
  // got nothing where a fallback would have got them an answer.
  const budget = acceptBudgetMs(Boolean(speaking), promptTokens, careful);

  for (const tier of tiers) {
    const controller = new AbortController();
    const attempt = tier.start(controller.signal);
    const tierFrom = Date.now();
    // The branch meant for the client, so a tier that turns out to have
    // refused can be dropped rather than left open behind the next one.
    let discard: ReadableStream<UIMessageChunk> | undefined;
    try {
      // Wait for the FIRST CHUNK, not for the answer.
      //
      // This used to await `attempt.warnings`, which reads as "has the
      // provider accepted?" and is documented, three lines into the AI SDK's
      // types, as "Automatically consumes the stream". It does exactly that:
      // the await did not return until the whole answer had been generated,
      // and only then was the stream handed to the client — which arrived
      // complete, all at once, after a spinner. Every number this route has
      // ever logged as "the time until the student sees a first word" was in
      // fact the time to the LAST word, and streaming, which the app has had
      // all along, has never once been visible to a student.
      //
      // Teeing is what fixes it. One branch is read exactly far enough to
      // know the provider has started answering — which is the same signal
      // the cascade wanted, available far earlier — and then cancelled.
      // Cancelling one branch of a tee does not disturb the other, so the
      // client's branch still carries the first chunk and everything after
      // it, from the moment it exists.
      //
      // "Far enough" is the whole question, and reading ONE chunk was not far
      // enough: see firstAnswerChunk.
      const ui = attempt.toUIMessageStream(streamOptions(tier.label));
      const [probe, out] = ui.tee();
      discard = out;
      const reader = probe.getReader();
      await withDeadline(firstAnswerChunk(reader), budget, "tier_timeout");
      void reader.cancel();
      clock.mark(`model:${tier.key}`);
      noteProviderSuccess(tier.key);
      answerStream = out;
      discard = undefined;
      modelUsed = tier.label;
      break;
    } catch (error) {
      // Rate limit or outage: try the next tier, retry this one next request.
      // Unfunded or revoked: stop offering it until the isolate recycles.
      // Timed out: abort it, or the abandoned stream keeps running — and on a
      // metered provider an abandoned stream is still a paid one.
      controller.abort();
      void discard?.cancel();
      // onError above has usually already recorded the provider's own words,
      // which say far more than "tier_refused" does. Only fall back to the
      // thrown message when it has not — a timeout, or a start that threw.
      if (!lastTierFailure) {
        lastTierFailure = error instanceof Error ? error.message : String(error);
      }
      console.error(
        `chat tier ${tier.label} declined after ${Date.now() - tierFrom}ms:`,
        lastTierFailure,
      );
      noteProviderFailure(tier.key, error);
    }
  }

  if (!answerStream) {
    // Every tier declined. They are three different providers, so one of them
    // being out of credit is not this — but one key covering all three being
    // refused is, and the student should hear which.
    return Response.json(
      isPermanentRefusal(lastTierFailure)
        ? { error: "provider_refused", message: PROVIDER_REFUSED_TEXT }
        : {
            error: "all_models_unavailable",
            message:
              "Every answering model was busy just now. Please send your question again.",
          },
      { status: 502 },
    );
  }

  // One line per turn, slowest stage first. This is the whole of the
  // performance instrumentation, and it is now true: the timer stops at the
  // first chunk, which is the moment the student sees a first word. It used
  // to stop at the last one, because the await above consumed the stream.
  console.info(
    clock.format(
      `turn ${conversation.modality}/${conversation.act}/${intent.intent} (${conversation.because}) ` +
        `${routeReason(task, route, promptTokens)} via ${modelUsed}`,
    ),
  );

  // The stream the probe branch left untouched, from its first chunk on.
  return createUIMessageStreamResponse({
    stream: answerStream,
    headers: setCookie ? { "Set-Cookie": setCookie } : undefined,
  });

}

/** The conversation with the student's files put in front of their last
 * message, each one named so it can be matched to its transcription. */
function withFiles(
  messages: ModelMessage[],
  files: { filename: string; mediaType: string; data: Uint8Array }[],
): ModelMessage[] {
  const at = messages.findLastIndex((message) => message.role === "user");
  const last = messages[at];
  if (files.length === 0 || last?.role !== "user") return messages;
  const said =
    typeof last.content === "string" ? [{ type: "text" as const, text: last.content }] : last.content;
  const shown = files.flatMap((file) => [
    {
      type: "text" as const,
      text: `[The file ${file.filename} itself. Its transcription is in the source material; where the two disagree, trust what you can see here.]`,
    },
    { type: "file" as const, data: file.data, mediaType: file.mediaType },
  ]);
  return messages.with(at, { ...last, content: [...shown, ...said] });
}

/** Serve a cache hit in the same UI-message-stream shape as a live answer. */
function cachedAnswerResponse(
  answer: string,
  citations: Citation[],
  conversationId?: number,
  setCookie?: string | null,
): Response {
  const encoder = new TextEncoder();
  const id = crypto.randomUUID();
  const events = [
    { type: "start" },
    { type: "text-start", id },
    { type: "text-delta", id, delta: answer },
    { type: "text-end", id },
    {
      type: "message-metadata",
      messageMetadata: { citations, model: "cache", conversationId },
    },
    { type: "finish" },
  ];

  const stream = new ReadableStream({
    start(controller) {
      for (const event of events) {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
      }
      controller.enqueue(encoder.encode("data: [DONE]\n\n"));
      controller.close();
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "x-vercel-ai-ui-message-stream": "v1",
      ...(setCookie ? { "Set-Cookie": setCookie } : {}),
    },
  });
}
