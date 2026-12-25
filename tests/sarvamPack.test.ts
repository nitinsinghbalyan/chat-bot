import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import { strToU8, zipSync } from "fflate";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { cleanCallNumber, telOf } from "../src/callNumbers.js";
import { ChatDb } from "../src/db.js";
import { parseSellerCard, readSarvamPacks } from "../src/sarvamPack.js";
import { SELLER_KB_TEMPLATE } from "../src/sellerKb.js";
import { SellerRegistry } from "../src/sellers.js";
import { SessionStore } from "../src/session.js";

const PASSWORD = "correct-horse-battery";

/** A synthetic export (no real seller data): the KB template with a seller id that has a default phone agent. */
const companyData = (id: string, name: string) => ({ ...SELLER_KB_TEMPLATE, seller: { ...SELLER_KB_TEMPLATE.seller, seller_id: id, company_name: name, website_url: "https://www.example-seller.in/" } });

const SELLER_MD = `# Test Protect Engineers · Ahmedabad, Gujarat

Updated: 14 Dec 2026

Manufacturer · Owner: Mr. Test

## Sells

- Coatings and Linings: Epoxy Floor Coating, Coal Tar Epoxy Coatings +11 more
- Petroleum Products: Bitumen Mastic, Bitumen Primer

## Seller's answers

Q: Which industries do you serve?

A: Chemical, steel and dairy plants.

## Policy

- GST number 24AAAAA0000A1Z5 is on every invoice.
`;

const zip = (files: Record<string, string | Uint8Array>) => Buffer.from(zipSync(Object.fromEntries(Object.entries(files).map(([k, v]) => [k, typeof v === "string" ? strToU8(v) : v]))));

/** The Sarvam layout: a folder per seller with its files and an inner flat *_kb.zip of the same seller. */
function sarvamZip(): Buffer {
  const data = JSON.stringify(companyData("548078", "Test Protect Engineers"));
  const inner = zip({ "company_data.json": data, "seller.md": SELLER_MD, "prompt.md": "rules", "epoxy.md": "---\nnames: Epoxy\n---" });
  return zip({
    "Sarvam KB/Test Protect Engineers (548078)/company_data.json": data,
    "Sarvam KB/Test Protect Engineers (548078)/seller.md": SELLER_MD,
    "Sarvam KB/Test Protect Engineers (548078)/card_manifest.txt": "internal",
    "Sarvam KB/Test Protect Engineers (548078)/548078_test-protect_kb.zip": inner,
    "Sarvam KB/Other Seller (999)/company_data.json": JSON.stringify(companyData("999", "Other Seller Traders")),
  });
}

describe("Sarvam KB zips", () => {
  it("finds one pack per seller, counting a folder and its inner zip once", () => {
    const r = readSarvamPacks(sarvamZip());
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.packs.map((p) => (p.companyData as any).seller.seller_id).sort()).toEqual(["548078", "999"]);
    expect(r.packs.find((p) => (p.companyData as any).seller.seller_id === "548078")?.sellerMd).toContain("## Sells");
  });

  it("reads a seller's flat *_kb.zip on its own", () => {
    const r = readSarvamPacks(zip({ "company_data.json": JSON.stringify(companyData("1", "Flat Seller Co")), "seller.md": SELLER_MD }));
    expect(r.ok && r.packs.length).toBe(1);
  });

  it("refuses a file that isn't a zip, or a zip without company_data.json", () => {
    expect(readSarvamPacks(Buffer.from("{}"))).toMatchObject({ ok: false });
    const r = readSarvamPacks(zip({ "seller.md": SELLER_MD }));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors[0]).toContain("No company_data.json");
  });

  it("stops a zip that unpacks to too much", () => {
    const big = new Uint8Array(81 * 1024 * 1024); // zeros compress to almost nothing
    const r = readSarvamPacks(zip({ "company_data.json": big }));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors[0]).toMatch(/unpacks to more than/);
  });

  it("parses the seller card's Sells groups and answers, leaving private lines out", () => {
    const c = parseSellerCard(SELLER_MD);
    expect(c.updated).toBe("14 Dec 2026");
    expect(c.sells[0]).toEqual({ group: "Coatings and Linings", items: ["Epoxy Floor Coating", "Coal Tar Epoxy Coatings"], more: 11 });
    expect(c.answers).toEqual([{ q: "Which industries do you serve?", a: "Chemical, steel and dairy plants." }]);
    expect(JSON.stringify(c)).not.toContain("24AAAAA");
  });

  it("tidies typed phone numbers", () => {
    expect(cleanCallNumber("7965864704")).toBe("+91 79658 64704");
    expect(cleanCallNumber("+91 79658 64704")).toBe("+91 79658 64704");
    expect(cleanCallNumber("call me")).toBeNull();
    expect(cleanCallNumber("12345")).toBeNull();
    expect(telOf("+91 79658 64704")).toBe("tel:+917965864704");
  });
});

describe("Sarvam import, phone agents and /call", () => {
  let base = "";
  let close: () => void;
  const auth = { Authorization: `Basic ${Buffer.from(`admin:${PASSWORD}`).toString("base64")}` };
  const post = (url: string, body: BodyInit, type: string) => fetch(`${base}${url}`, { method: "POST", headers: { ...auth, "Content-Type": type, Origin: base }, body, redirect: "manual" });
  const page = async (url: string) => (await fetch(`${base}${url}`)).text();

  beforeAll(async () => {
    const sellers = SellerRegistry.load(path.join(__dirname, "fixtures", "sellers"), fs.mkdtempSync(path.join(os.tmpdir(), "sarvam-")));
    const db = new ChatDb(":memory:");
    const app = createApp({ client: {} as Anthropic, sellers, sessions: new SessionStore(db), db, allowedOrigins: [], adminPassword: PASSWORD });
    const server = app.listen(0);
    await new Promise((r) => server.once("listening", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    close = () => server.close();
  });
  afterAll(() => close?.());

  it("adds every seller in the zip, sets the default call number from the seller id, and updates on a second upload", async () => {
    const r = (await (await post("/admin/sellers/import", sarvamZip(), "application/zip")).json()) as any;
    expect(r.ok).toBe(true);
    const tp = r.results.find((x: any) => x.slug === "test-protect-engineers");
    expect(tp).toMatchObject({ created: true, call: "+91 79658 64701" });
    expect(r.results.find((x: any) => x.slug === "other-seller-traders")).toMatchObject({ created: true, call: null });
    const again = (await (await post("/admin/sellers/import", sarvamZip(), "application/zip")).json()) as any;
    expect(again.results.every((x: any) => x.created === false)).toBe(true);
  });

  it("shows the Call button, bottom bar, What we sell and the seller's answers on the website", async () => {
    const home = await page("/s/test-protect-engineers/");
    expect(home).toContain('href="tel:+917965864701"');
    expect(home).toContain("Call our sales assistant");
    expect(home).toContain('class="dock"');
    expect(home).toContain('data-bubble="desktop"');
    expect(home).toContain("What we sell");
    expect(home).toContain("Coal Tar Epoxy Coatings");
    expect(home).toContain("Which industries do you serve?");
    expect(home).not.toContain("24AAAAA");
    const other = await page("/s/other-seller-traders/");
    expect(other).not.toContain("Call our sales assistant");
  });

  it("lists only sellers with a phone agent on /call", async () => {
    const call = await page("/call");
    expect(call).toContain("Test Protect Engineers");
    expect(call).toContain('href="tel:+917965864701"');
    expect(call).not.toContain("Other Seller Traders");
    expect(await page("/")).toContain('href="/call"');
  });

  it("hides the chat's mic for a seller with a phone agent", async () => {
    const r = (await (await fetch(`${base}/api/voice/test-protect-engineers`)).json()) as any;
    expect(r.enabled).toBe(false);
  });

  it("lets the seller page change, turn off and reset the number", async () => {
    let res = await post("/admin/sellers/other-seller-traders/call-number", "number=9876543210", "application/x-www-form-urlencoded");
    expect(res.status).toBe(303);
    expect(await page("/call")).toContain('href="tel:+919876543210"');
    res = await post("/admin/sellers/test-protect-engineers/call-number", "number=", "application/x-www-form-urlencoded");
    expect(await page("/s/test-protect-engineers/")).not.toContain("tel:+917965864701");
    res = await post("/admin/sellers/test-protect-engineers/call-number", "number=&reset=1", "application/x-www-form-urlencoded");
    expect(await page("/s/test-protect-engineers/")).toContain("tel:+917965864701");
    expect((await post("/admin/sellers/test-protect-engineers/call-number", "number=hello", "application/x-www-form-urlencoded")).status).toBe(400);
    const admin = await (await fetch(`${base}/admin/sellers/test-protect-engineers`, { headers: auth })).text();
    expect(admin).toContain("Phone agent");
    expect(admin).toContain("Default for seller ID 548078");
  });

  it("takes a seller's zip on the seller page's knowledge base upload", async () => {
    const one = zip({ "company_data.json": JSON.stringify(companyData("548078", "Test Protect Engineers")), "seller.md": SELLER_MD.replace("Bitumen Primer", "Bitumen Paint") });
    const r = (await (await post("/admin/sellers/test-protect-engineers/kb", one, "application/zip")).json()) as any;
    expect(r.ok).toBe(true);
    expect(await page("/s/test-protect-engineers/")).toContain("Bitumen Paint");
    // A JSON body still works.
    const j = (await (await post("/admin/sellers/test-protect-engineers/kb", JSON.stringify(companyData("548078", "Test Protect Engineers")), "application/json")).json()) as any;
    expect(j.ok).toBe(true);
  });
});
