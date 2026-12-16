/** Writing more than one line, in a real browser.
 *
 * jsdom has no layout, no clipboard and no keyboard of its own, so it cannot
 * say whether the box grows, whether a paste keeps its lines, or whether the
 * page scrolls sideways on a phone. The answer is stubbed for the same reasons
 * as in chat-quiz.spec.ts. */
import { expect, test, type Page } from "@playwright/test";

const LINES = "次の文を直してください：\n\n1. 私は学生です。\n2. 昨日、映画を見る。";

async function open(page: Page) {
  const asked: string[] = [];
  await page.route("**/api/chat", async (route) => {
    const { messages } = route.request().postDataJSON();
    asked.push(messages.at(-1).parts[0].text);
    const chunks = [
      { type: "start" },
      { type: "text-start", id: "0" },
      { type: "text-delta", id: "0", delta: "Checked." },
      { type: "text-end", id: "0" },
      { type: "finish" },
    ];
    await route.fulfill({
      status: 200,
      headers: { "content-type": "text/event-stream", "x-vercel-ai-ui-message-stream": "v1" },
      body: chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n",
    });
  });
  await page.goto("/");
  await page.getByRole("button", { name: /I understand/ }).click().catch(() => {});
  return { box: page.getByPlaceholder(/ask in Japanese or English/), asked };
}

async function paste(page: Page, data: { text?: string; image?: boolean }) {
  await page.evaluate(({ text, image }) => {
    const clipboard = new DataTransfer();
    if (text) clipboard.setData("text/plain", text);
    if (image) clipboard.items.add(new File(["x"], "image.png", { type: "image/png" }));
    (document.activeElement ?? document.body).dispatchEvent(
      new ClipboardEvent("paste", { clipboardData: clipboard, bubbles: true, cancelable: true }),
    );
  }, data);
}

test.describe("the question box", () => {
  test("Shift+Enter makes a line, the box grows, and Enter sends it as written", async ({ page }) => {
    const { box, asked } = await open(page);
    const oneLine = (await box.boundingBox())!.height;
    await box.click();
    for (const [i, line] of LINES.split("\n").entries()) {
      if (i > 0) await page.keyboard.press("Shift+Enter");
      await page.keyboard.insertText(line);
    }
    await expect(box).toHaveValue(LINES);
    const fourLines = (await box.boundingBox())!.height;
    expect(fourLines).toBeGreaterThan(oneLine + 40);
    // All of it in view, nothing to scroll.
    expect(await box.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeLessThanOrEqual(1);

    await page.keyboard.press("Enter");
    await expect(page.getByText("Checked.")).toBeVisible();
    expect(asked).toEqual([LINES]);
    await expect(box).toHaveValue("");
    expect((await box.boundingBox())!.height).toBe(oneLine);

    // On the screen as four lines, not run together.
    const bubble = page.locator("p.whitespace-pre-wrap", { hasText: "次の文を直してください" });
    expect(await bubble.innerText()).toBe(LINES);
    expect((await bubble.boundingBox())!.height).toBeGreaterThan(80);
  });

  test("copied text keeps its lines through a real copy and paste", async ({ page, context }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    const { box } = await open(page);
    await page.evaluate((text) => navigator.clipboard.writeText(text), LINES);
    await box.click();
    await page.keyboard.press("Control+V");
    expect((await box.inputValue()).replace(/\r/g, "")).toBe(LINES);
  });

  test("a long paste scrolls inside the box and leaves the page usable on a phone", async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 667 });
    const { box } = await open(page);
    await box.fill(Array.from({ length: 60 }, (_, i) => `${i + 1}行目の文です。`).join("\n"));
    expect((await box.boundingBox())!.height).toBeLessThanOrEqual(194);
    // A row to itself, rather than what three buttons leave over.
    expect((await box.boundingBox())!.width).toBeGreaterThan(320);
    const send = (await page.getByRole("button", { name: "Send" }).boundingBox())!;
    expect(send.x + send.width).toBeLessThanOrEqual(375);
    expect(send.y + send.height).toBeLessThanOrEqual(667);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
  });

  test("a visitor who pastes a screenshot is told to sign in", async ({ page }) => {
    await open(page);
    await paste(page, { image: true });
    await expect(page.getByText(/Sign in to attach/)).toBeVisible();
  });
});
