import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { attachFile, pastedFiles, prepareFile, UNSUPPORTED } from "../attach-file";
import { placeUploads, tidyMessage, titleFrom } from "../history";
import { contextBlock, systemPrompt } from "../prompt";
import { contentTypeOf } from "../uploads";

const uploadToSignedUrl = vi.fn();
vi.mock("@/lib/supabase/client", () => ({
  createClient: () => ({ storage: { from: () => ({ uploadToSignedUrl }) } }),
}));

const fetchMock = vi.fn();
beforeEach(() => {
  vi.stubGlobal("fetch", fetchMock.mockReset());
  uploadToSignedUrl.mockReset();
});
afterEach(() => vi.unstubAllGlobals());

const file = (name: string, type: string, body = "x") => new File([body], name, { type });

describe("what a file is", () => {
  it("goes by the ending when the browser gives no type", () => {
    expect(contentTypeOf("IMG_1.HEIC", "")).toBe("image/heic");
    expect(contentTypeOf("a.pdf", "application/octet-stream")).toBe("application/pdf");
    expect(contentTypeOf("a.jpg", "image/jpg")).toBe("image/jpeg");
    expect(contentTypeOf("notes", "")).toBe("");
  });

  it("puts the type right on the file, because Storage records what it claims", async () => {
    const ready = await prepareFile(file("IMG_1.HEIC", ""));
    expect(ready).toBeInstanceOf(File);
    expect((ready as File).type).toBe("image/heic");
  });

  it("refuses what cannot be read, with a reason", async () => {
    expect(await prepareFile(file("deck.pptx", "application/vnd.ms-powerpoint"))).toBe(UNSUPPORTED);
    expect(await prepareFile(file("a.png", "image/png", ""))).toMatch(/empty/);
    // No canvas here to redraw it with, as in a browser that cannot decode it.
    expect(await prepareFile(file("a.gif", "image/gif"))).toBe(UNSUPPORTED);
  });

  it("redraws a GIF as a JPEG, on white", async () => {
    const context = { fillStyle: "", fillRect: vi.fn(), drawImage: vi.fn() };
    vi.stubGlobal("createImageBitmap", async () => ({ width: 6000, height: 3000, close() {} }));
    const canvas = {
      width: 0,
      height: 0,
      getContext: () => context,
      toBlob: (done: (b: Blob) => void, type: string) => done(new Blob(["jpeg"], { type })),
    };
    const create = vi.spyOn(document, "createElement").mockReturnValue(canvas as never);
    const ready = (await prepareFile(file("cat.gif", "image/gif"))) as File;
    create.mockRestore();
    expect([ready.name, ready.type]).toEqual(["cat.jpg", "image/jpeg"]);
    expect([canvas.width, canvas.height]).toEqual([3000, 1500]);
    expect(context.fillStyle).toBe("#fff");
  });
});

describe("a bad connection", () => {
  const started = () => new Response(JSON.stringify({ id: 9, bucket: "b", path: "p", token: "t" }));
  const callbacks = () => ({ onAttached: vi.fn(), onUpdate: vi.fn() });

  it("says so when the upload cannot be started", async () => {
    fetchMock.mockRejectedValue(new TypeError("Failed to fetch"));
    const on = callbacks();
    expect(await attachFile(file("a.pdf", "application/pdf"), on)).toMatch(/Check your connection/);
    expect(on.onAttached).not.toHaveBeenCalled();
  });

  it("asks the server about an upload that broke off, which refunds one that never landed", async () => {
    uploadToSignedUrl.mockRejectedValue(new TypeError("network"));
    fetchMock.mockImplementation(async (_: string, init: { method: string }) =>
      init.method === "POST"
        ? started()
        : new Response(JSON.stringify({ reason: "could not be read back" }), { status: 502 }),
    );
    const on = callbacks();
    expect(await attachFile(file("a.pdf", "application/pdf"), on)).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(on.onUpdate).toHaveBeenLastCalledWith(9, {
      status: "failed",
      detail: "Upload interrupted. Please attach it again.",
    });
  });

  it("never leaves a file reading for ever", async () => {
    uploadToSignedUrl.mockResolvedValue({ error: null });
    fetchMock.mockImplementation(async (_: string, init: { method: string }) => {
      if (init.method === "POST") return started();
      throw new TypeError("network");
    });
    const on = callbacks();
    await attachFile(file("a.pdf", "application/pdf"), on);
    expect(on.onUpdate).toHaveBeenLastCalledWith(9, expect.objectContaining({ status: "failed" }));
  });
});

describe("the clipboard", () => {
  const data = (files: File[], text = "") => ({ files, getData: () => text }) as unknown as DataTransfer;
  const at = new Date(2026, 11, 16, 9, 5, 7);

  it("names a screenshot for when it was pasted", () => {
    expect(pastedFiles(data([file("image.png", "image/png")]), at)[0].name).toBe(
      "Screenshot 2026-12-16 09.05.07.png",
    );
  });

  it("numbers them only when there is more than one", () => {
    const shot = () => file("image.png", "image/png");
    const names = (files: File[]) => pastedFiles(data(files), at).map((f) => f.name);
    expect(names([shot(), file("hw.pdf", "application/pdf")])).toEqual([
      "Screenshot 2026-12-16 09.05.07.png",
      "hw.pdf",
    ]);
    expect(names([shot(), shot()])[1]).toBe("Screenshot 2026-12-16 09.05.07 (2).png");
  });

  it("takes a copied file, whose name comes along as text, and not copied words", () => {
    expect(pastedFiles(data([file("hw.pdf", "application/pdf")], "hw.pdf"))).toHaveLength(1);
    expect(pastedFiles(data([file("image.png", "image/png")], "some words"))).toHaveLength(0);
    expect(pastedFiles(null)).toHaveLength(0);
  });
});

describe("what is kept of a message", () => {
  it("keeps its lines, and names the chat on one", () => {
    const text = "\n　一行目\n\n二行目\n";
    expect(tidyMessage(text)).toBe("　一行目\n\n二行目");
    expect(titleFrom(text)).toBe("一行目 二行目");
    expect(tidyMessage(" \n ")).toBe("");
  });

  it("gives a saved photo its picture back, and a PDF none", () => {
    const row = (id: number, content_type: string) => ({
      id,
      filename: "f",
      content_type,
      status: "ready",
      error: null,
      created_at: "2026-12-16T00:00:00Z",
    });
    const [photo, pdf] = placeUploads([row(1, "image/png"), row(2, "application/pdf")], []);
    expect(photo.preview).toBe("/api/upload/view?id=1");
    expect(pdf.preview).toBeUndefined();
  });
});

describe("what the tutor is told about the files", () => {
  it("marks the ones that came with this message", () => {
    const block = contextBlock([], [
      { filename: "new.png", extracted: "新しい", isNew: true },
      { filename: "old.png", extracted: "古い" },
    ]);
    expect(block).toContain("[your upload] new.png (attached to THIS message)");
    expect(block).toContain("[your upload] old.png (attached earlier in this chat)");
    expect(systemPrompt({}, { hasUploads: true })).toContain("attached to THIS message");
  });

  it("does not let one long PDF push the files beside it out", () => {
    const block = contextBlock([], [
      { filename: "long.pdf", extracted: "あ".repeat(24_000), isNew: true },
      { filename: "shot.png", extracted: "締め切りは金曜日です", isNew: true },
    ]);
    expect(block).toContain("締め切りは金曜日です");
    expect(block).toContain("the rest of this file is not shown");
  });
});
