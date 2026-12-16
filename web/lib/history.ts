import type { SupabaseClient } from "@supabase/supabase-js";
import type { UIMessage } from "ai";

import type { Citation } from "./retrieval";
import { isImage } from "./uploads";

/** One saved chat, as the history list shows it. */
export interface ConversationSummary {
  id: number;
  title: string;
  createdAt: string;
}

/** A file the student added to a chat. It sits in the transcript at the point
 * it was added — `after` is how many messages came before it — rather than
 * pinned above the composer, so reopening the chat shows it where it was. */
export interface ChatUpload {
  id: number;
  filename: string;
  status: "uploading" | "reading" | "ready" | "failed";
  detail?: string;
  /** Where the file's picture is, when it has one. */
  preview?: string;
  after: number;
}

interface MessageRow {
  id: number;
  role: "user" | "assistant";
  content: string;
  citations: Citation[] | null;
  model: string | null;
  created_at: string;
}

/** One segment of a live translation session: what was heard and what it
 * meant. Its own table rather than the messages table — see 0018. */
interface TranslationSegmentRow {
  seq: number;
  source_text: string;
  translated_text: string;
  target_lang: string;
  created_at: string;
}

interface UploadRow {
  id: number;
  filename: string;
  content_type?: string;
  status: string;
  error: string | null;
  created_at: string;
}

/** The chats a student can go back to, newest first, without the ones they
 * deleted. RLS limits the rows to their own, so there is no user filter here
 * to forget. */
export async function listConversations(
  supabase: SupabaseClient,
  limit = 100,
): Promise<ConversationSummary[]> {
  const query = () =>
    supabase
      .from("conversations")
      .select("id, title, created_at")
      .order("created_at", { ascending: false })
      .limit(limit);
  let { data, error } = await query().is("deleted_at", null);
  // Before migration 0013 there is no deleted_at to filter on, and nothing
  // has been deleted either: the unfiltered list is the right list.
  if (error) ({ data, error } = await query());
  return ((data ?? []) as { id: number; title: string | null; created_at: string }[]).map(
    (row) => ({
      id: row.id,
      title: row.title?.trim() || "Untitled chat",
      createdAt: row.created_at,
    }),
  );
}

/** What a chat is called when nobody has named it: the start of its first
 * question, on one line however many the question had. */
export function titleFrom(question: string): string {
  return question.replace(/\s+/g, " ").trim().slice(0, 60);
}

/** A message without the empty lines around it. The first line keeps its
 * indent: a Japanese paragraph opens with a full-width space, and trim()
 * would take it from the first paragraph and leave it on the rest. */
export function tidyMessage(text: string): string {
  return text.trim() ? text.replace(/^(?:[^\S\n]*\n)+/, "").trimEnd() : "";
}

/** Longest title the sidebar keeps. */
export const MAX_TITLE = 80;

/** Rename a chat. False when it is not this student's or does not exist. */
export async function renameConversation(
  supabase: SupabaseClient,
  id: number,
  title: string,
): Promise<boolean> {
  const { data } = await supabase
    .from("conversations")
    .update({ title: title.trim().slice(0, MAX_TITLE) })
    .eq("id", id)
    .select("id");
  return (data ?? []).length > 0;
}

/** Take a chat out of the sidebar.
 *
 * For a student the rows stay: every student record is kept, and the admin
 * views count these messages. "unavailable" before migration 0013, when
 * there is no column to mark it with.
 *
 * `permanent` is the admin's own account, whose chats are testing rather than
 * coursework: the conversation goes, and its messages and feedback with it
 * (both cascade). */
export async function deleteConversation(
  supabase: SupabaseClient,
  id: number,
  { permanent = false }: { permanent?: boolean } = {},
): Promise<"deleted" | "not_found" | "unavailable"> {
  const { data, error } = permanent
    ? await supabase.from("conversations").delete().eq("id", id).select("id")
    : await supabase
        .from("conversations")
        .update({ deleted_at: new Date().toISOString() })
        .eq("id", id)
        .select("id");
  if (error) return "unavailable";
  return (data ?? []).length > 0 ? "deleted" : "not_found";
}

/** The two rows one chat turn is saved as: the question and its answer.
 *
 * Both rows carry every column, on purpose. They go to PostgREST as one bulk
 * insert, and a bulk insert fills a column one row leaves out with NULL, not
 * with its default — so a question row without `citations` sent NULL into a
 * NOT NULL column and failed the whole insert. Every chat turn was lost that
 * way until it was noticed. */
export function turnRows(turn: {
  conversationId: number;
  question: string;
  askedAt: string;
  answer: string;
  answeredAt: string;
  citations: Citation[];
  model: string;
}) {
  return [
    {
      conversation_id: turn.conversationId,
      role: "user" as const,
      content: turn.question,
      citations: [] as Citation[],
      model: null,
      created_at: turn.askedAt,
    },
    {
      conversation_id: turn.conversationId,
      role: "assistant" as const,
      content: turn.answer,
      citations: turn.citations,
      model: turn.model,
      created_at: turn.answeredAt,
    },
  ];
}

/** Saved rows in the shape useChat renders. Ids are prefixed so they can never
 * collide with the ids useChat mints for new turns. */
export function toUIMessages(rows: MessageRow[], conversationId: number): UIMessage[] {
  return rows.map((row) => ({
    id: `saved-${row.id}`,
    role: row.role,
    parts: [{ type: "text", text: row.content }],
    metadata:
      row.role === "assistant"
        ? { citations: row.citations ?? [], model: row.model ?? undefined, conversationId }
        : undefined,
  }));
}

/** Where each upload sits among the messages: after every message written no
 * later than it was added. */
/** A translation session, as the chat already knows how to draw one.
 *
 * Each segment becomes the pair it already is: what the room heard as the
 * student's turn, and what it meant as the reply. That reuses the whole
 * chat renderer rather than inventing a second one, and it reads the way a
 * transcript should — the Japanese above, the English under it.
 *
 * Ids are derived from the segment's seq rather than generated, so React
 * keeps its rows across a re-render and a reload shows the same list.
 */
export function translationUIMessages(
  rows: TranslationSegmentRow[],
  conversationId: number,
): UIMessage[] {
  const out: UIMessage[] = [];
  for (const row of rows) {
    // A segment with nothing on one side is normal: the model produces no
    // translation for a cough, and a pause produces no speech. Neither is
    // worth a blank row in the transcript.
    if (row.source_text.trim()) {
      out.push({
        id: `translated-${conversationId}-${row.seq}-src`,
        role: 'user',
        parts: [{ type: 'text', text: row.source_text }],
      });
    }
    if (row.translated_text.trim()) {
      out.push({
        id: `translated-${conversationId}-${row.seq}`,
        role: 'assistant',
        parts: [{ type: 'text', text: row.translated_text }],
        metadata: { citations: [], model: `live translation (${row.target_lang})`, conversationId },
      });
    }
  }
  return out;
}

export function placeUploads(uploads: UploadRow[], messages: MessageRow[]): ChatUpload[] {
  const times = messages.map((m) => Date.parse(m.created_at));
  return uploads
    // 'pending' never finished uploading, so there is nothing to show.
    .filter((u) => u.status !== "pending")
    .map((u) => {
      const at = Date.parse(u.created_at);
      return {
        id: u.id,
        filename: u.filename,
        status: u.status === "failed" ? ("failed" as const) : ("ready" as const),
        detail: u.status === "failed" ? (u.error ?? undefined) : undefined,
        preview: isImage(u.content_type ?? "") ? `/api/upload/view?id=${u.id}` : undefined,
        after: times.filter((t) => t <= at).length,
      };
    });
}

/** One saved chat, whole: its messages and the files added to it. Null when
 * it does not exist, was deleted, or is not this student's — RLS returns no
 * row for someone else's conversation, which is the same as it not existing.
 *
 * One round trip, not two: the three reads go out together, and the messages
 * are simply discarded if the conversation turns out not to be readable. RLS
 * already returns no messages for a conversation that is not the student's,
 * so asking for them first costs nothing in safety. */
/** How much of a reopened conversation is loaded, newest first.
 *
 * A thread has no natural end, and this used to have no limit: every message
 * a student had ever sent was read, rendered into the page, and then posted
 * back to /api/chat on their next question. The cost grew with the thread and
 * was paid again on every page view and every turn. Fifty is well past what
 * anyone scrolls back through in practice, and bounds both halves of that.
 *
 * Older messages are not deleted — they stay in `messages` and still belong
 * to the conversation. They are simply not loaded into the open chat. */
export const CONVERSATION_MESSAGES = 50;

export async function loadConversation(
  supabase: SupabaseClient,
  id: number,
): Promise<{ id: number; messages: UIMessage[]; uploads: ChatUpload[] } | null> {
  const [{ data: conversation }, { data: messageRows }, uploadsResult, segmentsResult] =
    await Promise.all([
    // "*" rather than naming deleted_at, so this still reads before
    // migration 0013 adds the column.
    supabase.from("conversations").select("*").eq("id", id).maybeSingle(),
    supabase
      .from("messages")
      .select("id, role, content, citations, model, created_at")
      .eq("conversation_id", id)
      // Newest first, so the cap keeps the END of a long thread rather than
      // its opening, and flipped back below. Uncapped, reopening a chat
      // re-rendered every message it had ever held, and the browser then
      // posted all of them back on the next question — work that grew with
      // the conversation and had no ceiling. See CONVERSATION_MESSAGES.
      .order("created_at", { ascending: false })
      .limit(CONVERSATION_MESSAGES),
    supabase
      .from("uploads")
      .select("id, filename, content_type, status, error, created_at")
      .eq("conversation_id", id)
      .order("created_at", { ascending: true }),
    // A live translation session keeps what it heard in its own table rather
    // than in the messages table — see 0018. Nothing read it, so a finished lecture
    // left a conversation with a title and nothing inside, and the student
    // was told it had been saved to a chat that looked empty.
    //
    // Newest first and capped, for the same reason messages are: a lecture is
    // hundreds of segments and the point of the cap is that reopening one is
    // not unbounded work.
    supabase
      .from("translation_segments")
      .select("seq, source_text, translated_text, target_lang, created_at")
      .eq("conversation_id", id)
      .order("seq", { ascending: false })
      .limit(CONVERSATION_MESSAGES),
  ]);
  if (!conversation || (conversation as { deleted_at?: string | null }).deleted_at) return null;

  // Back into the order it was said: placeUploads, toUIMessages and the page
  // itself all read a conversation forwards.
  const messages = ((messageRows ?? []) as MessageRow[]).slice().reverse();
  // A database without uploads.conversation_id yet (migration 0013 not
  // applied) answers with an error here. The chat still opens, without files.
  const uploads = uploadsResult.error ? [] : ((uploadsResult.data ?? []) as UploadRow[]);

  // A database without 0018 applied answers with an error here rather than an
  // empty list. The chat still opens; it simply has no translation in it.
  const segments = segmentsResult.error
    ? []
    : ((segmentsResult.data ?? []) as TranslationSegmentRow[]).slice().reverse();

  return {
    id,
    messages: [...toUIMessages(messages, id), ...translationUIMessages(segments, id)],
    uploads: placeUploads(uploads, messages),
  };
}
