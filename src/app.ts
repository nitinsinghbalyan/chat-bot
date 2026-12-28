import { createHash, randomBytes, randomUUID } from "node:crypto";
import type Anthropic from "@anthropic-ai/sdk";
import express, { type NextFunction, type Request, type Response } from "express";
import { runTurn, warmCache, type TurnResult } from "./claude.js";
import { llmKey } from "./llmKey.js";
import { engineSetting, isReplyEngine, runJevTurn, type ReplyEngine } from "./jevEngine.js";
import { mountVoice, voiceAgentSetting, voicePriceSetting } from "./voice.js";
import { VoiceAgents } from "./voiceAgent.js";
import { buildCommit, config, paths } from "./config.js";
import { hashBotKey, looksLikeBotKey } from "./botKeys.js";
import type { CatalogueEntry } from "./crawler.js";
import type { BotKey, ChatDb } from "./db.js";
import { checkInput, RateLimiter } from "./guardrails.js";
import type { SellerContext, SellerRegistry } from "./sellers.js";
import { chatSessionId, type Session, type SessionStore } from "./session.js";
import { mountAdmin } from "./admin.js";
import { isJevMode, JevClient, JevService, JEV_MODE_SETTING } from "./jev.js";
import { ClaudeProductPicker } from "./productPick.js";
import { importRun } from "./chatImport.js";
import { validateSystemTemplate } from "./prompts.js";
import { activeVersionId, applyNewerBuiltIn, applyNewerBuiltInPersonas, COMMON_SCOPE, recordStartupVersions, sellerScope } from "./promptVersions.js";
import { maskMobile, noTracing, OTP_MASK, type Tracing } from "./tracing.js";
import { shareMedia } from "./shareMedia.js";
import { quotationPdf, quoteNumber, type Quotation } from "./quotation.js";
import type { FaqStore } from "./faq.js";
import type { IsqSource, Place } from "./isqTracker.js";
import { planFor } from "./cardQuestions.js";
import { normalizeMobile, type EnquirySummary, type QuoteDraft } from "./tools.js";
import { aboutPage, callPage, categoryPage, contactPage, directoryPage, notFoundPage, productPage, productsPage, searchPage, sellerHomePage } from "./site/pages.js";
import { callNumberFor, callNumberSetting } from "./callNumbers.js";
import { mountSarvam, Sarvam } from "./sarvam.js";
import { mountWhatsApp, WhatsApp } from "./whatsapp.js";

export interface AppDeps {
  client: Anthropic;
  sellers: SellerRegistry;
  sessions: SessionStore;
  db: ChatDb;
  /** Re-crawls one seller's sitemap into their catalogue (wired to the crawler in server.ts). */
  recrawl?: (seller: SellerContext) => Promise<void>;
  /** Fallback origins allowed for every seller, in addition to each seller's own `allowedOrigins`. */
  allowedOrigins?: string[];
  adminPassword?: string;
  /** Langfuse tracing (see src/tracing.ts); off by default. */
  tracing?: Tracing;
  /** The common FAQ (see src/faq.ts). */
  faq?: FaqStore;
  /** DATA_DIR, for the admin backup and restore. Default: paths.data. */
  dataDir?: string;
  /** Restarts the server (after a restore is staged). */
  restart?: () => void;
  /** Jev product pick (tests inject a fake); default: built from JEV_* settings, mode stored in the db. */
  jev?: JevService;
  /** The voice channel's calls to ElevenLabs (tests inject a fake). */
  voiceFetch?: typeof fetch;
  /** Default: ELEVENLABS_API_KEY. */
  elevenLabsApiKey?: string;
  /** Default 900 ms. */
  voiceFillerAfterMs?: number;
  /** How long the call page's `/ui?after=` waits for a newer turn (default 15 s). */
  voiceUiWaitMs?: number;
  /** How long after a call ends its ElevenLabs timings are read (default 20 s). */
  voiceMetricsAfterMs?: number;
  /** Sarvam Voice Agents (tests pass one with a fake fetch); default: built from SARVAM_* settings. */
  sarvam?: Sarvam;
  /** WhatsApp sends during Sarvam calls (tests pass one with a fake AiSensy); default: built from AISENSY_* settings. */
  whatsapp?: WhatsApp;
}

const SESSION_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

export function createApp(deps: AppDeps) {
  const { sellers, db, sessions } = deps;
  const tracing = deps.tracing ?? noTracing;
  const globalOrigins = deps.allowedOrigins ?? config.ALLOWED_ORIGINS;
  const adminPassword = deps.adminPassword ?? config.ADMIN_PASSWORD;

  const perSession = new RateLimiter(15, 60_000);
  const perIp = new RateLimiter(60, 60_000);
  const busy = new Set<string>();

  // The common system prompt and guardrails edited in admin apply to every seller.
  {
    const system = db.getPlatformPrompt("system")?.value;
    const guardrails = db.getPlatformPrompt("guardrails")?.value;
    const systemOk = system !== undefined && validateSystemTemplate(system).length === 0;
    if (system !== undefined && !systemOk) console.error("[prompts] the saved common system prompt is invalid; using prompts/system.md");
    if (systemOk || guardrails) sellers.setCommonPrompts({ ...(systemOk ? { system } : {}), ...(guardrails ? { guardrails } : {}) });
  }

  // Brand personas saved in admin live in the database, so they survive restarts and redeploys.
  for (const s of sellers.list()) {
    const p = db.getPrompts(s.config.slug);
    if (p.system || p.user) sellers.setPersona(s.config.slug, p);
  }

  // Version history: record shipped defaults that changed with this deploy, and older edits.
  recordStartupVersions(db, sellers);
  // A deploy that ships a new built-in common prompt applies it over an older edit (kept in the history).
  const replaced = applyNewerBuiltIn(db, sellers);
  if (replaced.length) console.log(`[prompts] new built-in ${replaced.join(" and ")} applied over the saved edit (restore it from /admin/prompts if needed)`);
  for (const slug of applyNewerBuiltInPersonas(db, sellers)) console.log(`[prompts] new built-in persona applied for ${slug} over the saved one (restore it from its persona page if needed)`);

  const jev =
    deps.jev ??
    new JevService({
      caller: config.JEV_API_KEY ? new JevClient({ apiKey: config.JEV_API_KEY, model: config.JEV_MODEL, baseUrl: config.JEV_BASE_URL, timeoutMs: config.JEV_TIMEOUT_MS }) : null,
      mode: () => {
        const m = db.getSetting(JEV_MODE_SETTING);
        return isJevMode(m) ? m : "off";
      },
      minConfidence: config.JEV_MIN_CONFIDENCE,
      comparer: config.PICK_COMPARE_MODEL ? new ClaudeProductPicker(deps.client, config.PICK_COMPARE_MODEL, config.PICK_COMPARE_TIMEOUT_MS) : null,
    });

  /** The seller's reply engine: Jev (no LLM) when chosen on /admin and it can run (KB JSON seller, Jev key), else Haiku. */
  const engineFor = (seller: SellerContext): ReplyEngine => {
    const v = db.getSetting(engineSetting(seller.config.slug));
    return isReplyEngine(v) && v === "jev" && seller.uploaded && jev.hasKey ? "jev" : "haiku";
  };

  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", config.TRUST_PROXY);
  // Chat requests are small; the admin KB upload has its own, larger limit.
  // The voice channel's Custom LLM gets the whole call each turn, so it parses its own, larger body first.
  const voiceAgents = new VoiceAgents({ fetch: deps.voiceFetch, apiKey: deps.elevenLabsApiKey });
  mountVoice(app, { sellers, db, sessions, chatTurn, apiCaller: (req, res) => apiCaller(req, res), originAllowed: (req, seller) => originAllowed(req, seller), fetch: deps.voiceFetch, apiKey: deps.elevenLabsApiKey, fillerAfterMs: deps.voiceFillerAfterMs, uiWaitMs: deps.voiceUiWaitMs, metricsAfterMs: deps.voiceMetricsAfterMs, agents: voiceAgents, warm: async (seller) => (engineFor(seller) === "haiku" ? warmCache(deps.client, seller.systemPrompt) : null) });
  // Sarvam's webhooks parse their own bodies (the landline one is signed over the raw bytes).
  const sarvam = deps.sarvam ?? new Sarvam({ sellers, db, originAllowed: (req, seller) => originAllowed(req, seller) });
  mountSarvam(app, sarvam);
  if (!deps.sarvam) sarvam.start();
  const whatsapp = deps.whatsapp ?? new WhatsApp({ sellers, db, sarvam });
  mountWhatsApp(app, whatsapp);
  app.use("/api", express.json({ limit: "16kb" }));

  const sameHost = (req: Request, url: string | undefined): boolean => {
    if (!url) return false;
    try {
      return new URL(url).host === req.headers.host;
    } catch {
      return false;
    }
  };

  /** This platform's own pages may call the API for any seller; other sites only for sellers that list them. */
  function originAllowed(req: Request, seller?: SellerContext): boolean {
    const origin = req.headers.origin;
    if (!origin) return true;
    if (sameHost(req, origin) || globalOrigins.includes(origin)) return true;
    if (seller) return seller.config.allowedOrigins.some((o) => o.replace(/\/$/, "") === origin);
    return sellers.list().some((s) => s.config.allowedOrigins.some((o) => o.replace(/\/$/, "") === origin));
  }

  function cors(req: Request, res: Response, next: NextFunction) {
    const origin = req.headers.origin;
    if (origin && originAllowed(req)) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Vary", "Origin");
      res.setHeader("Access-Control-Allow-Methods", "POST, GET, OPTIONS");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type");
    }
    if (req.method === "OPTIONS") {
      res.sendStatus(originAllowed(req) ? 204 : 403);
      return;
    }
    next();
  }

  // The simulator API is called server to server (or from any site) with a key, so any origin may call it.
  app.use("/api/v1", (req, res, next) => {
    if (req.headers.origin) {
      res.setHeader("Access-Control-Allow-Origin", "*");
      res.setHeader("Access-Control-Allow-Methods", "POST, GET, OPTIONS");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-Bot-Key");
    }
    if (req.method === "OPTIONS") {
      res.sendStatus(204);
      return;
    }
    next();
  });
  app.use("/api", (req, res, next) => (req.path.startsWith("/v1/") ? next() : cors(req, res, next)));

  // Which build is running, so a deploy can be confirmed from outside (see buildCommit).
  const build = { commit: buildCommit(), startedAt: new Date().toISOString() };
  app.get("/health", (_req, res) => {
    res.json({
      ok: true,
      build,
      model: config.BOT_MODEL,
      // Anthropic refusing ANTHROPIC_API_KEY (every reply is then the canned fallback); the key never shows.
      ...(llmKey.rejectedAt !== null ? { llm: { keyRejected: true } } : {}),
      jev: { mode: jev.mode(), key: jev.hasKey, model: jev.model },
      // Whether calls can start: the ElevenLabs key is set (never its value), and which sellers have an agent id.
      voice: { key: !!(deps.elevenLabsApiKey ?? config.ELEVENLABS_API_KEY), agents: sellers.list().filter((s) => !!db.getSetting(voiceAgentSetting(s.config.slug))).map((s) => s.config.slug), notUsingBot: [...voiceAgents.notUsingBot], ...(voiceAgents.keyRejectedAt !== null ? { keyRejected: true, keyProblem: voiceAgents.keyProblem?.kind ?? "invalid" } : {}) },
      // Sarvam agents: whether the key is set (never its value), which sellers have an agent, and a refused key.
      sarvam: { key: !!sarvam.apiKey, sellers: sellers.list().filter((s) => !!sarvam.configOf(s.config.slug)).map((s) => s.config.slug), ...(sarvam.keyRejectedAt !== null ? { keyRejected: true } : {}), ...(sarvam.lastSyncError ? { syncError: sarvam.lastSyncError.split(":")[0] } : {}) },
      // WhatsApp sends during Sarvam calls: the AiSensy key and tool secret are set (never their values).
      whatsapp: { key: !!whatsapp.aisensy.apiKey, toolSecret: !!whatsapp.toolSecret, campaign: config.AISENSY_CAMPAIGN ?? null },
      tracing: (({ state, host, version, exports, spansExported, exportErrors, lastExportAt, lastExportOk }) => ({
        state,
        host,
        version: version ?? null,
        exports,
        spansExported,
        exportErrors,
        lastExportAt: lastExportAt ?? null,
        lastExportOk: lastExportOk ?? null,
      }))(tracing.status),
      sellers: sellers.list().map((s) => ({ slug: s.config.slug, engine: engineFor(s), catalogueEntries: s.catalogue.size, productCards: s.kb.productCards.length })),
    });
  });

  // ---- Chat API ----

  app.get("/api/sellers/:seller", (req, res) => {
    const seller = sellers.get(String(req.params.seller));
    if (!seller) {
      res.status(404).json({ error: "Unknown seller" });
      return;
    }
    const c = seller.config;
    // No SMS gateway is wired yet, so the widget shows the demo OTP hint.
    res.json({ slug: c.slug, name: c.name, color: c.color, greeting: introFor(c.name), chips: c.chips ?? seller.kb.productCards.map((p) => p.canonical_name).slice(0, 4), position: c.widgetPosition, demo: true, feedback: tracing.enabled });
  });

  /** Works out which catalogue page the buyer is on: a page of this site or the seller's own page. */
  function pageEntryFor(seller: SellerContext, pageUrl: string | undefined): CatalogueEntry | null {
    if (!pageUrl) return null;
    let u: URL;
    try {
      u = new URL(pageUrl);
    } catch {
      return null;
    }
    const m = u.pathname.match(/^\/s\/([^/]+)\/(p|c)\/([^/]+)\/?$/);
    if (m && m[1] === seller.config.slug) return seller.catalogue.get(m[2] === "p" ? "product" : "category", decodeURIComponent(m[3]));
    return seller.catalogue.byPageUrl(u.origin + u.pathname);
  }

  /** The seller's FAQ index: the common sheet's rows for them plus their own product FAQs. */
  const faqFor = (seller: SellerContext) =>
    deps.faq?.forSeller(seller.kb, { ...seller.terms, mcats: seller.mcatUse.matched }, seller.config.name, { rows: seller.kb.faqs, slug: seller.config.slug, sellerId: seller.uploaded?.view.kb.seller.seller_id }) ?? null;

  /** Which prompt versions a seller's system prompt is built from, for trace metadata (recomputed only when it changes). */
  const promptInfoCache = new Map<string, { systemPrompt: string; info: Record<string, unknown> }>();
  function promptInfo(seller: SellerContext): Record<string, unknown> {
    const hit = promptInfoCache.get(seller.config.slug);
    if (hit?.systemPrompt === seller.systemPrompt) return hit.info;
    const version = (scope: string, a: string, b: string) => {
      const list = db.listPromptVersions(scope);
      const id = activeVersionId(list, a, b);
      return id ? `v${list.find((v) => v.id === id)!.number}` : null;
    };
    const info = {
      commonPrompt: version(COMMON_SCOPE, sellers.common.system, sellers.common.guardrails),
      persona: seller.persona.system || seller.persona.user ? version(sellerScope(seller.config.slug), seller.persona.system, seller.persona.user) : "none",
      knowledgeBase: seller.uploaded ? `JSON (${seller.uploaded.view.promptPlan().mode})` : "KB folder",
      systemPromptChars: seller.systemPrompt.length,
      ownGuardrails: seller.ownGuardrails !== null,
    };
    promptInfoCache.set(seller.config.slug, { systemPrompt: seller.systemPrompt, info });
    return info;
  }

  /**
   * One buyer message: runs the bot, traces it and saves the transcript. Shared by the widget's
   * streaming route and the bot API's JSON route (`api` set; `test` for a test key), so both behave the same.
   */
  async function chatTurn(
    req: Request,
    seller: SellerContext,
    sessionId: string,
    text: string,
    t: { redacted: unknown; pageUrl?: string; onText?: (text: string) => void; onChips?: (chips: string[]) => void; test?: boolean; api?: Record<string, string>; voice?: boolean },
  ) {
    const slug = seller.config.slug;
    const pageUrl = t.pageUrl;
    // The buyer is on this platform's generated site (not the seller's own website).
    const onPlatform = sameHost(req, pageUrl);
    const session = sessions.get(slug, sessionId);
    if (t.test) session.lead.test = true;
    // Store what the buyer typed after redaction, never the raw payment/ID details.
    db.appendTranscript({ seller: slug, sessionId: session.id, role: "buyer", text: text, chatId: session.chatId });
    // One Langfuse session per conversation (not per browser): "<seller>:<chat id>".
    const langfuseSession = chatSessionId(session);
    const stageBefore = session.lead.stage;
    const traceCtx = {
      sessionId: langfuseSession,
      userId: session.lead.mobile && session.lead.stage !== "otp_sent" ? maskMobile(session.lead.mobile) : undefined,
      tags: t.voice ? [slug, "voice", ...(t.test ? ["eval"] : [])] : t.api ? (t.test ? [slug, "eval", "simulator"] : [slug, "api"]) : [slug, onPlatform ? "on-platform" : "embedded"],
      // While an OTP is expected, the buyer's message is the code.
      input: stageBefore === "otp_sent" ? OTP_MASK : text,
      metadata: { seller: slug, engine: engineFor(seller), chatId: session.chatId, browserSession: session.id, pageUrl: pageUrl ?? null, leadStageBefore: stageBefore, turn: session.turns + 1, prompt: promptInfo(seller), redacted: t.redacted, ...(t.api ? { source: t.test ? "simulator" : "api", ...t.api } : {}), ...(session.lead.buyerId ? { buyerId: session.lead.buyerId } : {}) },
    };
    const { result, traceId } = await tracing.trace("chat-turn", traceCtx, async (root) => {
      const share = (ids: string[], kinds: Parameters<typeof shareMedia>[2], related: boolean) => shareMedia(seller, ids, kinds, related, { siteOrigin: onPlatform ? `${req.protocol}://${req.headers.host}` : null });
      const saveLead = (lead: Parameters<Parameters<typeof runTurn>[2]["saveLead"]>[0]) => {
        const l = session.lead.test ? { ...lead, test: true } : lead;
        void (l.update ? db.updateLead(l.seller, l.sessionId, l) || db.insertLead(l) : db.insertLead(l));
      };
      const logGuardrail = (id: string, interventions: TurnResult["interventions"]) => db.logGuardrailEvents(slug, id, interventions);
      // A call's quotation (share_quotation): stored, and shown as a PDF card that links back here.
      const makeQuote = (draft: QuoteDraft) => {
        const token = randomBytes(12).toString("hex");
        const now = new Date();
        const q: Quotation = { token, seller: slug, sellerName: seller.config.name, chatId: session.chatId, number: quoteNumber(now, token), createdAt: now.toISOString(), ...draft };
        db.saveQuotation(q);
        return { number: q.number, card: { type: "document" as const, title: `Quotation ${q.number} (PDF)`, url: `${req.protocol}://${req.get("host")}/s/${slug}/quotation/${token}.pdf` } };
      };
      const pageEntry = pageEntryFor(seller, pageUrl);
      const result =
        engineFor(seller) === "jev"
          ? await runJevTurn(
              session,
              text,
              {
                kb: seller.kb,
                catalogue: seller.catalogue,
                isqs: isqSourceFor(seller),
                jev,
                saveLead,
                sellerName: seller.config.name,
                shareMedia: share,
                faq: faqFor(seller),
                trace: tracing,
                logGuardrail,
                productChips: seller.config.chips,
              },
              { onText: t.onText ?? (() => {}) },
              { pageUrl, pageEntry, voice: t.voice },
            )
          : await runTurn(
              session,
              text,
              {
                client: deps.client,
                kb: seller.kb,
                catalogue: seller.catalogue,
                systemPrompt: seller.systemPrompt,
                sellerInstructions: seller.persona.user,
                shareMedia: share,
                saveLead,
                previousLead: (mobile: string) => db.lastLead(slug, mobile, session.id),
                logGuardrail,
                trace: tracing,
                isqs: seller.uploaded ? isqSourceFor(seller) : null,
                faq: faqFor(seller),
                jev,
                makeQuote,
              },
              { onText: t.onText ?? (() => {}), onChips: t.onChips },
              { pageUrl, pageEntry, compare: !!t.test && !t.voice, voice: t.voice, listedPrices: db.getSetting(voicePriceSetting(slug)) !== "off" },
            );
      const chat = addChatUsage(session, result);
      root.update({
        output: {
          reply: result.text,
          chips: result.chips,
          cards: result.cards.map((c) => `${c.type}: ${c.title}`),
          askFor: result.askFor,
          ...(result.summary ? { summary: result.summary } : {}),
        },
        metadata: {
          leadStageAfter: session.lead.stage,
          usage: result.usage,
          turnCostUsd: roundUsd(result.costUsd),
          chatCostUsd: roundUsd(chat.costUsd),
          chatTokens: chatTokens(chat),
          chatTurns: chat.turns,
          ...(result.isq ? { isqCategory: result.isq.category, isqMcat: result.isq.mcat ?? null, isqMcatId: result.isq.mcatId ?? null, isqSource: result.isq.source } : {}),
          ...(chat.costKnown ? {} : { costIncomplete: "a model without a known price was used" }),
        },
        ...(result.fallbackReply ? { level: "WARNING" as const, statusMessage: "Buyer got a canned fallback reply" } : {}),
      });
      if (tracing.enabled && root.traceId) {
        for (const e of result.leadEvents ?? []) tracing.score({ traceId: root.traceId, name: e === "captured" ? "lead_captured" : "lead_updated", value: 1, dataType: "BOOLEAN" });
        if (result.interventions.length) tracing.score({ traceId: root.traceId, name: "guardrail_fired", value: result.interventions.length, dataType: "NUMERIC" });
        if (result.fallbackReply) tracing.score({ traceId: root.traceId, name: "fallback_reply", value: 1, dataType: "BOOLEAN" });
        if (result.summary) tracing.score({ traceId: root.traceId, name: "summary_shown", value: 1, dataType: "BOOLEAN" });
      }
      if (tracing.enabled) {
        // One score per chat, replaced every message, so the Langfuse session shows the running total.
        tracing.score({
          sessionId: langfuseSession,
          id: chatCostScoreId(langfuseSession),
          name: "chat_cost_usd",
          value: roundUsd(chat.costUsd),
          dataType: "NUMERIC",
          comment: `${chat.turns} buyer message${chat.turns === 1 ? "" : "s"}, ${chatTokens(chat).toLocaleString("en-US")} tokens${chat.costKnown ? "" : " (some calls unpriced)"}`,
        });
      }
      return { result, traceId: root.traceId };
    });
    sessions.save(session);
    // The chats log (admin Chats page): every turn with its model calls and each picker's product. Never breaks a chat.
    try {
      const lead = session.lead;
      db.recordTurn({
        chatId: session.chatId,
        seller: slug,
        sessionId: session.id,
        source: t.voice ? "voice" : t.api ? (t.test ? "test" : "api") : onPlatform ? "website" : "embedded",
        voice: !!t.voice,
        meta: t.api,
        buyerName: lead.name ?? null,
        buyerMobile: lead.mobile && lead.stage !== "otp_sent" ? maskMobile(lead.mobile) : null,
        leadStage: lead.stage,
        product: result.product?.used ?? result.isq?.category ?? null,
        traceId: traceId || null,
        // Mobile numbers are shown masked in the admin, like everywhere else outside the lead itself.
        buyer: stageBefore === "otp_sent" ? OTP_MASK : text.replace(/(?:\+?91[\s-]?)?[6-9]\d{4}[\s-]?\d{5}\b/g, (m) => maskMobile(m)),
        reply: result.text,
        chips: result.chips,
        cards: result.cards.map((c) => ({ type: c.type, title: c.title, url: c.url })),
        summary: result.summary,
        calls: result.calls ?? [],
        picks: result.product ?? {},
        costUsd: result.costUsd,
        inputTokens: result.usage.input + result.usage.cacheRead + result.usage.cacheWrite,
        outputTokens: result.usage.output,
        fallback: !!result.fallbackReply,
      });
    } catch (err) {
      console.error("[chats] could not record the turn", err);
    }
    const sharedNote = result.cards.length ? `\n[Shared: ${result.cards.map((c) => `${c.type} "${c.title}"`).join(", ")}]` : "";
    const summaryNote = result.summary ? `\n[Summary: ${summaryLine(result.summary)}]` : "";
    db.appendTranscript({ seller: slug, sessionId: session.id, role: "bot", text: result.text + sharedNote + summaryNote, guardrails: result.interventions.map((i) => i.rule), traceId: traceId || undefined, chatId: session.chatId });
    return { session, result, traceId };
  }

  app.post("/api/chat", async (req, res) => {
    const seller = typeof req.body?.seller === "string" ? sellers.get(req.body.seller) : undefined;
    if (!seller) {
      res.status(404).json({ error: "Unknown seller" });
      return;
    }
    if (!originAllowed(req, seller)) {
      res.status(403).json({ error: "Origin not allowed" });
      return;
    }
    const slug = seller.config.slug;
    const sessionId = typeof req.body?.sessionId === "string" && SESSION_ID_RE.test(req.body.sessionId) ? req.body.sessionId : randomUUID();
    const pageUrl = typeof req.body?.pageUrl === "string" ? req.body.pageUrl.slice(0, 300) : undefined;

    const input = checkInput(req.body?.message);
    if (!input.ok) {
      res.status(400).json({ error: input.error, sessionId });
      return;
    }
    const key = `${slug}:${sessionId}`;
    if (!perIp.allow(req.ip ?? "unknown") || !perSession.allow(key)) {
      res.status(429).json({ error: "You're sending messages too quickly. Please wait a moment.", sessionId });
      return;
    }
    if (busy.has(key)) {
      res.status(409).json({ error: "Please wait for the previous reply to finish.", sessionId });
      return;
    }

    busy.add(key);
    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders();
    const send = (event: string, data: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

    send("session", { sessionId });
    try {
      const { session, result, traceId } = await chatTurn(req, seller, sessionId, input.text, { redacted: input.redacted, pageUrl, onText: (text) => send("text", { text }) });
      if (traceId) send("trace", { traceId });
      if (result.cards.length) send("cards", { cards: result.cards });
      if (result.summary) send("summary", { summary: result.summary });
      send("ui", { askFor: result.askFor, leadStage: session.lead.stage, chips: result.chips });
      if (process.env.NODE_ENV !== "production") send("debug", { usage: result.usage, interventions: result.interventions.map((i) => i.rule) });
      send("done", {});
    } catch (err) {
      console.error(err);
      send("error", { error: "Something went wrong. Please try again." });
    } finally {
      busy.delete(key);
      res.end();
    }
  });

  // ---- Simulator API: one JSON reply per buyer message, for chat simulators (see docs/SIMULATOR_API.md) ----

  const perKey = new RateLimiter(120, 60_000);

  /**
   * Checks the bot key against the bot in the URL; sends the error and returns null when it fails.
   * The key comes as X-Bot-Key, or as a Bearer token (how ElevenLabs sends the voice agent's secret).
   */
  function apiCaller(req: Request, res: Response): { seller: SellerContext; key: BotKey } | null {
    const bearer = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? "")?.[1];
    const raw = req.headers["x-bot-key"] ?? bearer;
    const key = looksLikeBotKey(raw) ? db.findBotKey(hashBotKey(raw)) : null;
    if (!key) {
      res.status(401).json({ error: "Missing or invalid X-Bot-Key" });
      return null;
    }
    const seller = sellers.get(String(req.params.slug));
    if (!seller) {
      res.status(404).json({ error: "Unknown bot slug" });
      return null;
    }
    if (key.seller !== seller.config.slug) {
      res.status(403).json({ error: "This X-Bot-Key does not match the bot slug" });
      return null;
    }
    if (!perKey.allow(String(key.id))) {
      res.status(429).json({ error: "Too many requests for this key. Please slow down." });
      return null;
    }
    db.touchBotKey(key.id);
    return { seller, key };
  }

  /** The IndiaMART seller id from the uploaded export, when there is one. */
  const exportSellerId = (seller: SellerContext): string | null => {
    const id = seller.uploaded?.view.kb.seller.seller_id;
    return id === undefined || id === null || id === "" ? null : String(id);
  };

  /** Validates a caller's sessionId (or makes one) and maps it to the internal id; API chats never continue a browser chat. */
  function apiSession(req: Request, res: Response, key: BotKey): { sessionId: string; internalId: string } | null {
    const given = req.body?.sessionId;
    if (given !== undefined && (typeof given !== "string" || !SESSION_ID_RE.test(given))) {
      res.status(400).json({ error: "sessionId must be 8 to 64 letters, digits, - or _" });
      return null;
    }
    const sessionId: string = given ?? randomUUID();
    return { sessionId, internalId: `${key.kind === "live" ? "api" : "sim"}-${sessionId}` };
  }

  /** What the caller should ask the buyer for next, from the lead stage (the chat route derives it from the reply too). */
  const askForStage = (stage: Session["lead"]["stage"]) => (stage === "none" ? "mobile" : stage === "otp_sent" ? "otp" : stage === "verified" ? "name" : null);

  app.get("/api/v1/bots/:slug", (req, res) => {
    const caller = apiCaller(req, res);
    if (!caller) return;
    const { seller, key } = caller;
    res.json({ slug: seller.config.slug, name: seller.config.name, sellerId: exportSellerId(seller), greeting: introFor(seller.config.name), demoOtp: config.DEMO_OTP, keyKind: key.kind, engine: engineFor(seller) });
  });

  /**
   * Opens a conversation with what the platform already knows about the buyer, so the bot doesn't
   * ask for it again. A verified mobile (the caller vouches for it) skips the OTP; an unverified one
   * gets the OTP step straight away; a name alone is kept for the lead.
   */
  app.post("/api/v1/bots/:slug/conversations", (req, res) => {
    const caller = apiCaller(req, res);
    if (!caller) return;
    const { seller, key } = caller;
    const ids = apiSession(req, res, key);
    if (!ids) return;
    const { sessionId, internalId } = ids;
    const body = req.body && typeof req.body === "object" ? req.body : {};
    const str = (k: string, max: number) => (typeof body[k] === "string" ? body[k].trim().slice(0, max) : typeof body[k] === "number" ? String(body[k]) : "");
    const name = str("name", 80);
    if (name && name.length < 2) {
      res.status(400).json({ error: "name must be at least 2 characters", sessionId });
      return;
    }
    const rawMobile = str("mobile", 20);
    const mobile = rawMobile ? normalizeMobile(rawMobile) : null;
    if (rawMobile && !mobile) {
      res.status(400).json({ error: "mobile must be a 10-digit Indian mobile number", sessionId });
      return;
    }
    const mobileVerified = body.mobileVerified === true;
    const buyerId = str("buyerId", 64);
    const sellerId = str("sellerId", 64);
    const known = exportSellerId(seller);
    if (sellerId && known && sellerId !== known) {
      res.status(409).json({ error: `sellerId ${sellerId} does not match this bot (seller ${known})`, sessionId });
      return;
    }
    const session = sessions.get(seller.config.slug, internalId);
    if (session.turns > 0 || session.messages.length > 0) {
      res.status(409).json({ error: "This conversation has already started. Use a new sessionId.", sessionId });
      return;
    }
    const lead = session.lead;
    if (key.kind !== "live") lead.test = true;
    if (name) lead.name = name;
    if (buyerId) lead.buyerId = buyerId;
    if (mobile) {
      lead.mobile = mobile;
      if (mobileVerified && name) {
        lead.stage = "captured";
        lead.saved = false;
      } else if (mobileVerified) {
        lead.stage = "verified";
      } else {
        // Demo OTP: nothing is sent; the bot's first reply asks the buyer for the code.
        lead.stage = "otp_sent";
        lead.otpSends = 1;
        lead.otpAttempts = 0;
      }
    }
    sessions.save(session);
    res.json({
      sessionId,
      greeting: introFor(seller.config.name),
      leadStage: lead.stage,
      askFor: askForStage(lead.stage),
      buyer: { ...(lead.name ? { name: lead.name } : {}), ...(lead.mobile ? { mobile: maskMobile(lead.mobile) } : {}), ...(lead.buyerId ? { buyerId: lead.buyerId } : {}) },
      test: key.kind !== "live",
    });
  });

  /**
   * Imports a simulator run made before the chats log existed (turns.jsonl, then conversations.jsonl,
   * sent together as plain text). Test keys only, and only that bot's chats.
   */
  app.post("/api/v1/bots/:slug/runs/import", express.text({ type: "text/plain", limit: "25mb" }), (req, res) => {
    const caller = apiCaller(req, res);
    if (!caller) return;
    const { seller, key } = caller;
    if (key.kind === "live") {
      res.status(403).json({ error: "Importing runs needs a Test key." });
      return;
    }
    if (typeof req.body !== "string" || !req.body.trim()) {
      res.status(400).json({ error: "Send turns.jsonl (and conversations.jsonl) as text/plain." });
      return;
    }
    res.json(importRun(db, req.body, { onlySeller: seller.config.slug, knownSeller: (s) => !!sellers.get(s) }));
  });

  app.post("/api/v1/bots/:slug/chat", async (req, res) => {
    const caller = apiCaller(req, res);
    if (!caller) return;
    const { seller, key } = caller;
    const slug = seller.config.slug;
    const ids = apiSession(req, res, key);
    if (!ids) return;
    const { sessionId, internalId } = ids;
    const input = checkInput(req.body?.message);
    if (!input.ok) {
      res.status(400).json({ error: input.error, sessionId });
      return;
    }
    const sessionKey = `${slug}:${internalId}`;
    if (!perSession.allow(sessionKey)) {
      res.status(429).json({ error: "Too many messages in this conversation. Please slow down.", sessionId });
      return;
    }
    if (busy.has(sessionKey)) {
      res.status(409).json({ error: "The previous message in this conversation is still being answered.", sessionId });
      return;
    }
    const meta = req.body?.meta && typeof req.body.meta === "object" ? req.body.meta : {};
    const api: Record<string, string> = {};
    for (const k of ["runId", "scenarioId", "label", "language", "expectedProduct"]) if (typeof meta[k] === "string" && meta[k]) api[k] = meta[k].slice(0, 120);
    const pageUrl = typeof req.body?.pageUrl === "string" ? req.body.pageUrl.slice(0, 300) : undefined;
    const test = key.kind !== "live";
    busy.add(sessionKey);
    try {
      const { session, result, traceId } = await chatTurn(req, seller, internalId, input.text, { redacted: input.redacted, pageUrl, test, api });
      res.json({
        sessionId,
        reply: result.text,
        chips: result.chips,
        cards: result.cards.map((c) => ({ type: c.type, title: c.title, url: c.url })),
        ...(result.summary ? { summary: result.summary } : {}),
        askFor: result.askFor,
        leadStage: session.lead.stage,
        ...(traceId ? { traceId } : {}),
        test,
        // Test keys only: every model call this turn (tokens, latency, cost) and each picker's product.
        ...(test ? { debug: { traceId: traceId || null, calls: result.calls ?? [], product: result.product ?? {} } } : {}),
      });
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: "Something went wrong. Please try again.", sessionId });
    } finally {
      busy.delete(sessionKey);
    }
  });

  /** Buyer feedback (👍 / 👎) on one bot reply, recorded as a Langfuse score on that reply's trace. */
  const feedbackLimiter = new RateLimiter(30, 60_000);
  app.post("/api/feedback", (req, res) => {
    if (!tracing.enabled) {
      res.status(404).json({ error: "Feedback is not enabled" });
      return;
    }
    const seller = typeof req.body?.seller === "string" ? sellers.get(req.body.seller) : undefined;
    const sessionId = typeof req.body?.sessionId === "string" && SESSION_ID_RE.test(req.body.sessionId) ? req.body.sessionId : null;
    const traceId = typeof req.body?.traceId === "string" && /^[0-9a-f]{32}$/.test(req.body.traceId) ? req.body.traceId : null;
    const value = req.body?.value === 1 || req.body?.value === -1 ? (req.body.value as 1 | -1) : null;
    if (!seller || !sessionId || !traceId || value === null) {
      res.status(400).json({ error: "Invalid feedback" });
      return;
    }
    if (!originAllowed(req, seller)) {
      res.status(403).json({ error: "Origin not allowed" });
      return;
    }
    if (!feedbackLimiter.allow(req.ip ?? "unknown")) {
      res.status(429).json({ error: "Too many requests" });
      return;
    }
    // Buyers may only rate replies from their own chat.
    const chatId = db.traceChat(`${seller.config.slug}:${sessionId}`, traceId);
    if (chatId === undefined) {
      res.status(403).json({ error: "Unknown reply" });
      return;
    }
    // The same score id per reply, so changing a vote replaces it instead of adding another.
    tracing.score({ traceId, name: "buyer_feedback", value, dataType: "NUMERIC", id: `${traceId}-buyer-feedback` });
    // And once per chat, on its Langfuse session (feedback is asked once, under the enquiry summary).
    if (chatId) {
      const langfuseSession = chatSessionId({ seller: seller.config.slug, chatId });
      tracing.score({ sessionId: langfuseSession, name: "chat_feedback", value, dataType: "NUMERIC", id: `chat-feedback-${createHash("sha256").update(langfuseSession).digest("hex").slice(0, 32)}` });
    }
    res.sendStatus(204);
  });

  // ---- Website: seller directory and each seller's mini-site ----

  const html = (res: Response, body: string, status = 200) => res.status(status).type("html").send(body);

  /** The phone agent's number for the Call buttons, read fresh so a change on the seller page shows at once. */
  const withCall = (seller: SellerContext) => {
    seller.callNumber = callNumberFor(seller, db.getSetting(callNumberSetting(seller.config.slug)));
    const o = sarvam.offer(seller);
    seller.callOffer = o.web || o.callback ? { web: o.web, callback: o.callback } : null;
    return seller;
  };

  function withSeller(handler: (seller: SellerContext, req: Request, res: Response) => void) {
    return (req: Request, res: Response) => {
      const seller = sellers.get(String(req.params.seller));
      if (!seller) return html(res, notFoundPage("Seller not found"), 404);
      handler(withCall(seller), req, res);
    };
  }

  app.get("/", (_req, res) => html(res, directoryPage(sellers.list().map(withCall), { adminEnabled: !!adminPassword })));
  // The phone page: every seller with a phone agent, with a Call button.
  app.get("/call", (_req, res) => html(res, callPage(sellers.list().map(withCall))));
  // Routing isn't strict, so this serves both /s/<seller> and /s/<seller>/.
  app.get("/s/:seller/", withSeller((seller, _req, res) => html(res, sellerHomePage(seller))));
  app.get("/s/:seller/about", withSeller((seller, _req, res) => html(res, aboutPage(seller))));
  app.get("/s/:seller/products", withSeller((seller, _req, res) => html(res, productsPage(seller))));
  app.get("/s/:seller/contact", withSeller((seller, _req, res) => html(res, contactPage(seller))));
  app.get(
    "/s/:seller/c/:slug",
    withSeller((seller, req, res) => {
      const c = seller.catalogue.get("category", String(req.params.slug));
      return c ? html(res, categoryPage(seller, c)) : html(res, notFoundPage("Category not found"), 404);
    }),
  );
  app.get(
    "/s/:seller/p/:slug",
    withSeller((seller, req, res) => {
      const p = seller.catalogue.get("product", String(req.params.slug));
      return p ? html(res, productPage(seller, p)) : html(res, notFoundPage("Product not found"), 404);
    }),
  );
  // A quotation shared on a call (src/quotation.ts): only its unguessable link opens it.
  app.get(
    "/s/:seller/quotation/:file",
    withSeller((seller, req, res) => {
      const m = /^([a-f0-9]{24})\.pdf$/.exec(String(req.params.file));
      const q = m ? db.getQuotation(seller.config.slug, m[1]) : null;
      if (!q) return html(res, notFoundPage("Quotation not found"), 404);
      res.set({ "Cache-Control": "private, no-store", "X-Robots-Tag": "noindex", "Content-Disposition": `inline; filename="quotation-${q.number}.pdf"` });
      res.type("application/pdf").send(quotationPdf(q));
    }),
  );
  app.get(
    "/s/:seller/search",
    withSeller((seller, req, res) => html(res, searchPage(seller, typeof req.query.q === "string" ? req.query.q.slice(0, 100) : ""))),
  );

  // ---- Admin (team only) ----
  mountAdmin(app, { sellers, db, adminPassword, recrawl: deps.recrawl, sameHost, tracing: tracing.status, testTracing: () => tracing.testConnection(), faq: deps.faq, dataDir: deps.dataDir, restart: deps.restart, jev, voiceAgents, sarvam, whatsapp });

  app.use(
    express.static(paths.public, {
      setHeaders: (res, filePath) => {
        if (filePath.endsWith("widget.js")) {
          res.setHeader("Access-Control-Allow-Origin", "*");
          res.setHeader("Cache-Control", "public, max-age=300");
        }
      },
    }),
  );

  app.use((_req, res) => html(res, notFoundPage(), 404));

  return app;
}

/** The chat's opening message: the same for every seller; the buyer logs in first, so it asks for the mobile number (no chips). */
export const introFor = (sellerName: string) => `Welcome to ${sellerName}. Please share your 10-digit mobile number to get started.`;

/** The seller's spec questions per category and MCAT, for the server to pick the chat's machine (KB JSON sellers). */
function isqSourceFor(seller: SellerContext): IsqSource {
  const view = seller.uploaded!.view;
  const cards = seller.cardIndex;
  // A catalogue entry's place, with the product card for it (by title, else category and MCAT).
  const locate = (e: CatalogueEntry): Place | null => {
    const p = view.locateEntry(e);
    if (!p) return null;
    const cardId = cards?.forProduct(e.kind === "product" ? e.title : "", p.category, p.mcatId) ?? null;
    return { ...p, cardId };
  };
  // The card the words name, placed where the card maps in the KB JSON (an empty category when it maps nowhere).
  const locateCard = (text: string): Place | null => {
    const id = cards?.forText(text);
    if (!id) return null;
    const at = cards!.place(id);
    return { category: at?.category ?? "", mcatId: at?.mcatId ?? null, cardId: id, named: cards!.coreWordsIn(id, text) };
  };
  return {
    plan: (category, mcatId, cardId) => planFor(view, cards, category, mcatId, cardId),
    locate,
    locateText: (text) => {
      const hit = seller.catalogue.search(text, 1)[0];
      return (hit ? locate(hit) : null) ?? locateCard(text);
    },
    locateCard,
    places: () => sellerPlaces(view, cards, locate),
  };
}

/** Every distinct product place of a seller (category, MCAT, card), with one product title each; cached per KB. */
const placesCache = new WeakMap<object, Array<{ place: Place; title: string }>>();
function sellerPlaces(view: { catalogueEntries(): CatalogueEntry[] }, cards: object | null, locate: (e: CatalogueEntry) => Place | null): Array<{ place: Place; title: string }> {
  // The card index is rebuilt whenever the KB or the cards change (sellers.ts compose), so it keys the cache; else the KB view.
  const key = cards ?? view;
  const cached = placesCache.get(key);
  if (cached) return cached;
  const seen = new Set<string>();
  const out: Array<{ place: Place; title: string }> = [];
  for (const e of view.catalogueEntries()) {
    if (e.kind !== "product") continue;
    const p = locate(e);
    if (!p) continue;
    const k = `${p.category}|${p.mcatId ?? ""}|${p.cardId ?? ""}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push({ place: p, title: e.title });
  }
  placesCache.set(key, out);
  return out;
}

/** Adds one turn's tokens and cost to the chat's running totals. */
function addChatUsage(session: Session, result: TurnResult) {
  const u = session.usage;
  u.input += result.usage.input;
  u.output += result.usage.output;
  u.cacheRead += result.usage.cacheRead;
  u.cacheWrite += result.usage.cacheWrite;
  u.costUsd += result.costUsd;
  u.turns++;
  if (!result.costKnown) u.costKnown = false;
  return u;
}

const roundUsd = (usd: number) => Math.round(usd * 1e6) / 1e6;
const chatTokens = (u: Session["usage"]) => u.input + u.output + u.cacheRead + u.cacheWrite;
/** A stable score id per chat, so each new value replaces the last. */
const chatCostScoreId = (sessionId: string) => `chat-cost-${createHash("sha256").update(sessionId).digest("hex").slice(0, 32)}`;
const summaryLine = (s: EnquirySummary) => s.rows.map((r) => `${r.label}: ${r.value}`).join("; ");

export { csvCell, PERSONA_LIMITS } from "./admin.js";
