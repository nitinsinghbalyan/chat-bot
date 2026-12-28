/**
 * WhatsApp during a Sarvam call (docs/SARVAM_WEB_CALLS.md, "WhatsApp during the call").
 *
 * The buyer asks a Sarvam agent "send it on WhatsApp". The agent's API tool `send_on_whatsapp` posts to
 * `POST /api/sarvam/tools/whatsapp` (bearer SARVAM_TOOL_SECRET) with the agent id, the caller's number,
 * the interaction id, the transcript so far and the product it noted. This server picks the product and
 * up to three related ones from the seller's catalogue, keeps a brochure (served as a PDF at
 * `/s/<slug>/brochure/<token>.pdf`, an unguessable public link AiSensy fetches) and sends it with an
 * AiSensy API campaign (an approved template with a document header and 4 body values). The agent then
 * says what was sent, while the call goes on.
 *
 * Prices: the listed rate shows "(indicative)" only when the seller allows listed prices on calls
 * (voice_price setting); never a total, discount, GST or freight. Logs never carry the mobile or words.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import express, { type Express, type Request } from "express";
import { config } from "./config.js";
import type { CatalogueEntry } from "./crawler.js";
import type { BrochureProduct, ChatDb, WaSend } from "./db.js";
import { pdfText, wrap } from "./quotation.js";
import type { Sarvam } from "./sarvam.js";
import type { SellerContext, SellerRegistry } from "./sellers.js";
import { normalizeMobile } from "./tools.js";
import { voicePriceSetting } from "./voice.js";

/** How many body values the AiSensy template has: buyer name, seller name, products, link. */
export const TEMPLATE_PARAMS = 4;
const PER_CALL = 3;
const PER_MOBILE_DAY = 5;
const TOKEN_RE = /^[A-Za-z0-9_-]{16,64}$/;

const clean = (v: unknown, max = 300) => (typeof v === "string" ? v : typeof v === "number" ? String(v) : "").replace(/\s+/g, " ").trim().slice(0, max);
/** A Sarvam variable that was never filled reaches us as "", "null", or its own "{{name}}" / "@name". */
const filled = (v: unknown, max = 300) => {
  const s = clean(v, max);
  return !s || /^(null|none|undefined|n\/a|-)$/i.test(s) || /^\{\{.*\}\}$|^@\w+$/.test(s) ? "" : s;
};
/** WhatsApp template values: one line, no tabs, no runs of 4+ spaces, not empty. */
export const templateValue = (s: string, max = 200) => s.replace(/[\r\n\t]+/g, " ").replace(/ {2,}/g, " ").trim().slice(0, max) || "-";

/** The buyer's own lines from Sarvam's "Call Transcript" (JSON turns or "user: …" lines), newest last. */
export function buyerLines(transcript: unknown): string[] {
  const raw = typeof transcript === "string" ? transcript : transcript ? JSON.stringify(transcript) : "";
  if (!raw.trim()) return [];
  try {
    const j = JSON.parse(raw);
    const list = Array.isArray(j) ? j : Array.isArray(j?.messages) ? j.messages : Array.isArray(j?.transcript) ? j.transcript : null;
    if (list) return list.filter((m: any) => /^(user|customer|caller|buyer)$/i.test(String(m?.role ?? ""))).map((m: any) => clean(m?.content ?? m?.text ?? m?.en_text, 500)).filter(Boolean);
  } catch {
    /* plain text */
  }
  const lines = raw.split(/\r?\n/).map((l) => l.trim());
  const mine = lines.filter((l) => /^(user|customer|caller|buyer)\s*[:\-]/i.test(l)).map((l) => l.replace(/^[a-z]+\s*[:\-]\s*/i, ""));
  return mine.length ? mine : [raw.slice(-600)];
}

const isProduct = (e: unknown): e is CatalogueEntry => !!e && typeof e === "object" && (e as CatalogueEntry).kind === "product" && typeof (e as CatalogueEntry).title === "string";

/** The product the buyer means and up to `extra` related ones (its category's other products). */
export function pickProducts(seller: SellerContext, q: { product?: string; transcript?: unknown }, extra = 3): CatalogueEntry[] {
  const cat = seller.catalogue;
  const tries = [q.product ?? "", ...buyerLines(q.transcript).slice(-3).reverse(), buyerLines(q.transcript).slice(-4).join(" ")].map((s) => s.trim()).filter(Boolean);
  let main: CatalogueEntry | null = null;
  let category: CatalogueEntry | null = null;
  for (const t of tries) {
    const hits = cat.search(t, 6);
    main = hits.find(isProduct) ?? null;
    category = hits.find((h) => h.kind === "category") ?? null;
    if (main || category) break;
  }
  if (!main && category) main = cat.productsIn(category).find(isProduct) ?? null;
  if (main && !category) category = cat.categoryOf(main);
  const out: CatalogueEntry[] = main ? [main] : [];
  const add = (e: CatalogueEntry) => {
    if (out.length <= extra && !out.some((o) => o.url === e.url)) out.push(e);
  };
  if (category) cat.productsIn(category).filter(isProduct).forEach(add);
  if (main) cat.search(main.title, 8).filter(isProduct).forEach(add);
  // Nothing matched (or the buyer only said "send details"): the seller's first products.
  if (!out.length) cat.list("product").slice(0, extra + 1).forEach(add);
  return out;
}

/** What the brochure shows of each product: our page, a photo, a few specs, a short description, and the rate only when allowed. */
export function brochureProducts(seller: SellerContext, entries: CatalogueEntry[], origin: string, showRates: boolean): BrochureProduct[] {
  const base = `${origin}/s/${seller.config.slug}`;
  return entries.map((e) => ({
    title: clean(e.title, 120),
    url: `${base}/p/${e.slug}`,
    image: e.image && /^https?:\/\//.test(e.image) ? e.image : null,
    specs: Object.entries(e.specs ?? {})
      .filter(([k, v]) => clean(k) && clean(v) && !/price|rate|gst|tax|payment|delivery time/i.test(k))
      .slice(0, 5)
      .map(([k, v]) => [clean(k, 40), clean(v, 80)] as [string, string]),
    // A stub like "Other details:" is not a description.
    description: [e.description, e.details].map((t) => clean(t, 280)).find((t) => t.length >= 25 && !/:$/.test(t)) ?? "",
    rate: showRates ? clean(e.price_text, 60) : "",
  }));
}

/** Width and height of a baseline or progressive JPEG with 1 (grey) or 3 (RGB) components; null otherwise. */
export function jpegInfo(b: Buffer): { width: number; height: number; components: number } | null {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return null;
  let i = 2;
  while (i + 9 < b.length) {
    if (b[i] !== 0xff) return null;
    const marker = b[i + 1];
    const len = b.readUInt16BE(i + 2);
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      const components = b[i + 9];
      const info = { height: b.readUInt16BE(i + 5), width: b.readUInt16BE(i + 7), components };
      return info.width > 0 && info.height > 0 && (components === 1 || components === 3) ? info : null;
    }
    i += 2 + len;
  }
  return null;
}

/** Fetches a product photo for the PDF: a JPEG under 1.5 MB within 3 s, else null (the block shows without it). */
export async function fetchJpeg(url: string | null, doFetch: typeof fetch = fetch): Promise<Buffer | null> {
  if (!url) return null;
  try {
    const r = await doFetch(url, { signal: AbortSignal.timeout(3000), headers: { Accept: "image/jpeg,image/*;q=0.8" } });
    if (!r.ok) return null;
    const buf = Buffer.from(await r.arrayBuffer());
    return buf.length < 1_500_000 && jpegInfo(buf) ? buf : null;
  } catch {
    return null;
  }
}

export interface BrochureData {
  sellerName: string;
  buyerName: string;
  siteUrl: string;
  showRates: boolean;
  products: BrochureProduct[];
  createdAt: string;
}

/** The brochure as an A4 PDF: built-in fonts, JPEG photos as-is (DCTDecode), a link on each product. No library. */
export function brochurePdf(d: BrochureData, photos: Array<Buffer | null> = []): Buffer {
  type Page = { ops: string[]; annots: Array<{ x1: number; y1: number; x2: number; y2: number; url: string }>; images: number[] };
  const pages: Page[] = [];
  const images: Array<{ data: Buffer; width: number; height: number; components: number }> = [];
  let page: Page = { ops: [], annots: [], images: [] };
  let y = 0;
  const text = (s: string, o: { size?: number; bold?: boolean; x?: number; grey?: boolean; blue?: boolean } = {}) =>
    page.ops.push(`BT /${o.bold ? "F2" : "F1"} ${o.size ?? 11} Tf ${o.blue ? "0.1 0.3 0.75 rg" : o.grey ? "0.4 g" : "0 g"} ${o.x ?? 56} ${y} Td (${pdfText(s)}) Tj ET`);
  const newPage = (first: boolean) => {
    page = { ops: [], annots: [], images: [] };
    pages.push(page);
    y = 790;
    text(d.sellerName, { size: first ? 18 : 12, bold: true });
    y -= first ? 22 : 18;
    if (first) {
      text(`Products${d.buyerName ? ` for ${d.buyerName}` : ""} · ${new Date(d.createdAt).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric", timeZone: "Asia/Kolkata" })}`, { size: 10, grey: true });
      y -= 14;
    }
    page.ops.push(`0.85 G 0.75 w 56 ${y} m 539 ${y} l S`);
    y -= 22;
  };
  newPage(true);

  d.products.forEach((p, idx) => {
    const photo = photos[idx] ? jpegInfo(photos[idx]!) : null;
    const all = p.description ? wrap(p.description, photo ? 62 : 90) : [];
    const desc = all.slice(0, 3);
    if (all.length > 3) desc[2] = `${desc[2].replace(/[\s,.;:]+\S*$/, "")}...`;
    const height = 34 + (p.rate ? 16 : 0) + p.specs.length * 14 + desc.length * 13 + 34;
    if (y - Math.max(height, photo ? 140 : 0) < 70) newPage(false);
    const top = y;
    let x = 56;
    if (photo && photos[idx]) {
      const box = 120;
      const scale = Math.min(box / photo.width, box / photo.height);
      const w = Math.round(photo.width * scale);
      const h = Math.round(photo.height * scale);
      images.push({ data: photos[idx]!, ...photo });
      const n = images.length;
      page.images.push(n);
      page.ops.push(`q ${w} 0 0 ${h} ${56 + (box - w) / 2} ${top - h + 8} cm /Im${n} Do Q`);
      x = 196;
    }
    const width = x === 56 ? 88 : 62;
    for (const [i, l] of wrap(p.title, width - 20).slice(0, 2).entries()) {
      text(l, { size: 13, bold: true, x });
      y -= i === 0 ? 17 : 15;
    }
    if (p.rate) {
      text(`Listed rate: ${p.rate} (indicative)`, { size: 10, x });
      y -= 16;
    }
    for (const [k, v] of p.specs) {
      text(`${k}: ${v}`.slice(0, width + 10), { size: 9.5, x, grey: true });
      y -= 14;
    }
    if (desc.length) y -= 2;
    for (const l of desc) {
      text(l, { size: 9.5, x });
      y -= 13;
    }
    y -= 4;
    text("View product, photos and enquiry >", { size: 10, x, blue: true });
    page.annots.push({ x1: x, y1: y - 3, x2: x + 190, y2: y + 11, url: p.url });
    y = Math.min(y - 26, photo ? top - 150 : y - 26);
    if (idx < d.products.length - 1) {
      page.ops.push(`0.92 G 0.5 w 56 ${y + 12} m 539 ${y + 12} l S`);
      y -= 8;
    }
  });

  // Notes at the foot of the last page.
  y = Math.min(y, 120);
  if (y < 70) {
    newPage(false);
    y = 120;
  }
  for (const n of [
    d.showRates ? "Listed rates are indicative. Final price, GST and freight are confirmed by our team." : "Prices, GST and freight are shared by our team.",
    `More products: ${d.siteUrl}`,
  ]) {
    text(n, { size: 9, grey: true });
    y -= 13;
  }
  page.annots.push({ x1: 56, y1: y + 10, x2: 400, y2: y + 23, url: d.siteUrl });
  y = 40;
  text(`Sent by ${d.sellerName}'s AI sales assistant during your call.`, { size: 8, grey: true });

  // Objects: 1 catalog, 2 pages, 3 F1, 4 F2, then per page: page, contents, annots…; then images; then info.
  const objs: Array<string | Buffer> = [];
  const add = (o: string | Buffer) => objs.push(o);
  add("<< /Type /Catalog /Pages 2 0 R >>");
  add(""); // pages, filled below
  add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>");
  add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>");
  const firstImage = 5 + pages.reduce((n, p) => n + 2 + p.annots.length, 0);
  const kids: number[] = [];
  for (const p of pages) {
    const pageNo = objs.length + 1;
    const contentNo = pageNo + 1;
    const annotNos = p.annots.map((_, i) => contentNo + 1 + i);
    const xobj = p.images.length ? ` /XObject << ${p.images.map((n) => `/Im${n} ${firstImage + n - 1} 0 R`).join(" ")} >>` : "";
    add(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R /F2 4 0 R >>${xobj} >> /Contents ${contentNo} 0 R${annotNos.length ? ` /Annots [${annotNos.map((n) => `${n} 0 R`).join(" ")}]` : ""} >>`);
    const stream = p.ops.join("\n");
    add(`<< /Length ${Buffer.byteLength(stream, "latin1")} >>\nstream\n${stream}\nendstream`);
    for (const a of p.annots) add(`<< /Type /Annot /Subtype /Link /Rect [${a.x1} ${a.y1} ${a.x2} ${a.y2}] /Border [0 0 0] /A << /S /URI /URI (${pdfText(a.url)}) >> >>`);
    kids.push(pageNo);
  }
  objs[1] = `<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(" ")}] /Count ${kids.length} >>`;
  for (const im of images) {
    const head = `<< /Type /XObject /Subtype /Image /Width ${im.width} /Height ${im.height} /ColorSpace /${im.components === 1 ? "DeviceGray" : "DeviceRGB"} /BitsPerComponent 8 /Filter /DCTDecode /Length ${im.data.length} >>\nstream\n`;
    add(Buffer.concat([Buffer.from(head, "latin1"), im.data, Buffer.from("\nendstream", "latin1")]));
  }
  const info = add(`<< /Title (${pdfText(`${d.sellerName} products`)}) /Producer (Seller assistants) >>`);

  const parts: Buffer[] = [Buffer.from("%PDF-1.4\n%\xe2\xe3\xcf\xd3\n", "latin1")];
  let size = parts[0].length;
  const offsets: number[] = [];
  objs.forEach((o, i) => {
    offsets.push(size);
    const chunk = Buffer.concat([Buffer.from(`${i + 1} 0 obj\n`, "latin1"), typeof o === "string" ? Buffer.from(o, "latin1") : o, Buffer.from("\nendobj\n", "latin1")]);
    parts.push(chunk);
    size += chunk.length;
  });
  const xref = `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size ${objs.length + 1} /Root 1 0 R /Info ${info} 0 R >>\nstartxref\n${size}\n%%EOF\n`;
  parts.push(Buffer.from(xref, "latin1"));
  return Buffer.concat(parts);
}

/** AiSensy API campaigns (https://wiki.aisensy.com/en/articles/11501889-api-reference-docs). */
export class AiSensy {
  constructor(private readonly o: { apiKey?: string; baseUrl?: string; fetch?: typeof fetch } = {}) {}
  get apiKey() {
    return this.o.apiKey ?? config.AISENSY_API_KEY;
  }
  private get base() {
    return (this.o.baseUrl ?? config.AISENSY_BASE_URL).replace(/\/+$/, "");
  }
  private async post(path: string, body: object): Promise<{ status: number; json: any }> {
    const r = await (this.o.fetch ?? fetch)(`${this.base}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(8000) });
    const text = await r.text().catch(() => "");
    let json: any = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = { message: text.slice(0, 200) };
    }
    return { status: r.status, json };
  }

  /** Sends one template message. 200 means queued, not delivered (delivery shows in AiSensy's campaign report). */
  async send(m: { campaign: string; destination: string; userName: string; params: string[]; media?: { url: string; filename: string } }): Promise<{ ok: true; messageId: string } | { ok: false; status: number; error: string }> {
    const r = await this.post("/campaign/t1/api/v2", {
      apiKey: this.apiKey,
      campaignName: m.campaign,
      destination: m.destination,
      userName: templateValue(m.userName, 100),
      source: "Sarvam call",
      templateParams: m.params.map((p) => templateValue(p)),
      ...(m.media ? { media: m.media } : {}),
      attributes: {},
    });
    if (r.status === 200 && (r.json?.success === true || r.json?.success === "true")) return { ok: true, messageId: clean(r.json?.submitted_message_id, 80) };
    return { ok: false, status: r.status, error: clean(r.json?.errorMessage || r.json?.message || `HTTP ${r.status}`, 200) };
  }

  /** The campaign's expected body: how many template values and whether it has a media header. */
  async details(campaign: string): Promise<{ ok: true; params: number; media: boolean } | { ok: false; status: number; error: string }> {
    const r = await this.post("/campaign/t1/api/campaign-details", { apiKey: this.apiKey, campaignName: campaign });
    const body = r.json?.requestBody ?? r.json?.data?.requestBody ?? r.json?.campaign?.requestBody;
    if (r.status === 200 && r.json?.success !== false && body) return { ok: true, params: Array.isArray(body.templateParams) ? body.templateParams.length : 0, media: !!body.media };
    return { ok: false, status: r.status, error: clean(r.json?.errorMessage || r.json?.message || `HTTP ${r.status}`, 200) };
  }
}

export interface WhatsAppDeps {
  sellers: SellerRegistry;
  db: ChatDb;
  sarvam: Sarvam;
  aisensy?: AiSensy;
  toolSecret?: string;
  /** For product photos in the PDF (tests pass a fake). */
  fetch?: typeof fetch;
}

export class WhatsApp {
  readonly aisensy: AiSensy;
  private pdfCache = new Map<string, { at: number; pdf: Buffer }>();
  constructor(readonly d: WhatsAppDeps) {
    this.aisensy = d.aisensy ?? new AiSensy();
  }
  get toolSecret() {
    return this.d.toolSecret ?? config.SARVAM_TOOL_SECRET;
  }
  campaignFor(slug: string): string | undefined {
    return this.d.sarvam.configOf(slug)?.waCampaign || config.AISENSY_CAMPAIGN;
  }

  /** Builds a brochure for these products and sends it (or keeps it, in a dry run or a failure). */
  async send(seller: SellerContext, o: { mobile: string; buyerName: string; entries: CatalogueEntry[]; origin: string; interactionId: string; test?: boolean }): Promise<{ status: WaSend["status"]; error: string; token: string }> {
    const slug = seller.config.slug;
    const showRates = this.d.db.getSetting(voicePriceSetting(slug)) !== "off";
    const token = randomBytes(18).toString("base64url");
    const data: WaSend["data"] = { sellerName: seller.config.name, buyerName: o.buyerName, siteUrl: `${o.origin}/s/${slug}/`, showRates, products: brochureProducts(seller, o.entries, o.origin, showRates) };
    const campaign = this.campaignFor(slug);
    const live = !!this.aisensy.apiKey && !!campaign;
    const id = this.d.db.addWaSend({ token, seller: slug, interactionId: o.interactionId, mobile: o.mobile, createdAt: new Date().toISOString(), status: live ? (o.test ? "test" : "sent") : "dry_run", error: "", data });
    if (!live) {
      console.log(`[whatsapp] dry run for ${slug} (no AISENSY_API_KEY or campaign): ${data.products.length} product(s)`);
      return { status: "dry_run", error: "", token };
    }
    const first = data.products[0];
    try {
      const r = await this.aisensy.send({
        campaign: campaign!,
        destination: `+91${o.mobile}`,
        userName: o.buyerName || "Buyer",
        params: [o.buyerName || "ji", seller.config.name, data.products.map((p) => p.title).join(", ").slice(0, 180) || "our products", first?.url ?? data.siteUrl],
        media: { url: `${o.origin}/s/${slug}/brochure/${token}.pdf`, filename: `${seller.config.name.replace(/[^\w .-]+/g, "").slice(0, 60) || "Products"} - products.pdf` },
      });
      if (!r.ok) {
        this.d.db.setWaSendStatus(id, "failed", r.error);
        console.warn(`[whatsapp] send for ${slug} failed: HTTP ${r.status} ${r.error}`);
        return { status: "failed", error: r.error, token };
      }
      console.log(`[whatsapp] sent for ${slug}: ${data.products.length} product(s)`);
      return { status: o.test ? "test" : "sent", error: "", token };
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      this.d.db.setWaSendStatus(id, "failed", error);
      console.warn(`[whatsapp] send for ${slug} failed: ${error.slice(0, 200)}`);
      return { status: "failed", error, token };
    }
  }

  async pdf(send: WaSend): Promise<Buffer> {
    const hit = this.pdfCache.get(send.token);
    if (hit) return hit.pdf;
    const photos = await Promise.all(send.data.products.map((p) => fetchJpeg(p.image, this.d.fetch)));
    const pdf = brochurePdf({ ...send.data, createdAt: send.createdAt }, photos);
    const now = Date.now();
    for (const [k, v] of this.pdfCache) if (now - v.at > 3_600_000 || this.pdfCache.size > 50) this.pdfCache.delete(k);
    this.pdfCache.set(send.token, { at: now, pdf });
    return pdf;
  }
}

const bearerOk = (req: Request, secret: string | undefined): boolean => {
  if (!secret) return false;
  const got = Buffer.from((req.header("authorization") ?? "").replace(/^Bearer\s+/i, "").trim());
  const want = Buffer.from(secret);
  return got.length === want.length && timingSafeEqual(got, want);
};

export function mountWhatsApp(app: Express, wa: WhatsApp) {
  const { db, sellers, sarvam } = wa.d;

  // The Sarvam agent's API tool. Always 200 with { ok, say } so the agent can speak `say`; 401 without the secret.
  app.post("/api/sarvam/tools/whatsapp", express.json({ limit: "512kb", type: ["application/json", "text/plain"] }), async (req, res) => {
    if (!bearerOk(req, wa.toolSecret)) return void res.status(401).json({ ok: false, error: "unauthorized" });
    const b = (typeof req.body === "object" && req.body ? req.body : {}) as Record<string, unknown>;
    const seller = sarvam.sellerForApp(filled(b.app_id, 128)) ?? sellers.get(filled(b.seller, 80));
    if (!seller) return void res.json({ ok: false, say: "Maaf kijiye, abhi WhatsApp par bhej nahi pa raha. Hamari team aapko details bhej degi." });
    const mobile = normalizeMobile(filled(b.buyer_mobile, 20)) ?? normalizeMobile(filled(b.user_identifier, 20)) ?? normalizeMobile(filled(b.mobile, 20));
    if (!mobile) return void res.json({ ok: false, need: "mobile", say: "Aapka WhatsApp number bata dijiye, main usi par bhej deta hoon." });
    const interactionId = filled(b.interaction_id, 160);
    const since = new Date(Date.now() - 86_400_000).toISOString();
    if ((interactionId && db.waSendCount({ interactionId, since }) >= PER_CALL) || db.waSendCount({ mobile, since }) >= PER_MOBILE_DAY)
      return void res.json({ ok: false, say: "Maine pehle hi aapke WhatsApp par details bhej di hain. Kuch aur chahiye to bataiye." });
    const entries = pickProducts(seller, { product: filled(b.product, 200), transcript: b.transcript });
    if (!entries.length) return void res.json({ ok: false, say: "Is product ki details abhi mere paas nahi hain. Hamari team aapko WhatsApp par bhej degi." });
    const r = await wa.send(seller, { mobile, buyerName: filled(b.buyer_name, 60), entries, origin: `${req.protocol}://${req.headers.host}`, interactionId });
    // Spoken: the first two names, each up to its first comma ("Epoxy Flooring, 3 mm" → "Epoxy Flooring").
    const names = entries.slice(0, 2).map((e) => e.title.split(/[,(|]/)[0].trim()).join(" aur ");
    const say =
      r.status === "failed"
        ? "Maaf kijiye, WhatsApp par abhi nahi ja paya. Hamari team aapko details bhej degi."
        : r.status === "dry_run"
          ? "Abhi WhatsApp par bhejna chalu nahi hai. Hamari team aapko details bhej degi."
          : `Maine aapke WhatsApp number, jo ${mobile.slice(-4)} par khatam hota hai, par ${names} ki details aur PDF bhej di hai.`;
    res.json({ ok: r.status === "sent", status: r.status, say, products: entries.map((e) => e.title) });
  });

  // The brochure PDF: only its unguessable link opens it (AiSensy fetches it; the buyer gets it on WhatsApp).
  app.get("/s/:seller/brochure/:file", async (req, res) => {
    const m = String(req.params.file).match(/^([A-Za-z0-9_-]+)\.pdf$/);
    const send = m && TOKEN_RE.test(m[1]) ? db.waSend(String(req.params.seller), m[1]) : null;
    if (!send) return void res.status(404).type("text/plain").send("Not found");
    try {
      const pdf = await wa.pdf(send);
      res.set({ "Cache-Control": "private, max-age=3600", "X-Robots-Tag": "noindex", "Content-Disposition": `inline; filename="${send.data.sellerName.replace(/[^\w .-]+/g, "").slice(0, 60) || "products"} - products.pdf"` });
      res.type("application/pdf").send(pdf);
    } catch (err) {
      console.error(`[whatsapp] brochure PDF failed: ${err instanceof Error ? err.message : String(err)}`);
      res.status(500).type("text/plain").send("Could not make the PDF");
    }
  });
}
