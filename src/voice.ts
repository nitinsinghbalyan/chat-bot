/**
 * The voice channel (docs/VOICE.md): a buyer talks to the seller's bot in a live call. ElevenLabs
 * Agents does the listening, speaking and turn-taking; this bot writes every reply, through the
 * same chat turn as the widget (same knowledge, prompts, guardrails, spec questions and leads).
 *
 * - `POST /api/v1/bots/:slug/voice/v1/chat/completions`: the agent's Custom LLM. OpenAI-compatible,
 *   streamed as SSE. ElevenLabs sends the whole conversation each turn; the buyer's newest words
 *   become one bot turn in the session the page named (the system prompt's `Call id: {{session_id}}`, or `elevenlabs_extra_body.sessionId`).
 *   Authenticated with one of the seller's bot keys (sent by ElevenLabs as a Bearer token).
 * - `GET /api/voice/:slug`: whether the seller has voice (for the chat widget's call button).
 * - `POST /api/voice/:slug/session`: a signed call URL from ElevenLabs (the agent stays private) and
 *   a fresh call id. With the widget's `chatSessionId`, the call runs in that chat: the same history,
 *   lead and knowledge, and its turns show in the chat thread.
 * - `GET /api/voice/:slug/ui`: the latest turn's written reply, buttons, cards and summary, which the
 *   widget puts in the chat thread (a tapped button is sent back through the call as the buyer's answer).
 *   With `after=<seq>` it waits (up to 15 s) for a newer one: the buttons show the moment they are spoken.
 * - `POST /api/voice/:slug/ended`: the call's ElevenLabs conversation id; its per-turn timings are logged.
 */
import { callNumberFor, callNumberSetting } from "./callNumbers.js";
import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import path from "node:path";
import express, { type Express, type Request, type Response } from "express";
import type { TurnResult } from "./claude.js";
import { config } from "./config.js";
import type { BotKey, ChatDb } from "./db.js";
import { checkInput, RateLimiter } from "./guardrails.js";
import type { SellerContext, SellerRegistry } from "./sellers.js";
import type { Session, SessionStore } from "./session.js";
import { type AgentExpect, VoiceAgents } from "./voiceAgent.js";
import { asksContact, lastQuestion, optionsPhrase, soundsHindi } from "./voiceWords.js";

export { lastQuestion, soundsHindi };

/** The settings key of a seller's ElevenLabs agent id. */
export const voiceAgentSetting = (slug: string) => `voice_agent:${slug}`;
/** The model id to set on the ElevenLabs agent's Custom LLM (any value works; this one is documented). */
export const VOICE_MODEL_ID = "seller-bot";

/** What the chat widget adds to the thread for the call's latest turn. */
export interface VoiceUi {
  turn: number;
  /** Grows with every update: turn × 2, plus 1 once the turn is complete (the first update comes with its buttons). */
  seq: number;
  /** The turn is still running: the reply so far and its buttons; cards and the summary come with the complete one. */
  partial?: boolean;
  /** The reply as written (the call heard it spoken, with the options read out). */
  reply: string;
  chips: string[];
  cards: Array<{ type: string; title: string; url: string; thumb?: string | null; subtitle?: string; embed?: string | null }>;
  summary?: TurnResult["summary"];
  askFor: TurnResult["askFor"];
  leadStage: string;
  /** The buyer's words this turn answered: the widget skips the buttons when the buyer has spoken again since. */
  heard?: string;
}

/** Kept on the session's lead (persisted with it): which buyer words were answered, and the last reply. */
interface VoiceState {
  /** The call this state belongs to: a chat can have several calls, each starts fresh. */
  callId?: string;
  lastUserText?: string;
  /** How many buyer messages the call had when lastUserText was answered: a retry has the same count. */
  lastUserCount?: number;
  lastReply?: string;
  ui?: VoiceUi;
}

type ChatTurn = (
  req: Request,
  seller: SellerContext,
  sessionId: string,
  text: string,
  t: { redacted: unknown; onText?: (text: string) => void; onChips?: (chips: string[]) => void; test?: boolean; voice?: boolean },
) => Promise<{ session: Session; result: TurnResult; traceId: string }>;

export interface VoiceDeps {
  sellers: SellerRegistry;
  db: ChatDb;
  sessions: SessionStore;
  chatTurn: ChatTurn;
  /** Checks the bot key (X-Bot-Key or Bearer) against the slug; sends the error response itself. */
  apiCaller: (req: Request, res: Response) => { seller: SellerContext; key: BotKey } | null;
  originAllowed: (req: Request, seller: SellerContext) => boolean;
  /** For the signed call URL (tests pass a fake). */
  fetch?: typeof fetch;
  apiKey?: string;
  baseUrl?: string;
  /** Milliseconds without a first word before the filler is spoken. */
  fillerAfterMs?: number;
  /** The agent check (src/voiceAgent.ts): at call start, logs an agent that doesn't use this bot. */
  agents?: VoiceAgents;
  /** How long after a call ends its ElevenLabs timings are read (default 20 s). */
  metricsAfterMs?: number;
  /** How long `/ui?after=` waits for a newer turn (default 15 s). */
  uiWaitMs?: number;
  /**
   * Writes the prompt cache a call's turns read (`warmCache`), started when a call starts so the buyer's
   * first turn doesn't wait on a cold 48k-token write. Resolves with the tokens written, or null when this
   * seller's turns don't use it (Jev engine).
   */
  warm?: (seller: SellerContext) => Promise<{ cacheRead: number; cacheWrite: number } | null>;
}

/** What the bot says when its first words are slow: short sentences, varied per turn. */
const FILLERS = { hinglish: ["Ji, ek second. ", "Ji, dekhta hoon. ", "Achha, ek pal. "], english: ["Sure, one moment. ", "Okay, let me check. ", "Right, one second. "] };
export const fillerFor = (hinglish: boolean, turn: number): string => {
  const list = hinglish ? FILLERS.hinglish : FILLERS.english;
  return list[Math.abs(turn) % list.length];
};

/** A warm cache lives 5 minutes; a newer call within 4 finds it still warm (each turn also refreshes it). */
const WARM_EVERY_MS = 4 * 60 * 1000;

const VOICE_SESSION_RE = /^[A-Za-z0-9_-]{16,64}$/;
/** An ElevenLabs conversation id (the widget sends it when a call ends). */
const CONVERSATION_RE = /^[A-Za-z0-9_-]{8,80}$/;
/** How long the widget's `/ui?after=` waits for a newer turn. */
const UI_WAIT_MS = 15_000;
/** ElevenLabs finishes a conversation's record a little after it ends. */
const METRICS_AFTER_MS = 20_000;
/** A chat widget's session id (as /api/chat accepts it). */
const CHAT_SESSION_RE = /^[A-Za-z0-9_-]{8,64}$/;
/** How long a call id keeps pointing at its chat (calls last minutes). */
const CALL_TTL_MS = 3 * 60 * 60 * 1000;
/** Settings key prefix of a call's chat ("voice_call:<slug>:<call id>"). */
const CALL_SETTING = "voice_call:";
/** The line the agent's system prompt carries; ElevenLabs fills `{{session_id}}` from the page's dynamic variable. */
export const VOICE_PROMPT_LINE = "Call id: {{session_id}}";
/** The seller's "Say listed price on calls" switch: "off" stops listed rates on calls (default on). */
export const voicePriceSetting = (slug: string) => `voice_price:${slug}`;

/** The agent's First message: neutral, since the call takes the mobile first unless the chat already has it. */
export const voiceGreeting = (sellerName: string) => `Namaste! I'm the AI assistant for ${sellerName}. How can I help you today?`;
/** What the seller's agent should carry, for this server's origin (`https://host`). */
export const agentExpect = (seller: SellerContext, origin: string): AgentExpect => ({
  slug: seller.config.slug,
  origin,
  sellerName: seller.config.name,
  prompt: `Sales assistant for ${seller.config.name}. ${VOICE_PROMPT_LINE}`,
  firstMessage: voiceGreeting(seller.config.name),
  modelId: VOICE_MODEL_ID,
});
const CALL_ID_RE = /call id:?\s*([A-Za-z0-9_-]{16,64})(?![A-Za-z0-9_-])/i;

/**
 * Which call a Custom LLM request belongs to: `elevenlabs_extra_body.sessionId` when the agent passes
 * it, else the id in the system prompt's "Call id: …" line (a dynamic variable the page sets).
 */
export function voiceSessionId(body: Record<string, unknown>): string {
  const extra = (body.elevenlabs_extra_body ?? {}) as Record<string, unknown>;
  if (typeof extra.sessionId === "string" && VOICE_SESSION_RE.test(extra.sessionId)) return extra.sessionId;
  if (!Array.isArray(body.messages)) return "";
  for (const m of body.messages as Array<{ role?: string; content?: unknown }>) {
    if (m?.role !== "system" && m?.role !== "developer") continue;
    const text = typeof m.content === "string" ? m.content : Array.isArray(m.content) ? m.content.map((p) => (typeof p === "string" ? p : (p as { text?: string })?.text ?? "")).join(" ") : "";
    const id = CALL_ID_RE.exec(text)?.[1];
    if (id) return id;
  }
  return "";
}
const DIGIT_WORDS: Record<string, string> = {
  zero: "0", oh: "0", o: "0", shunya: "0", sunya: "0",
  one: "1", ek: "1", two: "2", do: "2", three: "3", teen: "3", four: "4", char: "4", chaar: "4",
  five: "5", paanch: "5", panch: "5", six: "6", chhe: "6", che: "6", chah: "6", seven: "7", saat: "7",
  eight: "8", aath: "8", nine: "9", nau: "9", no: "9",
  // Hindi script: an agent set to Hindi may transcribe the caller in Devanagari.
  "शून्य": "0", "एक": "1", "दो": "2", "तीन": "3", "चार": "4", "पांच": "5", "पाँच": "5",
  "छह": "6", "छः": "6", "छे": "6", "छै": "6", "सात": "7", "आठ": "8", "नौ": "9",
};
const REPEAT_WORDS: Record<string, number> = { double: 2, triple: 3, "डबल": 2, "ट्रिपल": 3 };

/** Devanagari numerals (०–९) as ASCII digits, so "९८७६…" reads as a number everywhere. */
export function asciiDigits(text: string): string {
  return text.replace(/[\u0966-\u096F]/g, (c) => String(c.charCodeAt(0) - 0x0966));
}

/**
 * A mobile number or OTP said as words ("nine eight seven six…", "double five", "ek do teen char
 * paanch", "नौ आठ सात…", "९८७६…") → digits. Only when the message is mostly number words, so "do you have two" stays as is.
 */
export function spokenDigits(text: string): string {
  const tokens = asciiDigits(text).toLowerCase().split(/[\s,.\-।]+/).filter(Boolean);
  const isNum = (t: string) => t in DIGIT_WORDS || /^\d+$/.test(t) || t in REPEAT_WORDS;
  const numeric = tokens.filter(isNum).length;
  if (numeric < 4 || numeric / tokens.length < 0.7) return asciiDigits(text);
  let out = "";
  let repeat = 1;
  for (const t of tokens) {
    if (t in REPEAT_WORDS) repeat = REPEAT_WORDS[t];
    else if (t in DIGIT_WORDS || /^\d+$/.test(t)) {
      out += (DIGIT_WORDS[t] ?? t).repeat(repeat);
      repeat = 1;
    }
  }
  return out;
}

/** Text ready for speech: no markdown symbols, a masked mobile said as "the number ending 3210", and "say" for "type". */
export function forSpeech(text: string): string {
  return text
    .replace(/x{6}(\d{4})/g, "the number ending $1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/[*_#`>|]+/g, "")
    // Typed-chat wording, said on a call.
    .replace(/\b(please) type it here\b/gi, "$1 say it")
    .replace(/\b(please) type\b/gi, "$1 say")
    .replace(/\btype kijiye\b/gi, "boliye")
    .replace(/\s·\s/g, ", ")
    .replace(/\s&\s/g, " and ");
}

/** The buttons of a question as the end of it ("202 ya SS 202?"), unless the question already names them. */
export function spokenOptions(reply: string, chips: string[], hinglish: boolean): string {
  if (!chips.length) return "";
  const said = reply.toLowerCase();
  // The question already names its options ("Kaun sa grade chahiye, 202 ya SS 202?").
  const named = chips.length > 4 ? chips.slice(0, 3) : chips;
  if (named.every((c) => said.includes(c.toLowerCase()))) return "";
  return optionsPhrase(chips, hinglish);
}

/** The buyer's newest words: the user messages after the last assistant message. */
/** True when the text has a letter or a digit (in any script): "...", "…" or "-" are a silence. */
export const hasWords = (text: string) => /[\p{L}\p{N}]/u.test(text);

function trailingUserText(messages: unknown): string {
  if (!Array.isArray(messages)) return "";
  const out: string[] = [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i] as { role?: string; content?: unknown };
    if (m?.role === "assistant") break;
    if (m?.role !== "user") continue;
    const c = m.content;
    const text = typeof c === "string" ? c : Array.isArray(c) ? c.map((p: { text?: unknown }) => (typeof p?.text === "string" ? p.text : "")).join(" ") : "";
    // ElevenLabs writes a silent turn as "..." : no words, so not an answer.
    if (hasWords(text)) out.unshift(text.trim());
  }
  return out.join(" ").slice(0, 1000);
}

/**
 * What to say when the call asks for a reply without new words from the buyer (they went quiet):
 * the open question of the last reply again, after a short "still here".
 */
const qWords = (t: string) => t.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

/**
 * The buttons for a turn whose reply has none: the last turn's, when the buyer didn't pick one of
 * them and the reply asks the same question again (they asked something on the side). Otherwise none.
 */
export function carriedChips(prev: { reply?: string; chips?: string[] } | undefined, said: string, reply: string): string[] {
  if (!prev?.chips?.length || !prev.reply) return [];
  const q = qWords(lastQuestion(prev.reply));
  if (!q || qWords(lastQuestion(reply)) !== q) return [];
  const w = qWords(said);
  if (prev.chips.some((c) => w.includes(qWords(c)))) return [];
  return prev.chips;
}

export function nudge(lastReply: string, hinglish: boolean): string {
  const q = lastQuestion(lastReply);
  if (hinglish) return q ? `Ji, boliye. ${q}` : "Ji, boliye.";
  return q ? `I'm still here. ${q}` : "I'm still here. Please go ahead.";
}

/** Seconds with one decimal, for the timing log ("—" when it didn't happen). */
const secs = (ms: number | null | undefined) => (ms === null || ms === undefined || !Number.isFinite(ms) ? "—" : `${(Math.max(0, ms) / 1000).toFixed(1)}s`);

/** Tokens as "43k" (or "0"), for the timing log. */
const kTok = (n: number | null | undefined) => (!n ? "0" : n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));

/** Where a call turn's time went, as one log line (no buyer words). */
export function timingLine(slug: string, turn: number, t: { queued: number; firstOut?: number; filler?: number; firstWords?: number; options?: number; screen?: number; done: number }, calls: TurnResult["calls"] = []): string {
  const jev = calls.filter((c) => c.kind === "jev-pick");
  const rounds = calls.filter((c) => c.kind === "reply");
  return [
    `[voice] timing ${slug} turn ${turn}: queued ${secs(t.queued)}`,
    jev.length ? `jev ${secs(jev[0]!.latencyMs)}` : "jev not waited for",
    rounds.length ? `haiku ${rounds.map((r) => `r${r.round} first token ${secs(r.firstTokenMs)} of ${secs(r.latencyMs)} (cache ${kTok(r.cacheRead)} read, ${kTok(r.cacheWrite)} written)`).join(", ")}` : "no model call",
    `first words ${secs(t.firstWords)}${t.filler !== undefined ? ` (filler at ${secs(t.filler)})` : ""}`,
    `options ${secs(t.options)}`,
    `screen ${secs(t.screen)}`,
    `done ${secs(t.done)}`,
  ].join(" · ");
}

/**
 * ElevenLabs' own per-turn timings for a finished call (GET /v1/convai/conversations/{id}): each metric's
 * median and max over the call's turns, e.g. speech-to-text, the LLM's first byte (this server) and the voice's.
 */
export function callMetricsLine(slug: string, conv: unknown): string | null {
  const transcript = (conv as { transcript?: unknown })?.transcript;
  if (!Array.isArray(transcript)) return null;
  const by = new Map<string, number[]>();
  for (const t of transcript) {
    const metrics = (t as { conversation_turn_metrics?: { metrics?: Record<string, { elapsed_time?: unknown }> } })?.conversation_turn_metrics?.metrics;
    if (!metrics || typeof metrics !== "object") continue;
    for (const [k, v] of Object.entries(metrics)) {
      const n = typeof v?.elapsed_time === "number" ? v.elapsed_time : NaN;
      if (Number.isFinite(n) && /^[\w.-]{1,80}$/.test(k)) (by.get(k) ?? by.set(k, []).get(k)!).push(n);
    }
  }
  if (!by.size) return null;
  const parts = [...by].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => {
    const sorted = [...v].sort((a, b) => a - b);
    return `${k} median ${sorted[Math.floor((sorted.length - 1) / 2)]!.toFixed(2)}s max ${sorted.at(-1)!.toFixed(2)}s (${v.length})`;
  });
  return `[voice] call metrics ${slug}: ${parts.join(" · ")}`;
}

/** One SSE stream in the OpenAI chat.completion.chunk format. */
function sseWriter(res: Response, model: string) {
  const id = `chatcmpl-${randomBytes(9).toString("hex")}`;
  const created = Math.floor(Date.now() / 1000);
  let open = true;
  res.on("close", () => (open = false));
  res.status(200).setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders();
  const chunk = (delta: Record<string, unknown>, finish: string | null = null) =>
    open && res.write(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
  chunk({ role: "assistant" });
  return {
    text: (t: string) => t && chunk({ content: t }),
    end: () => {
      chunk({}, "stop");
      if (open) res.write("data: [DONE]\n\n");
      res.end();
    },
  };
}

export function mountVoice(app: Express, d: VoiceDeps) {
  const doFetch = d.fetch ?? fetch;
  const apiKey = () => d.apiKey ?? config.ELEVENLABS_API_KEY;
  const baseUrl = () => (d.baseUrl ?? config.ELEVENLABS_BASE_URL).replace(/\/+$/, "");
  const agentOf = (slug: string) => d.db.getSetting(voiceAgentSetting(slug)) || null;
  // A seller with a phone agent (src/callNumbers.ts) takes calls on that number: no in-browser calls.
  const phoneAgent = (seller: SellerContext) => !!callNumberFor(seller, d.db.getSetting(callNumberSetting(seller.config.slug)));
  const enabled = (seller: SellerContext) => !!apiKey() && !!agentOf(seller.config.slug) && !phoneAgent(seller);
  const queues = new Map<string, Promise<unknown>>();
  // Calls started from a chat: "<slug>:<call id>" → the chat's session id. The call id is issued here,
  // so a page can only join the chat it already holds. Kept in memory and in the db, so a call that
  // outlives a server restart (a deploy) carries on in its chat instead of starting over.
  const calls = new Map<string, { chat: string; at: number }>();
  const callOf = (slug: string, callId: string): { chat: string; at: number } | null => {
    const k = `${slug}:${callId}`;
    let c = calls.get(k) ?? null;
    if (!c) {
      try {
        const v = JSON.parse(d.db.getSetting(`${CALL_SETTING}${k}`) ?? "null") as { chat?: unknown; at?: unknown } | null;
        if (v && typeof v.chat === "string" && typeof v.at === "number") calls.set(k, (c = { chat: v.chat, at: v.at }));
      } catch {
        c = null;
      }
    }
    return c && Date.now() - c.at < CALL_TTL_MS ? c : null;
  };
  const sessionOf = (slug: string, callId: string) => callOf(slug, callId)?.chat ?? `voice-${callId}`;
  // Each call's latest turn while this server runs (the stored session keeps it across a restart), and
  // the widgets waiting for a newer one: a turn's buttons reach the page the moment they are spoken.
  const live = new Map<string, { ui: VoiceUi; at: number }>();
  const waiting = new Map<string, Set<() => void>>();
  let waiters = 0;
  const publish = (slug: string, callId: string, ui: VoiceUi) => {
    const k = `${slug}:${callId}`;
    live.set(k, { ui, at: Date.now() });
    const w = waiting.get(k);
    if (w) {
      waiting.delete(k);
      for (const wake of [...w]) wake();
    }
  };
  const seqOf = (ui: VoiceUi) => (typeof ui.seq === "number" ? ui.seq : ui.turn * 2 + 1);
  const metricsRead = new Set<string>();
  const perIp = new RateLimiter(10, 60_000);
  const endedPerIp = new RateLimiter(10, 60_000);

  // The SDK's browser build, served from here (no third-party script host on the seller's pages).
  const sdkFile = (() => {
    try {
      return path.join(path.dirname(createRequire(import.meta.url).resolve("@elevenlabs/client")), "lib.iife.js");
    } catch {
      return null;
    }
  })();
  app.get("/vendor/elevenlabs-client.js", (_req, res) => {
    if (!sdkFile) return void res.status(404).end();
    res.setHeader("Cache-Control", "public, max-age=86400");
    res.sendFile(sdkFile);
  });

  // ---- the ElevenLabs Custom LLM ----

  const completions = async (req: Request, res: Response) => {
    const caller = d.apiCaller(req, res);
    if (!caller) return;
    const { seller, key } = caller;
    const body = req.body && typeof req.body === "object" ? (req.body as Record<string, unknown>) : {};
    const given = voiceSessionId(body);
    if (!given) {
      res.status(400).json({ error: { message: `No call id: add the line "${VOICE_PROMPT_LINE}" to the agent's system prompt, and start the call from the seller's page` } });
      return;
    }
    const internalId = sessionOf(seller.config.slug, given);
    const model = typeof body.model === "string" && body.model ? body.model.slice(0, 64) : VOICE_MODEL_ID;
    const stream = body.stream !== false;
    const queueKey = `${seller.config.slug}:${internalId}`;
    const arrived = Date.now();
    // ElevenLabs drops a request it no longer wants (the buyer kept talking, a speculative turn).
    let gone = false;
    res.on("close", () => {
      if (!res.writableEnded) gone = true;
    });

    // One turn at a time per call: a request that arrives while the last is still answering waits.
    const prev = queues.get(queueKey) ?? Promise.resolve();
    const run = prev.catch(() => {}).then(() => answer());
    queues.set(queueKey, run);
    try {
      await run;
    } finally {
      if (queues.get(queueKey) === run) queues.delete(queueKey);
    }

    async function answer() {
      const slug = seller.config.slug;
      const begun = Date.now();
      // Dropped while it waited for the turn before it: nobody hears it, and running it would hold up the
      // next request. Its words aren't lost: they come again in the next request (trailingUserText joins them).
      if (gone) return void console.log(`[voice] ${slug}: skipped a request ElevenLabs dropped while it waited (${secs(begun - arrived)})`);
      const session = d.sessions.get(slug, internalId);
      const held = (session.lead as { voice?: VoiceState }).voice;
      // A new call in the same chat starts its own state (what was answered, the last turn's buttons).
      const voice = held?.callId === given ? held : ((session.lead as { voice?: VoiceState }).voice = { callId: given });
      const lang = session.lead.details?.language ?? session.lead.language;
      const raw = trailingUserText(body.messages);
      // Until save_lead records the language, guess it from the caller's words (so a Hindi call's first filler is "Ji...").
      const hinglish = lang ? lang === "hinglish" || lang === "hindi" : soundsHindi(raw);
      const userCount = Array.isArray(body.messages)
        ? (body.messages as Array<{ role?: string; content?: unknown }>).filter((m) => m?.role === "user" && (typeof m.content !== "string" || hasWords(m.content))).length
        : 0;
      let spoken = "";
      const out = stream ? sseWriter(res, model) : null;
      const at: { firstWords?: number; filler?: number; options?: number; screen?: number } = {};
      const say = (t: string) => {
        const s = forSpeech(t);
        spoken += s;
        out?.text(s);
      };
      const finish = () => {
        if (out) out.end();
        else res.json({ id: `chatcmpl-${randomBytes(9).toString("hex")}`, object: "chat.completion", created: Math.floor(Date.now() / 1000), model, choices: [{ index: 0, message: { role: "assistant", content: spoken }, finish_reason: "stop" }] });
      };

      // No new words from the buyer. At the very start that is the call's opening (the agent has no
      // first message of its own). Mid-call it is ElevenLabs asking after a silence, a timeout or an
      // interruption: never greet again (that sounded like the call starting over); ask the open question again.
      if (!raw) {
        const msgs = Array.isArray(body.messages) ? (body.messages as Array<{ role?: string; content?: unknown }>) : [];
        const lastAgent = [...msgs].reverse().find((m) => m?.role === "assistant");
        const lastAgentText = typeof lastAgent?.content === "string" ? lastAgent.content : "";
        if (!lastAgent && !voice.lastReply && userCount === 0) say(voiceGreeting(seller.config.name));
        else say(nudge(voice.lastReply || lastAgentText, hinglish));
        return finish();
      }
      // ElevenLabs asked again for words already answered (a retry): say the same reply, run nothing.
      // (The same words in a new turn, like a second "haan", are a new answer: the call has one more buyer message.)
      if (voice.lastUserText === raw && voice.lastUserCount === userCount && voice.lastReply) {
        say(voice.lastReply);
        return finish();
      }
      // While logging in, a number said as words ("nine eight seven…") is the mobile or the OTP.
      const stage = session.lead.stage;
      const text = stage === "none" || stage === "otp_sent" || stage === "locked" ? spokenDigits(raw) : asciiDigits(raw);
      const input = checkInput(text);
      if (!input.ok) {
        say(hinglish ? "Maaf kijiye, kripya dobara boliye." : "Sorry, could you say that again?");
        return finish();
      }

      // A short filler when the first words are slow, so the caller isn't left in silence.
      let started = false;
      const filler = setTimeout(() => {
        if (!started && out) {
          // A real sentence: the voice speaks it at once, and ElevenLabs counts it as the reply starting
          // (a bare "Ji." didn't: it gave up on the turn at 5.3 s). Varied so a call doesn't repeat one phrase.
          out.text(fillerFor(hinglish, userCount - 1));
          at.filler = Date.now() - arrived;
        }
      }, d.fillerAfterMs ?? 900);
      const speaksHindi = () => {
        const l = session.lead.details?.language ?? session.lead.language;
        return l ? l === "hinglish" || l === "hindi" : hinglish;
      };
      const sep = () => (!spoken || /\s$/.test(spoken) ? "" : " ");
      let written = "";
      let optionsSaid = false;
      try {
        const { session: s, result } = await d.chatTurn(req, seller, internalId, input.text, {
          redacted: input.redacted,
          test: key.kind !== "live",
          voice: true,
          onText: (t) => {
            started = true;
            at.firstWords ??= Date.now() - arrived;
            written += t;
            say(t);
          },
          // The buttons, as soon as show_options ran: read out now (not after the turn's last model call)
          // and sent to the page, which shows them while they are spoken.
          // Only with a question already spoken that doesn't ask for the name or number: options are
          // never said on their own (the turn loop writes the question when the model gave none).
          onChips: (chips) => {
            if (optionsSaid || !chips.length || !lastQuestion(written) || asksContact(written)) return;
            optionsSaid = true;
            const options = spokenOptions(written, chips, speaksHindi());
            if (options) {
              started = true;
              say(`${sep()}${options}`);
            }
            at.options = Date.now() - arrived;
            const turn = session.turns + 1;
            publish(slug, given, { turn, seq: turn * 2, partial: true, reply: written.trim(), chips, cards: [], askFor: null, leadStage: session.lead.stage, heard: raw });
            at.screen = Date.now() - arrived;
          },
        });
        clearTimeout(filler);
        const asking = !!lastQuestion(result.text) && !asksContact(result.text);
        const options = optionsSaid || !asking ? "" : spokenOptions(result.text, result.askFor ? [] : result.chips, speaksHindi());
        if (options) {
          say(`${sep()}${options}`);
          at.options = Date.now() - arrived;
        }
        const v = ((s.lead as { voice?: VoiceState }).voice ??= {});
        const prevUi = v.callId === given ? v.ui : undefined;
        const chips = result.askFor || asksContact(result.text) ? [] : result.chips.length ? result.chips : carriedChips(prevUi, raw, result.text);
        v.callId = given;
        v.lastUserText = raw;
        v.lastUserCount = userCount;
        v.lastReply = spoken;
        v.ui = {
          turn: s.turns,
          seq: s.turns * 2 + 1,
          reply: result.text,
          chips,
          cards: result.cards.map((c) => ({ type: c.type, title: c.title, url: c.url, thumb: c.thumb ?? null, subtitle: c.subtitle, embed: c.embed ?? null })),
          ...(result.summary ? { summary: result.summary } : {}),
          askFor: result.askFor,
          leadStage: s.lead.stage,
          heard: raw,
        };
        d.sessions.save(s);
        publish(slug, given, v.ui);
        at.screen ??= Date.now() - arrived;
        finish();
        console.log(timingLine(slug, s.turns, { queued: begun - arrived, ...at, done: Date.now() - arrived }, result.calls));
        return;
      } catch (err) {
        clearTimeout(filler);
        console.error("[voice] turn failed", err);
        if (!spoken) say(hinglish ? "Maaf kijiye, abhi dikkat aa rahi hai. Kripya thodi der baad try kijiye." : "Sorry, I'm having trouble right now. Please try again in a moment.");
      }
      finish();
    }
  };
  // ElevenLabs appends /chat/completions to the server URL set on the agent; both forms work.
  app.post("/api/v1/bots/:slug/voice/v1/chat/completions", express.json({ limit: "256kb" }), completions);
  app.post("/api/v1/bots/:slug/voice/chat/completions", express.json({ limit: "256kb" }), completions);

  // ---- the page's side ----

  const sellerFor = (req: Request, res: Response): SellerContext | null => {
    const seller = d.sellers.get(String(req.params.seller));
    if (!seller) return void res.status(404).json({ error: "Unknown seller" }), null;
    if (!d.originAllowed(req, seller)) return void res.status(403).json({ error: "Origin not allowed" }), null;
    return seller;
  };

  app.get("/api/voice/:seller", (req, res) => {
    const seller = sellerFor(req, res);
    if (!seller) return;
    res.json({ enabled: enabled(seller), name: seller.config.name, color: seller.config.color });
  });

  // While the agent says its first message (3–5 s), write the prompt cache the first turn reads. Not awaited.
  const warmedAt = new Map<string, number>();
  const warmFor = (seller: SellerContext) => {
    if (!d.warm) return;
    const slug = seller.config.slug;
    const now = Date.now();
    if (now - (warmedAt.get(slug) ?? 0) < WARM_EVERY_MS) return;
    warmedAt.set(slug, now);
    const started = now;
    void d
      .warm(seller)
      .then((r) => {
        if (r) console.log(`[voice] cache warmed for ${slug} in ${((Date.now() - started) / 1000).toFixed(1)}s (${Math.round(r.cacheRead / 1000)}k read, ${Math.round(r.cacheWrite / 1000)}k written)`);
      })
      .catch((err) => {
        warmedAt.delete(slug);
        console.warn(`[voice] cache warm for ${slug} failed: ${(err as Error).message?.slice(0, 200)}`);
      });
  };

  app.post("/api/voice/:seller/session", express.json({ limit: "2kb" }), async (req, res) => {
    const seller = sellerFor(req, res);
    if (!seller) return;
    const agentId = agentOf(seller.config.slug);
    const key = apiKey();
    if (!agentId || !key) return void res.status(404).json({ error: "Voice calls are not set up for this seller" });
    if (!perIp.allow(req.ip ?? "unknown")) return void res.status(429).json({ error: "Too many calls. Please wait a minute." });
    try {
      const r = await doFetch(`${baseUrl()}/v1/convai/conversation/get-signed-url?agent_id=${encodeURIComponent(agentId)}`, { headers: { "xi-api-key": key } });
      const failText = r.ok ? undefined : await r.text().catch(() => "");
      d.agents?.noteKey(r.status, failText);
      if (!r.ok) {
        console.error(`[voice] signed URL for ${seller.config.slug}: HTTP ${r.status} ${(failText ?? "").slice(0, 200)}`);
        return void res.status(502).json({ error: "The call could not be started. Please try again." });
      }
      const j = (await r.json()) as { signed_url?: string };
      if (!j.signed_url) return void res.status(502).json({ error: "The call could not be started. Please try again." });
      const callId = randomBytes(18).toString("base64url");
      const chat = (req.body as { chatSessionId?: unknown } | undefined)?.chatSessionId;
      if (typeof chat === "string" && CHAT_SESSION_RE.test(chat) && !chat.startsWith("voice-")) {
        const now = Date.now();
        for (const [k, c] of calls) if (now - c.at > CALL_TTL_MS) calls.delete(k);
        for (const [k, l] of live) if (now - l.at > CALL_TTL_MS) live.delete(k);
        const k = `${seller.config.slug}:${callId}`;
        calls.set(k, { chat, at: now });
        d.db.setSetting(`${CALL_SETTING}${k}`, JSON.stringify({ chat, at: now }));
        d.db.pruneSettings(CALL_SETTING, new Date(now - CALL_TTL_MS).toISOString());
      }
      res.setHeader("Cache-Control", "no-store");
      res.json({ signedUrl: j.signed_url, sessionId: callId });
      warmFor(seller);
      // Not awaited, never blocks a call: an agent on its own LLM answers with its own prompt, not this bot.
      const slug = seller.config.slug;
      void d.agents
        ?.check(agentId, agentExpect(seller, `${req.protocol}://${req.headers.host}`))
        .then((c) => {
          if (!c.error && !c.usesBot)
            console.warn(`[voice] agent ${agentId} for ${slug} is not using this bot's Custom LLM: ${c.items.filter((i) => i.blocking).map((i) => i.text).join("; ")}`);
          const slow = c.items.filter((i) => i.speed && !i.ok);
          if (!c.error && slow.length) console.warn(`[voice] agent ${agentId} for ${slug} has settings that slow calls: ${slow.map((i) => i.text.replace(/^Speed: /, "")).join("; ")}`);
        })
        .catch(() => {});
    } catch (err) {
      console.error("[voice] signed URL failed", err);
      res.status(502).json({ error: "The call could not be started. Please try again." });
    }
  });

  // A call ended: why, when the buyer didn't end it (an agent setting, an ElevenLabs error), and a little
  // later ElevenLabs' own timings for each turn (speech-to-text, this server, the voice). Logged only.
  app.post("/api/voice/:seller/ended", express.json({ limit: "4kb" }), (req, res) => {
    const seller = sellerFor(req, res);
    if (!seller) return;
    if (!endedPerIp.allow(req.ip ?? "unknown")) return void res.status(429).end();
    const b = (req.body ?? {}) as Record<string, unknown>;
    const str = (v: unknown) => (typeof v === "string" ? v : typeof v === "number" ? String(v) : "").replace(/[\r\n]+/g, " ").slice(0, 300);
    const slug = seller.config.slug;
    if (str(b.reason) && str(b.reason) !== "user") console.warn(`[voice] call ended for ${slug}: reason=${str(b.reason)} code=${str(b.closeCode)} ${str(b.closeReason)} ${str(b.message)} ${str(b.context)}`.trim());
    const conv = typeof b.conversationId === "string" && CONVERSATION_RE.test(b.conversationId) ? b.conversationId : null;
    const key = apiKey();
    if (conv && key && !metricsRead.has(conv) && metricsRead.size < 5000) {
      metricsRead.add(conv);
      setTimeout(() => {
        doFetch(`${baseUrl()}/v1/convai/conversations/${encodeURIComponent(conv)}`, { headers: { "xi-api-key": key } })
          .then(async (r) => {
            if (!r.ok) return console.warn(`[voice] call metrics ${slug}: HTTP ${r.status}`);
            const line = callMetricsLine(slug, await r.json());
            console.log(line ?? `[voice] call metrics ${slug}: none in the conversation record`);
          })
          .catch((err) => console.warn(`[voice] call metrics ${slug}: ${err instanceof Error ? err.message : String(err)}`));
      }, d.metricsAfterMs ?? METRICS_AFTER_MS).unref?.();
    }
    res.status(204).end();
  });

  app.get("/api/voice/:seller/ui", async (req, res) => {
    const seller = sellerFor(req, res);
    if (!seller) return;
    const sid = typeof req.query.sessionId === "string" ? req.query.sessionId : "";
    if (!VOICE_SESSION_RE.test(sid)) return void res.status(400).json({ error: "sessionId is required" });
    const slug = seller.config.slug;
    const k = `${slug}:${sid}`;
    const current = (): VoiceUi | null => {
      const stored = d.db.loadSession(`${slug}:${sessionOf(slug, sid)}`);
      const v = (stored?.lead as { voice?: VoiceState } | undefined)?.voice;
      // Only this call's turns (a chat's earlier call left its own).
      const saved = v && (v.callId === sid || (!v.callId && !callOf(slug, sid))) ? (v.ui ?? null) : null;
      const now = live.get(k)?.ui ?? null;
      return now && (!saved || seqOf(now) >= seqOf(saved)) ? now : saved;
    };
    // `after`: the page already has that update; wait (up to 15 s) for a newer one.
    const after = typeof req.query.after === "string" && /^-?\d{1,9}$/.test(req.query.after) ? Number(req.query.after) : null;
    let ui = current();
    if (after !== null && (!ui || seqOf(ui) <= after)) {
      const set = waiting.get(k) ?? new Set<() => void>();
      if (set.size < 4 && waiters < 1000) {
        await new Promise<void>((resolve) => {
          let done = false;
          const wake = () => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            set.delete(wake);
            if (!set.size && waiting.get(k) === set) waiting.delete(k);
            waiters--;
            resolve();
          };
          const timer = setTimeout(wake, d.uiWaitMs ?? UI_WAIT_MS);
          waiters++;
          set.add(wake);
          waiting.set(k, set);
          req.on("close", wake);
        });
        ui = current();
      }
    }
    if (res.writableEnded || res.destroyed) return;
    res.setHeader("Cache-Control", "no-store");
    // longPoll: this server waits for `after`, so the page may ask again at once.
    res.json({ ui: after !== null && ui && seqOf(ui) <= after ? null : ui, longPoll: true });
  });
}
