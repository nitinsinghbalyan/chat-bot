import Anthropic from "@anthropic-ai/sdk";
import type { Catalogue } from "./catalogue.js";
import { formatCatalogueHits } from "./catalogue.js";
import { formatFaqHits, type FaqIndex } from "./faq.js";
import { currentPlan, isqForOptions, markAsked, specQuestionsText, updateCategory, type IsqSource } from "./isqTracker.js";
import { config } from "./config.js";
import { llmKey } from "./llmKey.js";
import type { CatalogueEntry } from "./crawler.js";
import { OutputFilter, REPLACEMENTS, type Intervention } from "./guardrails.js";
import type { KnowledgeBase } from "./kb.js";
import { renderUserPrompt, voiceRules } from "./prompts.js";
import type { JevService } from "./jev.js";
import type { CallRecord, ProductPicks } from "./productPick.js";
import type { Session } from "./session.js";
import type { MediaCard } from "./media.js";
import { asksContact, soundsHindi, specQuestion } from "./voiceWords.js";
import { describeLeadStatus, executeTool, toolDefinitions, voiceToolDefinitions, type EnquirySummary, type LeadSink, type MediaSharer, type PreviousLead, type QuoteMaker } from "./tools.js";
import { costDetails, noTracing, OTP_MASK, usageDetails, type Observation, type TraceSink } from "./tracing.js";

export type AskFor = "mobile" | "otp" | "name" | null;

export interface ChatDeps {
  client: Anthropic;
  kb: KnowledgeBase;
  catalogue: Catalogue;
  systemPrompt: string;
  /** The seller's per-turn persona instruction, added to every buyer turn. */
  sellerInstructions?: string;
  /** Resolves share_media calls to cards (product cards, photos, videos, PDFs). */
  shareMedia?: MediaSharer;
  /** Where verified leads go (the database in production). */
  saveLead: LeadSink;
  /** This seller's last lead from a mobile in another chat (a returning buyer). */
  previousLead?: PreviousLead;
  /** Records sentences the output guardrails replaced. */
  logGuardrail?: (sessionId: string, interventions: Intervention[]) => void;
  model?: string;
  /** Records observations (search, Claude calls, tools, guardrails) under the current Langfuse trace. */
  trace?: TraceSink;
  /** The common FAQ rows that apply to this seller, searched per buyer message. */
  faq?: FaqIndex | null;
  /** The seller's ISQs per category (KB JSON sellers): the server picks the chat's category each turn. */
  isqs?: IsqSource | null;
  /** Jev product pick (src/jev.ts): when on and sure, it decides the chat's product; off by default. */
  jev?: JevService | null;
  /** Voice calls: stores a quotation (share_quotation) and returns its PDF card. */
  makeQuote?: QuoteMaker;
}

export interface TurnCallbacks {
  onText?: (text: string) => void;
  /** The reply's buttons, as soon as show_options has run (a call reads them out at once, not after the turn). */
  onChips?: (chips: string[]) => void;
}

/** On a call Jev may hold up the first word at most this long (mode On); in Shadow it never does. */
export const VOICE_JEV_WAIT_MS = 800;

export interface TurnResult {
  text: string;
  askFor: AskFor;
  /** Reply buttons to show under the message (from show_options). */
  chips: string[];
  /** Media cards to show under the message (from share_media). */
  cards: MediaCard[];
  interventions: Intervention[];
  usage: { input: number; output: number; cacheRead: number; cacheWrite: number };
  /** What this turn's Claude calls cost in USD (all rounds, failed ones included). */
  costUsd: number;
  /** False when a call used a model without a known price; costUsd then leaves it out. */
  costKnown: boolean;
  /** The enquiry summary card to show (from save_lead with complete set). */
  summary?: EnquirySummary;
  /** The machine category whose ISQs this turn used, and their source, for the trace. */
  isq?: { category: string; source: string; mcat?: string; mcatId?: string };
  /** save_lead outcomes this turn, for trace scores. */
  leadEvents?: Array<"captured" | "updated">;
  /** True when the buyer got a canned reply (API error, refusal or empty answer). */
  fallbackReply?: boolean;
  /** Every model call in this turn (Claude rounds, Jev, the comparison pick), for test chats' debug block. */
  calls?: CallRecord[];
  /** The product each picker chose this turn (test chats compare them). */
  product?: ProductPicks;
}

const MAX_TOOL_ROUNDS = 4;
export const MAX_HISTORY_TURNS = 40;

/** The rules for a voice call (prompts/voice.md, docs/VOICE.md), added to each turn of a call as an operator note. */
export const VOICE_NOTE = voiceRules();

/** The listed prices of the catalogue entries this chat has seen: the only amounts a voice reply may say. */
export const listedPrices = (session: Session): string[] => [...session.seenCatalogue.values()].map((e) => e.price_text ?? "").filter(Boolean);

/**
 * Writes the prompt cache a call's turns read (the voice tools + the seller's system prompt), so the buyer's
 * first spoken turn doesn't pay the cold write (6 s on a 48k-token prompt). `max_tokens: 0` runs only the
 * prefill: nothing is generated or billed as output. Same model, tools, system and effort as `runTurn`'s
 * rounds, with the breakpoint on the system prompt (not on the placeholder message), or the turn won't hit it.
 */
export async function warmCache(client: Anthropic, systemPrompt: string, model = config.BOT_MODEL): Promise<{ cacheRead: number; cacheWrite: number }> {
  const r = await client.beta.messages.create({
    model,
    max_tokens: 0,
    system: [{ type: "text", text: systemPrompt, cache_control: { type: "ephemeral" } }],
    messages: [{ role: "user", content: "warmup" }],
    tools: voiceToolDefinitions,
    tool_choice: { type: "auto" },
    output_config: { effort: config.BOT_EFFORT },
  }).catch((err: unknown) => {
    llmKey.failed(err);
    throw err;
  });
  llmKey.ok();
  return { cacheRead: r.usage.cache_read_input_tokens ?? 0, cacheWrite: r.usage.cache_creation_input_tokens ?? 0 };
}

export const FALLBACK_REPLY =
  "Sorry, I'm having trouble answering right now. You can leave your mobile number and our team will get back to you.";
const REFUSAL_REPLY = "Sorry, I can't help with that here. I'm happy to help with any of our products or pass your enquiry to our team.";
export const LIMIT_REPLY = "This chat has become quite long. Please refresh the page to start a new chat, or leave your mobile number and our team will get back to you.";

export function retrieve(
  session: Session,
  catalogue: Catalogue,
  buyerText: string,
  page?: CatalogueEntry | null,
  trace: TraceSink = noTracing,
  forTrace: (t: string) => string = (t) => t,
): { hits: CatalogueEntry[]; ownHits: boolean } {
  const obs = trace.start("catalogue-search", "retriever", { input: { query: forTrace(buyerText), currentPage: page?.url ?? null } });
  let hits = catalogue.search(buyerText);
  const ownHits = hits.length > 0;
  let query = buyerText;
  // Follow-ups like "what is its price?" don't name the machine, so fall back to the last product query.
  if (hits.length === 0 && session.lastQuery) hits = catalogue.search((query = `${session.lastQuery} ${buyerText}`));
  else if (hits.length) session.lastQuery = buyerText;
  // The page the buyer is looking at is always relevant ("is this available in 3 m?").
  if (page) hits = [page, ...hits.filter((h) => h.url !== page.url)].slice(0, 4);
  for (const h of hits) session.seenCatalogue.set(h.url, h);
  obs.update({
    output: hits.map((h) => ({ title: h.title, id: h.slug, kind: h.kind, currentPage: h.url === page?.url || undefined })),
    metadata: { searchedFor: forTrace(query), usedLastQuery: query !== buyerText, catalogueSize: catalogue.size },
  });
  obs.end();
  return { hits, ownHits };
}

/**
 * The history plus the buyer's new turn. When the last turn ended right after show_options, the
 * history ends with the tool results (a user message); the buyer's text is added to that message,
 * after the results, so user and assistant turns keep alternating.
 */
export function withBuyerTurn(history: Anthropic.Beta.BetaMessageParam[], userContent: string): Anthropic.Beta.BetaMessageParam[] {
  const text = { type: "text" as const, text: userContent };
  const last = history.at(-1);
  if (last?.role === "user" && Array.isArray(last.content) && last.content.every((b) => b.type === "tool_result")) {
    return [...history.slice(0, -1), { role: "user", content: [...last.content, text] }];
  }
  return [...history, { role: "user", content: [text] }];
}

/** The OTP the buyer typed never goes into a trace. */
function maskOtpBlocks(content: unknown[]): unknown[] {
  return content.map((b: any) => (b?.type === "tool_use" && b.name === "verify_otp" ? { ...b, input: { otp: OTP_MASK } } : b));
}

/** Haiku models have no server-side refusal fallback: with `fallbacks` a declined turn stays declined, so it isn't sent. */
export const hasServerFallback = (model: string): boolean => !model.startsWith("claude-haiku");

/** Claude's content for the trace: text and tool calls; empty thinking blocks (the default display) left out. */
const traceOutput = (content: Anthropic.Beta.BetaContentBlock[]) =>
  maskOtpBlocks(content.filter((b) => !(b.type === "thinking" && !b.thinking) && b.type !== "redacted_thinking"));

function askForAfterTurn(session: Session, text: string): AskFor {
  switch (session.lead.stage) {
    case "otp_sent":
      return "otp";
    case "verified":
      return "name";
    case "none":
    case "locked":
      return /\b(mobile|phone|contact)\s*(number|no\.?)\b|मोबाइल|મોબાઇલ/i.test(text) && /\?|share|enter|type|provide|bata|batao|aapo/i.test(text) ? "mobile" : null;
    default:
      return null;
  }
}

function correctionNote(interventions: Intervention[]): string {
  const rules = [...new Set(interventions.map((i) => i.rule))];
  return `Part of your previous reply was replaced before the buyer saw it because it broke a guardrail (${rules.join(", ")}). The buyer saw instead: "${rules
    .map((r) => REPLACEMENTS[r])
    .join(" ")}". Stay within the guardrails and do not repeat the removed content.`;
}

/**
 * Runs one buyer turn: retrieve catalogue context, call Claude with streaming, run any tool calls,
 * and stream guardrail-filtered text back through `onText`.
 */
/** The text of the bot's last reply in the history (for Jev: an answer to it isn't a product). */
function lastBotText(messages: Session["messages"]): string | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.role !== "assistant") continue;
    const text = typeof m.content === "string" ? m.content : m.content.map((b) => (b.type === "text" ? b.text : "")).join(" ");
    if (text.trim()) return text.trim();
  }
  return undefined;
}

export async function runTurn(
  session: Session,
  buyerText: string,
  deps: ChatDeps,
  cb: TurnCallbacks = {},
  opts: { pageUrl?: string; pageEntry?: CatalogueEntry | null; compare?: boolean; voice?: boolean; listedPrices?: boolean } = {},
): Promise<TurnResult> {
  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const calls: CallRecord[] = [];
  const product: ProductPicks = {};
  // `calls` and `product` go with every result, so a failed or refused turn still shows what ran.
  const cost = { costUsd: 0, costKnown: true, calls, product };
  if (session.turns >= MAX_HISTORY_TURNS) {
    cb.onText?.(LIMIT_REPLY);
    return { text: LIMIT_REPLY, askFor: "mobile", chips: [], cards: [], interventions: [], usage, ...cost };
  }

  const trace = deps.trace ?? noTracing;
  // A call: the mobile first without an OTP, then the need, its spec questions, quantity, time frame and city (tools.ts).
  // A chat can start a call and go back to typing, so the channel is set for each turn.
  if (opts.voice) {
    session.lead.channel = "voice";
    session.lead.called = true;
    // A number typed in the chat but never verified: a call has no OTP, so it asks for the mobile again (save_mobile).
    if (session.lead.stage === "otp_sent" || session.lead.stage === "locked") {
      session.lead.stage = "none";
      session.lead.mobile = undefined;
      session.lead.otpAttempts = 0;
    }
  } else if (session.lead.channel) session.lead.channel = undefined;
  // Listed rates are said only on a call, and only while the seller's "Say listed price on calls" switch is on.
  const sayPrices = !!opts.voice && opts.listedPrices !== false;
  const leadStageBefore = session.lead.stage;
  // While an OTP is expected, the buyer's message is the code: keep it out of the trace.
  const traceText = (t: string) => (leadStageBefore === "otp_sent" ? t.split(buyerText).join(OTP_MASK) : t);
  const { hits, ownHits } = retrieve(session, deps.catalogue, buyerText, opts.pageEntry, trace, traceText);
  // The chat's machine category, and only its spec questions for the bot.
  const isqs = deps.isqs ?? null;
  let decided: Awaited<ReturnType<JevService["decide"]>>;
  if (isqs && deps.jev && !opts.pageEntry) {
    const jev = deps.jev;
    const ask = (lead: Session["lead"], rec = { calls, picks: product }) => jev.decide({ lead, src: isqs, buyerText, hits, ownHits, lastBotText: lastBotText(session.messages), trace, compare: opts.compare, ...rec });
    if (!opts.voice) decided = await ask(session.lead);
    // A call never waits for a pick that isn't used (Shadow): it is still asked, traced and counted, on a
    // copy of the lead; it finishes after this turn, so it stays out of the turn's own records.
    else if (jev.mode() === "shadow") void ask(structuredClone(session.lead), { calls: [], picks: {} }).catch(() => {});
    // Mode On: the word rules decide when Jev is slower than a caller should wait.
    else if (jev.mode() === "on") {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<undefined>((r) => {
        timer = setTimeout(() => r(undefined), VOICE_JEV_WAIT_MS);
      });
      decided = await Promise.race([ask(session.lead), late]).finally(() => clearTimeout(timer));
    }
  }
  if (isqs) updateCategory(session.lead, isqs, { buyerText, page: opts.pageEntry, hits, ownHits, decided });
  const plan = () => (isqs ? currentPlan(session.lead, isqs) : null);
  const turnPlan = plan();
  product.used = turnPlan?.label ?? null;
  let faqHits: ReturnType<FaqIndex["search"]> = [];
  if (deps.faq?.size && leadStageBefore !== "otp_sent") {
    const obs = trace.start("faq-search", "retriever", { input: { query: buyerText }, metadata: { faqRows: deps.faq.size } });
    faqHits = deps.faq.search(buyerText);
    obs.update({ output: faqHits.map((r) => r.question) });
    obs.end();
  }
  const userContent = renderUserPrompt({
    currentPage: opts.pageEntry ? `${opts.pageEntry.title} (${opts.pageEntry.url})` : undefined,
    leadStatus: describeLeadStatus(session.lead, isqs),
    catalogue: formatCatalogueHits(hits, { listedPrices: sayPrices }),
    buyerMessage: buyerText,
    operatorNotes: opts.voice ? [...session.pendingNotes, VOICE_NOTE] : session.pendingNotes,
    sellerInstructions: deps.sellerInstructions,
    faq: formatFaqHits(faqHits),
    specQuestions: turnPlan ? specQuestionsText(turnPlan, session.lead.askedIsqs) : undefined,
  });

  // Work on a copy so a failed or refused turn leaves the stored history untouched.
  const messages = withBuyerTurn(session.messages, userContent);

  const filter = new OutputFilter({
    // Guardrail 1: the bot never states a price, so no amount is ever allowed through; on a voice
    // call only the seller's listed rates may be said (as indicative).
    allowedPrices: sayPrices ? listedPrices(session) : [],
    allowedPhones: [...deps.kb.allowedPhones, ...(session.lead.mobile ? [session.lead.mobile] : [])],
    allowedDomains: deps.kb.allowedDomains,
  });

  let shown = "";
  let chips: string[] = [];
  let summary: EnquirySummary | undefined;
  const leadEvents: Array<"captured" | "updated"> = [];
  let gen: Observation | null = null;
  let roundInput: unknown = [{ role: "user", content: traceText(userContent) }];
  const cards: MediaCard[] = [];
  const emit = (t: string) => {
    if (!t) return;
    shown += t;
    cb.onText?.(t);
  };

  try {
    for (let round = 0; round <= MAX_TOOL_ROUNDS; round++) {
      const model = deps.model ?? config.BOT_MODEL;
      // Only this round's new messages: the history is in earlier traces, the system prompt is referenced by version.
      gen = trace.start(`claude round ${round + 1}`, "generation", {
        model,
        modelParameters: { effort: config.BOT_EFFORT, max_tokens: 2048, tool_choice: "auto" },
        input: roundInput,
        metadata: { round: round + 1, historyMessages: messages.length - 1 },
      });
      const started = Date.now();
      let firstTokenAt: number | null = null;
      const stream = deps.client.beta.messages.stream({
        model,
        max_tokens: 2048,
        system: [{ type: "text", text: deps.systemPrompt, cache_control: { type: "ephemeral" } }],
        // Auto-cache the conversation prefix as well, so long chats stay cheap.
        cache_control: { type: "ephemeral" },
        messages,
        tools: session.lead.channel === "voice" ? voiceToolDefinitions : toolDefinitions,
        tool_choice: { type: "auto" },
        output_config: { effort: config.BOT_EFFORT },
        ...(config.BOT_FALLBACKS && hasServerFallback(model) ? { betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" as const } : {}),
      });

      let blockIsText = false;
      for await (const event of stream) {
        if (event.type === "content_block_start") {
          blockIsText = event.content_block.type === "text";
          if (blockIsText && shown && !/\s$/.test(shown)) emit("\n");
        } else if (event.type === "content_block_delta" && event.delta.type === "text_delta") {
          firstTokenAt ??= Date.now();
          emit(filter.push(event.delta.text));
        } else if (event.type === "content_block_stop" && blockIsText) {
          emit(filter.flush());
          blockIsText = false;
        }
      }
      const final = await stream.finalMessage();
      llmKey.ok();
      const latencyMs = Date.now() - started;
      const firstTokenMs = firstTokenAt === null ? null : firstTokenAt - started;
      emit(filter.flush());
      const callUsage = {
        input: final.usage.input_tokens,
        output: final.usage.output_tokens,
        cacheRead: final.usage.cache_read_input_tokens ?? 0,
        cacheWrite: final.usage.cache_creation_input_tokens ?? 0,
      };
      usage.input += callUsage.input;
      usage.output += callUsage.output;
      usage.cacheRead += callUsage.cacheRead;
      usage.cacheWrite += callUsage.cacheWrite;
      // final.model is the model that actually answered (a server-side fallback can switch it).
      const served = final.model || model;
      const fellBack = final.content.some((b) => (b as { type: string }).type === "fallback");
      const callCost = costDetails(served, callUsage);
      if (callCost) cost.costUsd += callCost.total;
      else cost.costKnown = false;
      calls.push({ kind: "reply", model: served, round: round + 1, inputTokens: callUsage.input, outputTokens: callUsage.output, cacheRead: callUsage.cacheRead, cacheWrite: callUsage.cacheWrite, latencyMs, firstTokenMs, costUsd: callCost?.total ?? null });
      gen.update({
        model: served,
        output: traceOutput(final.content),
        usageDetails: usageDetails(callUsage),
        costDetails: callCost,
        ...(firstTokenAt !== null ? { completionStartTime: new Date(firstTokenAt) } : {}),
        metadata: { stop_reason: final.stop_reason, requestedModel: model, fallback: fellBack || served !== model, latencyMs, firstTokenMs },
        ...(final.stop_reason === "refusal" ? { level: "WARNING" as const, statusMessage: "Claude declined (refusal)" } : {}),
      });
      gen.end();
      gen = null;

      if (final.stop_reason === "refusal") {
        // Never run tools from a refused turn, and don't keep it in history.
        const canned = !shown.trim();
        if (canned) emit(REFUSAL_REPLY);
        return { text: shown, askFor: null, chips: [], cards: [], interventions: filter.interventions, usage, ...cost, leadEvents, fallbackReply: canned };
      }

      // Append-only: keep the model's content exactly as returned (thinking blocks included).
      messages.push({ role: "assistant", content: final.content });

      const toolUses = final.content.filter((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === "tool_use");
      if (final.stop_reason !== "tool_use" || toolUses.length === 0) break;
      if (round === MAX_TOOL_ROUNDS) {
        if (!shown.trim()) emit(FALLBACK_REPLY);
        break;
      }

      const results: Anthropic.Beta.BetaToolResultBlockParam[] = toolUses.map((tu) => {
        const savedBefore = session.lead.saved ?? session.lead.stage === "captured";
        const tool = trace.start(tu.name, "tool", { input: tu.name === "verify_otp" ? { otp: OTP_MASK } : tu.input });
        // save_lead also sets the chat's product from the named one and marks the questions it answers (tools.ts).
        let r = executeTool(session, tu.name, tu.input, {
          saveLead: deps.saveLead,
          pageUrl: opts.pageUrl,
          shareMedia: deps.shareMedia,
          isqs,
          previousLead: deps.previousLead,
          catalogue: deps.catalogue,
          sayPrices,
          makeQuote: deps.makeQuote,
        });
        if (r.ui?.chips && !r.isError) {
          const isq = isqForOptions(plan(), r.ui.chips);
          // On a call, buttons go only with a question about them: not while the reply asks for the
          // name or number, nor before the name is known (the spec questions come after it). Not shown,
          // so not marked asked: the next turn still asks it.
          if (opts.voice && (asksContact(shown) || (!shown.trim() && !session.lead.name))) {
            r = { content: "Not shown: buttons never go with a name or number question, and the specification questions come after the name and the product. Ask your question now, in words, with no buttons.", isError: true };
          } else {
            chips = r.ui.chips;
            // The model showed a spec's buttons but wrote no question: the call asks it itself, by the spec's
            // name with its options, so the options are never said on their own and no other model call is
            // needed. Other buttons (time frame, "All correct") wait for the model's own words.
            if (opts.voice && !shown.trim() && isq) {
              const lang = session.lead.details?.language ?? session.lead.language;
              const hinglish = lang ? lang === "hinglish" || lang === "hindi" : soundsHindi(buyerText);
              emit(specQuestion(isq.question, r.ui.chips, hinglish));
            }
            if (isq) r = { ...r, content: `${r.content} (Asked: ${isq.question}: ${r.ui.chips.join(", ")}.)` };
            cb.onChips?.(r.ui!.chips!);
          }
        }
        if (r.ui?.summary) summary = r.ui.summary;
        // save_mobile on a call: the reply may read the buyer's own number back.
        if (session.lead.mobile) filter.allowPhone(session.lead.mobile);
        // find_products / share_quotation on a call: the listed prices they looked up may now be said.
        if (sayPrices && r.allowPrices?.length) filter.allowPrices(r.allowPrices);
        if (r.ui?.cards) for (const c of r.ui.cards) if (cards.length < 12 && !cards.some((x) => x.url === c.url && x.type === c.type)) cards.push(c);
        if (tu.name === "save_lead" && !r.isError) leadEvents.push(savedBefore ? "updated" : "captured");
        tool.update({
          output: { result: r.content, ...(r.ui?.chips ? { chips: r.ui.chips } : {}), ...(r.ui?.cards ? { cards: r.ui.cards.map((c) => `${c.type}: ${c.title}`) } : {}), ...(r.ui?.summary ? { summary: r.ui.summary } : {}) },
          metadata: { leadStage: session.lead.stage },
          ...(r.isError ? { level: "ERROR" as const, statusMessage: r.content.slice(0, 200) } : {}),
        });
        tool.end();
        return { type: "tool_result", tool_use_id: tu.id, content: r.content, is_error: r.isError };
      });
      messages.push({ role: "user", content: results });
      roundInput = results;
      // A question plus its reply buttons is a complete reply: end the turn now instead of making
      // another Claude call, so the chips show straight away. The tool results stay in history and
      // the buyer's next message joins them (see withBuyerTurn).
      if (shown.trim() && toolUses.every((tu) => tu.name === "show_options") && results.every((r) => !r.is_error)) break;
      // On a call the buttons are read out as soon as show_options runs, so a question spoken with its
      // buttons ends the turn even when other tools ran beside it (save_lead, share_media): another model
      // call would only hold up the buyer's next answer. A summary turn still gets its closing words.
      if (opts.voice && shown.trim() && toolUses.some((tu) => tu.name === "show_options") && results.every((r) => !r.is_error) && !summary) break;
    }
  } catch (err) {
    logApiError(err);
    llmKey.failed(err);
    gen?.update({ level: "ERROR", statusMessage: apiErrorMessage(err) });
    gen?.end();
    const canned = !shown.trim();
    if (canned) emit(FALLBACK_REPLY);
    // A save_lead that already ran still shows its summary.
    return { text: shown, askFor: "mobile", chips: [], cards: [], interventions: filter.interventions, usage, ...cost, leadEvents, fallbackReply: canned, summary };
  }

  const canned = !shown.trim();
  if (canned) emit(FALLBACK_REPLY);

  session.messages = messages;
  session.turns++;
  session.pendingNotes = filter.interventions.length ? [correctionNote(filter.interventions)] : [];
  if (filter.interventions.length) {
    const g = trace.start("output-guardrails", "guardrail", {
      input: filter.interventions.map((i) => ({ rule: i.rule, removed: i.original })),
      output: filter.interventions.map((i) => REPLACEMENTS[i.rule]),
      level: "WARNING",
      statusMessage: [...new Set(filter.interventions.map((i) => i.rule))].join(", "),
    });
    g.end();
    (deps.logGuardrail ?? ((id, iv) => console.warn(`[guardrail] ${id}`, iv.map((i) => i.rule).join(","))))(session.id, filter.interventions);
  }
  const askFor = askForAfterTurn(session, shown);
  // The question the buttons belong to counts as asked only when they stay (not with a name, number or OTP question).
  if (chips.length && !askFor && !(opts.voice && asksContact(shown))) markAsked(session.lead, plan(), chips);
  else if (opts.voice && asksContact(shown)) chips = [];
  // Buttons only make sense when the buyer isn't being asked for a mobile number, OTP or name.
  const used = plan();
  const isq = used ? { category: used.category, source: used.source, ...(used.mcat ? { mcat: used.mcat } : {}), ...(used.mcatId ? { mcatId: used.mcatId } : {}) } : undefined;
  return { text: shown, askFor, chips: askFor ? [] : chips, cards, interventions: filter.interventions, usage, ...cost, leadEvents, fallbackReply: canned, summary, isq };
}

function apiErrorMessage(err: unknown): string {
  if (err instanceof Anthropic.APIError) return `${err.constructor.name} ${err.status ?? ""}: ${err.message}`.slice(0, 300);
  return err instanceof Error ? `${err.name}: ${err.message}`.slice(0, 300) : String(err).slice(0, 300);
}

function logApiError(err: unknown) {
  if (err instanceof Anthropic.RateLimitError) console.error("[claude] rate limited", err.message);
  else if (err instanceof Anthropic.AuthenticationError) console.error("[claude] authentication failed - check ANTHROPIC_API_KEY");
  else if (err instanceof Anthropic.BadRequestError) console.error("[claude] bad request", err.message);
  else if (err instanceof Anthropic.APIError) console.error(`[claude] API error ${err.status}`, err.message);
  else console.error("[claude] unexpected error", err);
}
