import type Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import { config } from "./config.js";
import type { MediaCard, MediaKind } from "./media.js";
import type { EnquiryDetails, LeadState, Session } from "./session.js";
import { currentPlan, markAnswered, pendingQuestions, setPlace, type IsqSource } from "./isqTracker.js";

const MAX_OTP_ATTEMPTS = 3;
const MAX_OTP_SENDS = 3;

export const toolDefinitions: Anthropic.Beta.BetaTool[] = [
  {
    name: "send_otp",
    description:
      "Send a one-time password to the buyer's mobile number so they can verify it before we pass their enquiry to our team. Call this only after the buyer has typed their mobile number in this conversation.",
    strict: true,
    eager_input_streaming: true,
    input_schema: {
      type: "object",
      properties: {
        mobile: { type: "string", description: "The mobile number exactly as the buyer typed it." },
      },
      required: ["mobile"],
      additionalProperties: false,
    },
  },
  {
    name: "verify_otp",
    description:
      "Check the OTP the buyer typed. Call this only after send_otp succeeded and the buyer has typed the code. Returns whether it matched and how many attempts are left.",
    strict: true,
    eager_input_streaming: true,
    input_schema: {
      type: "object",
      properties: {
        otp: { type: "string", description: "The code exactly as the buyer typed it." },
      },
      required: ["otp"],
      additionalProperties: false,
    },
  },
  {
    name: "save_lead",
    description:
      "Pass the buyer's enquiry to our sales team. Call it as soon as the mobile number is verified and the buyer has told you their name, again as details arrive, and finally with every detail and complete set to true once the delivery city is known (later calls update the same enquiry). When complete is true the buyer sees a summary card of the enquiry. Use an empty string or empty list for anything the buyer has not told you.",
    strict: true,
    eager_input_streaming: true,
    input_schema: {
      type: "object",
      properties: {
        name: { type: "string", description: "The buyer's name as they typed it." },
        product: { type: "string", description: "The product the buyer is enquiring about." },
        specs: {
          type: "array",
          description: "The buyer's answers to the qualification questions, one item per question, in the order asked, e.g. {label: \"Material\", value: \"Mild steel\"}. Empty list if none yet.",
          items: {
            type: "object",
            properties: {
              label: { type: "string", description: "Short name of the specification, e.g. Material, Sheet thickness, Bed length." },
              value: { type: "string", description: "The buyer's answer, with unit." },
            },
            required: ["label", "value"],
            additionalProperties: false,
          },
        },
        requirements: {
          type: "string",
          description: "Any other requirement details the buyer shared that are not in specs. Empty string if none.",
        },
        quantity: { type: "string", description: "Quantity the buyer needs, with unit (e.g. 50 sets, 2 pieces). Empty string if not given yet." },
        buyer_type: { type: "string", description: "\"individual\" or \"business\" as the buyer said (or their own words if they declined). Empty string if not asked yet." },
        firm: { type: "string", description: "The buyer's firm or company name, when they buy for a business. Empty string otherwise." },
        timeframe: { type: "string", description: "When the buyer plans to buy, e.g. \"Within a month\". Empty string if not asked yet." },
        city: { type: "string", description: "The delivery city. Empty string if not given yet." },
        application: { type: "string", description: "What the buyer will use it for (application, industry or site), in their words. Empty string if not asked yet." },
        related_product: { type: "string", description: "A related product from our sources the buyer also wants a quote for, after you suggested it. Empty string if none." },
        callback: { type: "string", description: "When the buyer wants our team to call, as they chose it (e.g. \"Tomorrow 11 AM\"). Empty string if not asked yet." },
        language: { type: "string", enum: ["", "english", "hindi", "hinglish", "gujarati"], description: "The language the buyer speaks." },
        buyer_asked: {
          type: "array",
          items: { type: "string", enum: ["discount", "freight", "delivery_date", "samples", "site_visit", "payment_terms", "other"] },
          description: "Things the buyer asked for that only our team can answer (a discount, freight, a delivery date, samples, a site visit, payment terms). Empty list if none.",
        },
        flag: { type: "string", enum: ["", "job_seeker", "spam", "cannot_supply"], description: "Set only when the chat is not a real enquiry: a job seeker, spam or a sales pitch, or a product we don't list. Empty string otherwise." },
        notes: { type: "array", items: { type: "string" }, description: "The buyer's questions you could not answer from the sources, each in a few words, for our team. Empty list if none." },
        call_summary: { type: "string", description: "With complete set to true: one or two sentences for our team on the buyer and what they need. Empty string otherwise." },
        complete: {
          type: "boolean",
          description: "True once every qualification question is answered (or none apply), and when saving a correction the buyer made afterwards. False on the first save before the qualification questions.",
        },
      },
      required: ["name", "product", "specs", "requirements", "quantity", "buyer_type", "firm", "timeframe", "city", "application", "related_product", "callback", "language", "buyer_asked", "flag", "notes", "call_summary", "complete"],
      additionalProperties: false,
    },
  },
  {
    name: "show_options",
    description:
      "Show tap-to-reply buttons under your message. Use it whenever you ask the buyer a qualification question (ISQ) that has listed options, or any question with a few clear choices. Write the question in your reply text first, then call this with 2 to 8 short options (each under 60 characters), usually the options listed for that ISQ. Do not use it while collecting the mobile number, OTP or name. After it returns, end your turn and wait for the buyer.",
    strict: true,
    eager_input_streaming: true,
    input_schema: {
      type: "object",
      properties: {
        options: { type: "array", items: { type: "string" }, description: "2 to 8 short answer options, in the order to show them." },
      },
      required: ["options"],
      additionalProperties: false,
    },
  },
  {
    name: "estimate_quantity",
    description:
      "Work out roughly how many pieces cover an area (tiles, bricks, sheets, panels), when the buyer gives an area instead of a count. Use only a piece size from the PRODUCT CARDS, the SELLER CATALOGUE or the buyer. Say the result as approximate (\"about N pieces; our team will confirm\"), then ask the buyer to confirm the quantity.",
    strict: true,
    eager_input_streaming: true,
    input_schema: {
      type: "object",
      properties: {
        area: { type: "number", description: "The area to cover." },
        unit: { type: "string", enum: ["sqft", "sqm"], description: "The area's unit: square feet or square metres." },
        piece_length_mm: { type: "number", description: "Length of one piece in mm." },
        piece_width_mm: { type: "number", description: "Width of one piece in mm." },
        wastage_percent: { type: "number", description: "Extra for cutting and breakage, usually 5." },
      },
      required: ["area", "unit", "piece_length_mm", "piece_width_mm", "wastage_percent"],
      additionalProperties: false,
    },
  },
  {
    name: "share_media",
    description:
      "Show the buyer product cards, photos, videos or PDF brochures as a carousel in the chat. Use it when the buyer asks to see photos, images, a video, a brochure or catalogue, or asks for related or similar products. Pass product ids from the PRODUCT CARDS (\"Product id\") or the SELLER CATALOGUE (\"ID\"), or \"company\" for company-wide media. The result says what was shared and what is not available; describe only that, in one short sentence, and never paste the links.",
    strict: true,
    eager_input_streaming: true,
    input_schema: {
      type: "object",
      properties: {
        product_ids: { type: "array", items: { type: "string" }, description: "1 to 6 product ids, a category id, or \"company\"." },
        kinds: {
          type: "array",
          items: { type: "string", enum: ["product", "image", "video", "document"] },
          description: "What to show: product cards, photos, videos and/or PDF documents.",
        },
        include_related: { type: "boolean", description: "Also show related products from the same category." },
      },
      required: ["product_ids", "kinds", "include_related"],
      additionalProperties: false,
    },
  },
];

/** Voice calls only: the mobile number, taken without an OTP near the end of the call. */
const saveMobileTool: Anthropic.Beta.BetaTool = {
  name: "save_mobile",
  description:
    "Voice calls only. Save the buyer's 10-digit mobile number so our team can call them back; there is no OTP on a call. Call it after the buyer says their number (digits may arrive as words), and again if they correct it. Then read the number back to confirm it.",
  strict: true,
  eager_input_streaming: true,
  input_schema: {
    type: "object",
    properties: {
      mobile: { type: "string", description: "The mobile number as the buyer said it, in digits." },
    },
    required: ["mobile"],
    additionalProperties: false,
  },
};

/** The tools on a voice call: save_mobile instead of the OTP login. */
export const voiceToolDefinitions: Anthropic.Beta.BetaTool[] = [saveMobileTool, ...toolDefinitions.filter((t) => t.name !== "send_otp" && t.name !== "verify_otp")];

const inputSchemas = {
  save_mobile: z.object({ mobile: z.string().max(40) }).strict(),
  send_otp: z.object({ mobile: z.string().max(40) }).strict(),
  verify_otp: z.object({ otp: z.string().max(20) }).strict(),
  save_lead: z
    .object({
      name: z.string().max(100),
      product: z.string().max(200),
      specs: z
        .array(z.object({ label: z.string().trim().max(60), value: z.string().trim().max(200) }).strict())
        .max(20, "give at most 20 specs")
        .default([]),
      requirements: z.string().max(1500),
      quantity: z.string().max(100),
      buyer_type: z.string().max(60).default(""),
      firm: z.string().max(120).default(""),
      timeframe: z.string().max(60).default(""),
      city: z.string().max(100),
      application: z.string().max(200).default(""),
      related_product: z.string().max(200).default(""),
      callback: z.string().max(80).default(""),
      language: z.enum(["", "english", "hindi", "hinglish", "gujarati"]).default(""),
      buyer_asked: z.array(z.enum(["discount", "freight", "delivery_date", "samples", "site_visit", "payment_terms", "other"])).max(7).default([]),
      flag: z.enum(["", "job_seeker", "spam", "cannot_supply"]).default(""),
      notes: z.array(z.string().trim().max(200)).max(10).default([]),
      call_summary: z.string().max(600).default(""),
      complete: z.boolean().default(false),
    })
    .strict(),
  estimate_quantity: z
    .object({
      area: z.number().positive("the area must be more than 0").max(10_000_000),
      unit: z.enum(["sqft", "sqm"]),
      piece_length_mm: z.number().positive("give the piece length in mm").max(100_000),
      piece_width_mm: z.number().positive("give the piece width in mm").max(100_000),
      wastage_percent: z.number().min(0).max(50).default(5),
    })
    .strict(),
  show_options: z
    .object({ options: z.array(z.string().trim().min(1).max(60, "keep each option under 60 characters")).min(2, "give at least 2 options").max(8, "give at most 8 options") })
    .strict(),
  share_media: z
    .object({
      product_ids: z.array(z.string().trim().min(1).max(100)).min(1, "give at least one product id").max(6, "give at most 6 product ids"),
      kinds: z.array(z.enum(["product", "image", "video", "document"])).min(1).max(4),
      include_related: z.boolean(),
    })
    .strict(),
};

export type ToolName = keyof typeof inputSchemas;

/** The enquiry summary card shown to the buyer once requirement gathering is complete. */
export interface EnquirySummary {
  rows: Array<{ label: string; value: string }>;
  note: string;
}

export interface ToolResult {
  content: string;
  isError: boolean;
  /** What the chat window should show: reply buttons, media cards or the enquiry summary. */
  ui?: { chips?: string[]; cards?: MediaCard[]; summary?: EnquirySummary };
}

/** Resolves share_media requests against the seller's KB and catalogue (see shareMedia.ts). */
export type MediaSharer = (ids: string[], kinds: MediaKind[], includeRelated: boolean) => { cards: MediaCard[]; content: string; isError: boolean };

export interface Lead {
  createdAt: string;
  seller: string;
  sessionId: string;
  mobile: string;
  name: string;
  product: string;
  requirements: string;
  quantity: string;
  city: string;
  pageUrl?: string;
  /** The conversation the lead came from; the chat's Langfuse session is "<seller>:<chatId>". */
  chatId?: string;
  /** True when save_lead runs again after the ISQs: update this session's lead instead of adding one. */
  update?: boolean;
  /** From a simulated chat (a test key of the bot API), not a real buyer. */
  test?: boolean;
  /** The buyer's id on the platform that started the chat (bot API, POST .../conversations). */
  buyerId?: string;
  /** "individual", "business" or the buyer's own words. */
  buyerType?: string;
  firm?: string;
  timeframe?: string;
  /** False when the mobile was taken on a voice call without an OTP. */
  mobileVerified?: boolean;
  application?: string;
  relatedProduct?: string;
  callback?: string;
  language?: string;
  /** What the buyer asked for that only the team can answer: discount, freight, delivery_date, … */
  buyerAsked?: string[];
  /** "job_seeker", "spam" or "cannot_supply" when it isn't a real enquiry. */
  flag?: string;
  /** Questions the bot couldn't answer. */
  notes?: string[];
  callSummary?: string;
  /** "voice" for a call; otherwise a chat. */
  channel?: string;
}

export type LeadSink = (lead: Lead) => void;

/** Indian mobile: optional +91 / 91 / 0 prefix, then 10 digits starting 6-9. */
export function normalizeMobile(raw: string): string | null {
  const compact = raw.replace(/[\s\-().]/g, "");
  const m = compact.match(/^(?:\+?91|0)?([6-9]\d{9})$/);
  return m ? m[1] : null;
}

const maskMobile = (m: string) => `${"x".repeat(6)}${m.slice(-4)}`;

type SaveLeadInput = z.infer<typeof inputSchemas.save_lead>;

/** The specs that have an answer, with tidy labels. */
const answeredSpecs = (input: SaveLeadInput) => input.specs.filter((s) => s.label && s.value);

/** What goes in the lead's requirements column: "Material: Mild steel; Thickness: 6 mm; <other notes>". */
export function requirementsText(input: SaveLeadInput): string {
  return [...answeredSpecs(input).map((s) => `${s.label}: ${s.value}`), input.requirements.trim()].filter(Boolean).join("; ");
}

/** The time-frame buttons, the same for every seller. */
export const TIMEFRAME_OPTIONS = ["Immediately", "Within 15 days", "Within a month", "1–3 months", "Just exploring"];
export const BUYER_TYPE_OPTIONS = ["Individual", "Business"];

/** "Business", "for my shop", "company" → business; "myself", "personal", "Individual" → individual; else "". */
export function buyerKind(v: string | undefined): "individual" | "business" | "" {
  const t = (v ?? "").toLowerCase();
  if (/business|firm|company|shop|store|factory|office|trader|dealer|pvt|ltd|wholesale|resell/.test(t)) return "business";
  if (/individual|personal|myself|self|home|ghar|own use|apne liye/.test(t)) return "individual";
  return "";
}

/** The enquiry details that hold text (the rest are lists). */
type TextDetail = { [K in keyof EnquiryDetails]-?: NonNullable<EnquiryDetails[K]> extends string ? K : never }[keyof EnquiryDetails];

/** The lead columns beyond the first save's: the closing details and what the bot noted for the team. */
function detailColumns(lead: LeadState): Partial<Lead> {
  const d = lead.details ?? {};
  return {
    buyerType: d.buyerType ?? "",
    firm: buyerKind(d.buyerType) === "individual" ? "" : (d.firm ?? ""),
    timeframe: d.timeframe ?? "",
    application: d.application ?? "",
    relatedProduct: d.relatedProduct ?? "",
    callback: d.callback ?? "",
    language: d.language ?? "",
    buyerAsked: d.buyerAsked ?? [],
    flag: d.flag ?? "",
    notes: d.notes ?? [],
    callSummary: d.callSummary ?? "",
    channel: lead.channel ?? (lead.called ? "voice" : ""),
  };
}

/** The details saved so far with this call's non-empty fields on top. */
export function mergeDetails(prev: EnquiryDetails | undefined, input: SaveLeadInput): EnquiryDetails {
  const next: EnquiryDetails = { ...(prev ?? {}) };
  const take = (k: TextDetail, v: string) => {
    if (v.trim()) next[k] = v.trim();
  };
  take("product", input.product);
  take("quantity", input.quantity);
  take("buyerType", input.buyer_type);
  take("firm", input.firm);
  take("timeframe", input.timeframe);
  take("city", input.city);
  take("requirements", requirementsText(input));
  take("application", input.application);
  take("relatedProduct", input.related_product);
  take("callback", input.callback);
  take("language", input.language);
  take("flag", input.flag);
  take("callSummary", input.call_summary);
  // Lists add up across calls, so a later call that leaves them out never drops what was noted.
  const union = (a: string[] | undefined, b: string[]) => [...new Set([...(a ?? []), ...b.map((x) => x.trim()).filter(Boolean)])];
  if (input.buyer_asked.length) next.buyerAsked = union(next.buyerAsked, input.buyer_asked);
  if (input.notes.length) next.notes = union(next.notes, input.notes).slice(-20);
  const kind = buyerKind(next.buyerType);
  if (kind) next.buyerType = kind;
  return next;
}

/**
 * The next closing step still missing after the spec questions, as an instruction for the model, or
 * null when all are known: quantity (in the card's selling unit), individual or business, the firm
 * name for a business, the time frame, the delivery city. Any answer counts ("not sure" included).
 */
export function closingStep(d: EnquiryDetails, unit?: string, opts: { askUse?: boolean } = {}): string | null {
  // On a call the use (application or industry) is asked before the quantity, as the concept note's journey does.
  if (opts.askUse && !d.application) return "what they will use it for (the application or industry): ask it in words without buttons, and save it as application";
  if (!d.quantity) return `the quantity: ask how many they need${unit ? ` (in ${unit}s)` : ""}, in words without buttons`;
  if (!d.buyerType) return `whether they are buying as an individual or for a business: ask it with show_options ${BUYER_TYPE_OPTIONS.map((o) => `"${o}"`).join(" and ")}`;
  if (buyerKind(d.buyerType) === "business" && !d.firm) return "their firm or company name: ask it in words without buttons";
  if (!d.timeframe) return `when they plan to buy: ask it with show_options ${TIMEFRAME_OPTIONS.map((o) => `"${o}"`).join(", ")}`;
  if (!d.city) return "the delivery city: ask it in words without buttons";
  return null;
}

/**
 * On a voice call the name and mobile come last (no OTP): the next of them still missing, as an
 * instruction for the model, or null when both are known.
 */
export function contactStep(lead: LeadState): string | null {
  if (lead.channel !== "voice") return null;
  if (!lead.name) return "their name: ask it in words";
  if (!lead.mobile) return "their 10-digit mobile number so our team can call them back: ask it in words (no OTP on a call); when they say it, call save_mobile with it, then read it back to confirm";
  return null;
}

/** The summary card: the product, each spec, quantity, buyer type, firm, time frame, delivery city, name and the masked mobile; empty rows left out. */
export function enquirySummary(input: SaveLeadInput, name: string, mobile: string, d: EnquiryDetails = mergeDetails(undefined, input)): EnquirySummary {
  const kind = buyerKind(d.buyerType);
  const rows = [
    { label: "Product", value: d.product ?? input.product.trim() },
    ...answeredSpecs(input),
    { label: "Other details", value: input.requirements.trim() },
    { label: "Use", value: d.application ?? "" },
    { label: "Quantity", value: d.quantity ?? "" },
    { label: "Also interested in", value: d.relatedProduct ?? "" },
    { label: "Buying as", value: kind === "business" ? "Business" : kind === "individual" ? "Individual" : (d.buyerType ?? "") },
    { label: "Firm", value: kind === "individual" ? "" : (d.firm ?? "") },
    { label: "Time frame", value: d.timeframe ?? "" },
    { label: "Delivery city", value: d.city ?? "" },
    { label: "Call back", value: d.callback ?? "" },
    { label: "Name", value: name },
    { label: "Mobile", value: maskMobile(mobile) },
  ].filter((r) => r.value);
  return { rows, note: `Our team will contact you on ${maskMobile(mobile)}.` };
}

/**
 * Why an enquiry can't be marked complete yet, as an instruction for the model, or null when it can:
 * the product must be known, and every spec question of its plan asked (buttons shown) or answered.
 */
function notComplete(lead: LeadState, src: IsqSource | null, product: string): string | null {
  if (!product) return `the product is not known. Ask what they are looking for, then its specification questions, and call save_lead with complete set to true only after ${lead.channel === "voice" ? "the mobile number is saved" : "the delivery city"}.`;
  const plan = src ? currentPlan(lead, src) : null;
  const pending = pendingQuestions(lead, plan);
  if (pending.length) {
    const [next, ...rest] = pending;
    const how = next.options.length ? `options: ${next.options.join(" / ")}; ask it with show_options` : "no buttons: ask it in words";
    return `still to ask: ${next.question} (${how})${rest.length ? ` and then ${rest.map((q) => q.question).join(", ")}` : ""}, then the quantity, individual or business, the time frame and the delivery city. Ask one question per message and call save_lead with complete set to true only after the delivery city.`;
  }
  const step = closingStep(lead.details ?? {}, plan?.unit, { askUse: lead.channel === "voice" }) ?? contactStep(lead);
  const last = lead.channel === "voice" ? "the mobile number is saved" : "the delivery city";
  return step ? `still to ask: ${step}. Ask one question per message and call save_lead with complete set to true only after ${last}.` : null;
}

/** What to ask next in a saved enquiry, for the lead-status text (null when everything is known). */
function nextAsk(lead: LeadState, src: IsqSource | null | undefined): string | null {
  const d = lead.details ?? {};
  if (!d.product && !lead.category && !lead.cardId) return "ask what they are looking for (the product), in words";
  const plan = src ? currentPlan(lead, src) : null;
  if (pendingQuestions(lead, plan).length) return "the next specification question in <spec_questions>";
  return closingStep(d, plan?.unit, { askUse: lead.channel === "voice" }) ?? contactStep(lead);
}

/**
 * Callback slots for the buyer to pick after the summary, in IST: the next two of 11 AM and 4 PM at
 * least an hour away (no Sundays), plus "Other time". The team calls then; nothing is booked.
 */
export function callbackSlots(now = new Date()): string[] {
  const IST = 5.5 * 3600_000;
  const local = new Date(now.getTime() + IST);
  const days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const out: string[] = [];
  for (let day = 0; day < 4 && out.length < 2; day++) {
    const d = new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() + day));
    if (d.getUTCDay() === 0) continue;
    for (const hour of [11, 16]) {
      if (out.length >= 2) break;
      const at = d.getTime() + hour * 3600_000;
      if (at - local.getTime() < 3600_000) continue;
      const name = day === 0 ? "Today" : day === 1 ? "Tomorrow" : days[d.getUTCDay()];
      out.push(`${name} ${hour > 12 ? hour - 12 : hour} ${hour >= 12 ? "PM" : "AM"}`);
    }
  }
  return [...out, "Other time"];
}

/** After the summary: ask when the team should call (once), or close when that is known. */
function afterSummary(lead: LeadState): string {
  const cb = lead.details?.callback;
  if (cb) return `The buyer wants our team to call: ${cb}. Thank them in a few words; don't promise anything beyond that.`;
  return `When the buyer says it's all correct, ask when our team should call them, with show_options ${callbackSlots().map((o) => `"${o}"`).join(", ")}; for "Other time", ask the day and time in words. Then call save_lead with all the details, callback set to their answer, and complete set to false.`;
}

/** "Returning buyer: …" for a mobile that enquired with this seller before. */
function returningLine(lead: LeadState): string {
  const r = lead.returning;
  if (!r) return "";
  return ` Returning buyer: their last enquiry (${r.date}${r.name ? `, as ${r.name}` : ""}) was for ${r.product || "a product"}${r.quantity ? `, ${r.quantity}` : ""}. Welcome them back in a few words and ask if they need the same again or something new.`;
}

const SUMMARY_SHOWN =
  "The buyer now sees a summary card with all these details. In one short sentence, say our team will contact them and ask if anything needs changing, then call show_options with \"All correct\" and \"Change a detail\". Do not repeat the details or promise a time.";
/** On a call the summary is also heard: read back in one sentence. */
const SUMMARY_SPOKEN =
  "The summary card is shown in the chat window, but the caller listens: in one sentence, read back the product, its key specification, the quantity and the delivery city (e.g. \"So that's two automatic CNC press brakes, 3 metre, for Pune.\"), then ask if it's all correct, and call show_options with \"All correct\" and \"Change a detail\". Don't read the mobile number or promise a time.";
const summaryShown = (lead: LeadState) => (lead.channel === "voice" ? SUMMARY_SPOKEN : SUMMARY_SHOWN);

export function describeLeadStatus(lead: LeadState, src?: IsqSource | null): string {
  const next = nextAsk(lead, src);
  const nextLine = next ? ` Next, ask ${next}.` : " Every detail is known: call save_lead with all of them and complete set to true.";
  if (lead.channel === "voice" && lead.stage === "none") {
    const who = lead.name ? ` The buyer's name is ${lead.name}.` : "";
    return `Voice call: there is no login or OTP on a call. Find out what the buyer needs first; their name and mobile number come at the end.${who}${nextLine} One question per turn; call save_lead with the details as they arrive (complete set to false), and with complete set to true only after the mobile number is saved.`;
  }
  switch (lead.stage) {
    case "none":
      return lead.name
        ? `The buyer's name (${lead.name}) is already known, but they haven't logged in yet: reply only with a short request for their 10-digit mobile number, nothing else.`
        : "The buyer hasn't logged in yet (the opening message already asked for their mobile number): reply only with a short request for their 10-digit mobile number, nothing else. If they asked something, don't answer it yet.";
    case "otp_sent":
      return `OTP sent to mobile ${maskMobile(lead.mobile!)}. Waiting for the buyer to type the OTP (${MAX_OTP_ATTEMPTS - lead.otpAttempts} attempts left).`;
    case "verified":
      return lead.name
        ? `Mobile ${maskMobile(lead.mobile!)} verified and the buyer's name (${lead.name}) is already known: call save_lead straight away with that name; do not ask for it.`
        : `Mobile ${maskMobile(lead.mobile!)} verified: the buyer is logged in. In one short message, say they're verified, welcome them to our company (say its name) and ask for their name. When they give it, call save_lead straight away.${returningLine(lead)}`;
    case "captured":
      if (!lead.saved) {
        return `The buyer, ${lead.name} (mobile ${maskMobile(lead.mobile!)}), is already identified by the platform that opened this chat. Never ask for contact details or an OTP. Greet them by name in a few words.${nextLine} Call save_lead (with the name ${lead.name}) as details arrive, and with complete set to true after the delivery city.`;
      }
      return lead.summarized
        ? `Enquiry saved for ${lead.name} (mobile ${maskMobile(lead.mobile!)}) and the buyer has seen the summary card. Do not ask for contact details again. If the buyer corrects or adds a detail, call save_lead again with all the details and complete set to true; this updates the enquiry and shows a new summary. ${afterSummary(lead)}`
        : `Enquiry saved for ${lead.name} (mobile ${maskMobile(lead.mobile!)}). Do not ask for contact details again.${nextLine} One question per message; call save_lead with the details as they arrive, and with complete set to true after the delivery city.`;
    case "locked":
      return lead.otpSends >= MAX_OTP_SENDS
        ? "OTP verification is locked for this chat after too many wrong attempts. Apologise and suggest the buyer tries again later."
        : "The last OTP was entered wrongly too many times. Ask the buyer to re-enter their mobile number to get a new OTP.";
  }
}

/** The lead row from what the session holds (save_mobile saves it without a save_lead call). */
function leadRow(session: Session, lead: LeadState, pageUrl?: string): Lead {
  const d = lead.details ?? {};
  return {
    createdAt: new Date().toISOString(),
    seller: session.seller,
    sessionId: session.id,
    mobile: lead.mobile ?? "",
    name: lead.name ?? "",
    product: d.product ?? "",
    requirements: d.requirements ?? "",
    quantity: d.quantity ?? "",
    city: d.city ?? "",
    pageUrl,
    chatId: session.chatId,
    ...detailColumns(lead),
    ...(lead.buyerId ? { buyerId: lead.buyerId } : {}),
    ...(lead.mobileUnverified ? { mobileVerified: false } : {}),
  };
}

/** This seller's last enquiry from a mobile in another chat, for "welcome back" (db.lastLead). */
export type PreviousLead = (mobile: string) => { createdAt: string; name: string; product: string; quantity: string } | null;

function noteReturning(lead: LeadState, previous?: PreviousLead) {
  const p = lead.mobile && previous ? previous(lead.mobile) : null;
  lead.returning = p ? { date: p.createdAt.slice(0, 10), name: p.name, product: p.product, quantity: p.quantity } : undefined;
}

/** Pieces to cover an area, rounded up, with the working (estimate_quantity). */
export function estimatePieces(i: { area: number; unit: "sqft" | "sqm"; piece_length_mm: number; piece_width_mm: number; wastage_percent: number }) {
  const sqm = i.unit === "sqft" ? i.area * 0.09290304 : i.area;
  const piece = (i.piece_length_mm * i.piece_width_mm) / 1e6;
  const pieces = Math.ceil((sqm / piece) * (1 + i.wastage_percent / 100));
  return { pieces, sqm: Math.round(sqm * 100) / 100, pieceSqm: piece };
}

export function executeTool(
  session: Session,
  name: string,
  rawInput: unknown,
  opts: { saveLead: LeadSink; pageUrl?: string; shareMedia?: MediaSharer; isqs?: IsqSource | null; previousLead?: PreviousLead },
): ToolResult {
  if (!(name in inputSchemas)) return { content: `Unknown tool: ${name}`, isError: true };
  const parsed = inputSchemas[name as ToolName].safeParse(rawInput);
  if (!parsed.success) {
    return { content: `Invalid input for ${name}: ${parsed.error.issues.map((i) => i.message).join("; ")}. Ask the buyer again.`, isError: true };
  }
  const lead = session.lead;

  switch (name as ToolName) {
    case "show_options": {
      if (lead.stage === "otp_sent" || lead.stage === "verified") {
        return { content: "Not shown: the buyer is typing their OTP or name now, so don't offer buttons.", isError: true };
      }
      const seen = new Set<string>();
      const options = (parsed.data as z.infer<typeof inputSchemas.show_options>).options.filter((o) => {
        const k = o.toLowerCase();
        return !seen.has(k) && seen.add(k);
      });
      return { content: `Shown ${options.length} reply buttons under your message. End your turn now and wait for the buyer's answer.`, isError: false, ui: { chips: options } };
    }

    case "estimate_quantity": {
      const input = parsed.data as z.infer<typeof inputSchemas.estimate_quantity>;
      const r = estimatePieces(input);
      const big = r.pieces >= 1000 ? ` (about ${Math.round(r.pieces / 100) * 100})` : "";
      return {
        content: `About ${r.pieces} pieces${big}: ${input.area} ${input.unit} = ${r.sqm} sq m, one ${input.piece_length_mm} x ${input.piece_width_mm} mm piece covers ${r.pieceSqm.toFixed(4)} sq m, plus ${input.wastage_percent}% for cutting and breakage. Say it as approximate ("about N; our team will confirm"), ask the buyer to confirm the quantity, and save the quantity they confirm.`,
        isError: false,
      };
    }

    case "share_media": {
      const input = parsed.data as z.infer<typeof inputSchemas.share_media>;
      if (!opts.shareMedia) return { content: "Media sharing is not available in this chat.", isError: true };
      const r = opts.shareMedia(input.product_ids, input.kinds, input.include_related);
      return { content: r.content, isError: r.isError, ui: r.cards.length ? { cards: r.cards } : undefined };
    }

    case "save_mobile": {
      const { mobile } = parsed.data as z.infer<typeof inputSchemas.save_mobile>;
      if (lead.channel !== "voice") return { content: "Not available in this chat: the buyer logs in with send_otp and verify_otp.", isError: true };
      const normalized = normalizeMobile(mobile.replace(/\D+/g, " ").trim());
      if (!normalized) return { content: "That is not a valid 10-digit Indian mobile number. Ask the buyer to say it again, slowly, digit by digit.", isError: true };
      lead.mobile = normalized;
      lead.mobileUnverified = true;
      noteReturning(lead, opts.previousLead);
      const readBack = `${normalized.slice(0, 5)} ${normalized.slice(5)}`;
      if (lead.name) {
        // Saved now, so the enquiry reaches the team even if the call drops before the summary.
        lead.stage = "captured";
        opts.saveLead({ ...leadRow(session, lead, opts.pageUrl), update: true });
        lead.saved = true;
      }
      const next = nextAsk(lead, opts.isqs);
      return {
        content: `Mobile saved (no OTP on a call): ${readBack}.${lead.returning ? ` ${returningLine(lead).replace(" and ask if they need the same again or something new", "")}` : ""} Read it back to the buyer in two groups of digits, said as words, and ask if it is right; if they correct it, call save_mobile again. Then ${next ? `ask ${next}` : lead.summarized ? "carry on" : "call save_lead with every detail and complete set to true"}.`,
        isError: false,
      };
    }

    case "send_otp": {
      const { mobile } = parsed.data as z.infer<typeof inputSchemas.send_otp>;
      if (lead.channel === "voice") return { content: "There is no OTP on a call: ask for the mobile number at the end and call save_mobile with it.", isError: true };
      if (lead.stage === "captured") return { content: "The enquiry is already with our team; no need to verify again.", isError: true };
      if (lead.stage === "verified") return { content: "This mobile number is already verified. Ask for the buyer's name.", isError: true };
      if (lead.otpSends >= MAX_OTP_SENDS) {
        lead.stage = "locked";
        return { content: "OTP limit reached for this chat. Apologise and suggest the buyer tries again later.", isError: true };
      }
      const normalized = normalizeMobile(mobile);
      if (!normalized) return { content: "That is not a valid 10-digit Indian mobile number. Ask the buyer to re-enter it.", isError: true };
      lead.mobile = normalized;
      lead.stage = "otp_sent";
      lead.otpAttempts = 0;
      lead.otpSends++;
      // Demo mode: no SMS gateway. The code is checked server-side and never shown to the model.
      return { content: `OTP sent to ${maskMobile(normalized)}. Ask the buyer to type the OTP they received.`, isError: false };
    }

    case "verify_otp": {
      const { otp } = parsed.data as z.infer<typeof inputSchemas.verify_otp>;
      if (lead.channel === "voice") return { content: "There is no OTP on a call: call save_mobile with the buyer's number.", isError: true };
      if (lead.stage !== "otp_sent") {
        return { content: `No OTP is pending. ${describeLeadStatus(lead)}`, isError: true };
      }
      if (otp.replace(/\s/g, "") === config.DEMO_OTP) {
        lead.stage = "verified";
        noteReturning(lead, opts.previousLead);
        return { content: "OTP verified. Now ask for the buyer's name.", isError: false };
      }
      lead.otpAttempts++;
      const left = MAX_OTP_ATTEMPTS - lead.otpAttempts;
      if (left <= 0) {
        lead.stage = "locked";
        return { content: `Wrong OTP. ${describeLeadStatus(lead)}`, isError: true };
      }
      return { content: `Wrong OTP. ${left} attempt${left === 1 ? "" : "s"} left. Ask the buyer to check and re-enter it.`, isError: true };
    }

    case "save_lead": {
      const input = parsed.data as SaveLeadInput;
      const fields = {
        product: input.product.trim(),
        requirements: requirementsText(input),
        quantity: input.quantity.trim(),
        city: input.city.trim(),
        pageUrl: opts.pageUrl,
        chatId: session.chatId,
      };
      // Which product the chat is about, and which of its questions this call answers (by spec label).
      const src = opts.isqs ?? null;
      if (src) {
        if (!lead.category && !lead.cardId && fields.product) setPlace(lead, src, src.locateText(fields.product));
        markAnswered(lead, currentPlan(lead, src), input.specs.map((s) => s.label));
      }
      // The summary is shown only once every spec question for the product was asked or answered:
      // the model never decides on its own that the enquiry is complete.
      lead.details = mergeDetails(lead.details, input);
      const d = lead.details;
      const extra = detailColumns(lead);
      // Later calls may leave out what an earlier one saved: the lead row keeps the merged details.
      Object.assign(fields, { product: d.product ?? fields.product, requirements: fields.requirements || (lead.channel === "voice" ? (d.requirements ?? "") : ""), quantity: d.quantity ?? fields.quantity, city: d.city ?? fields.city });
      // On a call the enquiry is gathered before the name and mobile: kept in the session until both are in.
      if (lead.channel === "voice" && lead.stage === "none") {
        const given = input.name.trim();
        if (given.length >= 2) lead.name = given;
        if (lead.mobile && lead.name) lead.stage = "captured";
        else {
          const pending = input.complete ? notComplete(lead, src, fields.product) : null;
          if (pending) return { content: `Noted for this call (the enquiry is saved once the name and mobile number are in), but it is not complete yet: ${pending}`, isError: false };
          const next = nextAsk(lead, src);
          return { content: `Noted for this call. ${next ? `Next, ask ${next}.` : "Call save_lead with every detail and complete set to true."} One question per turn.`, isError: false };
        }
      }
      const stillNeeded = input.complete ? notComplete(lead, src, fields.product) : null;
      if (lead.stage === "captured" && lead.mobile && lead.name) {
        // A chat opened with a verified buyer (bot API) is "captured" before any row exists: the sink inserts when the update finds none.
        opts.saveLead({ createdAt: new Date().toISOString(), seller: session.seller, sessionId: session.id, mobile: lead.mobile, name: lead.name, ...fields, ...extra, ...(lead.buyerId ? { buyerId: lead.buyerId } : {}), ...(lead.mobileUnverified ? { mobileVerified: false } : {}), update: true });
        lead.saved = true;
        if (stillNeeded) return { content: `Enquiry updated, but it is not complete yet: ${stillNeeded}`, isError: false };
        if (!input.complete) {
          if (lead.summarized) return { content: `Enquiry updated. ${afterSummary(lead)}`, isError: false };
          const next = nextAsk(lead, src);
          return { content: `Enquiry updated. ${next ? `Next, ask ${next}.` : "Every detail is known: call save_lead with all of them and complete set to true."}`, isError: false };
        }
        lead.summarized = true;
        return { content: `Enquiry updated. ${summaryShown(lead)}`, isError: false, ui: { summary: enquirySummary(input, lead.name, lead.mobile, d) } };
      }
      if (lead.stage !== "verified" || !lead.mobile) {
        return { content: `Cannot save yet: the mobile number must be verified with an OTP first. ${describeLeadStatus(lead)}`, isError: true };
      }
      // The name may already be known (bot API conversation start); the model may then leave it empty.
      const name = input.name.trim() || lead.name?.trim() || "";
      if (name.length < 2) return { content: "Missing the buyer's name. Ask for it first.", isError: true };
      opts.saveLead({ createdAt: new Date().toISOString(), seller: session.seller, sessionId: session.id, mobile: lead.mobile, name, ...fields, ...extra, ...(lead.buyerId ? { buyerId: lead.buyerId } : {}) });
      lead.stage = "captured";
      lead.saved = true;
      lead.name = name;
      if (stillNeeded) return { content: `Enquiry saved, but it is not complete yet. Thank the buyer in a few words; ${stillNeeded}`, isError: false };
      if (input.complete) {
        lead.summarized = true;
        return { content: `Enquiry saved. ${summaryShown(lead)}`, isError: false, ui: { summary: enquirySummary(input, name, lead.mobile, d) } };
      }
      const next = nextAsk(lead, src);
      return {
        content: `Enquiry saved. Thank ${name} in a few words, then ${next ? `ask ${next}` : "call save_lead with all the details and complete set to true"}. One question per message; call save_lead with complete set to true only after the delivery city.`,
        isError: false,
      };
    }
  }
}
