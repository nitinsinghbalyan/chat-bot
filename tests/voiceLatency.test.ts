/**
 * How quickly a call answers (docs/VOICE.md, "Speed"): the buttons are read out the moment show_options
 * runs, the page gets them at once (a long-poll), Jev never holds up a call in Shadow (and at most
 * 800 ms in On), a request ElevenLabs dropped while it waited is skipped, and each turn logs its timings.
 */
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { generateBotKey } from "../src/botKeys.js";
import { ChatDb } from "../src/db.js";
import { type JevMode, JevService } from "../src/jev.js";
import { validateSellerKb } from "../src/sellerKb.js";
import { SellerRegistry } from "../src/sellers.js";
import { SessionStore } from "../src/session.js";
import { callMetricsLine, timingLine } from "../src/voice.js";

const fixtures = path.join(__dirname, "fixtures");
const ALPHA = "alpha-presses";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Block = { type: "text"; text: string } | { type: "tool_use"; id: string; name: string; input: unknown };
type Scripted = { content: Block[]; stop_reason: string; delayMs?: number };
function fakeClaude(script: Scripted[], requests: any[]) {
  return {
    beta: {
      messages: {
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
              if (next.delayMs) await sleep(next.delayMs);
              yield* events;
            },
            finalMessage: async () => ({ ...next, model: "claude-haiku-5-5", usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 0 } }),
          };
        },
      },
    },
  } as unknown as Anthropic;
}
const say = (t: string, delayMs = 0): Scripted => ({ content: [{ type: "text", text: t }], stop_reason: "end_turn", delayMs });
const use = (name: string, input: unknown): Block => ({ type: "tool_use", id: `t-${name}-${Math.random()}`, name, input });
const lead = (o: Record<string, unknown> = {}) => ({ name: "", product: "", specs: [], requirements: "", quantity: "", buyer_type: "", firm: "", timeframe: "", city: "", complete: false, ...o });

/** One ElevenLabs turn over SSE: the reply and when each piece of it arrived. */
async function turn(url: string, key: string, sid: string, messages: Array<{ role: string; content: string }>, opts: { abortAfterMs?: number } = {}) {
  const t0 = Date.now();
  const ac = new AbortController();
  if (opts.abortAfterMs !== undefined) setTimeout(() => ac.abort(), opts.abortAfterMs);
  const parts: Array<{ text: string; at: number }> = [];
  try {
    const res = await fetch(url, { method: "POST", signal: ac.signal, headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" }, body: JSON.stringify({ model: "seller-bot", stream: true, messages: [{ role: "system", content: `Call id: ${sid}` }, ...messages] }) });
    const reader = res.body!.getReader();
    const dec = new TextDecoder();
    let buf = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let k;
      while ((k = buf.indexOf("\n\n")) >= 0) {
        const line = buf.slice(0, k).trim();
        buf = buf.slice(k + 2);
        if (!line.startsWith("data: ") || line === "data: [DONE]") continue;
        const c = JSON.parse(line.slice(6)).choices[0].delta.content as string | undefined;
        if (c) parts.push({ text: c, at: Date.now() - t0 });
      }
    }
  } catch {
    return { reply: "", parts, aborted: true, ms: Date.now() - t0 };
  }
  return { reply: parts.map((p) => p.text).join(""), parts, aborted: false, ms: Date.now() - t0 };
}

function setup(opts: { jevMode?: JevMode; jevMs?: number } = {}) {
  const ctx = {
    db: new ChatDb(":memory:"),
    script: [] as Scripted[],
    requests: [] as any[],
    jevAsked: 0,
    key: "",
    base: "",
    url: "",
    fetched: [] as string[],
    close: () => {},
  };
  const live = generateBotKey();
  ctx.key = live.key;
  beforeAll(async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "voice-speed-"));
    const sellers = SellerRegistry.load(path.join(fixtures, "sellers"), path.join(dataDir, "sellers"));
    const r = validateSellerKb(JSON.parse(fs.readFileSync(path.join(fixtures, "kb", "alpha-kb-v5.json"), "utf8")));
    if (!r.ok) throw new Error("kb");
    sellers.setUploadedKb(ALPHA, r.kb);
    ctx.db.createBotKey(ALPHA, live.hash, live.prefix, "ElevenLabs agent", "live");
    const caller = {
      model: "jev-test",
      systemOne: async () => {
        ctx.jevAsked++;
        await sleep(opts.jevMs ?? 0);
        return { ok: false as const, error: "stub", ms: opts.jevMs ?? 0 };
      },
    };
    const jev = opts.jevMode ? new JevService({ caller: caller as never, mode: () => opts.jevMode!, minConfidence: 0.7 }) : undefined;
    const voiceFetch = (async (url: string) => {
      ctx.fetched.push(String(url));
      if (String(url).includes("/v1/convai/conversations/")) {
        return new Response(JSON.stringify({ transcript: [{ role: "user" }, { role: "agent", conversation_turn_metrics: { metrics: { convai_llm_service_ttfb: { elapsed_time: 0.9 }, convai_tts_service_ttfb: { elapsed_time: 0.2 } } } }, { role: "agent", conversation_turn_metrics: { metrics: { convai_llm_service_ttfb: { elapsed_time: 1.4 } } } }] }), { status: 200 });
      }
      return new Response("{}", { status: 404 });
    }) as typeof fetch;
    const app = createApp({ client: fakeClaude(ctx.script, ctx.requests), sellers, sessions: new SessionStore(ctx.db), db: ctx.db, allowedOrigins: [], adminPassword: "correct-horse-battery", voiceFetch, elevenLabsApiKey: "el-test-key", voiceFillerAfterMs: 5000, voiceUiWaitMs: 400, voiceMetricsAfterMs: 20, ...(jev ? { jev } : {}) });
    const server = app.listen(0);
    await new Promise((res) => server.once("listening", res));
    ctx.base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    ctx.url = `${ctx.base}/api/v1/bots/${ALPHA}/voice/v1/chat/completions`;
    ctx.close = () => server.close();
  });
  afterAll(() => ctx.close());
  return ctx;
}

describe("a call's buttons", () => {
  const ctx = setup();

  it("are read out as soon as show_options runs, once, and the turn ends there (no second model call)", async () => {
    const log = vi.spyOn(console, "log");
    ctx.script.push({ content: [{ type: "text", text: "Theek hai. Kaunsi bending length chahiye?" }, use("save_lead", lead({ product: "CNC press brake" })), use("show_options", { options: ["2.5 m", "3 m", "4 m"] })], stop_reason: "tool_use" });
    const before = ctx.requests.length;
    const r = await turn(ctx.url, ctx.key, "sess-speed-0000000001", [{ role: "assistant", content: "Namaste!" }, { role: "user", content: "mujhe CNC press brake chahiye" }]);
    expect(r.reply).toBe("Theek hai. Kaunsi bending length chahiye? 2.5 m, 3 m ya 4 m?");
    // save_lead beside show_options used to cost a second model call before the options were said.
    expect(ctx.requests.length - before).toBe(1);
    const line = log.mock.calls.map((c) => String(c[0])).find((l) => l.startsWith("[voice] timing alpha-presses turn"));
    expect(line).toMatch(/queued 0\.\ds · jev not waited for · haiku r1 first token \d\.\ds of \d\.\ds \(cache \d+k? read, \d+k? written\) · first words \d\.\ds · options \d\.\ds · screen \d\.\ds · done \d\.\ds/);
    // Never the buyer's words.
    expect(line).not.toContain("CNC");
    log.mockRestore();
  });

  it("never go with a name question, and the spec is still asked after it (as one question with its options)", async () => {
    // The production call of Dec 11: the model showed a spec's buttons with no words while the name was
    // still unknown; the options were said on their own, the buttons vanished and the spec was never asked.
    const sid = "sess-speed-0000000009";
    ctx.script.push(
      { content: [use("save_mobile", { mobile: "9876543210" }), use("show_options", { options: ["CNC", "NC"] })], stop_reason: "tool_use" },
      say("Shukriya. Aapka naam kya hai?"),
    );
    const before = ctx.requests.length;
    const a = await turn(ctx.url, ctx.key, sid, [{ role: "assistant", content: "Namaste!" }, { role: "user", content: "mera number 9876543210 hai" }]);
    expect(a.reply).toBe("Shukriya. Aapka naam kya hai?");
    expect(a.reply).not.toContain("CNC");
    const second = ctx.requests[before + 1];
    const result = second.messages.at(-1).content.find((c: { type: string }) => c.type === "tool_result" && String(c.content).startsWith("Not shown"));
    expect(result.is_error).toBe(true);
    expect((await (await fetch(`${ctx.base}/api/voice/${ALPHA}/ui?sessionId=${sid}`)).json()).ui.chips).toEqual([]);

    // Next turn: the name, then the buttons with no words again. The call asks the spec itself, by name,
    // with its options, in one model call; the buttons reach the page and the spec counts as asked.
    ctx.script.push({ content: [use("save_lead", lead({ name: "Nitin", product: "CNC Press Brake" })), use("show_options", { options: ["CNC", "NC"] })], stop_reason: "tool_use" });
    const n = ctx.requests.length;
    const b = await turn(ctx.url, ctx.key, sid, [
      { role: "assistant", content: "Namaste!" },
      { role: "user", content: "mera number 9876543210 hai" },
      { role: "assistant", content: a.reply },
      { role: "user", content: "mera naam Nitin hai, mujhe press brake chahiye" },
    ]);
    expect(b.reply).toBe("Aapko kaun sa control type chahiye: CNC ya NC?");
    expect(ctx.requests.length - n).toBe(1);
    expect((await (await fetch(`${ctx.base}/api/voice/${ALPHA}/ui?sessionId=${sid}`)).json()).ui.chips).toEqual(["CNC", "NC"]);
    // The next turn's model sees what was asked.
    ctx.script.push(say("Kitne pieces chahiye?"));
    const m = ctx.requests.length;
    await turn(ctx.url, ctx.key, sid, [{ role: "assistant", content: "Namaste!" }, { role: "user", content: "mera number 9876543210 hai" }, { role: "assistant", content: a.reply }, { role: "user", content: "mera naam Nitin hai, mujhe press brake chahiye" }, { role: "assistant", content: b.reply }, { role: "user", content: "CNC" }]);
    expect(JSON.stringify(ctx.requests[m].messages)).toContain("(Asked: Control Type: CNC, NC.)");
  });

  it("leave other buttons with no words to the model's own question, then add the options to it", async () => {
    const sid = "sess-speed-0000000010";
    ctx.script.push(
      { content: [use("save_lead", lead({ name: "Asha", product: "CNC Press Brake" })), use("show_options", { options: ["This week", "This month"] })], stop_reason: "tool_use" },
      say("Kab tak chahiye?"),
    );
    const n = ctx.requests.length;
    const r = await turn(ctx.url, ctx.key, sid, [{ role: "assistant", content: "Namaste!" }, { role: "user", content: "mera naam Asha hai, press brake chahiye" }]);
    expect(ctx.requests.length - n).toBe(2);
    expect(r.reply).toBe("Kab tak chahiye? This week ya This month?");
  });

  it("reach the page while the turn still runs, then the complete turn follows", async () => {
    const sid = "sess-speed-0000000002";
    // show_options beside a failed share_media: the turn needs another model call (slow on purpose).
    ctx.script.push(
      { content: [{ type: "text", text: "Which bending length do you need?" }, use("show_options", { options: ["2.5 m", "3 m"] }), use("share_media", { ids: ["no-such-id"], kinds: ["product"], include_related: false })], stop_reason: "tool_use" },
      say("You can see it in the chat.", 600),
    );
    const call = turn(ctx.url, ctx.key, sid, [{ role: "assistant", content: "Hello!" }, { role: "user", content: "I need a CNC press brake" }]);
    const t0 = Date.now();
    const first = await (await fetch(`${ctx.base}/api/voice/${ALPHA}/ui?sessionId=${sid}&after=-1`)).json();
    const firstAt = Date.now() - t0;
    expect(first.longPoll).toBe(true);
    expect(first.ui).toMatchObject({ turn: 1, seq: 2, partial: true, chips: ["2.5 m", "3 m"], reply: "Which bending length do you need?" });
    const r = await call;
    // The options were said right after the question, before the second model call's words.
    expect(r.reply).toBe("Which bending length do you need? 2.5 m or 3 m?\nYou can see it in the chat.");
    const optionsAt = r.parts.find((p) => p.text.includes("2.5 m or 3 m?"))!.at;
    const lastAt = r.parts.find((p) => p.text.includes("see it in the chat"))!.at;
    expect(lastAt - optionsAt).toBeGreaterThan(400);
    expect(firstAt).toBeLessThan(lastAt);
    // The complete turn: a newer update of the same turn.
    const done = await (await fetch(`${ctx.base}/api/voice/${ALPHA}/ui?sessionId=${sid}&after=2`)).json();
    expect(done.ui).toMatchObject({ turn: 1, seq: 3, chips: ["2.5 m", "3 m"] });
    expect(done.ui.partial).toBeUndefined();
    // Nothing newer: the page's wait ends empty after the wait time.
    const t1 = Date.now();
    const none = await (await fetch(`${ctx.base}/api/voice/${ALPHA}/ui?sessionId=${sid}&after=3`)).json();
    expect(none).toEqual({ ui: null, longPoll: true });
    expect(Date.now() - t1).toBeGreaterThanOrEqual(350);
    // Without `after` (the page's one-off read at the end of a call): at once.
    expect((await (await fetch(`${ctx.base}/api/voice/${ALPHA}/ui?sessionId=${sid}`)).json()).ui.seq).toBe(3);
  });

  it("skips a request ElevenLabs dropped while it waited, so the next one isn't held up", async () => {
    const sid = "sess-speed-0000000003";
    const log = vi.spyOn(console, "log");
    const base = [{ role: "assistant", content: "Hello!" }, { role: "user", content: "haan" }];
    ctx.script.push(say("Ji, bataiye.", 500));
    const a = turn(ctx.url, ctx.key, sid, base);
    await sleep(80);
    const before = ctx.requests.length;
    const dropped = turn(ctx.url, ctx.key, sid, [...base, { role: "user", content: "mujhe" }], { abortAfterMs: 100 });
    await sleep(200);
    ctx.script.push(say("Theek hai, CNC press brake."));
    const c = turn(ctx.url, ctx.key, sid, [...base, { role: "user", content: "mujhe" }, { role: "user", content: "CNC press brake chahiye" }]);
    const [ra, rd, rc] = await Promise.all([a, dropped, c]);
    expect(ra.reply).toBe("Ji, bataiye.");
    expect(rd.aborted).toBe(true);
    expect(rc.reply).toBe("Theek hai, CNC press brake.");
    // One model call for the real turn only, with the dropped request's words in it.
    expect(ctx.requests.length - before).toBe(1);
    expect(ctx.requests.at(-1).messages.at(-1).content.at(-1).text).toContain("mujhe CNC press brake chahiye");
    expect(log.mock.calls.some((m) => String(m[0]).includes("skipped a request ElevenLabs dropped while it waited"))).toBe(true);
    log.mockRestore();
  });

  it("logs ElevenLabs' own timings for each turn after the call ends (never for a bad id)", async () => {
    const log = vi.spyOn(console, "log");
    const end = (body: unknown) => fetch(`${ctx.base}/api/voice/${ALPHA}/ended`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    expect((await end({ sessionId: "sess-speed-0000000001", conversationId: "../agents/x", reason: "user" })).status).toBe(204);
    expect((await end({ sessionId: "sess-speed-0000000001", conversationId: "conv_abc123XYZ", reason: "user" })).status).toBe(204);
    await sleep(120);
    expect(ctx.fetched.filter((u) => u.includes("/v1/convai/conversations/"))).toEqual(["https://api.elevenlabs.io/v1/convai/conversations/conv_abc123XYZ"]);
    expect(log.mock.calls.map((c) => String(c[0]))).toContain("[voice] call metrics alpha-presses: convai_llm_service_ttfb median 0.90s max 1.40s (2) · convai_tts_service_ttfb median 0.20s max 0.20s (1)");
    log.mockRestore();
  });
});

describe("Jev on a call", () => {
  describe("in Shadow", () => {
    const ctx = setup({ jevMode: "shadow", jevMs: 1500 });
    it("is still asked, but the call never waits for it", async () => {
      ctx.script.push(say("Theek hai, CNC press brake. Kitne pieces chahiye?"));
      const r = await turn(ctx.url, ctx.key, "sess-jev-shadow-000001", [{ role: "assistant", content: "Namaste!" }, { role: "user", content: "mujhe CNC press brake chahiye" }]);
      expect(r.reply).toBe("Theek hai, CNC press brake. Kitne pieces chahiye?");
      expect(r.ms).toBeLessThan(800);
      expect(ctx.jevAsked).toBe(1);
    });
  });
  describe("On", () => {
    const ctx = setup({ jevMode: "on", jevMs: 1500 });
    it("holds the first word at most 800 ms, then the word rules decide", async () => {
      ctx.script.push(say("Theek hai, CNC press brake. Kitne pieces chahiye?"));
      const r = await turn(ctx.url, ctx.key, "sess-jev-on-0000000001", [{ role: "assistant", content: "Namaste!" }, { role: "user", content: "mujhe CNC press brake chahiye" }]);
      expect(ctx.jevAsked).toBe(1);
      expect(r.parts[0]!.at).toBeGreaterThanOrEqual(750);
      expect(r.parts[0]!.at).toBeLessThan(1400);
    });
  });
});

describe("timing log lines", () => {
  it("say where a turn's time went, in seconds", () => {
    expect(
      timingLine("s", 4, { queued: 0, firstWords: 860, filler: 900, options: 1300, screen: 1310, done: 1320 }, [
        { kind: "jev-pick", model: "j", inputTokens: 1, outputTokens: 1, latencyMs: 640, costUsd: 0 },
        { kind: "reply", model: "h", round: 1, inputTokens: 1, outputTokens: 1, latencyMs: 1250, firstTokenMs: 810, costUsd: 0 },
      ]),
    ).toBe("[voice] timing s turn 4: queued 0.0s · jev 0.6s · haiku r1 first token 0.8s of 1.3s (cache 0 read, 0 written) · first words 0.9s (filler at 0.9s) · options 1.3s · screen 1.3s · done 1.3s");
    expect(callMetricsLine("s", { transcript: [] })).toBeNull();
    expect(callMetricsLine("s", null)).toBeNull();
  });
});
