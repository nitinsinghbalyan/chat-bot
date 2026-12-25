/**
 * Phone agents: a seller whose calls are answered by a phone agent (Sarvam) gets a Call button on
 * its website and on /call that dials the agent's number. Those sellers take no in-browser voice
 * calls (the chat's mic is hidden); typed chat stays.
 *
 * The number is the seller page's Phone agent setting (`call_number:<slug>`), else the default for
 * the seller export's seller_id below. The setting "off" means no phone agent.
 */
import type { SellerContext } from "./sellers.js";

/** The agents' numbers by IndiaMART seller id (business lines, shared by the seller team). */
export const CALL_NUMBERS: Readonly<Record<string, string>> = {
  "1121497": "+91 79658 64704", // Maheshwari Caps
  "2680177": "+91 79658 64702", // Tulsi Agro Engi Mech
  "548078": "+91 79658 64701", // Chemi Protect Engineers
  "117140626": "+91 79658 64696", // Mahabir Stores
  "15831964": "+91 79658 64695", // Chamunda Engineering Solutions
  "7394769": "+91 79658 64656", // Imprint Solution
};

export const callNumberSetting = (slug: string) => `call_number:${slug}`;

/** The seller export's seller_id, when the seller has an uploaded KB JSON. */
export function sellerIdOf(seller: SellerContext): string | null {
  const id = seller.uploaded?.view.kb.seller.seller_id;
  return id === undefined || id === null || id === "" ? null : String(id);
}

/** The default number for this seller's id, if it has one. */
export const defaultCallNumber = (seller: SellerContext): string | null => {
  const id = sellerIdOf(seller);
  return id ? (CALL_NUMBERS[id] ?? null) : null;
};

/** The number the Call buttons dial: the saved setting, else the id default; null for none. */
export function callNumberFor(seller: SellerContext, setting: string | undefined | null): string | null {
  if (setting === "off") return null;
  if (setting) return setting;
  return defaultCallNumber(seller);
}

/**
 * A typed number, tidied: digits with an optional leading +, 10 to 15 digits. A bare 10-digit Indian
 * number gets +91. Spaces are kept as typed for display. Null when it isn't a phone number.
 */
export function cleanCallNumber(input: string): string | null {
  const t = input.trim().replace(/\s+/g, " ");
  if (!/^\+?[\d ()-]+$/.test(t)) return null;
  const digits = t.replace(/\D/g, "");
  if (digits.length === 10 && !t.startsWith("+")) return `+91 ${digits.slice(0, 5)} ${digits.slice(5)}`;
  if (digits.length < 10 || digits.length > 15) return null;
  return t.startsWith("+") ? t : `+${t}`;
}

/** The tel: link for a number: digits and a leading + only. */
export const telOf = (n: string) => `tel:${n.startsWith("+") ? "+" : ""}${n.replace(/\D/g, "")}`;
