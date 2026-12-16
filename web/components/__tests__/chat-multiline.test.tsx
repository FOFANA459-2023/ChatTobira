import { act, createEvent, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { Chat } from "../chat";

vi.mock("next/navigation", () => ({ usePathname: () => "/" }));
const uploadToSignedUrl = vi.fn();
vi.mock("@/lib/supabase/client", () => ({
  createClient: () => ({
    auth: { signOut: vi.fn() },
    storage: { from: () => ({ uploadToSignedUrl }) },
  }),
}));

interface Body {
  uploadIds?: number[];
  newUploadIds?: number[];
  viewUploadIds?: number[];
}
const sent: { text: string; body: Body }[] = [];
let status = "ready";
vi.mock("@ai-sdk/react", async () => {
  const { useState } = await import("react");
  return {
    useChat: (options: { messages?: unknown[]; transport: { body: () => object } }) => {
      const [messages, setMessages] = useState<unknown[]>(options.messages ?? []);
      return {
        messages,
        setMessages,
        sendMessage: ({ text }: { text: string }) => {
          // The SDK builds the body as it sends, before React has rendered.
          sent.push({ text, body: options.transport.body() as Body });
          setMessages((all) => [
            ...all,
            { id: `u${all.length}`, role: "user", parts: [{ type: "text", text }] },
          ]);
          return Promise.resolve();
        },
        clearError: vi.fn(),
        status,
        error: undefined,
      };
    },
  };
});

const box = () => screen.getByPlaceholderText(/ask in Japanese or English/) as HTMLTextAreaElement;
const type = (value: string) => fireEvent.change(box(), { target: { value } });
const LINES = "次の文を直してください：\n\n1. 私は学生です。\n2. 昨日、映画を見る。";

let nextId = 1;
const fetchMock = vi.fn();

beforeEach(() => {
  sent.length = 0;
  status = "ready";
  nextId = 1;
  uploadToSignedUrl.mockReset().mockResolvedValue({ error: null });
  fetchMock.mockReset().mockImplementation(async (url: string, init?: { method?: string }) => {
    if (url !== "/api/upload") return new Response("{}");
    if (init?.method === "PATCH") return new Response(JSON.stringify({ status: "ready" }));
    return new Response(JSON.stringify({ id: nextId++, bucket: "b", path: "p", token: "t" }));
  });
  vi.stubGlobal("fetch", fetchMock);
  URL.createObjectURL = vi.fn(() => "blob:picture");
});
afterEach(() => vi.unstubAllGlobals());

describe("writing more than one line", () => {
  it("sends on Enter and starts a new line on Shift+Enter", () => {
    render(<Chat authenticated firstName="Rin" />);
    type(LINES);
    const newline = createEvent.keyDown(box(), { key: "Enter", shiftKey: true });
    fireEvent(box(), newline);
    // Left to the browser, whose own Shift+Enter is the new line.
    expect(newline.defaultPrevented).toBe(false);
    expect(sent).toHaveLength(0);

    fireEvent.keyDown(box(), { key: "Enter" });
    expect(sent[0].text).toBe(LINES);
    expect(box().value).toBe("");
  });

  it("does not send on the Enter that accepts a kanji conversion", () => {
    render(<Chat authenticated firstName="Rin" />);
    type("きょうと");
    fireEvent.keyDown(box(), { key: "Enter", isComposing: true });
    fireEvent.keyDown(box(), { key: "Enter", keyCode: 229 });
    expect(sent).toHaveLength(0);
  });

  it("makes Enter a new line on a phone, where Shift+Enter cannot be typed", () => {
    vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
    render(<Chat authenticated firstName="Rin" />);
    type("一行目");
    fireEvent.keyDown(box(), { key: "Enter" });
    expect(sent).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(sent[0].text).toBe("一行目");
  });

  it("keeps the words when Enter is pressed while an answer is still arriving", () => {
    status = "streaming";
    render(<Chat authenticated firstName="Rin" />);
    type("次の質問");
    fireEvent.keyDown(box(), { key: "Enter" });
    expect(sent).toHaveLength(0);
    expect(box().value).toBe("次の質問");
  });

  it("shows the lines as they were written, without the empty ones around them", () => {
    render(<Chat authenticated firstName="Rin" />);
    type(`\n  \n　${LINES}\n\n`);
    fireEvent.keyDown(box(), { key: "Enter" });
    // The full-width space a Japanese paragraph opens with is part of it.
    expect(sent[0].text).toBe(`　${LINES}`);
    const bubble = screen.getByText((_, el) => el?.tagName === "P" && el.textContent === `　${LINES}`);
    expect(bubble).toHaveClass("whitespace-pre-wrap");
  });

  it("sends nothing for a box of empty lines", () => {
    render(<Chat authenticated firstName="Rin" />);
    type("\n \n");
    expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();
    fireEvent.keyDown(box(), { key: "Enter" });
    expect(sent).toHaveLength(0);
  });
});

describe("pasting and dropping files", () => {
  const shot = () => new File(["png"], "image.png", { type: "image/png" });
  const clip = (files: File[], text = "") => ({ clipboardData: { files, getData: () => text } });
  const staged = () => within(screen.getByRole("list", { name: "Attached files" }));

  it("attaches a pasted screenshot, gives it a name and shows it", async () => {
    render(<Chat authenticated firstName="Rin" />);
    fireEvent.paste(document.body, clip([shot()]));
    expect(await screen.findByText(/^Screenshot \d{4}-\d\d-\d\d .*\.png$/)).toBeInTheDocument();
    expect(staged().getByRole("listitem").querySelector("img")).toHaveAttribute("src", "blob:picture");
    await waitFor(() => expect(staged().getByText("ready")).toBeInTheDocument());

    type("What does this say?");
    fireEvent.keyDown(box(), { key: "Enter" });
    expect(sent[0].body).toMatchObject({ uploadIds: [1], newUploadIds: [1], viewUploadIds: [1] });

    // The next question is not the one that brought it, but can still see it.
    type("And the second line?");
    fireEvent.keyDown(box(), { key: "Enter" });
    expect(sent[1].body.newUploadIds).toBeUndefined();
    expect(sent[1].body).toMatchObject({ uploadIds: [1], viewUploadIds: [1] });
  });

  it("stops looking at a file the conversation has moved on from, but keeps its text", () => {
    const messages = Array.from({ length: 9 }, (_, i) => ({
      id: `m${i}`,
      role: (i % 2 ? "assistant" : "user") as "user" | "assistant",
      parts: [{ type: "text" as const, text: `${i}` }],
    }));
    render(
      <Chat
        authenticated
        initial={{ id: 5, messages, uploads: [{ id: 3, filename: "old.jpg", status: "ready", after: 0 }] }}
      />,
    );
    type("Something else");
    fireEvent.keyDown(box(), { key: "Enter" });
    expect(sent[0].body).toMatchObject({ uploadIds: [3], viewUploadIds: [] });
  });

  it("leaves pasted text alone, even when a picture of it comes along", () => {
    render(<Chat authenticated firstName="Rin" />);
    // What Word puts on the clipboard.
    const paste = createEvent.paste(box(), clip([shot()], "一行目\n二行目"));
    fireEvent(box(), paste);
    expect(paste.defaultPrevented).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("takes a dropped PDF, and never lets the browser open it instead of the page", async () => {
    render(<Chat authenticated firstName="Rin" />);
    const pdf = new File(["x"], "worksheet.pdf", { type: "application/pdf" });
    const data = { dataTransfer: { types: ["Files"], files: [pdf] } };
    fireEvent.dragOver(box(), data);
    expect(screen.getByText(/Drop photos, screenshots or PDFs here/)).toBeInTheDocument();
    const drop = createEvent.drop(box(), data);
    fireEvent(box(), drop);
    expect(drop.defaultPrevented).toBe(true);
    expect(await screen.findByText("worksheet.pdf")).toBeInTheDocument();
    expect(screen.queryByText(/Drop photos/)).not.toBeInTheDocument();
  });

  it("takes four at most and says so", async () => {
    render(<Chat authenticated firstName="Rin" />);
    const files = [1, 2, 3, 4, 5].map((n) => new File(["x"], `p${n}.png`, { type: "image/png" }));
    await act(async () => void fireEvent.paste(box(), clip(files)));
    expect(await screen.findByText(/up to 4 files/)).toBeInTheDocument();
    expect(staged().getAllByRole("listitem")).toHaveLength(4);
  });

  it("asks a visitor to sign in rather than doing nothing", async () => {
    render(<Chat authenticated={false} />);
    fireEvent.paste(box(), clip([shot()]));
    expect(await screen.findByRole("alert")).toHaveTextContent(/Sign in to attach/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not carry an unsent file into a new chat", async () => {
    render(<Chat authenticated firstName="Rin" />);
    fireEvent.paste(box(), clip([shot()]));
    await waitFor(() => expect(staged().getByText("ready")).toBeInTheDocument());
    fireEvent.click(screen.getAllByRole("button", { name: /New chat/i })[0]);
    expect(screen.queryByRole("list", { name: "Attached files" })).not.toBeInTheDocument();
  });

  it("draws the photos of a reopened chat from storage", () => {
    render(
      <Chat
        authenticated
        initial={{
          id: 5,
          messages: [],
          uploads: [
            { id: 3, filename: "page.jpg", status: "ready", after: 0, preview: "/api/upload/view?id=3" },
          ],
        }}
      />,
    );
    const link = screen.getByRole("link", { name: "View page.jpg" });
    const image = link.querySelector("img")!;
    expect(image).toHaveAttribute("src", "/api/upload/view?id=3");
    // An iPhone photo Chrome cannot draw leaves the name, not a broken box.
    fireEvent.error(image);
    expect(link.querySelector("img")).toBeNull();
    expect(screen.getByRole("link", { name: "page.jpg" })).toBeInTheDocument();
  });
});
