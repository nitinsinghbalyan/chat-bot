import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { generateBotKey } from "../src/botKeys.js";
import { ChatDb } from "../src/db.js";
import { JevService, type SystemOneCaller } from "../src/jev.js";
import { validateSellerKb } from "../src/sellerKb.js";
import { SellerRegistry } from "../src/sellers.js";
import { SessionStore } from "../src/session.js";

const fixtures = path.join(__dirname, "fixtures");
const ALPHA = "alpha-presses";
const PASSWORD = "correct-horse-battery";
const auth = { Authorization: `Basic ${Buffer.from(`a:${PASSWORD}`).toString("base64")}` };

/** Claude must never be called when the seller's engine is Jev. */
let claudeCalls = 0;
const noClaude = {
  beta: {
    messages: {
      stream() {
        claudeCalls++;
        throw new Error("Claude was called");
      },
    },
  },
} as unknown as Anthropic;

/** A Jev that always says: the buyer names the first product option. */
const jevCaller: SystemOneCaller = {
  model: "jev-1.14.0",
  async systemOne(req) {
    const answers: Record<string, unknown> = {
      intent: { type: "choice", choice: "product", confidence: 0.9, probabilities: {} },
      language: { type: "choice", choice: "english", confidence: 0.9, probabilities: {} },
    };
    const product = req.questions.product as { criteria: Record<string, string> } | undefined;
    if (product) {
      const key = Object.keys(product.criteria).find((k) => k.includes("press")) ?? Object.keys(product.criteria)[0]!;
      answers.product = { type: "choice", choice: key, confidence: 0.95, probabilities: { [key]: 0.95 } };
      answers.about_product = { type: "noul", noul: 0.95 };
    }
    return { ok: true, res: { model: "jev-1.14.0", answers: answers as never, usage: { input_tokens: 900, output_tokens: 80 } }, ms: 200 };
  },
};

describe("a seller on the Jev reply engine", () => {
  const db = new ChatDb(":memory:");
  const testKey = generateBotKey();
  let base = "";
  let close: () => void;

  beforeAll(async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "jev-engine-app-"));
    const sellers = SellerRegistry.load(path.join(fixtures, "sellers"), path.join(dataDir, "sellers"));
    const r = validateSellerKb(JSON.parse(fs.readFileSync(path.join(fixtures, "kb", "alpha-kb-v5.json"), "utf8")));
    if (!r.ok) throw new Error("kb");
    sellers.setUploadedKb(ALPHA, r.kb);
    db.createBotKey(ALPHA, testKey.hash, testKey.prefix, "Auditor", "test");
    const jev = new JevService({ caller: jevCaller, mode: () => "off", minConfidence: 0.5 });
    const app = createApp({ client: noClaude, sellers, sessions: new SessionStore(db), db, allowedOrigins: [], adminPassword: PASSWORD, jev });
    const server = app.listen(0);
    await new Promise((r) => server.once("listening", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    close = () => server.close();
  });
  afterAll(() => close?.());

  it("is switched on from the seller page", async () => {
    expect((await (await fetch(`${base}/admin/sellers/${ALPHA}`, { headers: auth })).text())).toContain("Reply engine");
    const res = await fetch(`${base}/admin/sellers/${ALPHA}/engine`, { method: "POST", redirect: "manual", headers: { ...auth, Origin: base, "Content-Type": "application/x-www-form-urlencoded" }, body: "engine=jev" });
    expect(res.status).toBe(303);
    const info = await (await fetch(`${base}/api/v1/bots/${ALPHA}`, { headers: { "X-Bot-Key": testKey.key } })).json();
    expect(info.engine).toBe("jev");
    expect((await (await fetch(`${base}/health`)).json()).sellers.find((s: { slug: string }) => s.slug === ALPHA).engine).toBe("jev");
  });

  it("runs a Bot API chat with no Claude call, and logs Jev's call in the chats log", async () => {
    await fetch(`${base}/api/v1/bots/${ALPHA}/conversations`, { method: "POST", headers: { "Content-Type": "application/json", "X-Bot-Key": testKey.key }, body: JSON.stringify({ sessionId: "jev-engine-0001", name: "Ramesh", mobile: "9876543210", mobileVerified: true }) });
    const res = await fetch(`${base}/api/v1/bots/${ALPHA}/chat`, { method: "POST", headers: { "Content-Type": "application/json", "X-Bot-Key": testKey.key }, body: JSON.stringify({ sessionId: "jev-engine-0001", message: "need a cnc press brake" }) });
    const body = await res.json();
    expect(claudeCalls).toBe(0);
    expect(body.reply).toMatch(/^Hello Ramesh!\nHere's our /);
    expect(body.debug.calls).toEqual([expect.objectContaining({ kind: "jev-turn", model: "jev-1.14.0" })]);
    const chat = db.listChats({}, {}).rows[0]!;
    expect(db.chatTurns(chat.chatId)[0]!.calls).toEqual([expect.objectContaining({ kind: "jev-turn" })]);
  });
});
