import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import type { Lead } from "./tools.js";
import type { Quotation } from "./quotation.js";

/** Rows written before multi-seller support belong to the original seller. */
export const LEGACY_SELLER = "jayshree-machinetools";

export interface StoredSession {
  /** "<seller>:<browser session id>" */
  id: string;
  seller: string;
  messages: unknown[];
  lead: unknown;
  seenCatalogue: unknown[];
  pendingNotes: string[];
  lastQuery: string;
  turns: number;
  createdAt: number;
  lastSeen: number;
  /** Running token and cost totals for the chat (see ChatUsage in session.ts). */
  usage?: unknown;
  /** Unique id of this conversation (a browser's chats after an expiry or New chat get new ones). */
  chatId?: string;
}

export type BotKeyKind = "live" | "test";

/** One product block of a WhatsApp brochure PDF (src/whatsapp.ts). */
export interface BrochureProduct {
  title: string;
  url: string;
  image: string | null;
  specs: Array<[string, string]>;
  description: string;
  /** The listed rate ("₹ 4,50,000/Piece"), only when the seller allows listed prices on calls; else "". */
  rate: string;
}

/** A WhatsApp send during a Sarvam call: the brochure it carried and what AiSensy answered. */
export interface WaSend {
  id: number;
  token: string;
  seller: string;
  interactionId: string;
  /** 10-digit Indian mobile. */
  mobile: string;
  createdAt: string;
  status: "sent" | "failed" | "dry_run" | "test";
  error: string;
  data: { sellerName: string; buyerName: string; siteUrl: string; showRates: boolean; products: BrochureProduct[]; messageId?: string };
}

type NoteField = "application" | "relatedProduct" | "callback" | "language" | "buyerAsked" | "flag" | "notes" | "callSummary" | "channel";

/** The note columns of a lead, as stored: lists as comma text (buyer_asked) or JSON (notes). */
function noteColumns(l: Pick<Lead, NoteField>) {
  return {
    application: l.application ?? "",
    relatedProduct: l.relatedProduct ?? "",
    callback: l.callback ?? "",
    language: l.language ?? "",
    buyerAsked: (l.buyerAsked ?? []).join(","),
    flag: l.flag ?? "",
    notes: l.notes?.length ? JSON.stringify(l.notes) : "",
    callSummary: l.callSummary ?? "",
    channel: l.channel ?? "",
  };
}

function parseList(v: string): string[] {
  try {
    const a = JSON.parse(v);
    return Array.isArray(a) ? a.map(String) : [];
  } catch {
    return [];
  }
}

export interface StoredLead extends Lead {
  id: number;
}

/** A bot API key (only its hash is stored; the key itself is shown once when generated). */
export interface BotKey {
  id: number;
  seller: string;
  /** The first characters of the key, so admins can tell keys apart. */
  prefix: string;
  label: string;
  /** "live": real buyers, real leads. "test": a simulator; its leads are saved as test leads and its traces tagged eval. */
  kind: BotKeyKind;
  createdAt: string;
  lastUsedAt?: string;
  revokedAt?: string;
}

/** A seller's brand persona: added to the system prompt, and to every buyer turn. */
export interface SellerPersona {
  system: string;
  user: string;
}

/** Where a chat came from: the platform's seller site, the widget on the seller's own site, the bot API (Live key), a test (Test key), or a Sarvam agent's call (src/sarvam.ts). */
export type ChatSource = "website" | "embedded" | "api" | "voice" | "test" | "sarvam";
export const CHAT_SOURCES: ChatSource[] = ["website", "embedded", "api", "voice", "test", "sarvam"];

/** Test-run details a simulator sends in the Bot API's `meta`. */
export interface ChatRunMeta {
  runId?: string;
  scenarioId?: string;
  label?: string;
  language?: string;
  expectedProduct?: string;
}

/** One buyer message and the bot's reply, with every model call and each picker's product (see runTurn). */
export interface ChatTurnInput {
  chatId: string;
  seller: string;
  sessionId: string;
  source: ChatSource;
  meta?: ChatRunMeta;
  /** The buyer's name and masked mobile as known after the turn. */
  buyerName?: string | null;
  buyerMobile?: string | null;
  leadStage?: string | null;
  /** The chat's product after the turn (its spec questions' label). */
  product?: string | null;
  at?: string;
  traceId?: string | null;
  buyer: string;
  reply: string;
  chips?: string[];
  cards?: Array<{ type: string; title: string; url?: string }>;
  summary?: unknown;
  calls?: unknown[];
  picks?: object;
  costUsd?: number;
  inputTokens?: number;
  outputTokens?: number;
  fallback?: boolean;
  /** Spoken on a call (the voice channel), not typed. */
  voice?: boolean;
}

export interface ChatRow {
  chatId: string;
  seller: string;
  sessionId: string;
  source: ChatSource;
  runId: string | null;
  scenarioId: string | null;
  label: string | null;
  language: string | null;
  expectedProduct: string | null;
  buyerName: string | null;
  buyerMobile: string | null;
  startedAt: string;
  lastAt: string;
  turns: number;
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
  leadStage: string | null;
  product: string | null;
  summaryShown: boolean;
  /** At least one turn was spoken on a call. */
  called: boolean;
}

export interface ChatTurnRow {
  turn: number;
  at: string;
  traceId: string | null;
  buyer: string;
  reply: string;
  chips: string[];
  cards: Array<{ type: string; title: string; url?: string }>;
  summary: { rows: Array<{ label: string; value: string }>; note?: string } | null;
  calls: any[];
  product: Record<string, any>;
  costUsd: number;
  fallback: boolean;
  /** Spoken on a call. */
  voice: boolean;
}

export interface ChatFilter {
  seller?: string;
  source?: ChatSource;
  runId?: string;
  /** Matches the scenario id, buyer name, product or run id. */
  q?: string;
  /** Only chats with at least one call turn. */
  called?: boolean;
}

export interface TranscriptLine {
  seller: string;
  sessionId: string;
  role: "buyer" | "bot";
  text: string;
  guardrails?: string[];
  /** The conversation this line belongs to (see Session.chatId). */
  chatId?: string;
  /** Langfuse trace id of the bot reply (when tracing is on), so buyer feedback can be checked. */
  traceId?: string;
}

const MIGRATIONS = `
CREATE TABLE IF NOT EXISTS sessions (
  id             TEXT PRIMARY KEY,
  seller         TEXT NOT NULL,
  messages       TEXT NOT NULL,
  lead           TEXT NOT NULL,
  seen_catalogue TEXT NOT NULL,
  pending_notes  TEXT NOT NULL,
  last_query     TEXT NOT NULL DEFAULT '',
  turns          INTEGER NOT NULL DEFAULT 0,
  created_at     INTEGER NOT NULL,
  last_seen      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS sessions_last_seen ON sessions(last_seen);

CREATE TABLE IF NOT EXISTS transcript (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  seller      TEXT NOT NULL,
  session_id  TEXT NOT NULL,
  role        TEXT NOT NULL CHECK (role IN ('buyer', 'bot')),
  text        TEXT NOT NULL,
  guardrails  TEXT,
  at          TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS transcript_session ON transcript(session_id, id);

CREATE TABLE IF NOT EXISTS leads (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at   TEXT NOT NULL,
  seller       TEXT NOT NULL,
  session_id   TEXT NOT NULL,
  mobile       TEXT NOT NULL,
  name         TEXT NOT NULL,
  product      TEXT NOT NULL,
  requirements TEXT NOT NULL,
  quantity     TEXT NOT NULL,
  city         TEXT NOT NULL,
  page_url     TEXT
);

CREATE TABLE IF NOT EXISTS guardrail_events (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  at          TEXT NOT NULL,
  seller      TEXT NOT NULL,
  session_id  TEXT NOT NULL,
  rule        TEXT NOT NULL,
  original    TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS platform_prompts (
  key         TEXT PRIMARY KEY,
  value       TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS prompt_versions (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  scope       TEXT NOT NULL,
  a           TEXT NOT NULL,
  b           TEXT NOT NULL,
  source      TEXT NOT NULL,
  note        TEXT NOT NULL DEFAULT '',
  created_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS prompt_versions_scope ON prompt_versions (scope, id);

CREATE TABLE IF NOT EXISTS seller_prompts (
  seller          TEXT PRIMARY KEY,
  system_persona  TEXT NOT NULL DEFAULT '',
  user_persona    TEXT NOT NULL DEFAULT '',
  updated_at      TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS settings (
  key           TEXT PRIMARY KEY,
  value         TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS chats (
  chat_id           TEXT PRIMARY KEY,
  seller            TEXT NOT NULL,
  session_id        TEXT NOT NULL,
  source            TEXT NOT NULL,
  run_id            TEXT,
  scenario_id       TEXT,
  label             TEXT,
  language          TEXT,
  expected_product  TEXT,
  buyer_name        TEXT,
  buyer_mobile      TEXT,
  started_at        TEXT NOT NULL,
  last_at           TEXT NOT NULL,
  turns             INTEGER NOT NULL DEFAULT 0,
  cost_usd          REAL NOT NULL DEFAULT 0,
  input_tokens      INTEGER NOT NULL DEFAULT 0,
  output_tokens     INTEGER NOT NULL DEFAULT 0,
  lead_stage        TEXT,
  product           TEXT,
  summary_shown     INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS chats_seller ON chats(seller, last_at);
CREATE INDEX IF NOT EXISTS chats_last ON chats(last_at);
CREATE INDEX IF NOT EXISTS chats_run ON chats(run_id) WHERE run_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS chat_turns (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id   TEXT NOT NULL,
  turn      INTEGER NOT NULL,
  at        TEXT NOT NULL,
  trace_id  TEXT,
  buyer     TEXT NOT NULL,
  reply     TEXT NOT NULL,
  chips     TEXT NOT NULL DEFAULT '[]',
  cards     TEXT NOT NULL DEFAULT '[]',
  summary   TEXT,
  calls     TEXT NOT NULL DEFAULT '[]',
  product   TEXT NOT NULL DEFAULT '{}',
  cost_usd  REAL NOT NULL DEFAULT 0,
  fallback  INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS chat_turns_chat ON chat_turns(chat_id, turn);
CREATE TABLE IF NOT EXISTS quotations (
  token       TEXT PRIMARY KEY,
  seller      TEXT NOT NULL,
  chat_id     TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  data        TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS quotations_chat ON quotations(chat_id);
CREATE TABLE IF NOT EXISTS wa_sends (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  token          TEXT NOT NULL UNIQUE,
  seller         TEXT NOT NULL,
  interaction_id TEXT NOT NULL DEFAULT '',
  mobile         TEXT NOT NULL,
  created_at     TEXT NOT NULL,
  status         TEXT NOT NULL,
  error          TEXT NOT NULL DEFAULT '',
  data           TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS wa_sends_interaction ON wa_sends(interaction_id);
CREATE INDEX IF NOT EXISTS wa_sends_seller ON wa_sends(seller, created_at);
CREATE INDEX IF NOT EXISTS wa_sends_mobile ON wa_sends(mobile, created_at);
CREATE TABLE IF NOT EXISTS bot_keys (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  seller        TEXT NOT NULL,
  key_hash      TEXT NOT NULL UNIQUE,
  prefix        TEXT NOT NULL,
  label         TEXT NOT NULL DEFAULT '',
  created_at    TEXT NOT NULL,
  last_used_at  TEXT,
  revoked_at    TEXT
);
`;

/** SQLite store for chat sessions, transcripts, leads and guardrail events. */
export class ChatDb {
  private db: Database.Database;

  /** @param file a file path, or ":memory:" for tests */
  constructor(file: string) {
    if (file !== ":memory:") fs.mkdirSync(path.dirname(file), { recursive: true });
    this.db = new Database(file);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("busy_timeout = 5000");
    this.db.exec(MIGRATIONS);
    this.migrateToMultiSeller();
    if (!(this.db.prepare("PRAGMA table_info(transcript)").all() as Array<{ name: string }>).some((c) => c.name === "trace_id")) {
      this.db.exec("ALTER TABLE transcript ADD COLUMN trace_id TEXT");
    }
    if (!(this.db.prepare("PRAGMA table_info(sessions)").all() as Array<{ name: string }>).some((c) => c.name === "usage")) {
      this.db.exec("ALTER TABLE sessions ADD COLUMN usage TEXT");
    }
    // One id per conversation, so each chat is its own Langfuse session and transcript (older rows have none).
    for (const table of ["sessions", "transcript", "leads"]) {
      if (!(this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).some((c) => c.name === "chat_id")) {
        this.db.exec(`ALTER TABLE ${table} ADD COLUMN chat_id TEXT`);
      }
    }
    // Leads from simulated chats (the simulator API) are kept but hidden from the Leads page by default.
    if (!(this.db.prepare("PRAGMA table_info(leads)").all() as Array<{ name: string }>).some((c) => c.name === "test")) {
      this.db.exec("ALTER TABLE leads ADD COLUMN test INTEGER NOT NULL DEFAULT 0");
    }
    // The buyer's id on the platform that started the chat through the bot API (POST .../conversations).
    if (!(this.db.prepare("PRAGMA table_info(leads)").all() as Array<{ name: string }>).some((c) => c.name === "buyer_id")) {
      this.db.exec("ALTER TABLE leads ADD COLUMN buyer_id TEXT");
    }
    // The closing details asked after the spec questions (Nov 2026): individual or business, firm name, time frame.
    for (const col of ["buyer_type", "firm_name", "timeframe"]) {
      if (!(this.db.prepare("PRAGMA table_info(leads)").all() as Array<{ name: string }>).some((c) => c.name === col)) {
        this.db.exec(`ALTER TABLE leads ADD COLUMN ${col} TEXT NOT NULL DEFAULT ''`);
      }
    }
    // 0 when the mobile was taken on a voice call without an OTP (Dec 2026).
    if (!(this.db.prepare("PRAGMA table_info(leads)").all() as Array<{ name: string }>).some((c) => c.name === "mobile_verified")) {
      this.db.exec("ALTER TABLE leads ADD COLUMN mobile_verified INTEGER NOT NULL DEFAULT 1");
    }
    // What the bot notes for the team (Dec 2026, voice concept note): use, related product, callback slot,
    // language, what the buyer asked for, a junk flag, unanswered questions, a short summary, the channel.
    for (const col of ["application", "related_product", "callback", "language", "buyer_asked", "flag", "notes", "call_summary", "channel"]) {
      if (!(this.db.prepare("PRAGMA table_info(leads)").all() as Array<{ name: string }>).some((c) => c.name === col)) {
        this.db.exec(`ALTER TABLE leads ADD COLUMN ${col} TEXT NOT NULL DEFAULT ''`);
      }
    }
    // Keys made before key kinds existed served simulators, so they stay test keys.
    if (!(this.db.prepare("PRAGMA table_info(bot_keys)").all() as Array<{ name: string }>).some((c) => c.name === "kind")) {
      this.db.exec("ALTER TABLE bot_keys ADD COLUMN kind TEXT NOT NULL DEFAULT 'test'");
    }
    // Which turns were spoken on a call (Dec 2026): a call can start inside a typed chat, so the chat's
    // source (set by its first message) can't tell. Chats logged as voice were calls throughout.
    if (!(this.db.prepare("PRAGMA table_info(chat_turns)").all() as Array<{ name: string }>).some((c) => c.name === "voice")) {
      this.db.exec("ALTER TABLE chat_turns ADD COLUMN voice INTEGER NOT NULL DEFAULT 0");
      this.db.exec("UPDATE chat_turns SET voice = 1 WHERE chat_id IN (SELECT chat_id FROM chats WHERE source = 'voice')");
    }
    if (!(this.db.prepare("PRAGMA table_info(chats)").all() as Array<{ name: string }>).some((c) => c.name === "called")) {
      this.db.exec("ALTER TABLE chats ADD COLUMN called INTEGER NOT NULL DEFAULT 0");
      this.db.exec("UPDATE chats SET called = 1 WHERE source = 'voice'");
    }
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS leads_seller ON leads(seller, id);
      CREATE INDEX IF NOT EXISTS guardrail_events_seller ON guardrail_events(seller, id);
      CREATE INDEX IF NOT EXISTS transcript_trace ON transcript(trace_id) WHERE trace_id IS NOT NULL;
    `);
  }

  /**
   * Databases created before multi-seller support have no seller column. Add it, assign existing
   * rows to the original seller, and prefix their session ids so links and chats keep working.
   */
  private migrateToMultiSeller() {
    const hasSeller = (table: string) => (this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).some((c) => c.name === "seller");
    const legacy = LEGACY_SELLER.replace(/'/g, "''");
    this.db.transaction(() => {
      for (const table of ["sessions", "transcript", "leads", "guardrail_events"]) {
        if (hasSeller(table)) continue;
        this.db.exec(`ALTER TABLE ${table} ADD COLUMN seller TEXT NOT NULL DEFAULT '${legacy}'`);
        const col = table === "sessions" ? "id" : "session_id";
        this.db.exec(`UPDATE ${table} SET ${col} = seller || ':' || ${col} WHERE instr(${col}, ':') = 0`);
      }
    })();
  }

  loadSession(id: string): StoredSession | null {
    const row = this.db.prepare("SELECT * FROM sessions WHERE id = ?").get(id) as Record<string, any> | undefined;
    if (!row) return null;
    return {
      id: row.id,
      seller: row.seller,
      messages: JSON.parse(row.messages),
      lead: JSON.parse(row.lead),
      seenCatalogue: JSON.parse(row.seen_catalogue),
      pendingNotes: JSON.parse(row.pending_notes),
      lastQuery: row.last_query,
      turns: row.turns,
      createdAt: row.created_at,
      lastSeen: row.last_seen,
      usage: row.usage ? JSON.parse(row.usage) : undefined,
      chatId: row.chat_id ?? undefined,
    };
  }

  saveSession(s: StoredSession) {
    this.db
      .prepare(
        `INSERT INTO sessions (id, seller, messages, lead, seen_catalogue, pending_notes, last_query, turns, created_at, last_seen, usage, chat_id)
         VALUES (@id, @seller, @messages, @lead, @seenCatalogue, @pendingNotes, @lastQuery, @turns, @createdAt, @lastSeen, @usage, @chatId)
         ON CONFLICT(id) DO UPDATE SET messages = excluded.messages, lead = excluded.lead, seen_catalogue = excluded.seen_catalogue,
           pending_notes = excluded.pending_notes, last_query = excluded.last_query, turns = excluded.turns, last_seen = excluded.last_seen,
           usage = excluded.usage, chat_id = excluded.chat_id, created_at = excluded.created_at`,
      )
      .run({
        ...s,
        messages: JSON.stringify(s.messages),
        lead: JSON.stringify(s.lead),
        seenCatalogue: JSON.stringify(s.seenCatalogue),
        pendingNotes: JSON.stringify(s.pendingNotes),
        usage: s.usage === undefined ? null : JSON.stringify(s.usage),
        chatId: s.chatId ?? null,
      });
  }

  /** Deletes stored conversation state for idle sessions. Leads and transcripts are kept. */
  pruneSessions(olderThanDays = 30, now = Date.now()): number {
    return this.db.prepare("DELETE FROM sessions WHERE last_seen < ?").run(now - olderThanDays * 86_400_000).changes;
  }

  appendTranscript(line: TranscriptLine) {
    this.db
      .prepare("INSERT INTO transcript (seller, session_id, role, text, guardrails, at, trace_id, chat_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(line.seller, line.sessionId, line.role, line.text, line.guardrails?.length ? line.guardrails.join(",") : null, new Date().toISOString(), line.traceId ?? null, line.chatId ?? null);
  }

  // ---- the chats log (every conversation, with each turn's model calls and product picks) ----

  /** Records one turn: creates or updates the chat's row and appends the turn (one transaction). Returns the turn number. */
  recordTurn(t: ChatTurnInput): number {
    const at = t.at ?? new Date().toISOString();
    return this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO chats (chat_id, seller, session_id, source, run_id, scenario_id, label, language, expected_product, buyer_name, buyer_mobile, started_at, last_at, turns, cost_usd, input_tokens, output_tokens, lead_stage, product, summary_shown, called)
           VALUES (@chatId, @seller, @sessionId, @source, @runId, @scenarioId, @label, @language, @expectedProduct, @buyerName, @buyerMobile, @at, @at, 1, @cost, @inTok, @outTok, @leadStage, @product, @summary, @called)
           ON CONFLICT(chat_id) DO UPDATE SET last_at = excluded.last_at, turns = turns + 1, cost_usd = cost_usd + excluded.cost_usd, called = MAX(called, excluded.called),
             input_tokens = input_tokens + excluded.input_tokens, output_tokens = output_tokens + excluded.output_tokens,
             lead_stage = excluded.lead_stage, product = COALESCE(excluded.product, product), summary_shown = MAX(summary_shown, excluded.summary_shown),
             buyer_name = COALESCE(excluded.buyer_name, buyer_name), buyer_mobile = COALESCE(excluded.buyer_mobile, buyer_mobile),
             run_id = COALESCE(run_id, excluded.run_id), scenario_id = COALESCE(scenario_id, excluded.scenario_id), label = COALESCE(label, excluded.label),
             language = COALESCE(language, excluded.language), expected_product = COALESCE(expected_product, excluded.expected_product)`,
        )
        .run({
          chatId: t.chatId,
          seller: t.seller,
          sessionId: t.sessionId,
          source: t.source,
          runId: t.meta?.runId ?? null,
          scenarioId: t.meta?.scenarioId ?? null,
          label: t.meta?.label ?? null,
          language: t.meta?.language ?? null,
          expectedProduct: t.meta?.expectedProduct ?? null,
          buyerName: t.buyerName || null,
          buyerMobile: t.buyerMobile || null,
          at,
          cost: t.costUsd ?? 0,
          inTok: t.inputTokens ?? 0,
          outTok: t.outputTokens ?? 0,
          leadStage: t.leadStage ?? null,
          product: t.product ?? null,
          summary: t.summary ? 1 : 0,
          called: t.voice || t.source === "voice" ? 1 : 0,
        });
      const turn = (this.db.prepare("SELECT turns FROM chats WHERE chat_id = ?").get(t.chatId) as { turns: number }).turns;
      this.db
        .prepare("INSERT INTO chat_turns (chat_id, turn, at, trace_id, buyer, reply, chips, cards, summary, calls, product, cost_usd, fallback, voice) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(
          t.chatId,
          turn,
          at,
          t.traceId || null,
          t.buyer,
          t.reply,
          JSON.stringify(t.chips ?? []),
          JSON.stringify(t.cards ?? []),
          t.summary ? JSON.stringify(t.summary) : null,
          JSON.stringify(t.calls ?? []),
          JSON.stringify(t.picks ?? {}),
          t.costUsd ?? 0,
          t.fallback ? 1 : 0,
          t.voice || t.source === "voice" ? 1 : 0,
        );
      return turn;
    })();
  }

  private chatWhere(f: ChatFilter): { sql: string; args: unknown[] } {
    const parts: string[] = [];
    const args: unknown[] = [];
    if (f.seller) parts.push("seller = ?"), args.push(f.seller);
    // "voice" means a call anywhere in the chat: a call can start inside a typed chat.
    if (f.source === "voice") parts.push("(called = 1 OR source = 'voice')");
    else if (f.source) parts.push("source = ?"), args.push(f.source);
    if (f.runId) parts.push("run_id = ?"), args.push(f.runId);
    if (f.called) parts.push("(called = 1 OR source = 'voice')");
    if (f.q?.trim()) {
      const like = `%${f.q.trim().replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
      parts.push("(scenario_id LIKE ? ESCAPE '\\' OR buyer_name LIKE ? ESCAPE '\\' OR product LIKE ? ESCAPE '\\' OR run_id LIKE ? ESCAPE '\\' OR expected_product LIKE ? ESCAPE '\\')");
      args.push(like, like, like, like, like);
    }
    return { sql: parts.length ? `WHERE ${parts.join(" AND ")}` : "", args };
  }

  private static chatRow(r: Record<string, any>): ChatRow {
    return {
      chatId: r.chat_id,
      seller: r.seller,
      sessionId: r.session_id,
      source: r.source,
      runId: r.run_id,
      scenarioId: r.scenario_id,
      label: r.label,
      language: r.language,
      expectedProduct: r.expected_product,
      buyerName: r.buyer_name,
      buyerMobile: r.buyer_mobile,
      startedAt: r.started_at,
      lastAt: r.last_at,
      turns: r.turns,
      costUsd: r.cost_usd,
      inputTokens: r.input_tokens,
      outputTokens: r.output_tokens,
      leadStage: r.lead_stage,
      product: r.product,
      summaryShown: !!r.summary_shown,
      called: !!r.called || r.source === "voice",
    };
  }

  /** Chats, newest first. */
  listChats(f: ChatFilter = {}, opts: { limit?: number; offset?: number } = {}): { rows: ChatRow[]; total: number } {
    const w = this.chatWhere(f);
    const total = (this.db.prepare(`SELECT COUNT(*) AS n FROM chats ${w.sql}`).get(...w.args) as { n: number }).n;
    const rows = this.db.prepare(`SELECT * FROM chats ${w.sql} ORDER BY last_at DESC LIMIT ? OFFSET ?`).all(...w.args, opts.limit ?? 50, opts.offset ?? 0) as Record<string, any>[];
    return { rows: rows.map(ChatDb.chatRow), total };
  }

  /** How many chats per source (for the filter chips), optionally for one seller. */
  chatCounts(seller?: string): Record<ChatSource, number> {
    const rows = this.db.prepare(`SELECT source, COUNT(*) AS n FROM chats ${seller ? "WHERE seller = ?" : ""} GROUP BY source`).all(...(seller ? [seller] : [])) as Array<{ source: ChatSource; n: number }>;
    const out = { website: 0, embedded: 0, api: 0, voice: 0, test: 0, sarvam: 0 } as Record<ChatSource, number>;
    for (const r of rows) out[r.source] = r.n;
    out.voice = (this.db.prepare(`SELECT COUNT(*) AS n FROM chats WHERE (called = 1 OR source = 'voice') ${seller ? "AND seller = ?" : ""}`).get(...(seller ? [seller] : [])) as { n: number }).n;
    return out;
  }

  /** Test runs (simulator run ids), newest first, optionally for one seller. */
  chatRuns(seller?: string): Array<{ runId: string; sellers: string; chats: number; turns: number; costUsd: number; startedAt: string; lastAt: string }> {
    return this.db
      .prepare(
        `SELECT run_id AS runId, GROUP_CONCAT(DISTINCT seller) AS sellers, COUNT(*) AS chats, SUM(turns) AS turns, SUM(cost_usd) AS costUsd, MIN(started_at) AS startedAt, MAX(last_at) AS lastAt
         FROM chats WHERE run_id IS NOT NULL ${seller ? "AND seller = ?" : ""} GROUP BY run_id ORDER BY MAX(last_at) DESC`,
      )
      .all(...(seller ? [seller] : [])) as any[];
  }

  chat(chatId: string): ChatRow | null {
    const r = this.db.prepare("SELECT * FROM chats WHERE chat_id = ?").get(chatId) as Record<string, any> | undefined;
    return r ? ChatDb.chatRow(r) : null;
  }

  chatTurns(chatId: string): ChatTurnRow[] {
    return (this.db.prepare("SELECT * FROM chat_turns WHERE chat_id = ? ORDER BY turn, id").all(chatId) as Record<string, any>[]).map((r) => ({
      turn: r.turn,
      at: r.at,
      traceId: r.trace_id,
      buyer: r.buyer,
      reply: r.reply,
      chips: JSON.parse(r.chips),
      cards: JSON.parse(r.cards),
      summary: r.summary ? JSON.parse(r.summary) : null,
      calls: JSON.parse(r.calls),
      product: JSON.parse(r.product),
      costUsd: r.cost_usd,
      fallback: !!r.fallback,
      voice: !!r.voice,
    }));
  }

  /** Every turn of a set of chats (a run's report), with its chat. */
  chatTurnsFor(f: ChatFilter): Array<{ chat: ChatRow; turn: ChatTurnRow }> {
    const w = this.chatWhere(f);
    const chats = (this.db.prepare(`SELECT * FROM chats ${w.sql}`).all(...w.args) as Record<string, any>[]).map(ChatDb.chatRow);
    return chats.flatMap((chat) => this.chatTurns(chat.chatId).map((turn) => ({ chat, turn })));
  }

  /** Whether a run already has a logged chat for this scenario (a run that was logged live is not imported again). */
  hasRunScenario(runId: string, seller: string, scenarioId: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM chats WHERE run_id = ? AND seller = ? AND scenario_id = ? LIMIT 1").get(runId, seller, scenarioId);
  }

  /** Whether a chat is already in the log (imports skip those). */
  hasChat(chatId: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM chats WHERE chat_id = ?").get(chatId);
  }

  /** Whether this session has a bot reply with this trace id (buyers may only rate their own replies). */
  hasTrace(sessionId: string, traceId: string): boolean {
    return this.traceChat(sessionId, traceId) !== undefined;
  }

  /** The chat a bot reply's trace belongs to: its chat id, null for rows from before chat ids, undefined if not this session's. */
  traceChat(sessionId: string, traceId: string): string | null | undefined {
    const row = this.db.prepare("SELECT chat_id FROM transcript WHERE session_id = ? AND trace_id = ? AND role = 'bot' LIMIT 1").get(sessionId, traceId) as { chat_id: string | null } | undefined;
    return row ? row.chat_id : undefined;
  }

  transcript(sessionId: string): Array<{ role: string; text: string; guardrails: string | null; at: string; chatId: string | null }> {
    return this.db.prepare("SELECT role, text, guardrails, at, chat_id AS chatId FROM transcript WHERE session_id = ? ORDER BY id").all(sessionId) as any[];
  }

  insertLead(lead: Lead): number {
    return Number(
      this.db
        .prepare(
          `INSERT INTO leads (created_at, seller, session_id, mobile, name, product, requirements, quantity, city, page_url, chat_id, test, buyer_id, buyer_type, firm_name, timeframe, mobile_verified,
             application, related_product, callback, language, buyer_asked, flag, notes, call_summary, channel)
           VALUES (@createdAt, @seller, @sessionId, @mobile, @name, @product, @requirements, @quantity, @city, @pageUrl, @chatId, @test, @buyerId, @buyerType, @firm, @timeframe, @mobileVerified,
             @application, @relatedProduct, @callback, @language, @buyerAsked, @flag, @notes, @callSummary, @channel)`,
        )
        .run({
          createdAt: lead.createdAt,
          seller: lead.seller,
          sessionId: lead.sessionId,
          mobile: lead.mobile,
          name: lead.name,
          product: lead.product,
          requirements: lead.requirements,
          quantity: lead.quantity,
          city: lead.city,
          pageUrl: lead.pageUrl ?? null,
          chatId: lead.chatId ?? null,
          test: lead.test ? 1 : 0,
          buyerId: lead.buyerId ?? null,
          buyerType: lead.buyerType ?? "",
          firm: lead.firm ?? "",
          timeframe: lead.timeframe ?? "",
          mobileVerified: lead.mobileVerified === false ? 0 : 1,
          ...noteColumns(lead),
        }).lastInsertRowid,
    );
  }

  /** Updates the requirement details of a session's lead (save_lead called again after the ISQs). */
  updateLead(seller: string, sessionId: string, fields: Pick<Lead, "product" | "requirements" | "quantity" | "city" | "buyerType" | "firm" | "timeframe" | "mobileVerified" | NoteField> & { mobile?: string }): boolean {
    const row = this.db.prepare("SELECT id FROM leads WHERE seller = ? AND session_id = ? ORDER BY id DESC LIMIT 1").get(seller, sessionId) as { id: number } | undefined;
    if (!row) return false;
    // A mobile taken on a call can be corrected (save_mobile again); an OTP-verified one never changes here.
    if (fields.mobileVerified === false && fields.mobile) this.db.prepare("UPDATE leads SET mobile = ?, mobile_verified = 0 WHERE id = ?").run(fields.mobile, row.id);
    this.db
      .prepare(
        `UPDATE leads SET product = @product, requirements = @requirements, quantity = @quantity, city = @city, buyer_type = @buyerType, firm_name = @firm, timeframe = @timeframe,
           application = @application, related_product = @relatedProduct, callback = @callback, language = @language, buyer_asked = @buyerAsked, flag = @flag, notes = @notes, call_summary = @callSummary, channel = @channel
         WHERE id = @id`,
      )
      .run({ product: fields.product, requirements: fields.requirements, quantity: fields.quantity, city: fields.city, buyerType: fields.buyerType ?? "", firm: fields.firm ?? "", timeframe: fields.timeframe ?? "", ...noteColumns(fields), id: row.id });
    return true;
  }

  /** This seller's latest real lead from a mobile, outside the given chat session (a returning buyer). */
  lastLead(seller: string, mobile: string, notSessionId: string): { createdAt: string; name: string; product: string; quantity: string } | null {
    const r = this.db
      .prepare("SELECT created_at, name, product, quantity FROM leads WHERE seller = ? AND mobile = ? AND session_id != ? AND test = 0 AND flag = '' ORDER BY id DESC LIMIT 1")
      .get(seller, mobile, notSessionId) as { created_at: string; name: string; product: string; quantity: string } | undefined;
    return r ? { createdAt: r.created_at, name: r.name, product: r.product, quantity: r.quantity } : null;
  }

  /** The questions the bot couldn't answer in a seller's leads, newest first (to add to the FAQ). */
  unansweredQuestions(seller: string, limit = 50): Array<{ question: string; at: string; chatId: string | null }> {
    const rows = this.db.prepare("SELECT notes, created_at, chat_id FROM leads WHERE seller = ? AND test = 0 AND notes != '' ORDER BY id DESC LIMIT 500").all(seller) as Array<{ notes: string; created_at: string; chat_id: string | null }>;
    const out: Array<{ question: string; at: string; chatId: string | null }> = [];
    const seen = new Set<string>();
    for (const r of rows) {
      for (const q of parseList(r.notes)) {
        const k = q.toLowerCase();
        if (seen.has(k)) continue;
        seen.add(k);
        out.push({ question: q, at: r.created_at, chatId: r.chat_id });
        if (out.length >= limit) return out;
      }
    }
    return out;
  }

  /** Newest first. Leads from simulated chats only with `includeTest`. */
  listLeads(limit = 500, seller?: string, opts: { includeTest?: boolean } = {}): StoredLead[] {
    const where = [seller ? "seller = @seller" : "", opts.includeTest ? "" : "test = 0"].filter(Boolean);
    const rows = this.db
      .prepare(`SELECT * FROM leads ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY id DESC LIMIT @limit`)
      .all({ seller: seller ?? null, limit }) as Record<string, any>[];
    return rows.map((r) => ({
      id: r.id,
      createdAt: r.created_at,
      seller: r.seller,
      sessionId: r.session_id,
      mobile: r.mobile,
      name: r.name,
      product: r.product,
      requirements: r.requirements,
      quantity: r.quantity,
      city: r.city,
      pageUrl: r.page_url ?? undefined,
      chatId: r.chat_id ?? undefined,
      ...(r.test ? { test: true } : {}),
      ...(r.buyer_id ? { buyerId: r.buyer_id } : {}),
      ...(r.buyer_type ? { buyerType: r.buyer_type } : {}),
      ...(r.firm_name ? { firm: r.firm_name } : {}),
      ...(r.timeframe ? { timeframe: r.timeframe } : {}),
      ...(r.mobile_verified === 0 ? { mobileVerified: false } : {}),
      ...(r.application ? { application: r.application } : {}),
      ...(r.related_product ? { relatedProduct: r.related_product } : {}),
      ...(r.callback ? { callback: r.callback } : {}),
      ...(r.language ? { language: r.language } : {}),
      ...(r.buyer_asked ? { buyerAsked: String(r.buyer_asked).split(",").filter(Boolean) } : {}),
      ...(r.flag ? { flag: r.flag } : {}),
      ...(r.notes ? { notes: parseList(r.notes) } : {}),
      ...(r.call_summary ? { callSummary: r.call_summary } : {}),
      ...(r.channel ? { channel: r.channel } : {}),
    }));
  }

  /** Lead count per seller slug (real buyers only, not simulated chats). */
  leadCounts(): Record<string, number> {
    const rows = this.db.prepare("SELECT seller, COUNT(*) AS n FROM leads WHERE test = 0 GROUP BY seller").all() as Array<{ seller: string; n: number }>;
    return Object.fromEntries(rows.map((r) => [r.seller, r.n]));
  }

  /** Number of leads from simulated chats, per seller. */
  testLeadCount(seller?: string): number {
    const row = (seller
      ? this.db.prepare("SELECT COUNT(*) AS n FROM leads WHERE test = 1 AND seller = ?").get(seller)
      : this.db.prepare("SELECT COUNT(*) AS n FROM leads WHERE test = 1").get()) as { n: number };
    return row.n;
  }

  createBotKey(seller: string, keyHash: string, prefix: string, label: string, kind: BotKeyKind = "test"): number {
    return Number(
      this.db.prepare("INSERT INTO bot_keys (seller, key_hash, prefix, label, created_at, kind) VALUES (?, ?, ?, ?, ?, ?)").run(seller, keyHash, prefix, label, new Date().toISOString(), kind).lastInsertRowid,
    );
  }

  /** The active (not revoked) key with this hash. */
  findBotKey(keyHash: string): BotKey | null {
    const r = this.db.prepare("SELECT * FROM bot_keys WHERE key_hash = ? AND revoked_at IS NULL").get(keyHash) as Record<string, any> | undefined;
    return r ? botKeyRow(r) : null;
  }

  /** A seller's keys, newest first (revoked ones included). */
  listBotKeys(seller: string): BotKey[] {
    return (this.db.prepare("SELECT * FROM bot_keys WHERE seller = ? ORDER BY id DESC").all(seller) as Record<string, any>[]).map(botKeyRow);
  }

  revokeBotKey(seller: string, id: number): boolean {
    return this.db.prepare("UPDATE bot_keys SET revoked_at = ? WHERE id = ? AND seller = ? AND revoked_at IS NULL").run(new Date().toISOString(), id, seller).changes > 0;
  }

  touchBotKey(id: number) {
    this.db.prepare("UPDATE bot_keys SET last_used_at = ? WHERE id = ?").run(new Date().toISOString(), id);
  }

  logGuardrailEvents(seller: string, sessionId: string, events: Array<{ rule: string; original: string }>) {
    const insert = this.db.prepare("INSERT INTO guardrail_events (at, seller, session_id, rule, original) VALUES (?, ?, ?, ?, ?)");
    const at = new Date().toISOString();
    this.db.transaction(() => {
      for (const e of events) insert.run(at, seller, sessionId, e.rule, e.original);
    })();
  }

  guardrailEvents(limit = 200, seller?: string): Array<{ at: string; seller: string; session_id: string; rule: string; original: string }> {
    const sql = `SELECT at, seller, session_id, rule, original FROM guardrail_events ${seller ? "WHERE seller = ?" : ""} ORDER BY id DESC LIMIT ?`;
    return (seller ? this.db.prepare(sql).all(seller, limit) : this.db.prepare(sql).all(limit)) as any[];
  }

  getPrompts(seller: string): SellerPersona & { updatedAt: string | null } {
    const row = this.db.prepare("SELECT system_persona, user_persona, updated_at FROM seller_prompts WHERE seller = ?").get(seller) as
      | { system_persona: string; user_persona: string; updated_at: string }
      | undefined;
    return { system: row?.system_persona ?? "", user: row?.user_persona ?? "", updatedAt: row?.updated_at ?? null };
  }

  /** The common system prompt template or guardrails edited in admin ("system" or "guardrails"); null = the file default. */
  getPlatformPrompt(key: "system" | "guardrails"): { value: string; updatedAt: string } | null {
    const row = this.db.prepare("SELECT value, updated_at FROM platform_prompts WHERE key = ?").get(key) as { value: string; updated_at: string } | undefined;
    return row ? { value: row.value, updatedAt: row.updated_at } : null;
  }

  setPlatformPrompt(key: "system" | "guardrails", value: string | null) {
    if (value === null) this.db.prepare("DELETE FROM platform_prompts WHERE key = ?").run(key);
    else
      this.db
        .prepare("INSERT INTO platform_prompts (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at")
        .run(key, value, new Date().toISOString());
  }

  /** Saving two empty prompts removes the seller's row. */
  savePrompts(seller: string, p: SellerPersona) {
    if (!p.system.trim() && !p.user.trim()) {
      this.db.prepare("DELETE FROM seller_prompts WHERE seller = ?").run(seller);
      return;
    }
    this.db
      .prepare(
        `INSERT INTO seller_prompts (seller, system_persona, user_persona, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(seller) DO UPDATE SET system_persona = excluded.system_persona, user_persona = excluded.user_persona, updated_at = excluded.updated_at`,
      )
      .run(seller, p.system, p.user, new Date().toISOString());
  }

  /**
   * Prompt history. Scope "common" holds the system prompt (a) and guardrails (b); scope
   * "seller:<slug>" holds a brand persona's system (a) and user (b) parts. The newest 50 per scope are kept.
   */
  addPromptVersion(v: { scope: string; a: string; b: string; source: PromptVersionSource; note?: string }): number {
    const id = Number(
      this.db
        .prepare("INSERT INTO prompt_versions (scope, a, b, source, note, created_at) VALUES (?, ?, ?, ?, ?, ?)")
        .run(v.scope, v.a, v.b, v.source, (v.note ?? "").slice(0, 200), new Date().toISOString()).lastInsertRowid,
    );
    this.db
      .prepare("DELETE FROM prompt_versions WHERE scope = ? AND id NOT IN (SELECT id FROM prompt_versions WHERE scope = ? ORDER BY id DESC LIMIT 50)")
      .run(v.scope, v.scope);
    return id;
  }

  /** Newest first, each with its version number within the scope (v1 = oldest kept). */
  listPromptVersions(scope: string): PromptVersion[] {
    const rows = this.db.prepare("SELECT * FROM prompt_versions WHERE scope = ? ORDER BY id DESC").all(scope) as Record<string, any>[];
    const first = (this.db.prepare("SELECT COUNT(*) AS n FROM prompt_versions WHERE scope = ?").get(scope) as { n: number }).n;
    return rows.map((r, i) => toVersion(r, first - i));
  }

  getPromptVersion(id: number): PromptVersion | null {
    const r = this.db.prepare("SELECT * FROM prompt_versions WHERE id = ?").get(id) as Record<string, any> | undefined;
    if (!r) return null;
    const n = (this.db.prepare("SELECT COUNT(*) AS n FROM prompt_versions WHERE scope = ? AND id <= ?").get(r.scope, r.id) as { n: number }).n;
    return toVersion(r, n);
  }

  /** The newest version of a scope from a given source (e.g. the last built-in default recorded). */
  latestPromptVersion(scope: string, source?: PromptVersionSource): PromptVersion | null {
    const r = (
      source
        ? this.db.prepare("SELECT id FROM prompt_versions WHERE scope = ? AND source = ? ORDER BY id DESC LIMIT 1").get(scope, source)
        : this.db.prepare("SELECT id FROM prompt_versions WHERE scope = ? ORDER BY id DESC LIMIT 1").get(scope)
    ) as { id: number } | undefined;
    return r ? this.getPromptVersion(r.id) : null;
  }

  /** A platform setting (e.g. the Jev product pick mode), or undefined when never set. */
  getSetting(key: string): string | undefined {
    return (this.db.prepare("SELECT value FROM settings WHERE key = ?").get(key) as { value: string } | undefined)?.value;
  }

  setSetting(key: string, value: string) {
    this.db.prepare("INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at").run(key, value, new Date().toISOString());
  }

  /** Removes settings whose key starts with `prefix` and that were last set before `before` (an ISO time). */
  pruneSettings(prefix: string, before: string) {
    this.db.prepare("DELETE FROM settings WHERE substr(key, 1, ?) = ? AND updated_at < ?").run(prefix.length, prefix, before);
  }

  // ---- WhatsApp sends during Sarvam calls (src/whatsapp.ts): each brochure PDF and whether it went out ----

  addWaSend(s: Omit<WaSend, "id">): number {
    return Number(
      this.db
        .prepare("INSERT INTO wa_sends (token, seller, interaction_id, mobile, created_at, status, error, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
        .run(s.token, s.seller, s.interactionId, s.mobile, s.createdAt, s.status, s.error, JSON.stringify(s.data)).lastInsertRowid,
    );
  }

  setWaSendStatus(id: number, status: WaSend["status"], error = "") {
    this.db.prepare("UPDATE wa_sends SET status = ?, error = ? WHERE id = ?").run(status, error.slice(0, 300), id);
  }

  waSend(seller: string, token: string): WaSend | null {
    const r = this.db.prepare("SELECT * FROM wa_sends WHERE seller = ? AND token = ?").get(seller, token) as Record<string, any> | undefined;
    return r ? ChatDb.waRow(r) : null;
  }

  waSendsFor(interactionId: string): WaSend[] {
    if (!interactionId) return [];
    return (this.db.prepare("SELECT * FROM wa_sends WHERE interaction_id = ? ORDER BY id").all(interactionId) as Array<Record<string, any>>).map(ChatDb.waRow);
  }

  recentWaSends(seller: string, limit = 10): WaSend[] {
    return (this.db.prepare("SELECT * FROM wa_sends WHERE seller = ? ORDER BY id DESC LIMIT ?").all(seller, limit) as Array<Record<string, any>>).map(ChatDb.waRow);
  }

  /** Sends (any status but failed) to a mobile since a time, or within one call. */
  waSendCount(f: { mobile?: string; interactionId?: string; since: string }): number {
    const parts = ["created_at >= ?", "status != 'failed'"];
    const args: unknown[] = [f.since];
    if (f.mobile) parts.push("mobile = ?"), args.push(f.mobile);
    if (f.interactionId) parts.push("interaction_id = ?"), args.push(f.interactionId);
    return (this.db.prepare(`SELECT COUNT(*) AS n FROM wa_sends WHERE ${parts.join(" AND ")}`).get(...args) as { n: number }).n;
  }

  private static waRow(r: Record<string, any>): WaSend {
    let data: WaSend["data"];
    try {
      data = JSON.parse(r.data);
    } catch {
      data = { sellerName: "", buyerName: "", siteUrl: "", showRates: false, products: [] };
    }
    return { id: r.id, token: r.token, seller: r.seller, interactionId: r.interaction_id, mobile: r.mobile, createdAt: r.created_at, status: r.status, error: r.error, data };
  }

  /** A quotation made on a call (src/quotation.ts), kept so its PDF link keeps working. */
  saveQuotation(q: Quotation) {
    this.db.prepare("INSERT INTO quotations (token, seller, chat_id, created_at, data) VALUES (?, ?, ?, ?, ?)").run(q.token, q.seller, q.chatId, q.createdAt, JSON.stringify(q));
  }

  getQuotation(seller: string, token: string): Quotation | null {
    const r = this.db.prepare("SELECT data FROM quotations WHERE seller = ? AND token = ?").get(seller, token) as { data: string } | undefined;
    return r ? (JSON.parse(r.data) as Quotation) : null;
  }

  /** The quotations shared in a chat, newest first. */
  chatQuotations(chatId: string): Quotation[] {
    return (this.db.prepare("SELECT data FROM quotations WHERE chat_id = ? ORDER BY created_at DESC").all(chatId) as Array<{ data: string }>).map((r) => JSON.parse(r.data) as Quotation);
  }

  /** A consistent copy of the whole database in `file` (SQLite's online backup; chats can go on meanwhile). */
  async backupTo(file: string): Promise<void> {
    await this.db.backup(file);
  }

  close() {
    this.db.close();
  }
}

export type PromptVersionSource = "saved" | "reset" | "restored" | "built-in";

export interface PromptVersion {
  id: number;
  /** Position within its scope, 1 = oldest kept. */
  number: number;
  scope: string;
  a: string;
  b: string;
  source: PromptVersionSource;
  note: string;
  createdAt: string;
}

const toVersion = (r: Record<string, any>, number: number): PromptVersion => ({
  id: r.id,
  number,
  scope: r.scope,
  a: r.a,
  b: r.b,
  source: r.source,
  note: r.note ?? "",
  createdAt: r.created_at,
});

const botKeyRow = (r: Record<string, any>): BotKey => ({
  id: r.id,
  seller: r.seller,
  prefix: r.prefix,
  label: r.label,
  kind: r.kind === "live" ? "live" : "test",
  createdAt: r.created_at,
  ...(r.last_used_at ? { lastUsedAt: r.last_used_at } : {}),
  ...(r.revoked_at ? { revokedAt: r.revoked_at } : {}),
});
