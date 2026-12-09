/**
 * The Jev reply engine: runs a buyer turn with no LLM. The server picks each step of the enquiry
 * (login, product, spec questions, closing steps, summary) and words it from templates
 * (src/templates.ts); Jev (TypeSafe's decision model) reads each message: which product, what the
 * buyer is doing, which option they chose, which FAQ answers them and which language they write in
 * (src/jevTurn.ts). Code reads the digits: mobile, OTP and quantity.
 *
 * It returns the same TurnResult as runTurn (src/claude.ts), so the widget, the Bot API, the chats
 * log and traces work unchanged. Chosen per seller on /admin (Reply engine card); Haiku is the default.
 */
import type { Catalogue } from "./catalogue.js";
import type { CatalogueEntry } from "./crawler.js";
import { FALLBACK_REPLY, LIMIT_REPLY, listedPrices, MAX_HISTORY_TURNS, retrieve, type AskFor, type TurnResult } from "./claude.js";
import type { FaqIndex } from "./faq.js";
import { OutputFilter, REPLACEMENTS, type Intervention } from "./guardrails.js";
import { currentPlan, pendingQuestions, setPlace, updateCategory, type IsqSource, type Place } from "./isqTracker.js";
import { placeKey, productCandidates, type JevService, type PickInput } from "./jev.js";
import { readTurn, turnRequest, type Intent, type TurnInput, type TurnRead } from "./jevTurn.js";
import type { KnowledgeBase } from "./kb.js";
import type { MediaCard } from "./media.js";
import type { CallRecord, ProductPicks } from "./productPick.js";
import type { IsqPlan } from "./sellerKb.js";
import type { LeadState, PendingStep, Session } from "./session.js";
import { guessLanguage, labelInSentence, say, type Lang } from "./templates.js";
import { BUYER_TYPE_OPTIONS, buyerKind, executeTool, normalizeMobile, TIMEFRAME_OPTIONS, type EnquirySummary, type LeadSink, type MediaSharer } from "./tools.js";
import { costDetails, noTracing, OTP_MASK, usageDetails, type TraceSink } from "./tracing.js";

export const ENGINES = ["haiku", "jev"] as const;
export type ReplyEngine = (typeof ENGINES)[number];
export const isReplyEngine = (v: unknown): v is ReplyEngine => typeof v === "string" && (ENGINES as readonly string[]).includes(v);
/** The settings key of a seller's reply engine (db settings table). */
export const engineSetting = (slug: string) => `reply_engine:${slug}`;

export interface JevEngineDeps {
  kb: KnowledgeBase;
  catalogue: Catalogue;
  isqs: IsqSource;
  jev: JevService;
  saveLead: LeadSink;
  sellerName: string;
  shareMedia?: MediaSharer;
  faq?: FaqIndex | null;
  trace?: TraceSink;
  logGuardrail?: (sessionId: string, interventions: Intervention[]) => void;
  /** The seller's own starter chips for "Which product are you looking for?" (else its first product groups). */
  productChips?: string[];
}

const MAX_OTP_ATTEMPTS = 3;
const MAX_OTP_SENDS = 3;
const ALL_CORRECT = "All correct";
const CHANGE_DETAIL = "Change a detail";

const mask = (m: string) => `${"x".repeat(6)}${m.slice(-4)}`;
const clip = (t: string, n: number) => (t.length > n ? t.slice(0, n).trim() : t);

/** A 10-digit Indian mobile anywhere in the message ("my number is 98765 43210"). */
export function findMobile(text: string): string | null {
  const m = text.match(/(?:\+?91[\s-]?|0)?[6-9]\d{4}[\s-]?\d{5}\b/);
  return m ? normalizeMobile(m[0]) : null;
}

/** "my name is ramesh kumar" / "Mera naam Ramesh hai" / "Ramesh" → "Ramesh Kumar"; null when it isn't a name. */
export function extractName(text: string): string | null {
  let t = text.trim().replace(/^(hi|hello|hey|namaste|namaskar|ji|sir)\b[\s,!.]*/i, "");
  const m = t.match(/(?:my name is|my name's|i am|i'm|this is|mera naam|mera nam|naam|name)\s*[:-]?\s*(.+)$/i);
  if (m) t = m[1]!;
  t = t.replace(/\s+(hai|hain|h|here|ji)\s*[.!]*$/i, "").replace(/[^\p{L}\s.'-]/gu, " ").replace(/\s+/g, " ").trim();
  const words = t.split(" ").filter(Boolean).slice(0, 3);
  const name = words.map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" ");
  return /\p{L}{2,}/u.test(name) && name.length <= 40 ? name : null;
}

const HINDI_NUMBERS: Record<string, number> = { ek: 1, do: 2, teen: 3, char: 4, chaar: 4, paanch: 5, panch: 5, chhe: 6, che: 6, saat: 7, aath: 8, nau: 9, das: 10, bees: 20, pachas: 50, pachaas: 50, sau: 100 };

/** "2", "50 pieces", "do machine", "teen sau" → "2 pieces" etc.: a number with its unit (the product's when none given); the buyer's words when there's no number. */
export function parseQuantity(text: string, unit?: string): string {
  const t = text.trim();
  const unitWord = unit ? (/s$/i.test(unit) ? unit : `${unit}s`) : "";
  const m = t.match(/(\d+(?:[.,]\d+)?)\s*([a-zA-Z]+(?:\s[a-zA-Z]+)?)?/);
  if (m) {
    const after = (m[2] ?? "").replace(/\b(chahiye|chahie|chaiye|hai|hain|need|required|only|ki|ka|ke)\b.*$/i, "").trim();
    return clip(`${m[1]} ${after || unitWord}`.trim(), 60);
  }
  const words = t.toLowerCase().split(/\s+/);
  let n = 0;
  for (const w of words) if (w in HINDI_NUMBERS) n = n && HINDI_NUMBERS[w]! >= 100 ? n * HINDI_NUMBERS[w]! : n + HINDI_NUMBERS[w]!;
  return n ? `${n} ${unitWord}`.trim() : clip(t, 60);
}

/** "deliver to Lucknow please" / "Lucknow mein" → "Lucknow". */
export function cleanCity(text: string): string {
  const t = text
    .trim()
    .replace(/^(please\s+)?(deliver(y)?\s+(to|in|at)|delivery\s+city\s+(is)?|city\s+(is)?|in|at|to)\s+/i, "")
    .replace(/\s+(mein|me|main|hai|hain|chahiye|please|only)\s*[.!]*$/i, "")
    .replace(/[.!]+$/, "")
    .trim();
  return clip(t.replace(/\b\p{L}/gu, (c) => c.toUpperCase()), 60);
}

/** The seller's own wording of a card question ("Do you need a full CNC machine…?"), kept in the ISQ's hint. */
const cardQuestion = (q: IsqPlan["isqs"][number]) => /the seller asks "([^"]+)"/.exec(q.hint ?? "")?.[1] ?? null;

/** What to ask next, or "complete" once the summary can be shown. */
export function nextStep(lead: LeadState, src: IsqSource): PendingStep | "complete" {
  const d = lead.details ?? {};
  const plan = currentPlan(lead, src);
  if (!plan && !d.product) return { kind: "product" };
  const q = pendingQuestions(lead, plan)[0];
  if (q) return { kind: "isq", question: q.question, options: q.options };
  if (!d.quantity) return { kind: "quantity" };
  if (!d.buyerType) return { kind: "buyerType", options: BUYER_TYPE_OPTIONS };
  if (buyerKind(d.buyerType) === "business" && !d.firm) return { kind: "firm" };
  if (!d.timeframe) return { kind: "timeframe", options: TIMEFRAME_OPTIONS };
  if (!d.city) return { kind: "city" };
  return "complete";
}

function askText(step: PendingStep, plan: IsqPlan | null, lang: Lang): string {
  switch (step.kind) {
    case "isq": {
      const q = plan?.isqs.find((x) => x.question === step.question);
      const own = q && lang === "en" ? cardQuestion(q) : null;
      return own ?? say(step.options.length ? "askSpec" : "askSpecWords", lang, { label: labelInSentence(step.question) });
    }
    case "quantity":
      return plan?.unit ? say("askQuantity", lang, { unit: /s$/i.test(plan.unit) ? plan.unit : `${plan.unit}s` }) : say("askQuantityNoUnit", lang);
    case "buyerType":
      return say("askBuyerType", lang);
    case "firm":
      return say("askFirm", lang);
    case "timeframe":
      return say("askTimeframe", lang);
    case "city":
      return say("askCity", lang);
    case "product":
      return say("askProduct", lang);
    case "pick":
      return say("didYouMean", lang);
    case "change":
      return say("askChange", lang);
    default:
      return "";
  }
}

/** The last thing the bot said (Jev reads the buyer's message as an answer to it). */
function lastBotText(messages: Session["messages"]): string | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.role !== "assistant") continue;
    const text = typeof m.content === "string" ? m.content : m.content.map((b) => (b.type === "text" ? b.text : "")).join(" ");
    if (text.trim()) return text.trim();
  }
  return undefined;
}

const placeOf = (lead: LeadState): Place => ({ category: lead.category ?? "", mcatId: lead.mcatId ?? null, cardId: lead.cardId ?? null });

export async function runJevTurn(
  session: Session,
  buyerText: string,
  deps: JevEngineDeps,
  cb: { onText?: (text: string) => void } = {},
  opts: { pageUrl?: string; pageEntry?: CatalogueEntry | null; voice?: boolean } = {},
): Promise<TurnResult> {
  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const calls: CallRecord[] = [];
  const product: ProductPicks = {};
  let costUsd = 0;
  const lead = session.lead;
  const src = deps.isqs;
  const trace = deps.trace ?? noTracing;
  // On a voice call the seller's listed rates may be said, as indicative (docs/VOICE.md); never elsewhere.
  const filter = new OutputFilter({ allowedPrices: opts.voice ? listedPrices(session) : [], allowedPhones: [...deps.kb.allowedPhones, ...(lead.mobile ? [lead.mobile] : [])], allowedDomains: deps.kb.allowedDomains });
  const result = (text: string, askFor: AskFor, rest: Partial<TurnResult> = {}): TurnResult => ({ text, askFor, chips: [], cards: [], interventions: filter.interventions, usage, costUsd, costKnown: true, calls, product, ...rest });

  if (session.turns >= MAX_HISTORY_TURNS) {
    cb.onText?.(LIMIT_REPLY);
    return result(LIMIT_REPLY, "mobile");
  }

  const stageBefore = lead.stage;
  const traceText = (t: string) => (stageBefore === "otp_sent" ? t.split(buyerText).join(OTP_MASK) : t);
  try {
    const { hits, ownHits } = retrieve(session, deps.catalogue, buyerText, opts.pageEntry, trace, traceText);
    // The buyer's language: a first guess from their words (Hinglish wins), later Jev's reading.
    const guess = stageBefore === "otp_sent" ? null : guessLanguage(buyerText);
    if (guess === "hinglish" || (guess && !lead.language)) lead.language = guess;
    const lang = () => lead.language ?? "en";
    const toolOpts = { saveLead: deps.saveLead, pageUrl: opts.pageUrl, shareMedia: deps.shareMedia, isqs: src };
    const parts: string[] = [];
    let chips: string[] = [];
    const cards: MediaCard[] = [];
    let summary: EnquirySummary | undefined;
    const leadEvents: Array<"captured" | "updated"> = [];

    /** Saves the enquiry as it stands (insert after the name, update later); with complete, returns the summary card. */
    const save = (complete: boolean): EnquirySummary | undefined => {
      const d = lead.details ?? {};
      const plan = currentPlan(lead, src);
      const savedBefore = lead.saved ?? lead.stage === "captured";
      const notes = lead.notes ?? [];
      const r = executeTool(
        session,
        "save_lead",
        {
          name: clip(lead.name ?? "", 100),
          product: clip(plan?.label ?? d.product ?? "", 200),
          specs: (lead.specs ?? []).slice(0, 20).map((s) => ({ label: clip(s.label, 60), value: clip(s.value, 200) })),
          requirements: clip(notes.join("; "), 1500),
          quantity: clip(d.quantity ?? "", 100),
          buyer_type: clip(d.buyerType ?? "", 60),
          firm: clip(d.firm ?? "", 120),
          timeframe: clip(d.timeframe ?? "", 60),
          city: clip(d.city ?? "", 100),
          complete,
        },
        toolOpts,
      );
      if (!r.isError) leadEvents.push(savedBefore ? "updated" : "captured");
      return r.ui?.summary;
    };

    /** Shows the product card for the chat's product (once, when it is found or changes). */
    const showProduct = () => {
      const plan = currentPlan(lead, src);
      if (!plan) return;
      parts.push(say("productShown", lang(), { product: plan.label }));
      if (!deps.shareMedia) return;
      const key = placeKey(placeOf(lead));
      const hit =
        hits.find((h) => h.kind === "product" && placeKey(src.locate(h) ?? { category: "~" }) === key) ??
        deps.catalogue.search(plan.label).find((h) => h.kind === "product" && placeKey(src.locate(h) ?? { category: "~" }) === key);
      if (!hit) return;
      const r = deps.shareMedia([hit.slug], ["product"], false);
      cards.push(...r.cards.slice(0, 1));
    };

    let converse = false;
    let afterLogin = false;
    switch (stageBefore) {
      case "none":
      case "locked": {
        // A product named before login is remembered.
        updateCategory(lead, src, { buyerText, page: opts.pageEntry, hits, ownHits });
        const mobile = findMobile(buyerText);
        if (!mobile) {
          parts.push(say(/\d{6,}/.test(buyerText.replace(/\s/g, "")) ? "invalidMobile" : stageBefore === "locked" && lead.otpSends >= MAX_OTP_SENDS ? "otpLimit" : "askMobile", lang()));
          break;
        }
        executeTool(session, "send_otp", { mobile }, toolOpts);
        parts.push(lead.stage === "otp_sent" ? say("otpSent", lang(), { mobile: mask(lead.mobile!) }) : say(lead.stage === "locked" ? "otpLimit" : "invalidMobile", lang()));
        break;
      }
      case "otp_sent": {
        const mobile = findMobile(buyerText);
        if (mobile && mobile !== lead.mobile) {
          // A new number: send a fresh OTP to it.
          lead.stage = "none";
          executeTool(session, "send_otp", { mobile }, toolOpts);
          parts.push((lead.stage as LeadState["stage"]) === "otp_sent" ? say("otpSent", lang(), { mobile: mask(lead.mobile!) }) : say("otpLimit", lang()));
          break;
        }
        const code = buyerText.replace(/\D/g, "");
        if (!code) {
          parts.push(say("otpRetype", lang(), { mobile: mask(lead.mobile ?? "") }));
          break;
        }
        executeTool(session, "verify_otp", { otp: code.slice(0, 20) }, toolOpts);
        if (lead.stage === "verified") {
          if (lead.name) {
            save(false);
            parts.push(say("thanksName", lang(), { name: lead.name }));
            converse = afterLogin = true;
          } else parts.push(say("verified", lang(), { seller: deps.sellerName }));
        } else if (lead.stage === "locked") parts.push(say(lead.otpSends >= MAX_OTP_SENDS ? "otpLimit" : "otpLocked", lang()));
        else {
          const left = MAX_OTP_ATTEMPTS - lead.otpAttempts;
          parts.push(say("otpWrong", lang(), { left: lang() === "en" ? `${left} attempt${left === 1 ? "" : "s"}` : `${left} attempt` }));
        }
        break;
      }
      case "verified": {
        const name = lead.name ?? extractName(buyerText);
        if (!name) {
          parts.push(say("askName", lang()));
          break;
        }
        lead.name = name;
        save(false);
        if (lead.stage !== "captured") {
          parts.push(say("askName", lang()));
          break;
        }
        parts.push(say("thanksName", lang(), { name }));
        converse = afterLogin = true;
        break;
      }
      case "captured":
        // A chat the Bot API opened with a known buyer: greet them first.
        if (!lead.saved && session.turns === 0 && lead.name) parts.push(say("welcomeBack", lang(), { name: lead.name }));
        converse = true;
        break;
    }

    if (converse) {
      const out = await converseTurn({ session, buyerText, deps, hits, ownHits, pageEntry: opts.pageEntry ?? null, afterLogin, lang, parts, cards, save, showProduct, calls, product, trace, voice: !!opts.voice });
      chips = out.chips;
      summary = out.summary;
      usage.input += out.tokens.input;
      usage.output += out.tokens.output;
      costUsd += out.costUsd;
    }

    const raw = parts.filter(Boolean).join("\n");
    const text = (filter.push(raw) + filter.flush()).trim() || FALLBACK_REPLY;
    if (filter.interventions.length) {
      const g = trace.start("output-guardrails", "guardrail", {
        input: filter.interventions.map((i) => ({ rule: i.rule, removed: i.original })),
        output: filter.interventions.map((i) => REPLACEMENTS[i.rule]),
        level: "WARNING",
        statusMessage: [...new Set(filter.interventions.map((i) => i.rule))].join(", "),
      });
      g.end();
      deps.logGuardrail?.(session.id, filter.interventions);
    }
    cb.onText?.(text);

    const askFor: AskFor = lead.stage === "otp_sent" ? "otp" : lead.stage === "verified" ? "name" : lead.stage === "none" || lead.stage === "locked" ? "mobile" : null;
    if (askFor) chips = [];
    lead.lastOptions = chips;
    session.messages.push({ role: "user", content: stageBefore === "otp_sent" ? OTP_MASK : buyerText }, { role: "assistant", content: text });
    session.turns++;
    const used = currentPlan(lead, src);
    product.used ??= used?.label ?? lead.details?.product ?? null;
    const isq = used ? { category: used.category, source: used.source, ...(used.mcat ? { mcat: used.mcat } : {}), ...(used.mcatId ? { mcatId: used.mcatId } : {}) } : undefined;
    return result(text, askFor, { chips, cards, summary, leadEvents, isq, fallbackReply: text === FALLBACK_REPLY });
  } catch (err) {
    console.error("[jev-engine] turn failed", err);
    cb.onText?.(FALLBACK_REPLY);
    return result(FALLBACK_REPLY, null, { fallbackReply: true });
  }
}

interface ConverseCtx {
  /** A voice call: a price question may get the current product's listed rate, as indicative. */
  voice: boolean;
  session: Session;
  buyerText: string;
  deps: JevEngineDeps;
  hits: CatalogueEntry[];
  ownHits: boolean;
  pageEntry: CatalogueEntry | null;
  /** The buyer just logged in (name given this turn): nothing to read yet, ask the next step. */
  afterLogin: boolean;
  lang: () => Lang;
  parts: string[];
  cards: MediaCard[];
  save: (complete: boolean) => EnquirySummary | undefined;
  showProduct: () => void;
  calls: CallRecord[];
  product: ProductPicks;
  trace: TraceSink;
}

/** A turn after login: read the message (Jev), apply it, then ask the next step. */
async function converseTurn(c: ConverseCtx): Promise<{ chips: string[]; summary?: EnquirySummary; tokens: { input: number; output: number }; costUsd: number }> {
  const { session, buyerText, deps, lang, parts } = c;
  const lead = session.lead;
  const src = deps.isqs;
  const tokens = { input: 0, output: 0 };
  let costUsd = 0;
  const planBefore = currentPlan(lead, src);
  const keyBefore = placeKey(placeOf(lead));
  c.product.current = planBefore?.label ?? null;

  const pending = c.afterLogin ? undefined : lead.pendingStep;
  const typed = clip(buyerText.trim(), 120);
  const tappedIdx = pending?.options?.findIndex((o) => o.toLowerCase() === buyerText.trim().toLowerCase()) ?? -1;
  const tapped = tappedIdx >= 0;

  // ---- read the message ----
  let read: TurnRead | null = null;
  const faqs = !c.afterLogin && !tapped && deps.faq?.size ? deps.faq.search(buyerText).slice(0, 3) : [];
  const caller = deps.jev.caller;
  if (!c.afterLogin && !tapped && caller && /\p{L}{2,}/u.test(buyerText)) {
    const candidates = c.pageEntry ? [] : productCandidates(c.ownHits ? c.hits : [], src, buyerText);
    const current = planBefore ? { label: planBefore.label, place: placeOf(lead) } : null;
    const pick: PickInput = { buyerText, lastBotText: lastBotText(session.messages), buttons: lead.lastOptions, current, candidates };
    const input: TurnInput = { pick, pendingOptions: pending?.options?.length ? pending.options : undefined, faqs };
    const req = turnRequest(caller.model, input);
    const obs = c.trace.start("jev-turn", "generation", {
      model: caller.model,
      input: { buyerMessage: buyerText, pending: pending?.kind ?? null, options: input.pendingOptions ?? [], faqs: faqs.map((f) => f.question), candidates: candidates.map((x) => x.label) },
    });
    const r = await caller.systemOne(req);
    deps.jev.recordCall(r.ms, r.ok ? undefined : r.error);
    if (r.ok) {
      read = readTurn(input, r.res, r.ms, deps.jev.minConfidence);
      const u = { input: r.res.usage?.input_tokens ?? 0, output: r.res.usage?.output_tokens ?? 0, cacheRead: 0, cacheWrite: 0 };
      const cost = costDetails(caller.model, u);
      tokens.input += u.input;
      tokens.output += u.output;
      costUsd += cost?.total ?? 0;
      const label = (d: JevDecisionLike) => (d === null || d === undefined ? null : d === "keep" ? "keep" : (candidates.find((x) => placeKey(x.place) === placeKey(d))?.label ?? d.category));
      obs.update({ output: { intent: read.intent, language: read.language, product: label(read.pick?.decision), productReason: read.pick?.reason ?? null, answer: read.answer, faq: read.faq, close: read.close }, usageDetails: usageDetails(u), ...(cost ? { costDetails: cost } : {}), metadata: { latencyMs: r.ms } });
      c.calls.push({ kind: "jev-turn", model: caller.model, inputTokens: u.input, outputTokens: u.output, latencyMs: r.ms, costUsd: cost?.total ?? null, decision: label(read.pick?.decision), reason: `${read.intent ?? "?"}${read.pick ? ` · ${read.pick.reason}` : ""}`, confidence: read.intentConfidence ?? null });
      c.product.jev = label(read.pick?.decision);
    } else {
      obs.update({ level: "WARNING", statusMessage: r.error, metadata: { latencyMs: r.ms } });
      c.calls.push({ kind: "jev-turn", model: caller.model, inputTokens: 0, outputTokens: 0, latencyMs: r.ms, costUsd: 0, error: r.error });
    }
    obs.end();
    // Short answers ("Lucknow", "6 mm") say little about the language: keep the one the chat has.
    if (read?.language && buyerText.trim().split(/\s+/).length >= 3) lead.language = read.language;
  }
  const intent: Intent = tapped ? "answer" : (read?.intent ?? (pending ? "answer" : "product"));
  // An unlawful request (a child for work, a deal without a bill): refuse, and take nothing from the message.
  const unlawful = intent === "unlawful";

  // ---- the product ----
  if (!c.afterLogin && !unlawful) {
    if (pending?.kind === "pick" && tapped) setPlace(lead, src, pending.places[tappedIdx] ?? null);
    else {
      // Product buttons are product names: tapping one names the product, it isn't an answer to keep.
      if (pending?.kind === "product" || pending?.kind === "pick") lead.lastOptions = [];
      const decided = read?.pick ? (read.pick.decision ?? undefined) : undefined;
      updateCategory(lead, src, { buyerText, page: c.pageEntry, hits: c.hits, ownHits: c.ownHits, decided });
    }
  }
  const planNow = currentPlan(lead, src);
  const productChanged = placeKey(placeOf(lead)) !== keyBefore && !!planNow;
  if (productChanged) {
    // Answers to the old product's questions don't carry over, unless it asks the same ones.
    const labels = new Set(planNow.isqs.map((q) => q.question));
    lead.specs = (lead.specs ?? []).filter((s) => labels.has(s.label));
    if (lead.details) delete lead.details.product;
  }
  if (c.afterLogin || productChanged) c.showProduct();

  // ---- apply the answer to the question asked ----
  const d = (lead.details ??= {});
  let changed = productChanged;
  let stop = false;
  let summaryAsked = false;
  /** A question or remark was added to the enquiry's notes (saved, but no reason to show the summary again). */
  let noted = false;
  const chosen = tapped ? pending!.options![tappedIdx]! : read?.answer != null && pending?.options ? (pending.options[read.answer] ?? null) : null;
  const freeText = pending && !pending.options?.length;
  const answers =
    !unlawful &&
    !!pending &&
    !productChanged &&
    (tapped || chosen !== null || intent === "answer" || (freeText && (intent === "other" || intent === "product")));
  if (pending && answers) {
    changed = true;
    switch (pending.kind) {
      case "isq": {
        const value = chosen ?? typed;
        lead.specs = [...(lead.specs ?? []).filter((s) => s.label !== pending.question), { label: pending.question, value }];
        if (!(lead.askedIsqs ?? []).includes(pending.question)) lead.askedIsqs = [...(lead.askedIsqs ?? []), pending.question];
        break;
      }
      case "quantity":
        d.quantity = parseQuantity(buyerText, planNow?.unit);
        break;
      case "buyerType":
        d.buyerType = chosen ?? (buyerKind(buyerText) || typed);
        break;
      case "firm":
        d.firm = clip(typed, 120);
        break;
      case "timeframe":
        d.timeframe = chosen ?? clip(typed, 60);
        break;
      case "city":
        d.city = cleanCity(buyerText);
        break;
      case "product":
      case "pick":
        // Not in the catalogue: the buyer's own words are the product (the team follows up).
        if (!currentPlan(lead, src) && intent !== "other") d.product = clip(typed, 200);
        break;
      case "confirm":
        if (chosen === CHANGE_DETAIL) lead.pendingStep = { kind: "change" };
        else if (chosen === ALL_CORRECT) {
          parts.push(say("allCorrect", lang(), { name: lead.name ?? "" }));
          lead.pendingStep = { kind: "done" };
          stop = true;
        } else {
          (lead.notes ??= []).push(`After the summary: ${typed}`);
          noted = true;
        }
        summaryAsked = true;
        break;
      case "change": {
        if (chosen) clearDetail(lead, chosen);
        else (lead.notes ??= []).push(`Change asked: ${typed}`);
        break;
      }
      case "done":
        break;
    }
  }

  // ---- what else the message asks ----
  if (!c.afterLogin && !tapped && !(answers && intent === "answer")) {
    switch (intent) {
      case "price": {
        const listed = c.voice ? listedPriceOf(lead, src, c.hits, deps.catalogue) : null;
        parts.push(listed ? say("priceListed", lang(), { product: currentPlan(lead, src)!.label, price: listed }) : say("price", lang()));
        break;
      }
      case "terms":
        parts.push(say("terms", lang()));
        break;
      case "contact":
        parts.push(lead.summarized ? say("contact", lang(), { mobile: mask(lead.mobile ?? "") }) : say("contactLater", lang()));
        break;
      case "unlawful":
        parts.push(say("unlawful", lang()));
        break;
      case "complaint":
        parts.push(say("complaint", lang()));
        (lead.notes ??= []).push(`Complaint: ${typed}`);
        noted = true;
        break;
      case "question":
        if (read?.faq != null && faqs[read.faq]) parts.push(faqs[read.faq]!.answer);
        else {
          parts.push(say("noted", lang()));
          (lead.notes ??= []).push(`Question: ${typed}`);
          noted = true;
        }
        break;
      case "stop":
        parts.push(say("stop", lang()));
        stop = true;
        break;
      default:
        break;
    }
  }

  // ---- the next step ----
  let chips: string[] = [];
  let summary: EnquirySummary | undefined;
  if (lead.pendingStep?.kind === "change" && summaryAsked) {
    chips = changeOptions(lead);
    lead.pendingStep = { kind: "change", options: chips };
    parts.push(say("askChange", lang()));
  } else if (!stop) {
    let step: PendingStep | "complete" = nextStep(lead, src);
    if (step !== "complete" && step.kind === "product" && read?.close.length) {
      const pick = read.close.map((label) => productCandidates(c.ownHits ? c.hits : [], src, buyerText).find((x) => x.label === label)).filter((x) => !!x);
      if (pick.length >= 2) step = { kind: "pick", options: pick.map((x) => x.label), places: pick.map((x) => x.place) };
    }
    if (step === "complete") {
      const settled = lead.pendingStep?.kind === "done" || lead.pendingStep?.kind === "confirm";
      if (settled && !changed) {
        if (!parts.length) parts.push(say("done", lang()));
        if (noted && lead.saved) c.save(false);
        step = lead.pendingStep!;
      } else {
        summary = c.save(true);
        if (summary) {
          parts.push(say("summary", lang(), { mobile: mask(lead.mobile ?? "") }));
          chips = [ALL_CORRECT, CHANGE_DETAIL];
          step = { kind: "confirm", options: chips };
        } else {
          step = { kind: "product" };
          parts.push(askText(step, planNow, lang()));
        }
      }
      lead.pendingStep = step;
    } else {
      if ((changed || noted) && lead.saved) c.save(false);
      parts.push(askText(step, currentPlan(lead, src), lang()));
      chips = step.kind === "isq" || step.kind === "pick" ? step.options : step.kind === "product" ? productButtons(deps) : (step.options ?? []);
      lead.pendingStep = { ...step, ...(step.kind === "product" ? { options: chips } : {}) } as PendingStep;
    }
  } else if ((changed || noted) && lead.saved) c.save(false);
  return { chips, summary, tokens, costUsd };
}

type JevDecisionLike = Place | "keep" | null | undefined;

/** The listed rate of the chat's current product (voice calls), from the catalogue entries for it. */
function listedPriceOf(lead: LeadState, src: IsqSource, hits: CatalogueEntry[], catalogue: Catalogue): string | null {
  const plan = currentPlan(lead, src);
  if (!plan) return null;
  const key = placeKey(placeOf(lead));
  const mine = (h: CatalogueEntry) => h.kind === "product" && !!h.price_text && placeKey(src.locate(h) ?? { category: "~" }) === key;
  return (hits.find(mine) ?? catalogue.search(plan.label, 8).find(mine))?.price_text ?? null;
}

/** Buttons for "Which product are you looking for?": the seller's own starter chips, else its first product groups (short names). */
function productButtons(deps: JevEngineDeps): string[] {
  if (deps.productChips?.length) return deps.productChips.slice(0, 4);
  const labels: string[] = [];
  for (const { place } of deps.isqs.places?.() ?? []) {
    const label = deps.isqs.plan(place.category, place.mcatId, place.cardId ?? null)?.label ?? place.category;
    if (label && label.length <= 40 && !labels.some((l) => l.toLowerCase() === label.toLowerCase())) labels.push(label);
    if (labels.length === 4) break;
  }
  return labels;
}

/** The summary rows a buyer may change. */
function changeOptions(lead: LeadState): string[] {
  const d = lead.details ?? {};
  return [
    ...(lead.specs ?? []).map((s) => s.label),
    ...(d.quantity ? ["Quantity"] : []),
    ...(d.buyerType ? ["Buying as"] : []),
    ...(d.firm && buyerKind(d.buyerType) !== "individual" ? ["Firm"] : []),
    ...(d.timeframe ? ["Time frame"] : []),
    ...(d.city ? ["Delivery city"] : []),
  ].slice(0, 8);
}

/** Clears one detail so the next step asks it again. */
function clearDetail(lead: LeadState, label: string) {
  const d = (lead.details ??= {});
  switch (label) {
    case "Quantity":
      delete d.quantity;
      return;
    case "Buying as":
      delete d.buyerType;
      delete d.firm;
      return;
    case "Firm":
      delete d.firm;
      return;
    case "Time frame":
      delete d.timeframe;
      return;
    case "Delivery city":
      delete d.city;
      return;
    default:
      lead.specs = (lead.specs ?? []).filter((s) => s.label !== label);
      lead.askedIsqs = (lead.askedIsqs ?? []).filter((q) => q !== label);
  }
}
