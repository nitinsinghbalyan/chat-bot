import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { hashBotKey } from "../src/botKeys.js";
import { ChatDb } from "../src/db.js";
import { SellerRegistry } from "../src/sellers.js";
import { SessionStore } from "../src/session.js";
import { voiceAgentSetting } from "../src/voice.js";
import { type AgentExpect, judgeAgent } from "../src/voiceAgent.js";

const fixtures = path.join(__dirname, "fixtures");
const ALPHA = "alpha-presses";
const PASSWORD = "correct-horse-battery";

const expectFor = (origin: string): AgentExpect => ({
  slug: ALPHA,
  origin,
  sellerName: "Alpha Presses",
  prompt: "Sales assistant for Alpha Presses. Call id: {{session_id}}",
  firstMessage: "Namaste! I'm the AI assistant for Alpha Presses. How can I help you today?",
  modelId: "seller-bot",
});
const agentWith = (prompt: Record<string, unknown>, first = "") => ({ conversation_config: { agent: { first_message: first, prompt } } });
const good = (origin: string) =>
  agentWith(
    { prompt: "Sales assistant for Alpha Presses. Call id: {{session_id}}", llm: "custom-llm", custom_llm: { url: `${origin}/api/v1/bots/${ALPHA}/voice/v1`, model_id: "seller-bot", api_key: { secret_id: "sec_1" } }, backup_llm_config: { preference: "disabled" }, cascade_timeout_seconds: 10 },
    "Namaste! I'm the AI assistant for Alpha Presses. How can I help you today?",
  );
const TEMPLATE = "You are a friendly lead qualification agent. Ask whether the caller is the business owner or the decision maker, their budget and timeline. ".repeat(4);

describe("judging the seller's ElevenLabs agent", () => {
  const e = expectFor("https://bots.example.com");
  it("passes an agent set up per docs/VOICE.md", () => {
    const r = judgeAgent(good("https://bots.example.com"), e);
    expect(r.ok).toBe(true);
    expect(r.usesBot).toBe(true);
  });
  it("catches a template agent on its own LLM: the bot never runs", () => {
    const r = judgeAgent(agentWith({ prompt: TEMPLATE, llm: "gemini-2.5-flash" }, "Welcome to Alpha Presses. Please tell me your 10-digit mobile number to get started."), e);
    expect(r.usesBot).toBe(false);
    const text = r.items.filter((i) => !i.ok).map((i) => i.text).join("\n");
    expect(text).toContain("gemini-2.5-flash, not Custom LLM");
    expect(text).toContain("no \"Call id: {{session_id}}\" line");
    expect(text).toContain("Backup LLM: on");
    expect(text).toContain("not ours");
  });
  it("catches a Custom LLM pointing at another server or another seller, without a key", () => {
    const other = judgeAgent(good("https://old-host.onrender.com"), e);
    expect(other.usesBot).toBe(false);
    expect(other.items.find((i) => !i.ok)?.text).toContain("another server (old-host.onrender.com)");
    const wrong = good("https://bots.example.com");
    (wrong.conversation_config.agent.prompt as any).custom_llm = { url: "https://bots.example.com/api/v1/bots/beta-pumps/voice/v1" };
    const r = judgeAgent(wrong, e);
    expect(r.usesBot).toBe(false);
    expect(r.items.map((i) => i.text).join("\n")).toContain("should be https://bots.example.com/api/v1/bots/alpha-presses/voice/v1");
    expect(r.items.map((i) => i.text).join("\n")).toContain("API key: none");
  });
  it("only tidies (still this bot) a long prompt with the call id line", () => {
    const g = good("https://bots.example.com");
    (g.conversation_config.agent.prompt as any).prompt = `${TEMPLATE} Call id: {{session_id}}`;
    const r = judgeAgent(g, e);
    expect(r.ok).toBe(false);
    expect(r.usesBot).toBe(true);
  });
  it("flags the settings that slow every turn down, without calling the agent broken", () => {
    const g: any = good("https://bots.example.com");
    g.conversation_config.turn = { speculative_turn: true, turn_eagerness: "patient", soft_timeout_config: { timeout_seconds: 1 } };
    g.conversation_config.tts = { model_id: "eleven_multilingual_v2" };
    const r = judgeAgent(g, e);
    expect(r.usesBot).toBe(true);
    expect(r.ok).toBe(false);
    const slow = r.items.filter((i) => i.speed && !i.ok).map((i) => i.text);
    expect(slow).toHaveLength(4);
    expect(slow[0]).toMatch(/^Speed: speculative turn is on/);
    expect(slow[1]).toMatch(/turn eagerness is Patient/);
    expect(slow[2]).toMatch(/voice model is eleven_multilingual_v2.*Flash v2\.5/);
    expect(slow[3]).toMatch(/own filler plays after 1s/);
    // ElevenLabs' 4 s default wait (no value) gives up on a slow first answer.
    delete g.conversation_config.agent.prompt.cascade_timeout_seconds;
    const wait = judgeAgent(g, e).items.find((i) => i.speed && /waits only/.test(i.text));
    expect(wait?.text).toMatch(/waits only 4s.*sets 10s/);
    g.conversation_config.agent.prompt.cascade_timeout_seconds = 10;
    // A fast agent: nothing to tidy.
    g.conversation_config.turn = { speculative_turn: false, turn_eagerness: "normal" };
    g.conversation_config.tts = { model_id: "eleven_flash_v2_5" };
    expect(judgeAgent(g, e).ok).toBe(true);
  });
});

describe("the Voice card's agent check and one-click setup", () => {
  const db = new ChatDb(":memory:");
  const calls: Array<{ method: string; url: string; body?: any }> = [];
  let agent: any = null;
  let failSecret = false;
  let rejectKey: false | "invalid" | "permission" = false;
  let base = "";
  let close: () => void;
  const auth = { Authorization: `Basic ${Buffer.from(`admin:${PASSWORD}`).toString("base64")}` };

  beforeAll(async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "voice-agent-"));
    const sellers = SellerRegistry.load(path.join(fixtures, "sellers"), path.join(dataDir, "sellers"));
    db.setSetting(voiceAgentSetting(ALPHA), "agent_alpha");
    const voiceFetch = (async (url: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      calls.push({ method, url: String(url), body });
      expect(new Headers(init?.headers).get("xi-api-key")).toBe("el-test-key");
      if (rejectKey === "invalid") return new Response(JSON.stringify({ detail: { status: "invalid_api_key", message: "Invalid API key" } }), { status: 401 });
      if (rejectKey === "permission")
        return new Response(JSON.stringify({ detail: { status: "missing_permissions", message: "The API key you used is missing the permission convai_write to execute this operation." } }), { status: 401 });
      if (String(url).endsWith("/v1/convai/secrets") && failSecret) return new Response("nope", { status: 401 });
      if (String(url).endsWith("/v1/convai/secrets")) return new Response(JSON.stringify({ type: "stored", secret_id: "sec_new", name: body.name }), { status: 200 });
      if (method === "PATCH") {
        agent = good(base);
        return new Response(JSON.stringify(agent), { status: 200 });
      }
      if (String(url).includes("/v1/convai/agents/agent_alpha")) return new Response(JSON.stringify(agent), { status: 200 });
      return new Response("{}", { status: 404 });
    }) as typeof fetch;
    const app = createApp({ client: {} as any, sellers, sessions: new SessionStore(db), db, allowedOrigins: [], adminPassword: PASSWORD, voiceFetch, elevenLabsApiKey: "el-test-key" });
    const server = app.listen(0);
    await new Promise((r) => server.once("listening", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    close = () => server.close();
  });
  afterAll(() => close?.());

  it("says plainly when ElevenLabs rejects the server's key, and clears it once the key works", async () => {
    agent = good(base);
    rejectKey = "invalid";
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const page = await (await fetch(`${base}/admin/sellers/${ALPHA}?recheck=1`, { headers: auth })).text();
    expect(page).toContain("Key rejected");
    expect(page).toContain("replace <code>ELEVENLABS_API_KEY</code> on Render");
    expect(((await (await fetch(`${base}/health`)).json()) as any).voice).toMatchObject({ keyRejected: true, keyProblem: "invalid" });
    expect(err.mock.calls.some((c) => String(c[0]).includes("ElevenLabs rejected the server's API key"))).toBe(true);
    // A new key that works but was made without Agents: Write: name the permission, don't ask for another key.
    rejectKey = "permission";
    const lacks = await (await fetch(`${base}/admin/sellers/${ALPHA}?recheck=1`, { headers: auth })).text();
    expect(lacks).toContain("Key lacks permission");
    expect(lacks).toContain("missing the permission <code>convai_write</code>");
    expect(lacks).toContain("set <b>ElevenLabs Agents</b> to <b>Write</b>");
    expect(lacks).not.toContain("Create a new key");
    expect(((await (await fetch(`${base}/health`)).json()) as any).voice).toMatchObject({ keyRejected: true, keyProblem: "permission" });
    expect(err.mock.calls.some((c) => String(c[0]).includes("missing the permission convai_write"))).toBe(true);
    err.mockRestore();
    rejectKey = false;
    const fixed = await (await fetch(`${base}/admin/sellers/${ALPHA}?recheck=1`, { headers: auth })).text();
    expect(fixed).not.toContain("Key rejected");
    expect(fixed).not.toContain("Key lacks permission");
    expect(((await (await fetch(`${base}/health`)).json()) as any).voice.keyRejected).toBeUndefined();
    expect(((await (await fetch(`${base}/health`)).json()) as any).voice.keyProblem).toBeUndefined();
  });

  it("flags a template agent on the seller page, sets it up in one click, and keeps the key out of the page", async () => {
    agent = agentWith({ prompt: TEMPLATE, llm: "gemini-2.5-flash" }, "Welcome to Alpha Presses. Please tell me your 10-digit mobile number to get started.");
    const page = await (await fetch(`${base}/admin/sellers/${ALPHA}?recheck=1`, { headers: auth })).text();
    expect(page).toContain("Not this bot");
    expect(page).toContain("not Custom LLM");
    expect(page).toContain("Set up the agent for me");
    expect(((await (await fetch(`${base}/health`)).json()) as any).voice.notUsingBot).toEqual([ALPHA]);

    // Cross-site posts are refused.
    expect((await fetch(`${base}/admin/sellers/${ALPHA}/voice/setup`, { method: "POST", headers: { ...auth, Origin: "https://evil.example" }, redirect: "manual" })).status).toBe(403);

    const r = await fetch(`${base}/admin/sellers/${ALPHA}/voice/setup`, { method: "POST", headers: { ...auth, Origin: base }, redirect: "manual" });
    expect(r.status).toBe(303);
    expect(r.headers.get("location")).toContain("voice=setup");
    const secret = calls.find((c) => c.url.endsWith("/v1/convai/secrets"))!;
    expect(secret.body.type).toBe("new");
    // The secret is a new Live key of this seller (only its hash is stored here).
    const key = db.findBotKey(hashBotKey(secret.body.value))!;
    expect(key).toMatchObject({ seller: ALPHA, kind: "live" });
    const patch = calls.find((c) => c.method === "PATCH")!;
    expect(patch.url).toBe("https://api.elevenlabs.io/v1/convai/agents/agent_alpha");
    expect(patch.body.conversation_config.agent).toEqual({
      first_message: "Namaste! I'm the AI assistant for Alpha Presses. How can I help you today?",
      prompt: {
        prompt: "Sales assistant for Alpha Presses. Call id: {{session_id}}",
        llm: "custom-llm",
        custom_llm: { url: `${base}/api/v1/bots/${ALPHA}/voice/v1`, model_id: "seller-bot", api_key: { secret_id: "sec_new" } },
        backup_llm_config: { preference: "disabled" },
        cascade_timeout_seconds: 10,
      },
    });
    // No speculative turn (it runs turns the buyer hasn't finished); the voice is never touched.
    expect(patch.body.conversation_config.turn).toEqual({ speculative_turn: false });
    expect(patch.body.conversation_config.tts).toBeUndefined();

    const after = await (await fetch(`${base}${r.headers.get("location")}`, { headers: auth })).text();
    expect(after).toContain("the agent now uses this bot");
    expect(after).toContain("Ready");
    expect(after).not.toContain(secret.body.value);
    expect(((await (await fetch(`${base}/health`)).json()) as any).voice.notUsingBot).toEqual([]);
  });

  it("revokes the new key and changes nothing when ElevenLabs refuses", async () => {
    agent = agentWith({ prompt: TEMPLATE, llm: "gemini-2.5-flash" });
    failSecret = true;
    const active = () => db.listBotKeys(ALPHA).filter((k) => !k.revokedAt).length;
    const before = active();
    const patches = calls.filter((c) => c.method === "PATCH").length;
    const r = await fetch(`${base}/admin/sellers/${ALPHA}/voice/setup`, { method: "POST", headers: { ...auth, Origin: base }, redirect: "manual" });
    expect(r.status).toBe(502);
    expect(await r.text()).toContain("The agent wasn&#39;t changed");
    expect(active()).toBe(before);
    expect(calls.filter((c) => c.method === "PATCH").length).toBe(patches);
    failSecret = false;
  });
});
