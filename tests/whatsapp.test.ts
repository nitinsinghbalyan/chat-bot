import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { callNumberSetting } from "../src/callNumbers.js";
import { ChatDb } from "../src/db.js";
import { Sarvam, sarvamSetting } from "../src/sarvam.js";
import { SellerRegistry } from "../src/sellers.js";
import { SessionStore } from "../src/session.js";
import { voicePriceSetting } from "../src/voice.js";
import { AiSensy, brochurePdf, buyerLines, jpegInfo, templateValue, WhatsApp } from "../src/whatsapp.js";

const PASSWORD = "correct-horse-battery";
const SECRET = "tool-secret-123";

/** The smallest JPEG header jpegInfo reads: SOI, then a baseline SOF0 of 40×30, 3 components. */
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x1e, 0x00, 0x28, 0x03, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1, 0xff, 0xd9]);

describe("WhatsApp helpers", () => {
  it("reads the buyer's lines from Sarvam's transcript, as JSON or text", () => {
    expect(buyerLines(JSON.stringify([{ role: "assistant", content: "Namaste" }, { role: "user", content: "press brake chahiye" }]))).toEqual(["press brake chahiye"]);
    expect(buyerLines("agent: Namaste\nuser: CNC press brake\nagent: kitne?\nuser: WhatsApp pe bhej do")).toEqual(["CNC press brake", "WhatsApp pe bhej do"]);
    expect(buyerLines("")).toEqual([]);
  });

  it("keeps template values on one line", () => {
    expect(templateValue("a\nb\t c     d")).toBe("a b c d");
    expect(templateValue("  ")).toBe("-");
  });

  it("reads a JPEG's size and makes a PDF with the products, photo and links", () => {
    expect(jpegInfo(JPEG)).toEqual({ width: 40, height: 30, components: 3 });
    expect(jpegInfo(Buffer.from("not a jpeg"))).toBeNull();
    const pdf = brochurePdf(
      { sellerName: "Alpha Presses", buyerName: "Ravi", siteUrl: "https://x.test/s/alpha/", showRates: false, createdAt: "2026-12-28T06:00:00Z", products: [{ title: "CNC Press Brake", url: "https://x.test/s/alpha/p/cnc", image: null, specs: [["Pressing Force", "100 T"]], description: "Heavy duty.", rate: "" }] },
      [JPEG],
    );
    const text = pdf.toString("latin1");
    expect(text.startsWith("%PDF-1.4")).toBe(true);
    expect(text).toContain("(CNC Press Brake)");
    expect(text).toContain("/Subtype /Image /Width 40 /Height 30");
    expect(text).toContain("/URI (https://x.test/s/alpha/p/cnc)");
    expect(text).not.toContain("Listed rate");
    expect(text.trimEnd().endsWith("%%EOF")).toBe(true);
  });
});

describe("WhatsApp during a Sarvam call", () => {
  let base = "";
  let close: () => void;
  let db: ChatDb;
  let sarvam: Sarvam;
  const sent: any[] = [];
  let aisensyReply: { status: number; body: unknown } = { status: 200, body: { success: "true", submitted_message_id: "msg-1" } };
  const auth = { Authorization: `Basic ${Buffer.from(`admin:${PASSWORD}`).toString("base64")}` };

  const fakeAis = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const body = JSON.parse(String(init.body));
    sent.push({ url: String(input), body });
    if (String(input).endsWith("/campaign-details")) return new Response(JSON.stringify({ success: true, requestBody: { templateParams: ["a", "b", "c", "d"], media: { url: "", filename: "" } } }), { status: 200 });
    return new Response(JSON.stringify(aisensyReply.body), { status: aisensyReply.status });
  }) as typeof fetch;
  const fakeImg = (async () => new Response(JPEG, { status: 200, headers: { "Content-Type": "image/jpeg" } })) as unknown as typeof fetch;

  beforeAll(async () => {
    const sellers = SellerRegistry.load(path.join(__dirname, "fixtures", "sellers"), fs.mkdtempSync(path.join(os.tmpdir(), "wa-")));
    db = new ChatDb(":memory:");
    db.setSetting(callNumberSetting("alpha-presses"), "+91 79658 64701");
    db.setSetting(sarvamSetting("alpha-presses"), JSON.stringify({ appId: "app_alpha", web: true, waCampaign: "product_pdf" }));
    sarvam = new Sarvam({ sellers, db, originAllowed: () => true, fetch: (async () => new Response("{}", { status: 404 })) as typeof fetch, apiKey: "k", orgId: "o", workspaceId: "w", syncMinutes: 0 });
    const whatsapp = new WhatsApp({ sellers, db, sarvam, aisensy: new AiSensy({ apiKey: "ais_key", baseUrl: "https://ais.test", fetch: fakeAis }), toolSecret: SECRET, fetch: fakeImg });
    const app = createApp({ client: {} as Anthropic, sellers, sessions: new SessionStore(db), db, allowedOrigins: [], adminPassword: PASSWORD, sarvam, whatsapp });
    const server = app.listen(0);
    await new Promise((r) => server.once("listening", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    close = () => server.close();
  });
  afterAll(() => close?.());

  const tool = (body: unknown, secret = SECRET) => fetch(`${base}/api/sarvam/tools/whatsapp`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${secret}` }, body: JSON.stringify(body) });

  it("needs the tool secret", async () => {
    expect((await tool({ app_id: "app_alpha" }, "wrong")).status).toBe(401);
    expect((await fetch(`${base}/api/sarvam/tools/whatsapp`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })).status).toBe(401);
  });

  it("asks for the number when the caller's isn't a mobile (a browser call)", async () => {
    const r = (await (await tool({ app_id: "app_alpha", user_identifier: "web-abc123", buyer_mobile: "{{buyer_mobile}}", interaction_id: "20261228/web-1" })).json()) as any;
    expect(r).toMatchObject({ ok: false, need: "mobile" });
    expect(r.say).toMatch(/WhatsApp number/);
    expect(sent).toHaveLength(0);
  });

  it("picks the product from the transcript, sends the PDF with AiSensy, and says so", async () => {
    db.setSetting(voicePriceSetting("alpha-presses"), "off");
    const r = (await (
      await tool({ app_id: "app_alpha", user_identifier: "+919876543210", interaction_id: "20261228/call-1", transcript: "agent: Namaste\nuser: mujhe CNC press brake chahiye\nuser: WhatsApp pe bhej do", product: "", buyer_name: "Ravi" })
    ).json()) as any;
    expect(r).toMatchObject({ ok: true, status: "sent", products: ["CNC Press Brake"] });
    expect(r.say).toContain("3210");
    expect(r.say).toContain("CNC Press Brake");
    const req = sent.at(-1);
    expect(req.url).toBe("https://ais.test/campaign/t1/api/v2");
    expect(req.body).toMatchObject({
      apiKey: "ais_key",
      campaignName: "product_pdf",
      destination: "+919876543210",
      userName: "Ravi",
      templateParams: ["Ravi", "Alpha Presses", "CNC Press Brake", expect.stringMatching(/\/s\/alpha-presses\/p\/cnc-press-brake-a1b2c3d$/)],
      media: { url: expect.stringMatching(/\/s\/alpha-presses\/brochure\/[A-Za-z0-9_-]+\.pdf$/), filename: "Alpha Presses - products.pdf" },
    });
    // The PDF link AiSensy fetches works, with the photo and no price (listed prices on calls are off).
    const pdf = await fetch(base + new URL(req.body.media.url).pathname);
    expect(pdf.status).toBe(200);
    expect(pdf.headers.get("content-type")).toContain("application/pdf");
    const text = Buffer.from(await pdf.arrayBuffer()).toString("latin1");
    expect(text).toContain("(CNC Press Brake)");
    expect(text).toContain("/DCTDecode");
    expect(text).not.toContain("4,50,000");
    expect((await fetch(`${base}/s/alpha-presses/brochure/not-a-real-token-xxxx.pdf`)).status).toBe(404);
  });

  it("shows the listed rate as indicative when the seller allows prices on calls", async () => {
    db.setSetting(voicePriceSetting("alpha-presses"), "");
    await tool({ app_id: "app_alpha", buyer_mobile: "98765 00001", interaction_id: "20261228/call-2", product: "CNC Press Brake" });
    const pdf = await fetch(base + new URL(sent.at(-1).body.media.url).pathname);
    const text = Buffer.from(await pdf.arrayBuffer()).toString("latin1");
    expect(text).toContain("Listed rate: Rs. 4,50,000 / Piece \\(indicative\\)");
    expect(sent.at(-1).body.templateParams[0]).toBe("ji");
  });

  it("stops repeats in a call and tells the agent when AiSensy refuses", async () => {
    for (let i = 0; i < 2; i++) await tool({ app_id: "app_alpha", user_identifier: "9876543210", interaction_id: "20261228/call-1", product: "press brake" });
    const again = (await (await tool({ app_id: "app_alpha", user_identifier: "9876543210", interaction_id: "20261228/call-1" })).json()) as any;
    expect(again.ok).toBe(false);
    expect(again.say).toMatch(/pehle hi/);
    aisensyReply = { status: 406, body: { name: "ERR406", errorCode: 406, errorMessage: "Campaign is Not Live" } };
    const r = (await (await tool({ app_id: "app_alpha", user_identifier: "9123456780", interaction_id: "20261228/call-3", product: "press brake" })).json()) as any;
    expect(r).toMatchObject({ ok: false, status: "failed" });
    expect(db.recentWaSends("alpha-presses", 1)[0]).toMatchObject({ status: "failed", error: "Campaign is Not Live" });
    aisensyReply = { status: 200, body: { success: "true", submitted_message_id: "msg-2" } };
  });

  it("notes the WhatsApp send on the call's chat when the call is imported", () => {
    const seller = sarvam.d.sellers.get("alpha-presses")!;
    sarvam.importCall(seller, { interactionId: "20261228/call-1", appId: "app_alpha", channel: "phone", userPhone: "+919876543210", variables: {}, transcript: [{ role: "agent", text: "Namaste" }, { role: "user", text: "WhatsApp pe bhej do" }] });
    const chat = db.listChats({ source: "sarvam" }).rows[0];
    const rows = db.chatTurns(chat.chatId).at(-1)!.summary!.rows;
    expect(rows.find((r) => r.label === "WhatsApp")?.value).toMatch(/^Sent .*: CNC Press Brake.* \(PDF\)$/);
  });

  it("checks the campaign and sends a test from the seller page", async () => {
    const page = await (await fetch(`${base}/admin/sellers/alpha-presses`, { headers: auth })).text();
    expect(page).toContain("WhatsApp during the call");
    expect(page).toContain("send_on_whatsapp");
    expect(page).toContain("/api/sarvam/tools/whatsapp");
    const form = (url: string, body = "") => fetch(`${base}${url}`, { method: "POST", headers: { ...auth, Origin: base, "Content-Type": "application/x-www-form-urlencoded" }, body, redirect: "manual" });
    expect((await form("/admin/sellers/alpha-presses/whatsapp/check")).status).toBe(303);
    expect(sent.at(-1)).toMatchObject({ url: "https://ais.test/campaign/t1/api/campaign-details", body: { apiKey: "ais_key", campaignName: "product_pdf" } });
    expect(await (await fetch(`${base}/admin/sellers/alpha-presses`, { headers: auth })).text()).toContain("is ready: 4 values and a document header");
    expect((await form("/admin/sellers/alpha-presses/whatsapp/test", "mobile=9000000001")).status).toBe(303);
    expect(sent.at(-1).body.destination).toBe("+919000000001");
    expect(db.recentWaSends("alpha-presses", 1)[0].status).toBe("test");
  });

  it("does a dry run without the AiSensy key", async () => {
    const sellers = sarvam.d.sellers;
    const dry = new WhatsApp({ sellers, db, sarvam, aisensy: new AiSensy({ apiKey: "", baseUrl: "https://ais.test", fetch: fakeAis }), toolSecret: SECRET });
    const before = sent.length;
    const r = await dry.send(sellers.get("alpha-presses")!, { mobile: "9000000002", buyerName: "", entries: sellers.get("alpha-presses")!.catalogue.list("product"), origin: base, interactionId: "" });
    expect(r.status).toBe("dry_run");
    expect(sent.length).toBe(before);
  });
});
