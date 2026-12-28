/**
 * Voice calls only (Dec 10): the seller's listed products by price (find_products) and a one-page
 * PDF quotation (share_quotation). A quotation holds the product, the buyer's chosen specs, the
 * quantity and the product's listed rate per unit, said as indicative; never a total, discount,
 * GST or freight. Stored in the `quotations` table and served at /s/<slug>/quotation/<token>.pdf.
 */
import type { Catalogue } from "./catalogue.js";
import type { CatalogueEntry } from "./crawler.js";

const MULT: Record<string, number> = { k: 1e3, thousand: 1e3, lakh: 1e5, lakhs: 1e5, lac: 1e5, lacs: 1e5, crore: 1e7, crores: 1e7, cr: 1e7 };

/**
 * The amounts in a listed price, in rupees: "₹ 4,50,000/Piece" → [450000], "Rs 1.2 Lakh / Unit" →
 * [120000], "₹ 5,000 - 6,000/Piece" → [5000, 6000]. The unit after "/" is left out.
 */
export function priceAmounts(priceText: string | null | undefined): number[] {
  if (!priceText) return [];
  const head = priceText.split("/")[0] ?? "";
  const out: number[] = [];
  for (const m of head.matchAll(/(\d[\d,]*(?:\.\d+)?)\s*(k|thousand|lakhs?|lacs?|crores?|cr)?\b/gi)) {
    const v = Number(m[1].replace(/,/g, "")) * (MULT[(m[2] ?? "").toLowerCase()] ?? 1);
    if (Number.isFinite(v) && v > 0) out.push(v);
  }
  return out;
}

export interface PricedProduct {
  entry: CatalogueEntry;
  /** The lowest and highest amount in its listed price. */
  low: number;
  high: number;
}

/**
 * The seller's products with a listed price, cheapest first: those matching `query` (its products, and
 * the products of a matching category), or all of them when it is empty; within [min, max] when given
 * (a listed range counts when it overlaps). At most `limit`.
 */
export function findPricedProducts(catalogue: Catalogue, q: { query: string; min: number; max: number }, limit = 6): PricedProduct[] {
  const pool = new Map<string, CatalogueEntry>();
  if (q.query.trim()) {
    for (const h of catalogue.search(q.query, 30)) {
      if (h.kind === "product") pool.set(h.url, h);
      else for (const p of catalogue.productsIn(h)) if ("kind" in p && p.kind === "product") pool.set(p.url, p);
    }
  } else for (const p of catalogue.list("product")) pool.set(p.url, p);
  const min = q.min > 0 ? q.min : 0;
  const max = q.max > 0 ? q.max : Infinity;
  return [...pool.values()]
    .map((entry) => {
      const a = priceAmounts(entry.price_text);
      return a.length ? { entry, low: Math.min(...a), high: Math.max(...a) } : null;
    })
    .filter((p): p is PricedProduct => !!p && p.low <= max && p.high >= min)
    .sort((a, b) => a.low - b.low)
    .slice(0, limit);
}

export interface Quotation {
  token: string;
  seller: string;
  sellerName: string;
  chatId: string;
  number: string;
  createdAt: string;
  buyerName: string;
  product: string;
  /** "Label: value" lines of the buyer's chosen specs and notes. */
  specs: string[];
  quantity: string;
  /** The listed rate per unit as shown on the listing ("₹ 4,50,000/Piece"), or "" when not shared. */
  rate: string;
  productUrl: string;
}

/** "Q-20261210-3F9A" from the date and the token. */
export const quoteNumber = (at: Date, token: string) => `Q-${at.toISOString().slice(0, 10).replace(/-/g, "")}-${token.slice(0, 4).toUpperCase()}`;

/** Text for the PDF's built-in Helvetica (WinAnsi): ₹ as "Rs.", dashes and quotes plain, anything else outside Latin-1 dropped. */
export function pdfText(s: string): string {
  return s
    .replace(/₹\s*/g, "Rs. ")
    .replace(/[–—]/g, "-")
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/…/g, "...")
    .replace(/[^\x20-\x7e\xa0-\xff]/g, "")
    .replace(/[\\()]/g, (c) => `\\${c}`);
}

/** Splits text into lines of at most `width` characters, at spaces where it can. */
export function wrap(text: string, width: number): string[] {
  const out: string[] = [];
  let line = "";
  for (const word of text.split(/\s+/).filter(Boolean)) {
    for (let w = word; w; ) {
      const piece = w.slice(0, width);
      w = w.slice(width);
      if (line && line.length + 1 + piece.length > width) {
        out.push(line);
        line = piece;
      } else line = line ? `${line} ${piece}` : piece;
    }
  }
  if (line) out.push(line);
  return out.length ? out : [""];
}

const fmtDate = (iso: string) => new Date(iso).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric", timeZone: "Asia/Kolkata" });

/** The quotation as a one-page A4 PDF (built-in fonts, no library). */
export function quotationPdf(q: Quotation): Buffer {
  const ops: string[] = [];
  let y = 790;
  const text = (s: string, opts: { size?: number; bold?: boolean; x?: number; grey?: boolean } = {}) => {
    const size = opts.size ?? 11;
    ops.push(`BT /${opts.bold ? "F2" : "F1"} ${size} Tf ${opts.grey ? "0.4 g" : "0 g"} ${opts.x ?? 56} ${y} Td (${pdfText(s)}) Tj ET`);
  };
  const down = (n: number) => (y -= n);
  const rule = () => {
    ops.push(`0.8 G 0.75 w 56 ${y} m 539 ${y} l S`);
    down(18);
  };
  const row = (label: string, value: string) => {
    const lines = wrap(value, 62);
    text(label, { bold: true });
    lines.forEach((l, i) => {
      if (i) down(15);
      text(l, { x: 210 });
    });
    down(20);
  };

  text(q.sellerName, { size: 18, bold: true });
  down(24);
  text("Quotation", { size: 13, bold: true, grey: true });
  down(22);
  text(`Quote no: ${q.number}`, { size: 10, grey: true });
  text(`Date: ${fmtDate(q.createdAt)}`, { size: 10, grey: true, x: 380 });
  down(16);
  if (q.buyerName) {
    text(`For: ${q.buyerName}`, { size: 10, grey: true });
    down(16);
  }
  down(4);
  rule();
  row("Product", q.product);
  if (q.specs.length) {
    text("Specifications", { bold: true });
    for (const s of q.specs.slice(0, 14)) {
      for (const l of wrap(s, 62)) {
        text(l, { x: 210 });
        down(15);
      }
    }
    down(5);
  }
  row("Quantity", q.quantity || "To be confirmed");
  row("Listed rate per unit", q.rate ? `${q.rate} (indicative)` : "Shared by our team");
  rule();
  text("Notes", { bold: true });
  down(16);
  for (const n of [
    "This is the seller's listed rate per unit, shared as indicative.",
    "Final price, GST and freight confirmed by our team.",
    "No total or discount is quoted here; our team sends the final quotation.",
  ]) {
    text(`- ${n}`, { size: 10 });
    down(14);
  }
  if (q.productUrl) {
    down(6);
    for (const l of wrap(`Product page: ${q.productUrl}`, 90)) {
      text(l, { size: 9, grey: true });
      down(12);
    }
  }
  y = 56;
  text(`Shared by ${q.sellerName}'s AI assistant on a call.`, { size: 8, grey: true });

  const stream = ops.join("\n");
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 4 0 R /F2 5 0 R >> >> /Contents 6 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>",
    `<< /Length ${Buffer.byteLength(stream, "latin1")} >>\nstream\n${stream}\nendstream`,
    `<< /Title (${pdfText(`Quotation ${q.number}`)}) /Producer (Seller assistants) >>`,
  ];
  let pdf = "%PDF-1.4\n%\xe2\xe3\xcf\xd3\n";
  const offsets: number[] = [];
  objects.forEach((o, i) => {
    offsets.push(Buffer.byteLength(pdf, "latin1"));
    pdf += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = Buffer.byteLength(pdf, "latin1");
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R /Info ${objects.length} 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf, "latin1");
}
