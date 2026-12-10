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
        complete: {
          type: "boolean",
          description: "True once every qualification question is answered (or none apply), and when saving a correction the buyer made afterwards. False on the first save before the qualification questions.",
        },
      },
      required: ["name", "product", "specs", "requirements", "quantity", "buyer_type", "firm", "timeframe", "city", "complete"],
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
      complete: z.boolean().default(false),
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

/** The details saved so far with this call's non-empty fields on top. */
export function mergeDetails(prev: EnquiryDetails | undefined, input: SaveLeadInput): EnquiryDetails {
  const next: EnquiryDetails = { ...(prev ?? {}) };
  const take = (k: keyof EnquiryDetails, v: string) => {
    if (v.trim()) next[k] = v.trim();
  };
  take("product", input.product);
  take("quantity", input.quantity);
  take("buyerType", input.buyer_type);
  take("firm", input.firm);
  take("timeframe", input.timeframe);
  take("city", input.city);
  take("requirements", requirementsText(input));
  const kind = buyerKind(next.buyerType);
  if (kind) next.buyerType = kind;
  return next;
}

/**
 * The next closing step still missing after the spec questions, as an instruction for the model, or
 * null when all are known: quantity (in the card's selling unit), individual or business, the firm
 * name for a business, the time frame, the delivery city. Any answer counts ("not sure" included).
 */
export function closingStep(d: EnquiryDetails, unit?: string): string | null {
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
    { label: "Quantity", value: d.quantity ?? "" },
    { label: "Buying as", value: kind === "business" ? "Business" : kind === "individual" ? "Individual" : (d.buyerType ?? "") },
    { label: "Firm", value: kind === "individual" ? "" : (d.firm ?? "") },
    { label: "Time frame", value: d.timeframe ?? "" },
    { label: "Delivery city", value: d.city ?? "" },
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
  const step = closingStep(lead.details ?? {}, plan?.unit) ?? contactStep(lead);
  const last = lead.channel === "voice" ? "the mobile number is saved" : "the delivery city";
  return step ? `still to ask: ${step}. Ask one question per message and call save_lead with complete set to true only after ${last}.` : null;
}

/** What to ask next in a saved enquiry, for the lead-status text (null when everything is known). */
function nextAsk(lead: LeadState, src: IsqSource | null | undefined): string | null {
  const d = lead.details ?? {};
  if (!d.product && !lead.category && !lead.cardId) return "ask what they are looking for (the product), in words";
  const plan = src ? currentPlan(lead, src) : null;
  if (pendingQuestions(lead, plan).length) return "the next specification question in <spec_questions>";
  return closingStep(d, plan?.unit) ?? contactStep(lead);
}

const SUMMARY_SHOWN =
  "The buyer now sees a summary card with all these details. In one short sentence, say our team will contact them and ask if anything needs changing, then call show_options with \"All correct\" and \"Change a detail\". Do not repeat the details or promise a time.";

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
        : `Mobile ${maskMobile(lead.mobile!)} verified: the buyer is logged in. In one short message, say they're verified, welcome them to our company (say its name) and ask for their name. When they give it, call save_lead straight away.`;
    case "captured":
      if (!lead.saved) {
        return `The buyer, ${lead.name} (mobile ${maskMobile(lead.mobile!)}), is already identified by the platform that opened this chat. Never ask for contact details or an OTP. Greet them by name in a few words.${nextLine} Call save_lead (with the name ${lead.name}) as details arrive, and with complete set to true after the delivery city.`;
      }
      return lead.summarized
        ? `Enquiry saved for ${lead.name} (mobile ${maskMobile(lead.mobile!)}) and the buyer has seen the summary card. Do not ask for contact details again. If the buyer corrects or adds a detail, call save_lead again with all the details and complete set to true; this updates the enquiry and shows a new summary.`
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
    buyerType: d.buyerType ?? "",
    firm: buyerKind(d.buyerType) === "individual" ? "" : (d.firm ?? ""),
    timeframe: d.timeframe ?? "",
    ...(lead.buyerId ? { buyerId: lead.buyerId } : {}),
    ...(lead.mobileUnverified ? { mobileVerified: false } : {}),
  };
}

export function executeTool(
  session: Session,
  name: string,
  rawInput: unknown,
  opts: { saveLead: LeadSink; pageUrl?: string; shareMedia?: MediaSharer; isqs?: IsqSource | null },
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
      const readBack = `${normalized.slice(0, 5)} ${normalized.slice(5)}`;
      if (lead.name) {
        // Saved now, so the enquiry reaches the team even if the call drops before the summary.
        lead.stage = "captured";
        opts.saveLead({ ...leadRow(session, lead, opts.pageUrl), update: true });
        lead.saved = true;
      }
      const next = nextAsk(lead, opts.isqs);
      return {
        content: `Mobile saved (no OTP on a call): ${readBack}. Read it back to the buyer in two groups of digits, said as words, and ask if it is right; if they correct it, call save_mobile again. Then ${next ? `ask ${next}` : lead.summarized ? "carry on" : "call save_lead with every detail and complete set to true"}.`,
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
      const extra = { buyerType: d.buyerType ?? "", firm: buyerKind(d.buyerType) === "individual" ? "" : (d.firm ?? ""), timeframe: d.timeframe ?? "" };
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
          const next = nextAsk(lead, src);
          return { content: `Enquiry updated. ${next ? `Next, ask ${next}.` : "Every detail is known: call save_lead with all of them and complete set to true."}`, isError: false };
        }
        lead.summarized = true;
        return { content: `Enquiry updated. ${SUMMARY_SHOWN}`, isError: false, ui: { summary: enquirySummary(input, lead.name, lead.mobile, d) } };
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
        return { content: `Enquiry saved. ${SUMMARY_SHOWN}`, isError: false, ui: { summary: enquirySummary(input, name, lead.mobile, d) } };
      }
      const next = nextAsk(lead, src);
      return {
        content: `Enquiry saved. Thank ${name} in a few words, then ${next ? `ask ${next}` : "call save_lead with all the details and complete set to true"}. One question per message; call save_lead with complete set to true only after the delivery city.`,
        isError: false,
      };
    }
  }
}
