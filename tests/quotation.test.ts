import { describe, expect, it } from "vitest";
import { Catalogue } from "../src/catalogue.js";
import type { CatalogueEntry } from "../src/crawler.js";
import { findPricedProducts, priceAmounts, quotationPdf, quoteNumber, type Quotation } from "../src/quotation.js";
import { SessionStore } from "../src/session.js";
import { executeTool, voiceToolDefinitions, toolDefinitions, type Lead, type QuoteDraft } from "../src/tools.js";
import { OutputFilter } from "../src/guardrails.js";

const entry = (slug: string, title: string, price: string | null, category = "Tiles"): CatalogueEntry =>
  ({ url: `https://seller.example/product/${slug}.html`, kind: "product", slug, title, category, price_text: price, specs: {}, description: `${title} for floors` }) as CatalogueEntry;

const catalogue = new Catalogue([
  entry("acid-tile-a", "Acid Resistant Tile 300 mm", "₹ 5,500/Box"),
  entry("acid-tile-b", "Acid Resistant Tile 600 mm", "₹ 6,200/Box"),
  entry("acid-brick", "Acid Proof Brick", "₹ 45/Piece", "Bricks"),
  entry("mortar", "Acid Proof Mortar", "Rs 1.2 Lakh / Tonne", "Mortar"),
  entry("ranged", "Industrial Floor Tile", "₹ 4,800 - 5,200/Box"),
  entry("no-price", "Custom Tile", null),
]);

describe("listed prices", () => {
  it("reads the amounts in a listed price, leaving out the unit", () => {
    expect(priceAmounts("₹ 4,50,000/Piece")).toEqual([450000]);
    expect(priceAmounts("Rs 1.2 Lakh / Tonne")).toEqual([120000]);
    expect(priceAmounts("₹ 5,000 - 6,000/Piece")).toEqual([5000, 6000]);
    expect(priceAmounts("Get Latest Price")).toEqual([]);
    expect(priceAmounts(null)).toEqual([]);
  });

  it("finds products by name and price range, cheapest first", () => {
    expect(findPricedProducts(catalogue, { query: "", min: 0, max: 0 }).map((p) => p.entry.slug)).toEqual(["acid-brick", "ranged", "acid-tile-a", "acid-tile-b", "mortar"]);
    // 5,000–6,000: a listed range that overlaps counts.
    expect(findPricedProducts(catalogue, { query: "", min: 5000, max: 6000 }).map((p) => p.entry.slug)).toEqual(["ranged", "acid-tile-a"]);
    // Starting price for a product: the lowest of its matching listings.
    const tiles = findPricedProducts(catalogue, { query: "acid resistant tile", min: 0, max: 0 });
    expect(tiles[0]).toMatchObject({ low: 5500, entry: { slug: "acid-tile-a" } });
    expect(tiles.some((p) => p.entry.slug === "no-price")).toBe(false);
  });
});

describe("the quotation PDF", () => {
  const q: Quotation = {
    token: "a1b2c3d4e5f6a1b2c3d4e5f6",
    seller: "alpha",
    sellerName: "Alpha (Presses) Pvt Ltd",
    chatId: "chat-1",
    number: quoteNumber(new Date("2026-12-10T06:00:00Z"), "a1b2c3d4e5f6"),
    createdAt: "2026-12-10T06:00:00Z",
    buyerName: "Ramesh",
    product: "CNC Press Brake",
    specs: ["Bending Length: 3 m", "Capacity: 100 ton"],
    quantity: "2 pieces",
    rate: "₹ 4,50,000/Piece",
    productUrl: "https://alpha.example/p/cnc",
  };

  it("is a valid one-page PDF with the listed rate per unit and no total", () => {
    expect(q.number).toBe("Q-20261210-A1B2");
    const pdf = quotationPdf(q);
    const s = pdf.toString("latin1");
    expect(s.startsWith("%PDF-1.4")).toBe(true);
    expect(s.trimEnd().endsWith("%%EOF")).toBe(true);
    // Every xref offset points at its object.
    const xrefAt = Number(/startxref\n(\d+)/.exec(s)![1]);
    const offsets = s.slice(xrefAt).split("\n").slice(3, 10).map((l) => Number(l.slice(0, 10)));
    offsets.forEach((o, i) => expect(s.slice(o, o + 7)).toBe(`${i + 1} 0 obj`));
    expect(s).toContain("(Rs. 4,50,000/Piece \\(indicative\\)) Tj");
    expect(s).toContain("Alpha \\(Presses\\) Pvt Ltd");
    expect(s).toContain("Final price, GST and freight confirmed by our team.");
    expect(s).toContain("Bending Length: 3 m");
    expect(s).toContain("For: Ramesh");
    expect(s).not.toMatch(/\bTotal\b/);
    expect(s).not.toContain("₹");
  });
});

describe("the call's price tools", () => {
  function call(sayPrices = true) {
    const session = new SessionStore().get("alpha", "price-tools");
    session.lead.channel = "voice";
    const leads: Lead[] = [];
    const quotes: QuoteDraft[] = [];
    const run = (name: string, input: unknown) =>
      executeTool(session, name, input, {
        saveLead: (l) => leads.push(l),
        catalogue,
        sayPrices,
        shareMedia: (ids) => ({ cards: ids.map((id) => ({ type: "product" as const, title: id, url: `https://x/p/${id}` })), content: "shared", isError: false }),
        makeQuote: (d) => {
          quotes.push(d);
          return { number: "Q-1", card: { type: "document", title: "Quotation Q-1 (PDF)", url: "https://x/s/alpha/quotation/t.pdf" } };
        },
      });
    return { session, leads, quotes, run };
  }

  it("are offered on calls only", () => {
    const names = (t: typeof toolDefinitions) => t.map((x) => x.name);
    expect(names(voiceToolDefinitions)).toEqual(expect.arrayContaining(["find_products", "share_quotation", "save_mobile"]));
    expect(names(toolDefinitions)).not.toContain("find_products");
    expect(names(toolDefinitions)).not.toContain("share_quotation");
    const chat = new SessionStore().get("alpha", "typed");
    expect(executeTool(chat, "find_products", { query: "", min_price: 0, max_price: 0 }, { saveLead: () => {}, catalogue, sayPrices: true }).isError).toBe(true);
    expect(executeTool(chat, "share_quotation", { product_id: "" }, { saveLead: () => {}, catalogue, sayPrices: true }).isError).toBe(true);
  });

  it("shows products in a price range as cards and lets the reply say their listed prices", () => {
    const { session, run } = call();
    const r = run("find_products", { query: "", min_price: 5000, max_price: 6000 });
    expect(r.isError).toBe(false);
    expect(r.ui?.cards?.map((c) => c.title)).toEqual(["ranged", "acid-tile-a"]);
    expect(r.content).toContain("The lowest listed price is ₹ 4,800 - 5,200/Box");
    expect(r.allowPrices).toEqual(expect.arrayContaining(["₹ 5,500/Box", "₹5000", "₹6000"]));
    expect(session.seenCatalogue.size).toBe(2);
    // The output guardrail then lets these amounts through, and still stops any other.
    const filter = new OutputFilter({ allowedPrices: [], allowedPhones: [], allowedDomains: [] });
    filter.allowPrices(r.allowPrices!);
    expect(filter.push("Yeh ₹5,500 per box se milta hai. ") + filter.flush()).toContain("₹5,500");
    expect(filter.interventions).toHaveLength(0);
    filter.push("Aapke liye yeh ₹7,000 mein milega. ");
    filter.flush();
    expect(filter.interventions.map((i) => i.rule)).toEqual(["G1_price"]);
    // An allowed amount said as a discount is still stopped.
    filter.push("Aapko ₹5,000 ka discount milega. Discount of ₹500 bhi. ");
    filter.flush();
    expect(filter.interventions.map((i) => i.rule)).toEqual(["G1_price", "G1_price", "G1_price"]);
  });

  it("says nothing about prices when the seller turned listed prices off", () => {
    const { run } = call(false);
    const r = run("find_products", { query: "tile", min_price: 0, max_price: 0 });
    expect(r.isError).toBe(true);
    expect(r.content).toContain("don't say or compare any price");
  });

  it("makes a quotation for the chat's product with its listed rate per unit", () => {
    const { session, quotes, run } = call();
    expect(run("share_quotation", { product_id: "" }).content).toContain("ask which product");
    session.lead.name = "Ramesh";
    session.lead.details = { product: "Acid Resistant Tile 600 mm", quantity: "40 boxes", requirements: "Size: 600 x 600 mm; Finish: Matt" };
    const r = run("share_quotation", { product_id: "" });
    expect(r.isError).toBe(false);
    expect(r.ui?.cards?.[0]).toMatchObject({ type: "document" });
    expect(quotes[0]).toEqual({ buyerName: "Ramesh", product: "Acid Resistant Tile 600 mm", specs: ["Size: 600 x 600 mm", "Finish: Matt"], quantity: "40 boxes", rate: "₹ 6,200/Box", productUrl: "https://seller.example/product/acid-tile-b.html" });
    expect(r.content).toContain("never a total or a discount");
    // Without listed prices on calls, the quotation has no rate.
    const off = call(false);
    off.session.lead.details = { product: "Acid Proof Brick" };
    off.run("share_quotation", { product_id: "acid-brick" });
    expect(off.quotes[0]).toMatchObject({ product: "Acid Proof Brick", rate: "" });
  });
});
