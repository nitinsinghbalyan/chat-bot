import { createHmac } from "node:crypto";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { callNumberSetting } from "../src/callNumbers.js";
import { ChatDb } from "../src/db.js";
import { cleanSarvamForm, e164, leadFields, pairTurns, Sarvam, sarvamSetting, verifySignature } from "../src/sarvam.js";
import { SellerRegistry } from "../src/sellers.js";
import { SessionStore } from "../src/session.js";

const PASSWORD = "correct-horse-battery";
const KEY = "sk_sarvam_test_key";
const SECRET = "whsec_test";

describe("Sarvam helpers", () => {
  it("pairs the call's messages into turns, greeting first", () => {
    expect(
      pairTurns([
        { role: "agent", text: "Namaste, Alpha Presses." },
        { role: "user", text: "Press brake chahiye" },
        { role: "user", text: "100 ton" },
        { role: "agent", text: "Kitne pieces?" },
        { role: "agent", text: "Aur city?" },
        { role: "user", text: "Rajkot" },
      ]),
    ).toEqual([
      { buyer: "", reply: "Namaste, Alpha Presses." },
      { buyer: "Press brake chahiye 100 ton", reply: "Kitne pieces? Aur city?" },
      { buyer: "Rajkot", reply: "" },
    ]);
  });

  it("reads lead fields from the agent's variables, whatever they are called", () => {
    expect(leadFields({ customer_name: "Ravi", Mobile_Number: "98765 43210", product_name: "Press Brake", qty: 2, delivery_city: "Rajkot", call_summary: "Wants 2", x: null })).toMatchObject({
      name: "Ravi",
      mobile: "98765 43210",
      product: "Press Brake",
      quantity: "2",
      city: "Rajkot",
      summary: "Wants 2",
    });
    expect(leadFields({ buyer_name: "null", city: "N/A" })).toMatchObject({ name: "", city: "" });
  });

  it("checks a webhook signature over the raw body, and refuses an old one", () => {
    const raw = Buffer.from('{"a":1}');
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = `sha256=${createHmac("sha256", SECRET).update(`${ts}.`).update(raw).digest("hex")}`;
    expect(verifySignature(SECRET, ts, raw, sig)).toBe(true);
    expect(verifySignature(SECRET, ts, Buffer.from('{"a":2}'), sig)).toBe(false);
    expect(verifySignature("other", ts, raw, sig)).toBe(false);
    expect(verifySignature(SECRET, String(Number(ts) - 600), raw, sig)).toBe(false);
  });

  it("checks the admin form", () => {
    expect(cleanSarvamForm({ appId: "" })).toEqual({ config: null, errors: [] });
    expect(cleanSarvamForm({ appId: "app_1", web: "on", version: "3" }).config).toMatchObject({ appId: "app_1", version: 3, web: true, callback: false });
    expect(cleanSarvamForm({ appId: "app_1", callback: "on" }).errors).toHaveLength(2);
    expect(cleanSarvamForm({ appId: "bad id!" }).errors[0]).toMatch(/agent ID/);
    expect(e164("79658 64701")).toBe("+917965864701");
    expect(e164("+91 79658 64701")).toBe("+917965864701");
  });
});

describe("Sarvam calls through this server", () => {
  let base = "";
  let close: () => void;
  let db: ChatDb;
  const seen: Array<{ url: string; method: string; headers: Record<string, string>; body: any }> = [];
  let signedStatus = 200;
  let interactions: any[] = [];
  const auth = { Authorization: `Basic ${Buffer.from(`admin:${PASSWORD}`).toString("base64")}` };

  const fakeFetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = String(input);
    const headers = Object.fromEntries(Object.entries((init.headers as Record<string, string>) ?? {}));
    seen.push({ url, method: init.method ?? "GET", headers, body: init.body ? JSON.parse(String(init.body)) : null });
    const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
    if (url.includes("/app-runtime/")) return signedStatus === 200 ? json(200, { url: "wss://sarvam.test/ws?sig=abc", reference_id: `ref_${seen.length}` }) : json(signedStatus, { detail: "nope" });
    if (url.includes("/outbounds/")) return json(200, { attempt_id: "att_1" });
    if (url.includes("/analytics/")) return json(200, { items: interactions, total: interactions.length });
    return json(404, {});
  }) as typeof fetch;

  beforeAll(async () => {
    const sellers = SellerRegistry.load(path.join(__dirname, "fixtures", "sellers"), fs.mkdtempSync(path.join(os.tmpdir(), "sarvam-calls-")));
    db = new ChatDb(":memory:");
    db.setSetting(callNumberSetting("alpha-presses"), "+91 79658 64701");
    db.setSetting(sarvamSetting("alpha-presses"), JSON.stringify({ appId: "app_alpha", version: 4, connectionId: "conn_1", web: true, callback: true }));
    const sarvam = new Sarvam({ sellers, db, originAllowed: () => true, fetch: fakeFetch, apiKey: KEY, orgId: "org1", workspaceId: "ws1", webhookSecret: SECRET, baseUrl: "https://sarvam.test/api", syncMinutes: 0, readAfterMs: 0 });
    const app = createApp({ client: {} as Anthropic, sellers, sessions: new SessionStore(db), db, allowedOrigins: [], adminPassword: PASSWORD, sarvam });
    const server = app.listen(0);
    await new Promise((r) => server.once("listening", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    close = () => server.close();
  });
  afterAll(() => close?.());

  const post = (url: string, body: unknown, headers: Record<string, string> = {}) => fetch(`${base}${url}`, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body), redirect: "manual" });
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

  it("tells the page what the seller offers, without the key", async () => {
    const r = await fetch(`${base}/api/sarvam/alpha-presses`);
    const text = await r.text();
    expect(JSON.parse(text)).toMatchObject({ web: true, callback: true, number: "+91 79658 64701", org_id: "org1", workspace_id: "ws1", app_id: "app_alpha" });
    expect(text).not.toContain(KEY);
    expect(await (await fetch(`${base}/api/sarvam/beta-pumps`)).json()).toMatchObject({ web: false, callback: false });
  });

  it("loads the call sheet on the seller's pages and /call, and not for other sellers", async () => {
    const home = await (await fetch(`${base}/s/alpha-presses/`)).text();
    expect(home).toContain('<script src="/sarvam-call.js" defer data-seller="alpha-presses"></script>');
    expect(home).toContain('href="tel:+917965864701"');
    const call = await (await fetch(`${base}/call`)).text();
    expect(call).toContain('data-call data-seller="alpha-presses"');
    expect(call).toContain("/sarvam-call.js");
    expect(await (await fetch(`${base}/s/beta-pumps/`)).text()).not.toContain("sarvam-call.js");
  });

  it("asks Sarvam for a signed URL with the server's ids and key, never the page's", async () => {
    const r = await fetch(`${base}/api/sarvam/alpha-presses/rt/orgs/EVIL/workspaces/EVIL/apps/EVIL/url?interaction_type=call&version=99`, { headers: { "X-API-Key": "page-key" } });
    expect(r.status).toBe(200);
    const j = (await r.json()) as { url: string; reference_id: string };
    expect(j.url).toBe("wss://sarvam.test/ws?sig=abc");
    const req = seen.at(-1)!;
    expect(req.url).toBe("https://sarvam.test/api/app-runtime/orgs/org1/workspaces/ws1/apps/app_alpha/url?interaction_type=call&version=4");
    expect(req.headers["X-API-Key"]).toBe(KEY);
    expect((await fetch(`${base}/api/sarvam/beta-pumps/rt/orgs/a/workspaces/b/apps/c/url`)).status).toBe(404);
  });

  it("notes a rejected key on /health, and clears it when Sarvam accepts it again", async () => {
    signedStatus = 401;
    expect((await fetch(`${base}/api/sarvam/alpha-presses/rt/orgs/x/workspaces/x/apps/x/url`)).status).toBe(502);
    expect(((await (await fetch(`${base}/health`)).json()) as any).sarvam).toMatchObject({ key: true, sellers: ["alpha-presses"], keyRejected: true });
    signedStatus = 200;
    expect((await fetch(`${base}/api/sarvam/alpha-presses/rt/orgs/x/workspaces/x/apps/x/url`)).status).toBe(200);
    expect(((await (await fetch(`${base}/health`)).json()) as any).sarvam.keyRejected).toBeUndefined();
  });

  it("reads a browser call from Sarvam's analytics after it ends, once", async () => {
    const r = await fetch(`${base}/api/sarvam/alpha-presses/rt/orgs/x/workspaces/x/apps/x/url`);
    const { reference_id } = (await r.json()) as { reference_id: string };
    expect((await post(`/api/sarvam/alpha-presses/calls/ref_unknown/ended`, {})).status).toBe(404);
    interactions = [
      {
        interaction_id: "20261226/web-1",
        user_identifier: "web-abc",
        channel_protocol: "websocket",
        channel_direction: "inbound",
        duration_in_seconds: 64,
        start_datetime: "2026-12-26T06:00:00",
        language_name: "Hindi",
        agent_variables: { buyer_name: "Ravi", buyer_mobile: "9876543210", product: "Press Brake", quantity: "2", city: "Rajkot" },
        original_transcript: [
          { role: "agent", text: "Namaste" },
          { role: "user", text: "Press brake chahiye" },
          { role: "agent", text: "Kitne?" },
        ],
      },
      { interaction_id: "20261226/debug", is_debug_call: "1", original_transcript: [] },
    ];
    expect((await post(`/api/sarvam/alpha-presses/calls/${reference_id}/ended`, {})).status).toBe(204);
    await wait(150);
    const chats = db.listChats({ seller: "alpha-presses", source: "sarvam" }).rows;
    expect(chats).toHaveLength(1);
    expect(chats[0]).toMatchObject({ buyerName: "Ravi", buyerMobile: "xxxxxx3210", product: "Press Brake", called: true, label: "Sarvam browser call", language: "Hindi" });
    const turns = db.chatTurns(chats[0].chatId);
    expect(turns.map((t) => [t.buyer, t.reply])).toEqual([
      ["", "Namaste"],
      ["Press brake chahiye", "Kitne?"],
    ]);
    expect(turns[1].summary?.rows[0]).toEqual({ label: "Call", value: "Sarvam browser call, 64 s" });
    const page = await (await fetch(`${base}/admin/chats/${encodeURIComponent(chats[0].chatId)}`, { headers: auth })).text();
    expect(page).toContain("Sarvam agent");
    expect(page).toContain("Call details (from the agent)");
    expect(page).toContain("Sarvam call");
    expect(page).not.toContain("model calls");
    const leads = db.listLeads(50, "alpha-presses");
    expect(leads).toHaveLength(1);
    expect(leads[0]).toMatchObject({ mobile: "9876543210", name: "Ravi", product: "Press Brake", quantity: "2", city: "Rajkot", channel: "sarvam-web", mobileVerified: false });
    // The same call seen again (the next sync, a webhook) is not added twice.
    const sync = await fetch(`${base}/admin/sellers/alpha-presses/sarvam/sync`, { method: "POST", headers: { ...auth, Origin: base }, redirect: "manual" });
    expect(sync.headers.get("location")).toContain("sarvam=synced&n=0");
    expect(db.listChats({ source: "sarvam" }).rows).toHaveLength(1);
  });

  it("places a call back with the agent's number, a one-time webhook and a lead, and limits repeats", async () => {
    expect((await post("/api/sarvam/alpha-presses/callback", { mobile: "123", consent: true })).status).toBe(400);
    expect((await post("/api/sarvam/alpha-presses/callback", { mobile: "9123456780" })).status).toBe(400);
    const r = await post("/api/sarvam/alpha-presses/callback", { mobile: "91234 56780", name: "Meena", consent: true, product: "Hydraulic Press" });
    expect(r.status).toBe(200);
    const req = seen.at(-1)!;
    expect(req.url).toBe("https://sarvam.test/api/outbounds/v1/orgs/org1/workspaces/ws1/outbounds");
    expect(req.method).toBe("POST");
    expect(req.body).toMatchObject({
      app_config: { app_id: "app_alpha", app_version: 4, connection_config: { connection_id: "conn_1", agent_phone_number: "+917965864701" }, agent_variables: { seller_name: "Alpha Presses", source: "callback", buyer_name: "Meena", product_name: "Hydraulic Press" } },
      user_config: { user_phone_number: "+919123456780" },
    });
    const hook = String(req.body.webhook_config.url);
    expect(hook).toMatch(/\/api\/sarvam\/hook\/[A-Za-z0-9_-]{20,}$/);
    const lead = db.listLeads(50, "alpha-presses").find((l) => l.mobile === "9123456780")!;
    expect(lead).toMatchObject({ name: "Meena", product: "Hydraulic Press", requirements: "Asked for a call back", channel: "sarvam-callback" });
    expect((await post("/api/sarvam/alpha-presses/callback", { mobile: "9123456780", consent: true })).status).toBe(429);

    // Sarvam posts the result: the call is logged and the same lead is updated.
    const path = new URL(hook).pathname;
    expect((await post("/api/sarvam/hook/not-a-real-token-xxxxxxxxxxxxx", {})).status).toBe(404);
    const done = await post(path, {
      app_id: "app_alpha",
      attempt_id: "att_1",
      interaction_id: "20261226/cb-1",
      connectivity_status: "connected",
      user_phone_number: "+919123456780",
      duration: 40,
      final_agent_variables: { quantity: "5", city: "Surat" },
      interaction_transcript: [
        { role: "agent", en_text: "Hello Meena", indic_text: "नमस्ते मीना" },
        { role: "user", en_text: "I need 5", indic_text: null },
      ],
    });
    expect(done.status).toBe(204);
    const chat = db.listChats({ source: "sarvam" }).rows.find((c) => c.label === "Sarvam call back")!;
    expect(db.chatTurns(chat.chatId).map((t) => t.reply)).toEqual(["नमस्ते मीना", ""]);
    const leads = db.listLeads(50, "alpha-presses").filter((l) => l.mobile === "9123456780");
    expect(leads).toHaveLength(1);
    expect(leads[0]).toMatchObject({ quantity: "5", city: "Surat", channel: "sarvam-callback" });
  });

  it("logs landline calls from the signed deployment webhook, and refuses unsigned ones", async () => {
    const payload = JSON.stringify({
      app_id: "app_alpha",
      app_version: 4,
      deployment_id: "dep_1",
      interaction_id: "20261226/phone-1",
      user_phone_number: "+919988776655",
      agent_phone_number: "+917965864701",
      duration: 51.5,
      final_agent_variables: { customer_name: "Akul", product: "Shearing Machine" },
      interaction_transcript: [
        { role: "agent", en_text: "Hello" },
        { role: "user", en_text: "Shearing machine price?" },
        { role: "agent", en_text: "Our team will share it." },
      ],
    });
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = `sha256=${createHmac("sha256", SECRET).update(`${ts}.${payload}`).digest("hex")}`;
    expect((await post("/api/sarvam/webhook", payload, { "Sarvam-Timestamp": ts, "Sarvam-Signature": "sha256=00" })).status).toBe(401);
    expect((await post("/api/sarvam/webhook", payload)).status).toBe(401);
    expect((await post("/api/sarvam/webhook", payload, { "Sarvam-Timestamp": ts, "Sarvam-Signature": sig })).status).toBe(204);
    expect((await post("/api/sarvam/webhook", payload, { "Sarvam-Timestamp": ts, "Sarvam-Signature": sig })).status).toBe(204);
    const phone = db.listChats({ source: "sarvam" }).rows.filter((c) => c.label === "Sarvam phone call");
    expect(phone).toHaveLength(1);
    expect(phone[0]).toMatchObject({ buyerName: "Akul", buyerMobile: "xxxxxx6655" });
    expect(db.listLeads(50, "alpha-presses").find((l) => l.mobile === "9988776655")).toMatchObject({ name: "Akul", product: "Shearing Machine", channel: "sarvam-phone" });
  });

  it("limits signed URLs per visitor", async () => {
    let last = 200;
    for (let i = 0; i < 8; i++) last = (await fetch(`${base}/api/sarvam/alpha-presses/rt/orgs/x/workspaces/x/apps/x/url`)).status;
    expect(last).toBe(429);
  });

  it("shows the Sarvam agent card, saves it, refuses a half-filled call back, and checks the agent", async () => {
    const page = await (await fetch(`${base}/admin/sellers/beta-pumps`, { headers: auth })).text();
    expect(page).toContain('id="sarvam"');
    expect(page).toContain("Talk now");
    const form = (body: string, url = "/admin/sellers/beta-pumps/sarvam") => fetch(`${base}${url}`, { method: "POST", headers: { ...auth, Origin: base, "Content-Type": "application/x-www-form-urlencoded" }, body, redirect: "manual" });
    expect((await form("appId=app_beta&callback=on")).status).toBe(400);
    const saved = await form("appId=app_beta&web=on");
    expect(saved.status).toBe(303);
    expect(JSON.parse(db.getSetting(sarvamSetting("beta-pumps"))!)).toMatchObject({ appId: "app_beta", web: true, callback: false });
    expect((await form("", "/admin/sellers/beta-pumps/sarvam/check")).status).toBe(303);
    expect(seen.at(-1)!.url).toContain("/apps/app_beta/url");
    expect(await (await fetch(`${base}/admin/sellers/beta-pumps`, { headers: auth })).text()).toContain("the agent is reachable");
    expect((await form("appId=")).status).toBe(303);
    expect(db.getSetting(sarvamSetting("beta-pumps"))).toBe("");
  });
});
