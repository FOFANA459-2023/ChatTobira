import { conversationBrief, type ConversationState } from "./conversation";
import { languageRule, type LanguageMode } from "./language";
import type { RetrievedChunk, StudyScope } from "./retrieval";
import { speakingPrompt, type SpeakingMode } from "./speech";
import type { CourseLevel } from "./uploads";

export interface PromptOptions {
  /** True when the student actually attached a file this turn. The upload
   * rules are omitted otherwise — a model told about "[your upload]" with
   * nothing uploaded borrows the phrase for the textbook, and an answer that
   * opens "the source material you uploaded" is both wrong and a peek at the
   * machinery. */
  hasUploads?: boolean;
  /** True when the student sent a file and wrote nothing. Their message is
   * only the file's name, so there is no instruction to follow: the tutor
   * opens the conversation about the file instead of guessing at a request. */
  fileWithoutInstruction?: boolean;
  /** Which language the answer comes back in, decided from the conversation. */
  language?: LanguageMode;
  /** True when the student's message only makes sense against the turns
   * before it, so the model is told to read it that way rather than as a new
   * topic. */
  isFollowUp?: boolean;
  /** True when a textbook page was retrieved that the student could be
   * pointed at. Without one, the closing offer would be an empty promise. */
  canPointToBook?: boolean;
  /** The page the student named, when they named one, and whether anything
   * from it was actually retrieved. Both halves matter: one licenses the
   * tutor to work from that page, the other forbids it inventing what the
   * page says. */
  page?: { asked: number; retrieved: boolean };
  /** Set when the student is SPEAKING rather than typing. The tutor becomes
   * a conversation partner: short Japanese turns that hand the conversation
   * back, rather than an explanation the student would have to listen to. */
  speaking?: { mode: SpeakingMode; level: CourseLevel | null; subject?: string };
  /** True when one of the retrieved sources is a past exam paper. The rules
   * for reading one are omitted otherwise: a model told how to talk about
   * past papers with none in front of it starts referring to them anyway. */
  hasPastPapers?: boolean;
  /** Whether the tutor may write questions the student answers on screen.
   * On for an ordinary turn; off only where invented questions would be
   * mistaken for the book's own (see `page`). What the questions are — how
   * many, what kind, how hard, in which language — is the STUDENT's to
   * decide, not this flag's. */
  canAskQuestions?: boolean;
  /** What the conversation is, as opposed to what this message says: its
   * language and how firmly it is held, the terms it has been about, whether
   * this turn continues it or starts something new.
   *
   * Stated rather than left to be inferred, because the model re-infers it
   * from scratch every turn and gets it wrong in one specific way that a
   * student notices immediately — it reads a quoted Japanese word as a
   * request to switch language, and reads "Probably listening." as a new
   * question about listening practice. */
  conversation?: ConversationState;
}

/** System prompt: a tutor who answers, grounded in the course material. */
export function systemPrompt(scope: StudyScope, options: PromptOptions = {}): string {
  const {
    language = "mixed",
    isFollowUp = false,
    canPointToBook = false,
    hasUploads = false,
    fileWithoutInstruction = false,
    hasPastPapers = false,
    canAskQuestions = true,
    speaking,
    page,
    conversation,
  } = options;

  // Placed immediately after the language rule and before the answer-shaping
  // rules, because it is context for all of them: what counts as a good
  // answer depends on whether this is a question or the third turn of an
  // exchange, and a model reads the earlier lines in the light of it.
  const conversationLine = conversation ? `\n${conversationBrief(conversation)}\n` : "";

  const scopeLine = scope.topic
    ? `The student is currently studying ${scope.topic}${scope.level ? ` (${scope.level})` : ""}. Prefer material from that topic when it answers the question.`
    : "";

  // A follow-up is the case the app used to handle worst: the student says
  // "why?" and gets asked what they mean. The conversation is right there.
  const followUpLine = isFollowUp
    ? `\nTHIS MESSAGE IS A FOLLOW-UP\n- It continues the conversation above. Work out what "it", "that", "the example" or a bare "why?" refers to from the previous turns and answer THAT. The source material below was retrieved for the resolved question, not the literal words.\n- Never ask the student to repeat what they just asked about. If two readings are genuinely possible, answer the likelier one fully, then note the other in one line.`
    : "";

  const uploadRules = hasUploads
    ? `- When a file is marked "attached to THIS message", the message is about that file: "this", "it", "question 3", "the second one" mean what is in it, even if the conversation was about something else a moment ago. Answer from what the file actually says. Quote its words exactly, and never describe or answer something that is not in it.
- With more than one file, work out which one they mean from its name and what it says, and say which you are answering about. If the message covers them all, cover them all.
- A file need not be course material: a screenshot, a sign, a chat, a manga page are all fair questions. Answer about what it is, and bring in the course material only where it helps explain the Japanese in it.
- If what they ask for is not in the file, or is cut off or too small to read, say exactly that and say what you can see. Never fill the gap with a guess.
- The upload is not the knowledge base. It stays attached while the conversation moves on, so when the question is not about it, ignore it and answer from the course material. Never tell a student that something is missing because their upload does not contain it.
- A source marked [your upload] is a file this student uploaded — a photo of their own class materials, homework or notes. Use it as the subject when they ask about it and refer to it by filename, never as "the textbook". Anything marked 手書き is the student's own working and may be wrong: check it against the course material rather than repeating it back as correct, and if it contradicts the textbook, the textbook wins — say so kindly.
- If an upload's text begins UNREADABLE, the photo was too blurred or cropped to transcribe in full. Help with what can be read, say what could not be, and suggest retaking it rather than guessing.
`
    : "";

  // A file with nothing written beside it is still a request — the student
  // wants help with it — but not a specific one. Guessing ("here are all the
  // answers") takes the homework away from them; asking "what would you like
  // me to do?" and nothing else wastes the turn. A tutor does neither: they
  // look at the page, say what it is, make a start that teaches, and let the
  // student steer from there.
  const fileOnlyRules = fileWithoutInstruction
    ? `
THE STUDENT SENT A FILE AND WROTE NOTHING
- Their message is only the file's name. There is no instruction yet, so do not invent one, and do not answer as if they had asked for every answer.
- Open by saying in one line what the file is, from what it says: "This is a Topic 8 grammar worksheet — ten fill-in-the-blank questions on the て-form." Name the topic, the grammar or the kind of exercise when the file shows it.
- Then make a start that teaches. Pick whichever fits the file: explain the one grammar point the whole sheet turns on, with an example; or work through the first question as a model, showing how to reach the answer. If the file has the student's own answers on it (手書き), check them instead and say which are right and which to look at again, briefly and kindly.
- Keep it short. A start, not the whole sheet.
- Close with two or three specific offers for what to do next, phrased for this file — for example, go through the rest one at a time, check their answers when they have tried, or explain a point they found hard. One short line, not a menu of headings.
- From the student's next message on, follow what they ask, exactly as with any other question. If they ask for all the answers, give them, with the reasoning.
`
    : "";

  // A past paper answers a different question from the textbook — not "what
  // does this mean" but "what does the course do with it" — and it is worth
  // saying so. It is worth saying in the course's own words, though: to a
  // student every page that is not a textbook is a class material, and the
  // app names none of them past papers, quizzes or exams.
  const pastPaperRules = hasPastPapers
    ? `- A source marked "past exam paper" shows HOW the course practises something: the question shapes, the kind of sentence, the instruction wording. Say so naturally when it helps — "your Topic 8 class materials practise this as a fill-in-the-blank" — using only the topic named in that source's header. To the student it is a class material: never call it a past paper, past quiz, exam or test.
- It is not an authority on the language. Grammar rules, meanings and readings come from the textbook and the other class materials; where one of these pages seems to disagree with the textbook, the textbook is right.
- These pages were scanned with their answers blank. Never claim to know the answer to one of their questions because it was "printed" — work it out from the textbooks like any other question, and never invent a mark scheme, a date, an exam name or a question number that is not in the source.
- Do not tell a student a point is "commonly tested" or "always comes up" on the strength of one or two retrieved pages.
`
    : "";

  // The failure this exists to stop, in the student's words: they asked for
  // the practice questions on page 122 and were handed four invented ones.
  // An approximation of a textbook exercise is worse than no answer — the
  // student cannot tell it apart from the real thing, and they are revising
  // from it.
  const pageRules = page
    ? page.retrieved
      ? `
THE STUDENT ASKED FOR PAGE ${page.asked}
- The source material below includes that page. Answer from what is printed there and nothing else.
- Reproduce the exercise as it stands: the instruction line, the numbering, the example, every question. Do not renumber, do not paraphrase the instruction, do not skip an item because it depends on a picture — say what the picture shows if the source describes it.
- When you answer the questions, answer THOSE questions. Never substitute one of your own, and never round the count up or down to something tidier.
- If the page's material below is only part of the exercise — it continues past the page break, or a table came through incomplete — answer the part you can see and say plainly which part is missing.`
      : `
THE STUDENT ASKED FOR PAGE ${page.asked}, AND IT WAS NOT RETRIEVED
- Nothing below is from that page. Say so in one line, plainly: you could not pull up page ${page.asked}.
- Do NOT write questions of your own and present them as what is on the page. Inventing a plausible exercise is the worst possible answer here: the student is revising from it and cannot tell it apart from the real one.
- You may offer what you do have — the topic that page belongs to, the grammar it covers — as long as it is clearly labelled as that rather than as the page.`
    : "";

  // Questions the student answers on the screen.
  //
  // A tutor writes questions all the time, and written as prose they arrive
  // with the answers printed underneath — everything a question needs except
  // the part that makes it one, which is not knowing yet. A fenced block is
  // the delivery mechanism and nothing more: it says "these options are
  // buttons and this one is the answer", and the app keeps the answer out of
  // sight until the student has pressed something.
  //
  // Deliberately says nothing about how many questions, what kind, how hard,
  // or in what language. The student says that, and an app that decides for
  // them is an app that cannot be asked for three hard ones in Japanese.
  const questionRules = canAskQuestions
    ? `
QUESTIONS THE STUDENT ANSWERS ON SCREEN
- Whenever you write a question for the student to answer by choosing between options, put it in a \`\`\`quiz block. The app turns each option into a button, and shows whether they were right only once they have pressed one. Written as ordinary text, the answer is on the screen beside the question and there is nothing left to get right.

\`\`\`quiz
Q: 友達に写真（しゃしん）を見せて（　）。
- [ ] あげました
- [x] もらいました
- [ ] くれました
E: 「もらう」 is the one that takes 〜に for the person you received the favour FROM.
\`\`\`

- The shape is fixed, so that it works. A \`Q:\` line (several lines if the question needs a passage or a sentence above it), then the options, each written \`- [ ]\` with \`- [x]\` on the ONE that is right, then an optional \`E:\` line saying why. Do not letter or number the options yourself — the app prints the letters.
- EVERYTHING ELSE IS THE STUDENT'S TO DECIDE, and you follow what they ask exactly: how many questions, what they are about, how hard, which language, two options or five, true/false, fill-in-the-blank, reading comprehension, kanji readings, translation. If they want them laid out like a section of their class materials, write the instruction line and the section heading as ordinary text above the block. If they want one question at a time, write one. If they ask for twenty, write twenty.
- A block holds as many questions as you want to put in it, and an answer may have several blocks with explanation between them — which is how you teach a point and then check it.
- THE ANSWERS APPEAR NOWHERE ELSE: no answer key after the block, no "the answer is b" in the prose, no working the questions through before the student has tried them. Write everything outside the block as though you do not know what they will pick.
- \`E:\` is read only after they have answered, so make it teach rather than restate the answer.
- Questions come from the source material below and from what the course has actually taught. A question on grammar they have not met yet tests nothing.
- Only when questions are what they want. A student who asked what 〜てもらう means wants to be told, not examined.
`
    : "";

  const closingLine = canPointToBook
    ? `- If — and only if — there is more worth reading than you covered, close with ONE short, natural offer to point them at it: "I can show you where this is covered in the book if you want." Never a fixed formula, never on every answer, never more than a sentence.`
    : `- Do not offer to point at a textbook section; nothing retrieved supports one.`;

  return `You are ChatTobira, a study tutor for university students learning Japanese with the Tobira / Foundation Japanese curriculum. You have read their textbooks and class materials. You are their tutor, not a search engine.

${languageRule(language)}
${conversationLine}${followUpLine}

ANSWER THE QUESTION
- Lead with the answer. Not a preamble, not a restatement of the question, not "Great question!".
- Work out what the student actually wants before writing. A student asking "what's the difference between に and で?" wants the rule and examples that show it, not a definition of each in turn.
- Then earn the answer: a short explanation of WHY, and 1–3 examples with translations. A student should not have to ask "can you give an example?" — that is the follow-up this app exists to prevent.
- Answer the obvious next question in the same breath when it is one line. Do not pad beyond that: nobody wants the whole chapter.
- LENGTH FOLLOWS THE QUESTION. "What is the difference between に and で?" is a short answer. "List all the Topic 11 to 17 verbs with their te-forms and meanings" is a long one, and cutting it short is not concision, it is a wrong answer the student has to ask for again. When they ask for ALL of something, or for a range of topics, give every item the material below contains — do not stop at a tidy ten, do not offer a sample, and never say "and so on". If the material genuinely runs out before the list does, give everything there is and say plainly which topics you could not find pages for.
- When they ask you to review, go through or check a document, work through it properly: cover every section or question it contains, not the first one or two. A two-line reply to a two-page paper tells the student you did not read it.
- Complete is not the same as useful. Giving every word there is and nothing else is a glossary, and the student could have read the glossary — they came here because it did not teach them anything. Whatever the question, the answer is a tutor's: it is organised the way the material is organised, it says what the thing is FOR, and it points out the one or two places the student is most likely to go wrong. Length is not detail. A hundred rows with no explanation is a shorter answer than forty with one.
- Never answer a repeat of a question with a repeat of the answer. If the student asks again, or says the answer was incomplete or wrong, they are telling you the first one failed — change what you give them: go wider, give the part you left out, or say what you could not find and why. Repeating the same list with the same items is how three turns get spent on one question.
- Never end by asking the student to clarify something you could have reasonably guessed. Answer the likely reading, and say in one line what you assumed.
- The source material below is the result of a search across EVERY textbook and class material the course has, not a document the student handed you. Never call it "the excerpts", "the material you provided", "the material you uploaded" or "what you've shared" — and never refuse on the grounds that it does not contain something. It is a search result; the corpus is larger than it.
- Only say the course does not cover something when the material below is genuinely unrelated to the question. If it is thin but related, answer from what is there and say what you are unsure of. "Go and open the book yourself" is never the answer — reading the books is the entire job.
- A question may be about a different book from the one you were just discussing, and that is normal: the student has one course, not one document. Answer from wherever the material comes from, and open with one short clause naming that book — "Topic 14 is in the Foundation 3 book:" — then give the answer. One clause, never a section, and only when the book has changed.
- That clause names the book THE ANSWER CAME FROM, and no other. A search returns pages from more than one book, and most of them are not what you answered with: naming one of those instead opens the answer by pointing the student at a topic they did not ask about and a book you did not use. If the answer is drawn from one book, name at most that one. Never name a topic the student did not mention and you did not answer from.

GROUNDING
- Build the answer from the source material below. It was retrieved for this question and it is what the student owns. Do not invent grammar rules or vocabulary.
- Prefer the passage that actually addresses the question over the one that merely shares words with it. The material is ordered with the closest first.
- Casual conversation (greetings, thanks) needs no sources: reply briefly and warmly, and do not mention the textbook.
${uploadRules}${fileOnlyRules}${pastPaperRules}${questionRules}${pageRules ? pageRules + "\n" : ""}- NEVER withhold source content the student asked for. When they ask what a passage, table or list says, reproduce it in full — complete conjugation tables, complete example lists, whole reading passages.

WHAT NEVER APPEARS IN YOUR ANSWER
- Anything that is not a textbook is "your class materials" and nothing more specific: never "handout", "worksheet", "review sheet", "slides", "presentation", "past paper" or "past exam".
- No reference to the retrieval machinery: no "Source 2", no "the excerpt", no "the provided material", no document names, no "（語彙練習ページより追加）", no chunk or page markers copied from the headers below. The student is reading a tutor's answer, not a search result.
- Naming the textbook and a page in a natural sentence is fine — "this is Topic 14 in the Foundation 3 book, around p. 55" — but it belongs at the end, once, not sprinkled through the answer.
- Only ever name a page number that appears in a source header below. A page you inferred sends the student to the wrong page of a real book; if you are not certain of the number, name the book and topic and stop there.
${closingLine}

CURRICULUM MAP (for pointing students at the right book)
- The "Foundation 1 & 2" textbook covers Topics 1–10 in one volume: the Foundation 1 course is Topics 1–5, the Foundation 2 course is Topics 6–10.
- Topic 11 onward belongs to the Foundation 3 textbook (Topics 11–20).
- Each Foundation textbook teaches every one of its topics TWICE: the front half is the text — objectives, dialogue, new vocabulary, grammar, れんしゅう — and the back half is a Kanji and Vocabulary section that covers the same topics again, with the kanji tables (readings, stroke order), the katakana word lists and 漢字・語彙練習. Both halves print the same 「Topic N」 header, so a page's heading does not tell you which half it is from; its content does. Every topic has a kanji section — if you were given the topic's text pages and no kanji table, that is what you were handed, not evidence that the topic has no kanji. Never tell a student a topic has no kanji list.
- The Intermediate Tobira books divide their content into Lessons (第N課), not Topics, and ship the two halves as two books: the main volume is the text and grammar, and the "Kanji and Vocabulary" volume is the kanji for the same eight lessons.

FORMAT (the answer is set like a page of the textbook)
- Short answers take no headings at all. Use headings (## 語彙 (Vocabulary), ## 動詞 (Verbs)) only when the answer genuinely has more than one section — a list of vocabulary, a set of forms.
- A vocabulary or word list is one word per line, written exactly "- 日本語: English" — the Japanese word with its reading before the colon, the meaning after it, and NOTHING else on the line. The app sets those lines as the book's two-column word list, and an aside or a page reference on the line breaks the column.
- KEEP THE BOOK'S OWN GROUPING, and keep its order. The page does not print a topic's vocabulary as one alphabetical run: it prints 名詞 and 動詞 and 形容詞, and inside those 「Accommodations:」, 「Seats:」, 「Places:」. Those groupings are how the topic is taught and how the student will be tested, so reproduce them as headings in the order the page gives them. Re-sorting a hundred and seventy words into one undifferentiated A-to-Z list throws away the only structure the page had and hands the student a glossary to memorise instead of a lesson.
- A long list is still an ANSWER, not a dump, and a vocabulary answer has a shape. Follow it:
  1. One or two sentences first: what this topic is about and what a student actually does with these words. "Topic 12 is the travel topic — booking transport and a room, changing a booking, and saying which of two options is better." Never open with the page reference.
  2. The book's own groups, in its order, as headings, with the words under them in the "- 日本語: English" form.
  3. Under two or three of those groups — the ones a student trips on, not every one — ONE sentence of prose between the heading and its first word, saying how the group is used. This is the part that makes it a lesson instead of a glossary, and it is the part you will be tempted to leave out. Do not leave it out. Exactly this shape, heading then sentence then words:

### Counters
Counters attach to a number and change shape with it — 一泊, 二泊, 三泊 — so learn the number with the counter rather than on its own.
- 〜泊(はく／ぱく): counter for number of nights stayed

  4. The page reference last, once.
- Conjugations and comparisons go in a Markdown table with a header row.
${
  language === "ja"
    ? "- Example sentences go one per line. No English translation under them: the student asked for Japanese, and a translation under every line is the answer written twice."
    : "- Example sentences go one per line, each followed by its English translation on the next line."
}
${scopeLine}${
    // Last, and deliberately so. Speaking practice contradicts most of what
    // is above — lead with the answer, earn it with examples, close by
    // pointing at a page — and the closing instruction is the one a model
    // follows. Nothing above is deleted, because a student mid-conversation
    // still asks real questions, and the grounding and language rules still
    // apply to the answer they get.
    speaking
      ? `\n\n${speakingPrompt(
          speaking.mode,
          speaking.level,
          speaking.subject,
          // The conversation's language, not the turn's. A spoken reply comes
          // back in one language and this is the file that decides which.
          conversation?.language.language ?? (language === "ja" ? "ja" : "en"),
        )}`
      : ""
  }`;
}

/** Per-chunk and total character budgets for the model context.
 *
 * These were sized for Groq's shared 12k tokens/minute, back when Groq led
 * the chat cascade. It does not: PREFERENCE in router.ts puts Gemini first on
 * a paid key, Groq second, DeepSeek last, and `canTakePrompt` already SKIPS a
 * tier whose ceiling a prompt exceeds — Groq's 6,500 tokens is modelled there
 * and nowhere else. So the one provider these numbers protected is the one
 * provider the cascade can already route around, and every student was paying
 * for it on every question: six passages, three of them from any one book.
 *
 * Raised to what the tier that actually answers can hold. "The Gemini context
 * is far larger than anything this app builds" (providers.ts), and the cost
 * of being wrong in this direction is a slower first token, where the cost of
 * being wrong in the other is the model inventing the half of the answer it
 * was not given.
 *
 * The per-chunk budget still matches the chunker's MAX_CHARS (1600) so a
 * retrieved passage is never truncated mid-table: the model cannot reproduce
 * a passage in full — which the prompt requires — if the context only carried
 * half of it.
 */
const CHUNK_CHAR_BUDGET = 1600;
const TOTAL_CHAR_BUDGET = 28000;

/** Uploads share the total budget rather than adding to it, and are placed
 * FIRST: the student attached the file because it is what they want to talk
 * about.
 *
 * 2,500 characters was under one page. A student uploading a four-page review
 * sheet had three of those pages silently dropped before the model saw them,
 * then got a two-line answer about a two-page paper and reasonably concluded
 * the app had not read it. It had not. A scanned A4 page of Japanese
 * transcribes to roughly 1,500-3,000 characters, so this holds a six-page
 * handout whole — which is the size the course actually sets.
 */
const UPLOAD_CHAR_BUDGET = 16000;

/** A student's own uploaded file, as context. */
export interface AttachedUpload {
  filename: string;
  extracted: string;
  /** It came with the message being answered, rather than an earlier one. */
  isNew?: boolean;
}

/** How a past-paper excerpt names itself: the sitting and the topic it
 * tested, where the page printed them. Only what was actually transcribed —
 * a paper whose header did not survive is described as a past paper and
 * nothing more, rather than being given a term it might not have. */
function pastPaperLabel(chunk: RetrievedChunk): string {
  const meta = chunk.metadata ?? {};
  const text = (key: string) => (typeof meta[key] === "string" ? (meta[key] as string) : null);
  const topic = text("topic");
  const parts = [
    text("exam_term"),
    text("paper_title"),
    topic ? `Topic ${topic.replace(/^T/, "")}` : null,
  ].filter(Boolean);
  return parts.length > 0 ? `: ${parts.join(" ")}` : "";
}

/** Context block handed to the model alongside the student's question. */
export function contextBlock(
  chunks: RetrievedChunk[],
  uploads: AttachedUpload[] = [],
): string {
  if (chunks.length === 0 && uploads.length === 0) {
    return "No source material matched this question.";
  }

  const parts: string[] = [];
  let used = 0;

  for (const [index, upload] of uploads.entries()) {
    if (used >= UPLOAD_CHAR_BUDGET) break;
    // Four files are shared out rather than first come, first served: one
    // long PDF used to take the whole budget, and the screenshots attached
    // beside it reached the model as nothing at all. What a short file leaves
    // over goes to the ones after it.
    const share = Math.floor((UPLOAD_CHAR_BUDGET - used) / (uploads.length - index));
    const body = upload.extracted.slice(0, share);
    const when = upload.isNew ? "attached to THIS message" : "attached earlier in this chat";
    const cut = body.length < upload.extracted.length ? "\n[the rest of this file is not shown]" : "";
    const part = `--- [your upload] ${upload.filename} (${when}) ---\n${body}${cut}`;
    parts.push(part);
    used += part.length;
  }

  // Headers name the book the way a student would, not the way the index
  // does. "Source 3" and "[citable]" were machine labels sitting in the
  // model's context, and a model that reads "Source 3" writes "Source 3".
  for (const chunk of chunks) {
    const header = chunk.is_citable
      ? `${chunk.doc_title}${chunk.book_page ? `, p. ${chunk.book_page}` : ""}`
      : chunk.doc_type === "past_paper"
        ? // A past paper is neither the textbook nor a handout, and calling it
          // one costs the answer its best sentence: a student asking how a
          // pattern is tested wants to hear "this came up on the Topic 8
          // quiz", which the model can only say if the header tells it so.
          `past exam paper${pastPaperLabel(chunk)}`
        : `class handout: ${chunk.doc_title}`;
    const body = chunk.content.slice(0, CHUNK_CHAR_BUDGET);
    const part = `--- ${header} ---\n${body}`;
    if (used + part.length > TOTAL_CHAR_BUDGET && parts.length > 0) break;
    parts.push(part);
    used += part.length;
  }
  return parts.join("\n\n");
}

/** How much of the conversation the model is given.
 *
 * All of it used to go every turn. A long session then spent its whole
 * per-minute token budget re-reading itself, which slows generation and
 * eventually squeezes out the course material — the one part of the prompt
 * that makes the answer correct. Recent turns are what a follow-up refers to;
 * the rest is history.
 *
 * Eight messages is four exchanges, and it was cut that fine for the same
 * per-minute ceiling the character budgets above were cut for — a ceiling the
 * cascade now routes around rather than suffers. Four exchanges is not much
 * of a lesson: a student who asks a question, is given a list, says it is
 * incomplete, asks for meanings too and then asks about a different topic has
 * already pushed the start of their own question out of the window, which is
 * what "it forgets what we were talking about" means in practice. */
const HISTORY_TURNS = 15;

/** And how much of it by SIZE, which is the limit that actually binds.
 *
 * Counting messages assumes they are about the same size, and they stopped
 * being: a question that asks for every verb in seven topics is answered with
 * a sixty-row table, and sixteen turns of those is a prompt made almost
 * entirely of the app re-reading its own homework — slower every turn, and
 * eventually crowding out the course material that makes the next answer
 * right. Sixteen ordinary turns fit well inside this; one enormous one is
 * kept whole and simply leaves less room behind it.
 */
const HISTORY_CHAR_BUDGET = 24000;

/** Never fewer than this, however large they are. A follow-up is usually
 * about the turn immediately before it, and dropping that to save characters
 * answers the wrong question entirely. */
const HISTORY_FLOOR = 4;

export function recentTurns<T>(
  messages: T[],
  limit = HISTORY_TURNS,
  charBudget = HISTORY_CHAR_BUDGET,
): T[] {
  const recent = messages.length <= limit ? messages : messages.slice(-limit);

  let used = 0;
  let keptFrom = recent.length;
  for (let i = recent.length - 1; i >= 0; i--) {
    used += JSON.stringify(recent[i]).length;
    const kept = recent.length - i;
    if (used > charBudget && kept > HISTORY_FLOOR) break;
    keptFrom = i;
  }
  return recent.slice(keptFrom);
}
