import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { ChatDb } from "../src/db.js";
import { llmKey } from "../src/llmKey.js";
import { SellerRegistry } from "../src/sellers.js";
import { SessionStore } from "../src/session.js";

const PASSWORD = "correct-horse-battery";
const ALPHA = "alpha-presses";
let reject = false;

/** Fake Claude: a revoked key throws Anthropic's 401 (as the SDK does); otherwise one short reply. */
const client = {
  beta: {
    messages: {
      stream() {
        if (reject) throw Object.assign(new Error('401 {"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}'), { status: 401 });
        const events = [
          { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
          { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Please share your mobile number." } },
          { type: "content_block_stop", index: 0 },
        ];
        return {
          async *[Symbol.asyncIterator]() {
            yield* events;
          },
          finalMessage: async () => ({ content: [{ type: "text", text: "Please share your mobile number." }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }),
        };
      },
    },
  },
} as unknown as Anthropic;

let base = "";
let close: () => void;
const auth = { Authorization: `Basic ${Buffer.from(`admin:${PASSWORD}`).toString("base64")}` };
const chat = (message: string) =>
  fetch(`${base}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: "https://www.alphapresses.example" },
    body: JSON.stringify({ seller: ALPHA, sessionId: "llm-key-session", message, pageUrl: "https://www.alphapresses.example/" }),
  }).then((r) => r.text());
const health = async () => (await (await fetch(`${base}/health`)).json()) as any;

beforeAll(async () => {
  const sellers = SellerRegistry.load(path.join(__dirname, "fixtures", "sellers"), fs.mkdtempSync(path.join(os.tmpdir(), "llm-key-")));
  const db = new ChatDb(":memory:");
  const app = createApp({ client, sellers, sessions: new SessionStore(db), db, allowedOrigins: [], adminPassword: PASSWORD });
  const server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  close = () => server.close();
});
afterAll(() => close?.());

describe("Anthropic key", () => {
  it("says plainly when Anthropic rejects ANTHROPIC_API_KEY, and clears it once a reply works", async () => {
    expect(llmKey.rejectedAt).toBeNull();
    reject = true;
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    await chat("hello");
    expect((await health()).llm).toEqual({ keyRejected: true });
    expect(err.mock.calls.some((c) => String(c[0]).includes("[llm] Anthropic rejected ANTHROPIC_API_KEY"))).toBe(true);
    const admin = await (await fetch(`${base}/admin`, { headers: auth })).text();
    expect(admin).toContain("Anthropic rejected <code>ANTHROPIC_API_KEY</code>");
    expect(admin).toContain("replace <code>ANTHROPIC_API_KEY</code> on Render");
    // Logged once, not on every message.
    const before = err.mock.calls.filter((c) => String(c[0]).startsWith("[llm]")).length;
    await chat("hello again");
    expect(err.mock.calls.filter((c) => String(c[0]).startsWith("[llm]")).length).toBe(before);
    err.mockRestore();
    reject = false;
    await chat("9876543210");
    expect((await health()).llm).toBeUndefined();
    expect(await (await fetch(`${base}/admin`, { headers: auth })).text()).not.toContain("Anthropic rejected");
  });

  it("ignores errors that say nothing about the key", () => {
    llmKey.failed(Object.assign(new Error("overloaded"), { status: 529 }));
    llmKey.failed(new Error("network"));
    expect(llmKey.rejectedAt).toBeNull();
  });
});
