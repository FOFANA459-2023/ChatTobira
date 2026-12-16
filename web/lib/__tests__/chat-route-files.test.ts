// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

/** The chat route from request to saved row, with the network faked.
 *
 * What it holds is everything about a file that only exists between the
 * pieces: which file the tutor is told "this" means, what the search looks
 * for, who is shown the picture, and that none of it reaches a classmate. */

const inserted: { table: string; rows: unknown }[] = [];
const rpc = vi.fn();
const embedded: string[] = [];
const calls: { provider: string; model: string; prompt: unknown }[] = [];
const download = vi.fn();
let googleFails = false;
let uploads: object[] = [];

function table(name: string) {
  const result = { data: name === "uploads" ? uploads : { id: 77 }, error: null };
  const chain: Record<string, unknown> = {};
  for (const step of ["select", "update", "eq", "in", "not", "is", "single", "order", "limit"]) {
    chain[step] = () => chain;
  }
  chain.insert = (rows: unknown) => {
    inserted.push({ table: name, rows });
    return chain;
  };
  chain.then = (ok: (value: object) => unknown) => Promise.resolve(result).then(ok);
  return chain;
}
vi.mock("@/lib/supabase/server", () => ({
  isSupabaseConfigured: () => true,
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: { id: "u1", email: "a@apu.ac.jp" } } }) },
    from: table,
    rpc,
  }),
}));
vi.mock("@/lib/supabase/service", () => ({
  serviceClient: () => ({ storage: { from: () => ({ download }) } }),
}));
vi.mock("@/lib/allowance", () => ({
  spendAllowance: async () => ({ ok: true }),
  exhaustedMessage: () => "",
}));
vi.mock("@/lib/retrieval", async (original) => ({
  ...(await original<object>()),
  embedQuery: async (text: string) => {
    embedded.push(text);
    return [0.1, 0.2];
  },
  retrieve: async () => [],
  retrieveByKeywords: async () => [],
  retrieveByTopic: async () => [],
  retrieveByPage: async () => [],
  retrieveExact: async () => [],
}));

function streamOf(chunks: object[]) {
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
}

function provider(name: string) {
  // By hand, because ai/test brings in a package this project does not have.
  return () => (model: string) => ({
      specificationVersion: "v2",
      provider: name,
      modelId: model,
      supportedUrls: {},
      doStream: async ({ prompt }: { prompt: unknown }) => {
        calls.push({ provider: name, model, prompt });
        if (name === "google" && googleFails) throw new Error("overloaded");
        return {
          stream: streamOf([
              { type: "stream-start", warnings: [] },
              { type: "text-start", id: "0" },
              { type: "text-delta", id: "0", delta: "こたえです。" },
              { type: "text-end", id: "0" },
              {
                type: "finish",
                finishReason: "stop",
                usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
              },
          ]),
        };
      },
    });
}
vi.mock("@ai-sdk/google", () => ({ createGoogleGenerativeAI: provider("google") }));
vi.mock("@ai-sdk/deepseek", () => ({ createDeepSeek: provider("deepseek") }));
vi.mock("@ai-sdk/groq", () => ({ createGroq: provider("groq") }));

const { POST } = await import("@/app/api/chat/route");

const upload = (id: number, extracted: string, size = 4) => ({
  id,
  filename: `file${id}.png`,
  extracted,
  content_type: "image/png",
  size_bytes: size,
  storage_path: `u1/${id}.png`,
});
const say = (role: "user" | "assistant", text: string, i = 0) => ({
  id: `${role}${i}`,
  role,
  parts: [{ type: "text", text }],
});

async function ask(body: object) {
  const response = await POST(
    new Request("http://test/api/chat", { method: "POST", body: JSON.stringify(body) }),
  );
  const text = await response.text();
  return { status: response.status, text };
}
const system = () =>
  (calls.at(-1)!.prompt as { role: string; content: string }[]).find((m) => m.role === "system")!
    .content;
const lastUser = (call = calls.at(-1)!) =>
  (call.prompt as { role: string; content: { type: string; text?: string }[] }[])
    .filter((m) => m.role === "user")
    .at(-1)!.content;
const savedQuestion = () =>
  (inserted.find((i) => i.table === "messages")!.rows as { content: string }[])[0].content;

beforeEach(async () => {
  inserted.length = embedded.length = calls.length = 0;
  googleFails = false;
  uploads = [];
  rpc.mockReset().mockResolvedValue({ data: null });
  download.mockReset().mockImplementation(async () => ({ data: new Blob(["png!"]) }));
  vi.stubEnv("GOOGLE_API_KEY", "test");
  vi.stubEnv("GROQ_API_KEY", "test");
  vi.stubEnv("DEEPSEEK_API_KEY", "test");
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  (await import("@/lib/providers")).resetProviderHealth();
});

describe("a question with a file", () => {
  it("is about that file: marked, first, shown to the model, and searched for", async () => {
    // Out of order, as the database is free to return them.
    uploads = [upload(3, "古いページ"), upload(9, "二枚目"), upload(8, "〜ておく の練習")];
    const { status, text } = await ask({
      messages: [
        say("user", "Explain the て-form", 1),
        say("assistant", "The て-form…", 1),
        say("user", "explain this", 2),
      ],
      conversationId: 5,
      uploadIds: [3, 8, 9],
      newUploadIds: [8, 9],
      viewUploadIds: [8, 9],
    });
    expect(status).toBe(200);
    expect(text).toContain("こたえです。");

    const names = [...system().matchAll(/\[your upload\] (\S+) \(([^)]*)\)/g)].map((m) => [m[1], m[2]]);
    expect(names).toEqual([
      ["file8.png", "attached to THIS message"],
      ["file9.png", "attached to THIS message"],
      ["file3.png", "attached earlier in this chat"],
    ]);
    // Both new files, each named, and then the question.
    expect(lastUser().map((part) => part.type)).toEqual(["text", "file", "text", "file", "text"]);
    expect(lastUser().at(-1)!.text).toBe("explain this");
    // The page's own words, and not the question before this one.
    expect(embedded).toHaveLength(1);
    expect(embedded[0]).toContain("ておく");
    expect(embedded[0]).not.toContain("て-form");
  });

  it("never touches the answers shared between students", async () => {
    uploads = [upload(8, "私のメモ")];
    await ask({ messages: [say("user", "what is this grammar?")], uploadIds: [8], newUploadIds: [8] });
    expect(rpc).not.toHaveBeenCalled();
    // Even when the file could not be fetched: the question was still about one.
    uploads = [];
    await ask({ messages: [say("user", "what is this grammar?")], uploadIds: [8], newUploadIds: [8] });
    expect(rpc).not.toHaveBeenCalled();
  });

  it("gives a model that cannot see pictures the text alone", async () => {
    googleFails = true;
    uploads = [upload(8, "〜ておく")];
    const { text } = await ask({
      messages: [say("user", "explain this")],
      uploadIds: [8],
      newUploadIds: [8],
    });
    expect(text).toContain("こたえです。");
    expect(calls.at(-1)!.provider).toBe("deepseek");
    expect(lastUser().map((part) => part.type)).toEqual(["text"]);
    expect(system()).toContain("〜ておく");
  });

  it("still answers when the picture cannot be opened, or is too big to hold", async () => {
    uploads = [upload(8, "〜ておく")];
    download.mockRejectedValueOnce(new Error("storage is down"));
    const broken = await ask({ messages: [say("user", "explain")], uploadIds: [8], newUploadIds: [8] });
    expect(broken.text).toContain("こたえです。");
    expect(lastUser().map((part) => part.type)).toEqual(["text"]);

    download.mockClear();
    uploads = [upload(8, "〜ておく", 9.5 * 1024 * 1024)];
    const big = await ask({ messages: [say("user", "explain")], uploadIds: [8], newUploadIds: [8] });
    expect(big.text).toContain("こたえです。");
    expect(download).not.toHaveBeenCalled();
  });

  it("stops showing a file the chat has moved on from", async () => {
    uploads = [upload(8, "〜ておく")];
    await ask({
      messages: [say("user", "What is the difference between は and が?")],
      uploadIds: [8],
      viewUploadIds: [],
    });
    expect(download).not.toHaveBeenCalled();
    expect(system()).toContain("attached earlier in this chat");
  });
});

describe("what is saved", () => {
  it("is what the student wrote, lines and all, under a one-line title", async () => {
    const question = "Please answer in English.\n\n１．食べて\n２．飲んで\n\nWhich て-form is this?";
    await ask({ messages: [say("user", question)] });
    expect(savedQuestion()).toBe(question);
    const conversation = inserted.find((i) => i.table === "conversations")!.rows as { title: string };
    expect(conversation.title).toBe(question.replace(/\s+/g, " ").slice(0, 60));
  });

  it("searches with the opening of a pasted essay, not all of it", async () => {
    await ask({ messages: [say("user", `Check the grammar of this: ${"日本語の作文です。".repeat(900)}`)] });
    expect(embedded[0].length).toBeLessThanOrEqual(1_500);
    expect(savedQuestion().length).toBeGreaterThan(8_000);
  });
});
