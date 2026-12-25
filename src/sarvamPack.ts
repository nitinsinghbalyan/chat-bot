/**
 * Sarvam KB packs: the zip the seller team sends, one folder per seller (`<Name> (<seller id>)/`)
 * holding company_data.json (the seller export), seller.md (the seller card), prompt.md, the card
 * files and a `<id>_<slug>_kb.zip` with the same files flat. A pack can also be that inner zip on
 * its own, or a flat zip.
 *
 * Only two files are used here: company_data.json (imported like an uploaded KB JSON) and seller.md
 * (the website's "Sells" groups and "Seller's answers"). The card files and prompt.md are for the
 * phone agents; card_manifest.txt is internal. Nothing is written to disk by this module.
 */
import { unzipSync } from "fflate";

/** Largest zip accepted, and the most it may unpack to (company_data.json can be a few MB per seller). */
export const PACK_ZIP_LIMIT = 20 * 1024 * 1024;
export const PACK_UNZIPPED_LIMIT = 80 * 1024 * 1024;

export interface SarvamPack {
  /** The folder (or inner zip) the pack came from, for messages. */
  source: string;
  companyData: unknown;
  sellerMd: string | null;
}

export type PackResult = { ok: true; packs: SarvamPack[]; skipped: string[] } | { ok: false; errors: string[] };

export const isZip = (buf: Buffer) => buf.length > 3 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04;

type Files = Record<string, Uint8Array>;

/** Unzips with a running size check, so a zip bomb stops early. Skips folders and macOS metadata. */
function unzip(buf: Uint8Array, budget: { left: number }): Files {
  let tooBig = false;
  const files = unzipSync(buf, {
    filter: (f) => {
      if (f.name.endsWith("/") || /(^|\/)(__MACOSX|\.DS_Store)/.test(f.name)) return false;
      budget.left -= f.originalSize;
      if (budget.left < 0) tooBig = true;
      return !tooBig;
    },
  });
  if (tooBig) throw new Error(`The zip unpacks to more than ${PACK_UNZIPPED_LIMIT / 1024 / 1024} MB`);
  return files;
}

const dirOf = (name: string) => (name.includes("/") ? name.slice(0, name.lastIndexOf("/")) : "");
const baseOf = (name: string) => name.slice(name.lastIndexOf("/") + 1);
const text = (b: Uint8Array) => new TextDecoder("utf-8").decode(b).replace(/^\uFEFF/, "");

/** The packs in one zip's files: every folder with a company_data.json, then inner *_kb.zip files. */
function packsIn(files: Files, prefix: string, budget: { left: number }, depth: number, out: SarvamPack[], skipped: string[]) {
  const dirs = new Map<string, { data?: Uint8Array; md?: Uint8Array; innerZips: string[] }>();
  for (const [name, bytes] of Object.entries(files)) {
    const d = dirOf(name);
    const entry = dirs.get(d) ?? { innerZips: [] };
    const b = baseOf(name).toLowerCase();
    if (b === "company_data.json") entry.data = bytes;
    else if (b === "seller.md") entry.md = bytes;
    else if (b.endsWith(".zip")) entry.innerZips.push(name);
    dirs.set(d, entry);
  }
  for (const [d, e] of dirs) {
    const where = prefix + (d || "(top folder)");
    if (e.data) {
      let companyData: unknown;
      try {
        companyData = JSON.parse(text(e.data));
      } catch (err) {
        skipped.push(`${where}: company_data.json is not valid JSON (${(err as Error).message})`);
        continue;
      }
      out.push({ source: where, companyData, sellerMd: e.md ? text(e.md) : null });
      continue;
    }
    // No company_data.json beside it: look inside the folder's own zip (the flat pack).
    if (depth > 0) continue;
    for (const z of e.innerZips) {
      try {
        packsIn(unzip(files[z], budget), `${prefix}${z} › `, budget, depth + 1, out, skipped);
      } catch (err) {
        skipped.push(`${prefix}${z}: ${(err as Error).message}`);
      }
    }
  }
}

const sellerIdOf = (data: unknown): string => {
  const id = (data as { seller?: { seller_id?: unknown } } | null)?.seller?.seller_id;
  return id === undefined || id === null ? "" : String(id).trim();
};

/** Reads a Sarvam KB zip: one pack per seller (a seller found twice, in a folder and its inner zip, counts once). */
export function readSarvamPacks(buf: Buffer): PackResult {
  if (!isZip(buf)) return { ok: false, errors: ["This is not a zip file."] };
  if (buf.length > PACK_ZIP_LIMIT) return { ok: false, errors: [`The zip is over ${PACK_ZIP_LIMIT / 1024 / 1024} MB.`] };
  const budget = { left: PACK_UNZIPPED_LIMIT };
  let files: Files;
  try {
    files = unzip(buf, budget);
  } catch (err) {
    return { ok: false, errors: [`Couldn't open the zip: ${(err as Error).message}`] };
  }
  const found: SarvamPack[] = [];
  const skipped: string[] = [];
  packsIn(files, "", budget, 0, found, skipped);
  const seen = new Set<string>();
  const packs = found.filter((p) => {
    const id = sellerIdOf(p.companyData);
    if (!id) return true;
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
  if (!packs.length) return { ok: false, errors: ["No company_data.json found in the zip. Upload the Sarvam KB zip, a seller's folder zipped, or its *_kb.zip.", ...skipped] };
  return { ok: true, packs, skipped };
}

// ---------------------------------------------------------------------------
// seller.md: the seller card (website use only)
// ---------------------------------------------------------------------------

export interface SellerCard {
  /** "Updated: 21 Dec 2026", when present. */
  updated: string | null;
  /** "## Sells": product groups, each with a few product names. */
  sells: Array<{ group: string; items: string[]; more: number }>;
  /** "## Seller's answers": the seller's own Q&A. */
  answers: Array<{ q: string; a: string }>;
}

/** Lines that must never reach the website even if a card carries them (GST, bank, turnover, staff, ratings). */
const PRIVATE_LINE = /\b(gstin?|gst\s*(no|number)|pan\b|bank|ifsc|account\s*(no|number)|turnover|revenue|employees?|staff|ratings?|reviews?|established|member\s+since)\b/i;

/** Parses seller.md into the parts the website shows. Unknown sections are ignored. */
export function parseSellerCard(md: string): SellerCard {
  const card: SellerCard = { updated: null, sells: [], answers: [] };
  let section = "";
  let q: string | null = null;
  for (const raw of md.split(/\r?\n/)) {
    const line = raw.trim();
    const h = line.match(/^##\s+(.+)$/);
    if (h) {
      section = h[1].toLowerCase();
      q = null;
      continue;
    }
    const up = line.match(/^Updated:\s*(.+)$/i);
    if (up && !section) {
      card.updated = up[1].trim();
      continue;
    }
    if (!line || PRIVATE_LINE.test(line)) continue;
    if (section === "sells") {
      const m = line.match(/^[-*]\s*([^:]+):\s*(.+)$/);
      if (!m) continue;
      let rest = m[2].trim();
      let more = 0;
      const mm = rest.match(/\s*\+(\d+)\s+more\s*$/i);
      if (mm) {
        more = Number(mm[1]);
        rest = rest.slice(0, mm.index).trim();
      }
      const items = rest.split(",").map((s) => s.trim()).filter(Boolean);
      card.sells.push({ group: m[1].trim(), items, more });
    } else if (section.startsWith("seller") && section.includes("answer")) {
      const qm = line.match(/^Q:\s*(.+)$/i);
      const am = line.match(/^A:\s*(.+)$/i);
      if (qm) q = qm[1].trim();
      else if (am && q) {
        card.answers.push({ q, a: am[1].trim() });
        q = null;
      }
    }
  }
  return card;
}
