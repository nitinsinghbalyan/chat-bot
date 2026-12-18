import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { generateBotKey } from "../src/botKeys.js";
import { ChatDb } from "../src/db.js";
import { validateSellerKb } from "../src/sellerKb.js";
import { SellerRegistry } from "../src/sellers.js";
import { SessionStore } from "../src/session.js";
import { asciiDigits, carriedChips, forSpeech, hasWords, nudge, soundsHindi, spokenDigits, voiceSessionId, spokenOptions, voiceAgentSetting, voicePriceSetting } from "../src/voice.js";

const fixtures = path.join(__dirname, "fixtures");
const ALPHA = "alpha-presses";
const PASSWORD = "correct-horse-battery";

type Block = { type: "text"; text: string } | { type: "tool_use"; id: string; name: string; input: unknown };
type Scripted = { content: Block[]; stop_reason: string; delayMs?: number };

/** Fake Claude: replays scripted turns (optionally after a delay) and records every request. */
function fakeClaude(script: Scripted[], requests: any[], warms: any[] = []) {
  return {
    beta: {
      messages: {
        // The cache warm-up at call start (max_tokens 0: nothing generated).
        async create(params: any) {
          warms.push(structuredClone(params));
          return { content: [], stop_reason: "max_tokens", usage: { input_tokens: 10, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 48000 } };
        },
        stream(params: any) {
          requests.push(structuredClone(params));
          const next = script.shift() ?? { content: [{ type: "text", text: "OK." }], stop_reason: "end_turn" };
          const events = next.content.flatMap((block, index) =>
            block.type === "text"
              ? [
                  { type: "content_block_start", index, content_block: { type: "text", text: "" } },
                  { type: "content_block_delta", index, delta: { type: "text_delta", text: block.text } },
                  { type: "content_block_stop", index },
                ]
              : [
                  { type: "content_block_start", index, content_block: block },
                  { type: "content_block_stop", index },
                ],
          );
          return {
            async *[Symbol.asyncIterator]() {
              if (next.delayMs) await new Promise((r) => setTimeout(r, next.delayMs));
              yield* events;
            },
            finalMessage: async () => ({ ...next, model: "claude-haiku-5-5", usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 0 } }),
          };
        },
      },
    },
  } as unknown as Anthropic;
}
const text = (t: string): Scripted => ({ content: [{ type: "text", text: t }], stop_reason: "end_turn" });
const tool = (name: string, input: unknown, say?: string): Scripted => ({ content: [...(say ? [{ type: "text" as const, text: say }] : []), { type: "tool_use", id: `t-${name}-${Math.random()}`, name, input }], stop_reason: "tool_use" });

/**
 * A fake ElevenLabs agent: keeps the conversation and sends it whole on every turn, as the real one
 * does with a Custom LLM, then reads the streamed reply back.
 */
class FakeElevenLabs {
  readonly messages: Array<{ role: string; content: string }> = [{ role: "system", content: "You are the seller's voice assistant." }];
  constructor(
    private url: string,
    private key: string,
    private sessionId?: string,
  ) {}
  async turn(user?: string, opts: { push?: boolean } = {}) {
    if (user !== undefined && opts.push !== false) this.messages.push({ role: "user", content: user });
    const res = await fetch(this.url, {
      method: "POST",
      headers: { Authorization: `Bearer ${this.key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: "seller-bot", messages: this.messages, stream: true, temperature: 0.5, max_tokens: 300, ...(this.sessionId ? { elevenlabs_extra_body: { sessionId: this.sessionId } } : {}) }),
    });
    const raw = await res.text();
    const lines = raw.split("\n").filter((l) => l.startsWith("data: "));
    const chunks = lines.slice(0, -1).map((l) => JSON.parse(l.slice(6)));
    const deltas = chunks.map((c) => c.choices[0].delta.content ?? "").filter(Boolean);
    const reply = deltas.join("");
    if (res.ok) this.messages.push({ role: "assistant", content: reply });
    return { status: res.status, contentType: res.headers.get("content-type"), raw, lines, chunks, deltas, reply };
  }
}

describe("voice helpers", () => {
  it("turns spoken numbers into digits only when the message is a number", () => {
    expect(spokenDigits("nine eight seven six five four three two one zero")).toBe("9876543210");
    expect(spokenDigits("my number is nine eight seven six five, four three two one zero")).toBe("9876543210");
    expect(spokenDigits("ek do teen char paanch")).toBe("12345");
    expect(spokenDigits("nine double eight seven six five four three two one")).toBe("9887654321");
    expect(spokenDigits("do you have two press brakes")).toBe("do you have two press brakes");
    // An agent set to Hindi may transcribe in Devanagari.
    expect(spokenDigits("नौ आठ सात छह पांच चार तीन दो एक शून्य")).toBe("9876543210");
    expect(spokenDigits("मेरा नंबर ९८७६५४३२१० है")).toBe("मेरा नंबर 9876543210 है");
    expect(spokenDigits("९८७६५४३२१०")).toBe("9876543210");
    expect(spokenDigits("डबल पांच एक दो तीन")).toBe("55123");
    expect(spokenDigits("मुझे दो मशीन चाहिए")).toBe("मुझे दो मशीन चाहिए");
    expect(asciiDigits("५० पीस")).toBe("50 पीस");
  });
  it("guesses a Hindi caller from their first words", () => {
    expect(soundsHindi("Namaste, mujhe CNC press brake chahiye.")).toBe(true);
    expect(soundsHindi("मुझे मशीन चाहिए")).toBe(true);
    expect(soundsHindi("Hello, I'm looking for a press brake.")).toBe(false);
    expect(soundsHindi("Do you have a CNC press brake?")).toBe(false);
  });
  it("reads the call id from the extra body, else from the system prompt", () => {
    expect(voiceSessionId({ elevenlabs_extra_body: { sessionId: "abcdefghijklmnop" } })).toBe("abcdefghijklmnop");
    expect(voiceSessionId({ messages: [{ role: "system", content: "Sales assistant. Call id: abcdefghijklmnop12" }, { role: "user", content: "Call id: zzzzzzzzzzzzzzzzzz" }] })).toBe("abcdefghijklmnop12");
    expect(voiceSessionId({ messages: [{ role: "system", content: [{ type: "text", text: "call id abcdefghijklmnopqr" }] }] })).toBe("abcdefghijklmnopqr");
    // An unfilled variable or a buyer's words never count.
    expect(voiceSessionId({ messages: [{ role: "system", content: "Call id: {{session_id}}" }] })).toBe("");
    expect(voiceSessionId({ messages: [{ role: "user", content: "Call id: abcdefghijklmnop12" }] })).toBe("");
  });
  it("asks the open question again when the buyer goes quiet", () => {
    expect(nudge("Sure. Which press brake do you need? CNC press brake or NC press brake?", false)).toBe("I'm still here. Which press brake do you need? CNC press brake or NC press brake?");
    expect(nudge("Theek hai. Kitne pieces chahiye?", true)).toBe("Ji, boliye. Kitne pieces chahiye?");
    expect(nudge("Thank you.", false)).toBe("I'm still here. Please go ahead.");
    expect(nudge("", true)).toBe("Ji, boliye.");
  });
  it("treats a silent turn (\"...\") as no words", () => {
    expect(hasWords("...")).toBe(false);
    expect(hasWords("…")).toBe(false);
    expect(hasWords(" - ")).toBe(false);
    expect(hasWords("3 m")).toBe(true);
    expect(hasWords("हाँ")).toBe(true);
  });
  it("keeps the buttons when the bot asks the same question again after a side question", () => {
    const prev = { reply: "Ji. Kaunsi bending length chahiye?", chips: ["2.5 m", "3 m", "4 m"] };
    expect(carriedChips(prev, "delivery Delhi mein hogi?", "Haan, hamari team delivery arrange karti hai. Kaunsi bending length chahiye?")).toEqual(["2.5 m", "3 m", "4 m"]);
    // Answered (a button's words said): the next question gets its own buttons, not these.
    expect(carriedChips(prev, "3 m chahiye", "Theek hai. Kaunsi bending length chahiye?")).toEqual([]);
    // A different question: none.
    expect(carriedChips(prev, "pata nahi", "Koi baat nahi. Kitne pieces chahiye?")).toEqual([]);
    expect(carriedChips(undefined, "x", "Kaunsi bending length chahiye?")).toEqual([]);
  });
  it("makes replies speakable and reads the buttons out", () => {
    expect(forSpeech("OTP sent to xxxxxx3210. **Please** say it.")).toBe("OTP sent to the number ending 3210. Please say it.");
    expect(forSpeech("We've sent an OTP to xxxxxx3210. Please type it here.")).toBe("We've sent an OTP to the number ending 3210. Please say it.");
    expect(forSpeech("Army Mug & Mess Tray · Steel Thali")).toBe("Army Mug and Mess Tray, Steel Thali");
    expect(spokenOptions("Which control type?", ["NC", "CNC"], false)).toBe("NC or CNC?");
    expect(spokenOptions("NC or CNC?", ["NC", "CNC"], false)).toBe("");
    expect(spokenOptions("Kaunsa?", ["NC", "CNC", "Servo"], true)).toBe("NC, CNC ya Servo?");
  });
});

describe("the voice channel", () => {
  const db = new ChatDb(":memory:");
  const live = generateBotKey();
  const other = generateBotKey();
  const requests: any[] = [];
  const warms: any[] = [];
  const script: Scripted[] = [];
  const signedUrlCalls: Array<{ url: string; key: string | null }> = [];
  let signedStatus = 200;
  let signedBody = JSON.stringify({ detail: { status: "invalid_api_key", message: "Invalid API key" } });
  let base = "";
  let close: () => void;
  const completions = () => `${base}/api/v1/bots/${ALPHA}/voice/v1/chat/completions`;

  beforeAll(async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "voice-"));
    const sellers = SellerRegistry.load(path.join(fixtures, "sellers"), path.join(dataDir, "sellers"));
    const r = validateSellerKb(JSON.parse(fs.readFileSync(path.join(fixtures, "kb", "alpha-kb-v5.json"), "utf8")));
    if (!r.ok) throw new Error("kb");
    sellers.setUploadedKb(ALPHA, r.kb);
    db.createBotKey(ALPHA, live.hash, live.prefix, "ElevenLabs agent", "live");
    db.createBotKey("beta-pumps", other.hash, other.prefix, "Other", "live");
    const voiceFetch = (async (url: string, init?: RequestInit) => {
      // The agent check at call start (tests/voiceAgent.test.ts covers it): no such agent here.
      if (String(url).includes("/v1/convai/agents/")) return new Response("{}", { status: 404 });
      signedUrlCalls.push({ url: String(url), key: new Headers(init?.headers).get("xi-api-key") });
      if (signedStatus !== 200) return new Response(signedBody, { status: signedStatus });
      return new Response(JSON.stringify({ signed_url: "wss://api.elevenlabs.io/v1/convai/conversation?agent_id=agent_x&conversation_signature=sig" }), { status: 200 });
    }) as typeof fetch;
    const app = createApp({ client: fakeClaude(script, requests, warms), sellers, sessions: new SessionStore(db), db, allowedOrigins: [], adminPassword: PASSWORD, voiceFetch, elevenLabsApiKey: "el-test-key", voiceFillerAfterMs: 30 });
    const server = app.listen(0);
    await new Promise((r) => server.once("listening", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    close = () => server.close();
  });
  afterAll(() => close?.());

  it("only answers ElevenLabs with one of this seller's bot keys and a session from the page", async () => {
    const noKey = await fetch(completions(), { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ messages: [], stream: true }) });
    expect(noKey.status).toBe(401);
    expect((await new FakeElevenLabs(completions(), other.key, "sess-voice-000000001").turn("hi")).status).toBe(403);
    const none = await new FakeElevenLabs(completions(), live.key).turn("hi");
    expect(none.status).toBe(400);
    expect(none.raw).toContain("Call id: {{session_id}}");
  });

  it("streams OpenAI-style SSE chunks ending in [DONE], and opens the call when the agent has no first message", async () => {
    const call = new FakeElevenLabs(completions(), live.key, "sess-voice-000000002");
    const r = await call.turn();
    expect(r.status).toBe(200);
    expect(r.contentType).toContain("text/event-stream");
    expect(r.lines.at(-1)).toBe("data: [DONE]");
    expect(r.chunks[0]).toMatchObject({ object: "chat.completion.chunk", model: "seller-bot", choices: [{ index: 0, delta: { role: "assistant" } }] });
    expect(r.chunks.at(-1).choices[0].finish_reason).toBe("stop");
    expect(r.reply).toBe("Namaste! I'm the AI assistant for Alpha Presses. How can I help you today?");
    expect(requests).toHaveLength(0);
  });

  it("runs a whole call through the same bot: need first, buttons read out and shown in the chat, the mobile at the end without an OTP", async () => {
    const call = new FakeElevenLabs(completions(), live.key, "sess-voice-000000003");
    call.messages.push({ role: "assistant", content: "Namaste! I'm the AI assistant for Alpha Presses. How can I help you today?" });

    // The need comes first: no mobile or OTP asked, and the call's tools have save_mobile instead of the OTP login.
    script.push(
      tool("save_lead", { name: "", product: "CNC press brake", specs: [], requirements: "", quantity: "", buyer_type: "", firm: "", timeframe: "", city: "", complete: false }),
      tool("show_options", { options: ["CNC press brake", "NC press brake"] }, "Sure. Which press brake do you need?"),
    );
    let r = await call.turn("I need a press brake");
    const turn1 = requests.at(-2).messages.at(-1).content.at(-1).text as string;
    expect(turn1).toContain("<buyer_message>\nI need a press brake\n</buyer_message>");
    expect(turn1).toContain("Voice call: there is no login or OTP");
    expect(turn1).toContain("This is a live voice call");
    const tools = requests.at(-1).tools.map((t: { name: string }) => t.name);
    expect(tools).toContain("save_mobile");
    expect(tools).not.toContain("send_otp");
    expect(r.reply).toBe("Sure. Which press brake do you need? CNC press brake or NC press brake?");

    // ElevenLabs sends the same turn again: the same reply, and no new model call.
    const before = requests.length;
    call.messages.pop();
    r = await call.turn(undefined);
    expect(r.reply).toBe("Sure. Which press brake do you need? CNC press brake or NC press brake?");
    expect(requests.length).toBe(before);

    // The chat shows the same buttons; nothing is saved before the mobile.
    let ui = await (await fetch(`${base}/api/voice/${ALPHA}/ui?sessionId=sess-voice-000000003`)).json();
    expect(ui.ui).toMatchObject({ chips: ["CNC press brake", "NC press brake"], askFor: null, leadStage: "none" });

    script.push(tool("save_lead", { name: "Ramesh", product: "CNC press brake", specs: [], requirements: "", quantity: "2 pieces", buyer_type: "", firm: "", timeframe: "", city: "", complete: false }), text("Thanks Ramesh. Your mobile number, please?"));
    r = await call.turn("I am Ramesh, need two");
    // The mobile said as words reaches the bot as digits and is saved without an OTP.
    script.push(tool("save_mobile", { mobile: "9876543210" }), text("That's 98765 43210, right?"));
    r = await call.turn("nine eight seven six five four three two one zero");
    expect(requests.at(-2).messages.at(-1).content.at(-1).text).toContain("<buyer_message>\n9876543210\n</buyer_message>");
    expect(r.reply).toBe("That's 98765 43210, right?");
    ui = await (await fetch(`${base}/api/voice/${ALPHA}/ui?sessionId=sess-voice-000000003`)).json();
    expect(ui.ui.leadStage).toBe("captured");
    const lead = db.listLeads(10, ALPHA).find((l) => l.name === "Ramesh")!;
    expect(lead).toMatchObject({ mobile: "9876543210", product: "CNC press brake", quantity: "2 pieces", mobileVerified: false });

    // The chat is in the Chats log as a voice call, with its lead.
    const chat = db.listChats({ source: "voice" }, {}).rows[0]!;
    expect(chat).toMatchObject({ seller: ALPHA, source: "voice", buyerName: "Ramesh" });
  });

  it("may say a listed price as indicative on a call, never in the widget or Bot API", async () => {
    const call = new FakeElevenLabs(completions(), live.key, "sess-voice-000000004");
    script.push(text("The CNC press brake is listed at ₹ 4,50,000 per piece. That's indicative; our team confirms the final quote."));
    const r = await call.turn("what is the price of the cnc press brake");
    const turn = requests.at(-1).messages.at(-1).content.at(-1).text as string;
    expect(turn).toContain("Listed price (indicative; voice calls only): ₹ 4,50,000/Piece");
    expect(r.reply).toContain("₹ 4,50,000");

    // The same words in a text chat are replaced by the price guardrail, and the price isn't given to the model.
    script.push(text("The CNC press brake is listed at ₹ 4,50,000 per piece."));
    const chat = await fetch(`${base}/api/v1/bots/${ALPHA}/chat`, { method: "POST", headers: { "Content-Type": "application/json", "X-Bot-Key": live.key }, body: JSON.stringify({ sessionId: "text-chat-00000001", message: "what is the price of the cnc press brake" }) });
    const body = await chat.json();
    expect(body.reply).not.toContain("4,50,000");
    expect(requests.at(-1).messages.at(-1).content.at(-1).text).not.toContain("4,50,000");
  });

  it("shares a quotation as a PDF in the chat on a call", async () => {
    const call = new FakeElevenLabs(completions(), live.key, "sess-voice-000000009");
    script.push(
      tool("save_lead", { name: "", product: "CNC Press Brake", specs: [{ label: "Bending Length", value: "3 m" }], requirements: "", quantity: "2 pieces", buyer_type: "", firm: "", timeframe: "", city: "", complete: false }),
      tool("share_quotation", { product_id: "" }),
      text("I've shared the quotation in the chat: ₹ 4,50,000 per piece, indicative. Final price, GST and freight are confirmed by our team."),
    );
    const r = await call.turn("please send me a quotation for two cnc press brakes, 3 metre");
    expect(requests.at(-1).tools.map((t: { name: string }) => t.name)).toEqual(expect.arrayContaining(["find_products", "share_quotation"]));
    expect(r.reply).toContain("₹ 4,50,000");
    const ui = (await (await fetch(`${base}/api/voice/${ALPHA}/ui?sessionId=sess-voice-000000009`)).json()).ui;
    const card = ui.cards.find((c: { type: string }) => c.type === "document");
    expect(card.title).toMatch(/^Quotation Q-\d{8}-[0-9A-F]{4} \(PDF\)$/);
    const url = new URL(card.url);
    expect(url.pathname).toMatch(new RegExp(`^/s/${ALPHA}/quotation/[a-f0-9]{24}\\.pdf$`));
    const pdf = await fetch(`${base}${url.pathname}`);
    expect(pdf.status).toBe(200);
    expect(pdf.headers.get("content-type")).toContain("application/pdf");
    expect(pdf.headers.get("cache-control")).toBe("private, no-store");
    const body = Buffer.from(await pdf.arrayBuffer()).toString("latin1");
    expect(body.startsWith("%PDF-1.4")).toBe(true);
    expect(body).toContain("Rs. 4,50,000/Piece \\(indicative\\)");
    expect(body).toContain("Bending Length: 3 m");
    expect(body).toContain("2 pieces");
    // Another seller's path or a made-up token finds nothing.
    expect((await fetch(`${base}${url.pathname.replace(ALPHA, "beta-pumps")}`)).status).toBe(404);
    expect((await fetch(`${base}/s/${ALPHA}/quotation/${"0".repeat(24)}.pdf`)).status).toBe(404);

    // Once the lead is saved, Lead Manager links the quotation on the lead.
    script.push(tool("save_mobile", { mobile: "9876512345" }), tool("save_lead", { name: "Quote Buyer", product: "", specs: [], requirements: "", quantity: "", buyer_type: "", firm: "", timeframe: "", city: "", complete: false }), text("Thank you."));
    await call.turn("9876512345, I am Quote Buyer");
    const lead = db.listLeads(20, ALPHA).find((l) => l.name === "Quote Buyer")!;
    const auth = { Authorization: `Basic ${Buffer.from(`admin:${PASSWORD}`).toString("base64")}` };
    const page = await (await fetch(`${base}/s/${ALPHA}/lead-manager/leads/${lead.id}`, { headers: auth })).text();
    expect(page).toContain("Quotation sent");
    expect(page).toContain(`href="${url.pathname}"`);
  });

  it("says no price on a call when the seller turned listed prices off", async () => {
    db.setSetting(voicePriceSetting(ALPHA), "off");
    const call = new FakeElevenLabs(completions(), live.key, "sess-voice-000000006");
    script.push(text("The CNC press brake is listed at ₹ 4,50,000 per piece."));
    const r = await call.turn("what is the price of the cnc press brake");
    expect(requests.at(-1).messages.at(-1).content.at(-1).text).not.toContain("4,50,000");
    expect(r.reply).not.toContain("4,50,000");
    db.setSetting(voicePriceSetting(ALPHA), "");
  });

  it("says the Hindi filler on a Hindi caller's first turn", async () => {
    const call = new FakeElevenLabs(completions(), live.key, "sess-voice-000000008");
    script.push({ ...text("Kaunsa press brake chahiye?"), delayMs: 200 });
    const r = await call.turn("Namaste, mujhe press brake chahiye");
    expect(r.deltas[0]).toBe("Ji, ek second. ");
  });

  it("answers the same words said again in a new turn (a second 'haan'), and replays only a retry", async () => {
    const call = new FakeElevenLabs(completions(), live.key, "sess-voice-000000007");
    script.push(text("Automatic chahiye?"), text("Aur CNC chahiye?"));
    await call.turn("haan");
    const before = requests.length;
    const r = await call.turn("haan");
    expect(requests.length).toBe(before + 1);
    expect(r.reply).toBe("Aur CNC chahiye?");
    // A retry of that turn (no new buyer message) replays it without a model call.
    call.messages.pop();
    expect((await call.turn(undefined)).reply).toBe("Aur CNC chahiye?");
    expect(requests.length).toBe(before + 1);
  });

  it("says a short filler when the first words are slow", async () => {
    const call = new FakeElevenLabs(completions(), live.key, "sess-voice-000000005");
    script.push({ ...text("Please tell me your mobile number."), delayMs: 200 });
    const r = await call.turn("hello there");
    expect(r.deltas[0]).toBe("Sure, one moment. ");
    expect(r.reply).toBe("Sure, one moment. Please tell me your mobile number.");
  });

  it("never greets again mid-call when ElevenLabs asks without new words (a silence or a timeout)", async () => {
    const call = new FakeElevenLabs(completions(), live.key, "sess-voice-0000000silent");
    call.messages.push({ role: "assistant", content: "Namaste! I'm the AI assistant for Alpha Presses. How can I help you today?" });
    script.push(tool("show_options", { options: ["CNC press brake", "NC press brake"] }, "Sure. Which press brake do you need?"));
    await call.turn("I need a press brake");
    const before = requests.length;
    // The buyer says nothing: ElevenLabs asks again with the agent's turn last.
    const r = await call.turn(undefined);
    expect(r.reply).toBe("I'm still here. Which press brake do you need? CNC press brake or NC press brake?");
    expect(r.reply).not.toContain("Namaste");
    expect(requests.length).toBe(before);
    // A silence written as "..." is no answer either: the same question again, no model call.
    call.messages.push({ role: "user", content: "..." });
    const dots = await call.turn(undefined);
    expect(dots.reply).toBe("I'm still here. Which press brake do you need? CNC press brake or NC press brake?");
    expect(requests.length).toBe(before);
    // The turn's buttons are still the open question's, and say which words they answered.
    const ui = (await (await fetch(`${base}/api/voice/${ALPHA}/ui?sessionId=sess-voice-0000000silent`)).json()).ui;
    expect(ui.chips).toEqual(["CNC press brake", "NC press brake"]);
    expect(ui.heard).toBe("I need a press brake");
    // A side question, then the same question again without buttons: the buttons stay.
    script.push(text("Yes, our team arranges delivery. Which press brake do you need?"));
    await call.turn("do you deliver to Delhi");
    const side = (await (await fetch(`${base}/api/voice/${ALPHA}/ui?sessionId=sess-voice-0000000silent`)).json()).ui;
    expect(side.chips).toEqual(["CNC press brake", "NC press brake"]);
    expect(side.heard).toBe("do you deliver to Delhi");
    // Right at the start (no words from anyone yet), it is the opening.
    expect((await new FakeElevenLabs(completions(), live.key, "sess-voice-000000opening").turn()).reply).toContain("Namaste! I'm the AI assistant for Alpha Presses");
  });

  it("starts a call from the seller's page with a signed URL, once the seller has an agent", async () => {
    expect((await (await fetch(`${base}/api/voice/${ALPHA}`)).json()).enabled).toBe(false);
    expect((await (await fetch(`${base}/health`)).json()).voice).toEqual({ key: true, agents: [], notUsingBot: [] });
    expect((await fetch(`${base}/api/voice/${ALPHA}/session`, { method: "POST" })).status).toBe(404);
    db.setSetting(voiceAgentSetting(ALPHA), "agent_x");
    expect((await (await fetch(`${base}/api/voice/${ALPHA}`)).json()).enabled).toBe(true);
    // /health says whether calls can start, without the key itself.
    expect((await (await fetch(`${base}/health`)).json()).voice).toEqual({ key: true, agents: [ALPHA], notUsingBot: [] });
    const r = await fetch(`${base}/api/voice/${ALPHA}/session`, { method: "POST" });
    const body = await r.json();
    expect(body.signedUrl).toMatch(/^wss:\/\/api\.elevenlabs\.io\//);
    expect(body.sessionId).toMatch(/^[A-Za-z0-9_-]{24}$/);
    expect(signedUrlCalls.at(-1)).toEqual({ url: "https://api.elevenlabs.io/v1/convai/conversation/get-signed-url?agent_id=agent_x", key: "el-test-key" });
    // ElevenLabs refusing the server's key: the call can't start, and /health says why (the key never shows).
    signedStatus = 401;
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await fetch(`${base}/api/voice/${ALPHA}/session`, { method: "POST" })).status).toBe(502);
    expect((await (await fetch(`${base}/health`)).json()).voice.keyRejected).toBe(true);
    expect(err.mock.calls.some((c) => String(c[0]).includes("replace ELEVENLABS_API_KEY on Render"))).toBe(true);
    // A key without Agents: Write (Dec 18): the log and /health name the missing permission.
    signedBody = JSON.stringify({ detail: { status: "missing_permissions", message: "The API key you used is missing the permission convai_write to execute this operation." } });
    expect((await fetch(`${base}/api/voice/${ALPHA}/session`, { method: "POST" })).status).toBe(502);
    expect((await (await fetch(`${base}/health`)).json()).voice.keyProblem).toBe("permission");
    expect(err.mock.calls.some((c) => String(c[0]).includes("missing the permission convai_write") && String(c[0]).includes("ElevenLabs Agents to Write"))).toBe(true);
    err.mockRestore();
    signedStatus = 200;
    expect((await fetch(`${base}/api/voice/${ALPHA}/session`, { method: "POST" })).status).toBe(200);
    expect((await (await fetch(`${base}/health`)).json()).voice.keyRejected).toBeUndefined();
    // The call's prompt cache is written while the agent says its first message: once, with nothing generated.
    await vi.waitFor(() => expect(warms).toHaveLength(1));
    expect(warms[0]).toMatchObject({ max_tokens: 0, messages: [{ role: "user", content: "warmup" }] });
    expect(warms[0].cache_control).toBeUndefined();
    // A second call within minutes finds the cache still warm.
    await fetch(`${base}/api/voice/${ALPHA}/session`, { method: "POST" });
    await new Promise((res) => setTimeout(res, 50));
    expect(warms).toHaveLength(1);
    // A call that ElevenLabs ended is reported to the log.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const ended = await fetch(`${base}/api/voice/${ALPHA}/ended`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ reason: "error", closeCode: 1008, closeReason: "Override not allowed\nx" }) });
    expect(ended.status).toBe(204);
    expect(warn.mock.calls.at(-1)?.[0]).toBe(`[voice] call ended for ${ALPHA}: reason=error code=1008 Override not allowed x`);
    warn.mockRestore();
    // The SDK's browser build is served from here.
    const sdk = await fetch(`${base}/vendor/elevenlabs-client.js`);
    expect(sdk.status).toBe(200);
    expect((await sdk.text()).slice(0, 40)).toContain("ElevenLabsClient");
  });

  it("warms exactly the prefix a call's turn reads (same model, tools, system and effort)", async () => {
    // The warm-up from the call started above, against a real turn's first round.
    expect(warms.length).toBeGreaterThan(0);
    const call = new FakeElevenLabs(completions(), live.key, "sess-voice-000000009");
    script.push(text("Which press brake do you need?"));
    await call.turn("I need a press brake");
    const turn = requests.at(-1);
    const warm = warms[0];
    expect(warm.model).toBe(turn.model);
    expect(warm.system).toEqual(turn.system);
    expect(warm.tools).toEqual(turn.tools);
    expect(warm.output_config).toEqual(turn.output_config);
    expect(warm.tool_choice).toEqual(turn.tool_choice);
  });

  it("runs a call inside the widget's chat: same session and history, a typed mobile without OTP dropped, back to chat rules after", async () => {
    db.setSetting(voiceAgentSetting(ALPHA), "agent_x");
    const chatId = "chat-widget-call-01";
    const chat = async (message: string) => (await fetch(`${base}/api/chat`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ seller: ALPHA, sessionId: chatId, message }) })).text();
    // The buyer typed their mobile in the chat; the OTP was sent but not entered.
    script.push(tool("send_otp", { mobile: "9876543210" }), text("I've sent an OTP to your mobile."));
    await chat("9876543210");
    expect(db.loadSession(`${ALPHA}:${chatId}`)!.lead.stage).toBe("otp_sent");

    // The mic button: a call that points at this chat.
    const started = await (await fetch(`${base}/api/voice/${ALPHA}/session`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ chatSessionId: chatId }) })).json();
    const callId = started.sessionId as string;
    expect((await (await fetch(`${base}/api/voice/${ALPHA}/ui?sessionId=${callId}`)).json()).ui).toBeNull();

    const call = new FakeElevenLabs(completions(), live.key);
    call.messages[0].content = `Sales assistant for Alpha Presses. Call id: ${callId}`;
    script.push(tool("show_options", { options: ["CNC press brake", "NC press brake"] }, "Which press brake do you need?"));
    const r = await call.turn("I need a press brake");
    expect(r.reply).toBe("Which press brake do you need? CNC press brake or NC press brake?");
    // The bot saw the chat before the call (same session), with the call rules on.
    const sent = JSON.stringify(requests.at(-1).messages);
    expect(sent).toContain("I've sent an OTP to your mobile.");
    expect(sent).toContain("This is a live voice call");
    let stored = db.loadSession(`${ALPHA}:${chatId}`)!;
    expect(stored.lead).toMatchObject({ channel: "voice", called: true, stage: "none" });
    expect(stored.lead.mobile).toBeUndefined();
    // No separate voice session was made.
    expect(db.loadSession(`${ALPHA}:voice-${callId}`)).toBeFalsy();
    // The chat thread gets the reply as written, its buttons and this call's turn.
    const ui = (await (await fetch(`${base}/api/voice/${ALPHA}/ui?sessionId=${callId}`)).json()).ui;
    expect(ui).toMatchObject({ reply: "Which press brake do you need?", chips: ["CNC press brake", "NC press brake"], leadStage: "none" });

    // A second call in the same chat starts with nothing to show until its first turn.
    const second = await (await fetch(`${base}/api/voice/${ALPHA}/session`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ chatSessionId: chatId }) })).json();
    expect((await (await fetch(`${base}/api/voice/${ALPHA}/ui?sessionId=${second.sessionId}`)).json()).ui).toBeNull();

    // Typing again after the call: the chat's rules (login first) are back.
    script.push(text("Please share your 10-digit mobile number."));
    await chat("CNC");
    stored = db.loadSession(`${ALPHA}:${chatId}`)!;
    expect(stored.lead.channel).toBeUndefined();
    expect(stored.lead.called).toBe(true);
    expect(requests.at(-1).tools.map((t: { name: string }) => t.name)).toContain("send_otp");
  });

  it("finds the call from the system prompt's call id line when the agent sends no extra body", async () => {
    const call = new FakeElevenLabs(completions(), live.key);
    call.messages[0].content = "Sales assistant for Alpha Presses. Call id: sess-voice-prompt-0001";
    script.push(text("Which press brake do you need?"));
    const r = await call.turn("I need a press brake");
    expect(r.status).toBe(200);
    expect(r.reply).toBe("Which press brake do you need?");
    const ui = await (await fetch(`${base}/api/voice/${ALPHA}/ui?sessionId=sess-voice-prompt-0001`)).json();
    expect(ui.ui.leadStage).toBe("none");
  });
});

describe("a call across a server restart", () => {
  it("keeps the call in its chat (same history and lead) after a restart mid-call", async () => {
    const db = new ChatDb(":memory:");
    const live = generateBotKey();
    db.createBotKey(ALPHA, live.hash, live.prefix, "ElevenLabs agent", "live");
    db.setSetting(voiceAgentSetting(ALPHA), "agent_x");
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "voice-restart-"));
    const voiceFetch = (async (url: string) =>
      String(url).includes("get-signed-url") ? new Response(JSON.stringify({ signed_url: "wss://api.elevenlabs.io/x" }), { status: 200 }) : new Response("{}", { status: 404 })) as typeof fetch;
    const script: Scripted[] = [];
    const requests: any[] = [];
    const start = async () => {
      const sellers = SellerRegistry.load(path.join(fixtures, "sellers"), path.join(dataDir, "sellers"));
      const app = createApp({ client: fakeClaude(script, requests), sellers, sessions: new SessionStore(db), db, allowedOrigins: [], adminPassword: PASSWORD, voiceFetch, elevenLabsApiKey: "el-test-key", voiceFillerAfterMs: 30 });
      const server = app.listen(0);
      await new Promise((r) => server.once("listening", r));
      return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => server.close() };
    };
    const chatId = "chat-restart-0001";
    const one = await start();
    const callId = (await (await fetch(`${one.base}/api/voice/${ALPHA}/session`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ chatSessionId: chatId }) })).json()).sessionId as string;
    const turn = async (base: string, words: string) => {
      const call = new FakeElevenLabs(`${base}/api/v1/bots/${ALPHA}/voice/v1/chat/completions`, live.key);
      call.messages[0].content = `Sales assistant for Alpha Presses. Call id: ${callId}`;
      return call.turn(words);
    };
    script.push(tool("save_mobile", { mobile: "9876500001" }), text("Thank you. What do you need?"));
    await turn(one.base, "9876500001");
    one.close();

    // A deploy: a new server, the same database. The next turn finds the same chat.
    const two = await start();
    script.push(text("Which press brake?"));
    await turn(two.base, "a press brake");
    two.close();
    expect(db.loadSession(`${ALPHA}:${chatId}`)!.lead.mobile).toBe("9876500001");
    expect(db.loadSession(`${ALPHA}:voice-${callId}`)).toBeNull();
    const lastPrompt = requests.at(-1).messages.at(-1).content.at(-1).text as string;
    expect(lastPrompt).toContain("a press brake");
  });
});
