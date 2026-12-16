// @vitest-environment node
/** Will Google still open the two live sessions this app asks for?
 *
 * Both were dead in December 2026 with every other test green: the translate
 * model had stopped taking TEXT and the voice model had stopped taking a
 * thinking budget. Each closes the connection at setup, and nothing that
 * fakes the socket can notice. Run this after touching either setup, or when
 * students say live translation or speaking practice has stopped:
 *
 *   LIVE_CHECK=1 npx vitest run live-sessions-live
 *
 * Opt-in, because it needs GOOGLE_API_KEY (read from .env.local) and spends a
 * few seconds of it.
 */

import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { LIVE_MODEL, LIVE_SOCKET_URL, liveSetup } from "../live-voice";
import { TRANSLATE_MODEL, translateSetup } from "../translate";

const enabled = process.env.LIVE_CHECK === "1";

function apiKey(): string {
  if (process.env.GOOGLE_API_KEY) return process.env.GOOGLE_API_KEY;
  const file = resolve(__dirname, "../../.env.local");
  const line = existsSync(file) && readFileSync(file, "utf8").match(/^GOOGLE_API_KEY=(.*)$/m);
  if (!line) throw new Error("GOOGLE_API_KEY is not set, here or in .env.local");
  return line[1].trim().replace(/^["']|["']$/g, "");
}

/** Open a session exactly as a browser does, and say how it went. */
async function open(setup: object, model: string): Promise<string> {
  const now = Date.now();
  const minted = await fetch("https://generativelanguage.googleapis.com/v1alpha/auth_tokens", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey() },
    body: JSON.stringify({
      uses: 1,
      expireTime: new Date(now + 60_000).toISOString(),
      newSessionExpireTime: new Date(now + 30_000).toISOString(),
      bidiGenerateContentSetup: setup,
    }),
  });
  if (!minted.ok) return `token refused: ${minted.status} ${(await minted.text()).slice(0, 300)}`;
  const { name } = (await minted.json()) as { name: string };
  return new Promise((done) => {
    const socket = new WebSocket(`${LIVE_SOCKET_URL}?access_token=${encodeURIComponent(name)}`);
    socket.binaryType = "arraybuffer";
    socket.onopen = () => socket.send(JSON.stringify({ setup: { model: `models/${model}` } }));
    socket.onmessage = (event) => {
      const text =
        typeof event.data === "string" ? event.data : new TextDecoder().decode(event.data);
      if (!JSON.parse(text).setupComplete) return;
      done("ready");
      socket.close();
    };
    socket.onclose = (event) => done(`closed: ${event.code} ${event.reason}`);
  });
}

describe.skipIf(!enabled)("the live sessions, against the real service", () => {
  it.each([
    ["a call the app opens", { level: null, language: "en", opening: true }],
    ["a later minute of it", { level: "F2", language: "ja", follow: true }],
  ] as const)("speaking practice: %s", async (_, options) => {
    expect(await open(liveSetup(options), LIVE_MODEL)).toBe("ready");
  }, 20_000);

  it.each(["en", "zh", "zh-TW", "vi"] as const)("live translation into %s", async (target) => {
    expect(await open(translateSetup({ source: "auto", target }), TRANSLATE_MODEL)).toBe("ready");
  }, 20_000);
});
