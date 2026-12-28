/**
 * Sarvam Voice Agents ("Samvaad"), reached from our own pages (docs/SARVAM_WEB_CALLS.md).
 *
 * The six Sarvam sellers' agents already answer their landline numbers. This module adds:
 * - **Talk now**: a call in the browser. The page runs Sarvam's Web SDK with `baseUrl` pointing here; the
 *   SDK asks `GET /api/sarvam/:seller/rt/orgs/…/apps/…/url` and this server asks Sarvam for a single-use
 *   signed WebSocket URL with the workspace key (never sent to the page). Audio then goes browser ↔ Sarvam.
 * - **Call me back**: `POST /api/sarvam/:seller/callback` places one call from the agent to the buyer's
 *   phone (Sarvam's Instant Outbound API), with a one-time webhook URL for the result.
 * - **Every call in /admin/chats**, with a lead when a mobile is known: from Sarvam's call-completion
 *   webhooks (landline calls: the inbound deployment's signed webhook; call me back: the per-call webhook)
 *   and from Sarvam's analytics API (browser calls, and anything a webhook missed). One function imports a
 *   call, once per interaction id, whichever source sees it first.
 *
 * The bot itself is not involved: Sarvam's agent has its own prompt. Logs never carry the buyer's words or
 * mobile.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import express, { type Express, type Request, type Response } from "express";
import { config } from "./config.js";
import type { ChatDb } from "./db.js";
import { RateLimiter } from "./guardrails.js";
import type { SellerContext, SellerRegistry } from "./sellers.js";
import { normalizeMobile } from "./tools.js";
import { maskMobile } from "./tracing.js";
import { callNumberFor, callNumberSetting } from "./callNumbers.js";

/** One seller's Sarvam agent, saved on its admin page (setting `sarvam:<slug>`). */
export interface SarvamSellerConfig {
  /** The agent's id ("Copy agent ID" in the agent's ··· menu). */
  appId: string;
  /** A committed version; blank = the latest committed one. Call me back needs one. */
  version?: number;
  /** For call me back: the telephony connection and the agent number it calls from. */
  connectionId?: string;
  agentPhone?: string;
  /** Talk now (browser call) and Call me back, each switchable. */
  web: boolean;
  callback: boolean;
  /** Only when this seller's agent sits in another org or workspace than SARVAM_ORG_ID / SARVAM_WORKSPACE_ID. */
  orgId?: string;
  workspaceId?: string;
  /** The AiSensy API campaign for WhatsApp sends during this agent's calls; blank = AISENSY_CAMPAIGN (src/whatsapp.ts). */
  waCampaign?: string;
}

export const sarvamSetting = (slug: string) => `sarvam:${slug}`;
const SYNC_SETTING = "sarvam_sync:";
const REF_SETTING = "sarvam_ref:";
const HOOK_SETTING = "sarvam_hook:";
const ATTEMPT_SETTING = "sarvam_attempt:";
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const INTERACTION_RE = /^[A-Za-z0-9][A-Za-z0-9/._:-]{0,159}$/;
const TOKEN_RE = /^[A-Za-z0-9_-]{20,64}$/;
const REF_TTL_MS = 6 * 3_600_000;
const HOOK_TTL_MS = 3 * 86_400_000;

export function readSarvamConfig(db: Pick<ChatDb, "getSetting">, slug: string): SarvamSellerConfig | null {
  try {
    const v = JSON.parse(db.getSetting(sarvamSetting(slug)) ?? "null") as Partial<SarvamSellerConfig> | null;
    if (!v || typeof v.appId !== "string" || !ID_RE.test(v.appId)) return null;
    return {
      appId: v.appId,
      version: typeof v.version === "number" && Number.isInteger(v.version) && v.version > 0 ? v.version : undefined,
      connectionId: typeof v.connectionId === "string" && ID_RE.test(v.connectionId) ? v.connectionId : undefined,
      agentPhone: typeof v.agentPhone === "string" && v.agentPhone ? v.agentPhone : undefined,
      web: v.web !== false,
      callback: v.callback === true,
      orgId: typeof v.orgId === "string" && ID_RE.test(v.orgId) ? v.orgId : undefined,
      workspaceId: typeof v.workspaceId === "string" && ID_RE.test(v.workspaceId) ? v.workspaceId : undefined,
      waCampaign: typeof v.waCampaign === "string" && v.waCampaign.trim() ? v.waCampaign.trim().slice(0, 100) : undefined,
    };
  } catch {
    return null;
  }
}

/** A phone number as E.164 ("+917965864704"), or null. 10 digits are Indian. */
export function e164(raw: string): string | null {
  const d = raw.replace(/[^\d+]/g, "");
  const digits = d.replace(/\D/g, "");
  if (/^\d{10}$/.test(digits) && !d.startsWith("+")) return `+91${digits}`;
  if (/^0\d{10}$/.test(digits) && !d.startsWith("+")) return `+91${digits.slice(1)}`;
  if (digits.length >= 10 && digits.length <= 15) return `+${digits}`;
  return null;
}

/** Checks the admin form and returns the config to save, or the problems to show. */
export function cleanSarvamForm(b: Record<string, unknown>): { config: SarvamSellerConfig | null; errors: string[] } {
  const s = (k: string) => (typeof b[k] === "string" ? (b[k] as string).trim() : "");
  const errors: string[] = [];
  const appId = s("appId");
  if (!appId) return { config: null, errors };
  if (!ID_RE.test(appId)) errors.push("The agent ID has characters it can't have.");
  const versionText = s("version");
  const version = versionText ? Number(versionText) : undefined;
  if (versionText && !(Number.isInteger(version) && version! > 0)) errors.push("Version must be a whole number like 3, or blank for the latest.");
  const connectionId = s("connectionId") || undefined;
  if (connectionId && !ID_RE.test(connectionId)) errors.push("The connection ID has characters it can't have.");
  const agentPhoneText = s("agentPhone");
  const agentPhone = agentPhoneText ? e164(agentPhoneText) ?? undefined : undefined;
  if (agentPhoneText && !agentPhone) errors.push("The agent's number should be like +91 79658 64701.");
  const orgId = s("orgId") || undefined;
  const workspaceId = s("workspaceId") || undefined;
  if ((orgId && !ID_RE.test(orgId)) || (workspaceId && !ID_RE.test(workspaceId))) errors.push("The org or workspace ID has characters it can't have.");
  const waCampaign = s("waCampaign") || undefined;
  if (waCampaign && (waCampaign.includes("/") || waCampaign.length > 100)) errors.push("The AiSensy campaign name can't have '/' and must be under 100 characters.");
  const callback = b.callback === "on" || b.callback === true;
  if (callback && !connectionId) errors.push("Call me back needs the connection ID (Sarvam: Settings → Telephony connections).");
  if (callback && !version) errors.push("Call me back needs a committed version number (Sarvam's outbound API asks for one).");
  return { config: errors.length ? null : { appId, version, connectionId, agentPhone, web: b.web === "on" || b.web === true, callback, orgId, workspaceId, waCampaign }, errors };
}

/** A call as Sarvam reports it, from any source, in one shape. */
export interface SarvamCall {
  interactionId: string;
  appId: string;
  /** "web" (Talk now), "callback" (Call me back) or "phone" (the landline). */
  channel: "web" | "callback" | "phone";
  userPhone?: string | null;
  startedAt?: string | null;
  endedAt?: string | null;
  duration?: number | null;
  language?: string | null;
  variables: Record<string, unknown>;
  transcript: Array<{ role: "agent" | "user"; text: string }>;
  /** The chat session a call me back started (its lead is updated, not duplicated). */
  sessionId?: string;
}

const str = (v: unknown, max = 2000): string => (typeof v === "string" ? v : typeof v === "number" || typeof v === "boolean" ? String(v) : "").replace(/\s+/g, " ").trim().slice(0, max);

/** The first of these variables that has a value: agents name them differently. */
function pick(vars: Record<string, unknown>, names: string[], max = 300): string {
  const lower = new Map(Object.entries(vars).map(([k, v]) => [k.toLowerCase(), v]));
  for (const n of names) {
    const v = str(lower.get(n), max);
    if (v && !/^(null|none|n\/a|na|unknown|-)$/i.test(v)) return v;
  }
  return "";
}

/** Lead fields from the agent's variables (the names the team doc asks the agents to set, plus common ones). */
export function leadFields(vars: Record<string, unknown>) {
  return {
    name: pick(vars, ["buyer_name", "customer_name", "caller_name", "user_name", "name"]),
    mobile: pick(vars, ["buyer_mobile", "mobile", "mobile_number", "phone", "phone_number", "customer_phone", "contact_number"]),
    product: pick(vars, ["product", "product_name", "requirement_product", "item"]),
    quantity: pick(vars, ["quantity", "qty", "order_quantity"]),
    city: pick(vars, ["city", "delivery_city", "location"]),
    timeframe: pick(vars, ["timeframe", "time_frame", "timeline", "when_needed"]),
    requirements: pick(vars, ["requirement", "requirements", "specs", "specifications", "details"], 1000),
    summary: pick(vars, ["call_summary", "summary", "conversation_summary"], 1500),
    firm: pick(vars, ["firm", "firm_name", "company", "company_name", "business_name"]),
  };
}

/** Pairs the call's messages into chat turns: what the buyer said, then the agent's reply. */
export function pairTurns(transcript: SarvamCall["transcript"]): Array<{ buyer: string; reply: string }> {
  const turns: Array<{ buyer: string; reply: string }> = [];
  let buyer = "";
  for (const m of transcript) {
    const text = m.text.trim();
    if (!text) continue;
    if (m.role === "user") buyer = buyer ? `${buyer} ${text}` : text;
    else if (buyer || !turns.length) turns.push({ buyer, reply: text }), (buyer = "");
    else turns[turns.length - 1].reply += ` ${text}`;
  }
  if (buyer) turns.push({ buyer, reply: "" });
  return turns;
}

const CHANNEL_LABEL: Record<SarvamCall["channel"], string> = { web: "Sarvam browser call", callback: "Sarvam call back", phone: "Sarvam phone call" };

export interface SarvamDeps {
  sellers: SellerRegistry;
  db: ChatDb;
  originAllowed: (req: Request, seller?: SellerContext) => boolean;
  /** Tests pass a fake. */
  fetch?: typeof fetch;
  apiKey?: string;
  orgId?: string;
  workspaceId?: string;
  /** The signing secret of the stored webhook config the landline (inbound) deployments use. */
  webhookSecret?: string;
  baseUrl?: string;
  /** How often the analytics sync runs (minutes; 0 = never). Tests pass 0. */
  syncMinutes?: number;
  /** How long after a browser call ends its record is read (Sarvam caches the list for 60 s). */
  readAfterMs?: number;
  callbacksPerDay?: number;
}

export class Sarvam {
  keyRejectedAt: number | null = null;
  lastSyncError: string | null = null;
  private readonly doFetch: typeof fetch;
  private timer: NodeJS.Timeout | null = null;
  private syncing = new Set<string>();

  constructor(readonly d: SarvamDeps) {
    this.doFetch = d.fetch ?? fetch;
  }

  get apiKey() {
    return this.d.apiKey ?? config.SARVAM_API_KEY;
  }
  private get base() {
    return (this.d.baseUrl ?? config.SARVAM_BASE_URL).replace(/\/+$/, "");
  }
  org(c: SarvamSellerConfig) {
    return c.orgId ?? this.d.orgId ?? config.SARVAM_ORG_ID;
  }
  workspace(c: SarvamSellerConfig) {
    return c.workspaceId ?? this.d.workspaceId ?? config.SARVAM_WORKSPACE_ID;
  }
  configOf(slug: string) {
    return readSarvamConfig(this.d.db, slug);
  }
  /** The server can reach this seller's agent (key, org, workspace and agent id are all set). */
  ready(c: SarvamSellerConfig | null): c is SarvamSellerConfig {
    return !!c && !!this.apiKey && !!this.org(c) && !!this.workspace(c);
  }
  /** What the seller's pages may offer. */
  offer(seller: SellerContext) {
    const c = this.configOf(seller.config.slug);
    const ok = this.ready(c);
    return { web: ok && c.web, callback: ok && c.callback && !!c.connectionId && !!c.version && !!this.agentNumber(seller, c), config: c };
  }
  agentNumber(seller: SellerContext, c: SarvamSellerConfig): string | null {
    if (c.agentPhone) return c.agentPhone;
    const n = callNumberFor(seller, this.d.db.getSetting(callNumberSetting(seller.config.slug)));
    return n ? e164(n) : null;
  }
  configured(): boolean {
    return !!this.apiKey && this.d.sellers.list().some((s) => this.ready(this.configOf(s.config.slug)));
  }

  private noteKey(status: number) {
    if (status === 401 || status === 403) {
      if (this.keyRejectedAt === null) console.error(`[sarvam] Sarvam refused SARVAM_API_KEY (HTTP ${status}). Make a new key in Sarvam (Settings → API keys) and set it on the server.`);
      this.keyRejectedAt = Date.now();
    } else if (status >= 200 && status < 300) this.keyRejectedAt = null;
  }

  async request(url: string, init: RequestInit = {}): Promise<{ status: number; json: any; text: string }> {
    const r = await this.doFetch(url, { ...init, headers: { "X-API-Key": this.apiKey ?? "", ...(init.body ? { "Content-Type": "application/json" } : {}), ...(init.headers as Record<string, string> | undefined) }, signal: AbortSignal.timeout(15_000) });
    const text = await r.text().catch(() => "");
    let json: any = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    this.noteKey(r.status);
    return { status: r.status, json, text };
  }

  /** A single-use signed WebSocket URL for one browser call. */
  async signedUrl(c: SarvamSellerConfig): Promise<{ ok: true; url: string; referenceId: string } | { ok: false; status: number; error: string }> {
    const q = new URLSearchParams({ interaction_type: "call" });
    if (c.version) q.set("version", String(c.version));
    const r = await this.request(`${this.base}/app-runtime/orgs/${encodeURIComponent(this.org(c)!)}/workspaces/${encodeURIComponent(this.workspace(c)!)}/apps/${encodeURIComponent(c.appId)}/url?${q}`);
    if (r.status === 200 && typeof r.json?.url === "string" && typeof r.json?.reference_id === "string") return { ok: true, url: r.json.url, referenceId: r.json.reference_id };
    return { ok: false, status: r.status, error: problemText(r.status, r.text) };
  }

  /** Places one call from the agent to a phone (Instant Outbound API). Returns Sarvam's attempt id. */
  async outbound(c: SarvamSellerConfig, body: object): Promise<{ ok: true; attemptId: string } | { ok: false; status: number; error: string }> {
    const r = await this.request(`${this.base}/outbounds/v1/orgs/${encodeURIComponent(this.org(c)!)}/workspaces/${encodeURIComponent(this.workspace(c)!)}/outbounds`, { method: "POST", body: JSON.stringify(body) });
    const attemptId = str(r.json?.attempt_id, 100);
    if (r.status === 200 && attemptId) return { ok: true, attemptId };
    return { ok: false, status: r.status, error: problemText(r.status, r.text) };
  }

  /** Writes one call into the chats log (and a lead when a mobile is known). Returns false when it was already there. */
  importCall(seller: SellerContext, call: SarvamCall): boolean {
    const slug = seller.config.slug;
    const chatId = `sarvam-${call.interactionId.replace(/[^A-Za-z0-9_-]/g, "-")}`.slice(0, 120);
    if (this.d.db.hasChat(chatId)) return false;
    const turns = pairTurns(call.transcript);
    const f = leadFields(call.variables);
    const mobile = normalizeMobile(f.mobile) ?? (call.userPhone ? normalizeMobile(call.userPhone) : null);
    const sessionId = call.sessionId ?? `sarvam-${chatId}`;
    const at = call.startedAt ?? new Date().toISOString();
    const rows = [
      ["Call", `${CHANNEL_LABEL[call.channel]}${call.duration ? `, ${Math.round(call.duration)} s` : ""}`],
      ...Object.entries(call.variables)
        .filter(([, v]) => str(v, 300))
        .slice(0, 20)
        .map(([k, v]) => [k.replace(/_/g, " "), /mobile|phone|contact/i.test(k) && normalizeMobile(str(v)) ? maskMobile(str(v)) : str(v, 300)]),
      // What the agent sent on WhatsApp during the call (src/whatsapp.ts).
      ...this.d.db.waSendsFor(call.interactionId).map((w) => [
        "WhatsApp",
        `${w.status === "failed" ? "Not sent" : w.status === "dry_run" ? "Not sent (WhatsApp off)" : "Sent"} ${new Date(w.createdAt).toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit", timeZone: "Asia/Kolkata" })}: ${w.data.products.map((p) => p.title).join(", ")} (PDF)`,
      ]),
    ].map(([label, value]) => ({ label, value }));
    const lines = turns.length ? turns : [{ buyer: "", reply: "(no conversation: the call did not connect or nobody spoke)" }];
    lines.forEach((t, i) =>
      this.d.db.recordTurn({
        chatId,
        seller: slug,
        sessionId,
        source: "sarvam",
        meta: { language: call.language ?? undefined, label: CHANNEL_LABEL[call.channel] },
        buyerName: f.name || null,
        buyerMobile: mobile ? maskMobile(mobile) : null,
        product: f.product || null,
        at,
        buyer: t.buyer,
        reply: t.reply,
        summary: i === lines.length - 1 ? { rows } : undefined,
        voice: true,
      }),
    );
    const spoke = call.transcript.some((m) => m.role === "user" && m.text.trim());
    if (mobile && (spoke || call.sessionId)) {
      const fields = {
        product: f.product,
        requirements: f.requirements || (spoke ? "" : "Asked for a call back"),
        quantity: f.quantity,
        city: f.city,
        firm: f.firm,
        timeframe: f.timeframe,
        mobileVerified: false,
        callSummary: f.summary,
        language: call.language ?? "",
        channel: call.channel === "web" ? "sarvam-web" : call.channel === "callback" ? "sarvam-callback" : "sarvam-phone",
      };
      const updated = call.sessionId ? this.d.db.updateLead(slug, sessionId, { ...fields, mobile }) : false;
      if (!updated) this.d.db.insertLead({ createdAt: at, seller: slug, sessionId, chatId, mobile, name: f.name, ...fields });
    }
    console.log(`[sarvam] call imported for ${slug}: ${call.channel}, ${turns.length} turn(s)${mobile ? ", lead" : ""}`);
    return true;
  }

  /** Reads this seller's calls from Sarvam's analytics since the last read and imports the new ones. */
  async sync(seller: SellerContext, opts: { sinceMs?: number } = {}): Promise<{ imported: number; error?: string }> {
    const slug = seller.config.slug;
    const c = this.configOf(slug);
    if (!this.ready(c)) return { imported: 0, error: "Not set up" };
    if (this.syncing.has(slug)) return { imported: 0 };
    this.syncing.add(slug);
    try {
      const now = Date.now();
      const last = Date.parse(this.d.db.getSetting(`${SYNC_SETTING}${slug}`) ?? "");
      // Overlap 15 minutes (a call is listed once it ends); the first read goes back 7 days.
      const from = opts.sinceMs ?? (Number.isFinite(last) ? last - 15 * 60_000 : now - 7 * 86_400_000);
      let imported = 0;
      for (let page = 0, offset = 0; page < 20; page++) {
        const q = new URLSearchParams({ start_datetime: new Date(from).toISOString(), end_datetime: new Date(now).toISOString(), include_transcript: "true", limit: "100", offset: String(offset), sort_order: "asc" });
        const r = await this.request(`${this.base}/analytics/v1/${encodeURIComponent(this.org(c)!)}/${encodeURIComponent(this.workspace(c)!)}/${encodeURIComponent(c.appId)}/interactions?${q}`);
        if (r.status !== 200) {
          const error = problemText(r.status, r.text);
          this.lastSyncError = `${slug}: ${error}`;
          console.warn(`[sarvam] sync ${slug}: HTTP ${r.status}`);
          return { imported, error };
        }
        const items: any[] = Array.isArray(r.json?.items) ? r.json.items : [];
        for (const it of items) {
          const call = this.fromInteraction(c, it);
          if (call && this.importCall(seller, call)) imported++;
        }
        if (items.length < 100) break;
        offset += items.length;
      }
      this.d.db.setSetting(`${SYNC_SETTING}${slug}`, new Date(now).toISOString());
      this.lastSyncError = null;
      return { imported };
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      this.lastSyncError = `${slug}: ${error}`;
      console.warn(`[sarvam] sync ${slug} failed: ${error.slice(0, 200)}`);
      return { imported: 0, error: "Sarvam could not be reached" };
    } finally {
      this.syncing.delete(slug);
    }
  }

  /** One analytics item as a call (null for a dashboard test call or one with no id). */
  fromInteraction(c: SarvamSellerConfig, it: any): SarvamCall | null {
    const id = str(it?.interaction_id, 160);
    if (!INTERACTION_RE.test(id) || String(it?.is_debug_call) === "1") return null;
    const user = str(it.user_identifier, 100);
    const attempt = str(it.job_id, 100);
    const cb = attempt ? this.d.db.getSetting(`${ATTEMPT_SETTING}${attempt}`) : undefined;
    const channel: SarvamCall["channel"] = cb ? "callback" : user.startsWith("web-") || (str(it.channel_protocol) === "websocket" && !str(it.bot_contact_identifier)) ? "web" : str(it.channel_direction) === "outbound" ? "callback" : "phone";
    const transcript = Array.isArray(it.original_transcript) ? it.original_transcript : Array.isArray(it.translate_transcript) ? it.translate_transcript : [];
    return {
      interactionId: id,
      appId: c.appId,
      channel,
      userPhone: channel === "web" ? null : str(it.user_contact, 20) || null,
      startedAt: it.start_datetime ? toIso(it.start_datetime) : null,
      endedAt: it.end_datetime ? toIso(it.end_datetime) : null,
      duration: typeof it.duration_in_seconds === "number" ? it.duration_in_seconds : null,
      language: str(it.language_name, 30) || null,
      variables: it.agent_variables && typeof it.agent_variables === "object" ? it.agent_variables : {},
      transcript: transcript.map((m: any) => ({ role: m?.role === "user" ? "user" : "agent", text: str(m?.text) })),
      sessionId: cb ? (JSON.parse(cb) as { session: string }).session : undefined,
    };
  }

  /** A webhook payload (inbound deployment or a call me back) as a call. */
  fromWebhook(p: any, sessionId?: string): SarvamCall | null {
    const id = str(p?.interaction_id, 160);
    if (!INTERACTION_RE.test(id)) return null;
    const turns = Array.isArray(p.interaction_transcript) ? p.interaction_transcript : [];
    return {
      interactionId: id,
      appId: str(p.app_id, 128),
      channel: p.attempt_id || sessionId ? "callback" : "phone",
      userPhone: str(p.user_phone_number, 20) || null,
      startedAt: p.start_datetime ? toIso(p.start_datetime) : null,
      endedAt: p.end_datetime ? toIso(p.end_datetime) : null,
      duration: typeof p.duration === "number" ? p.duration : null,
      variables: { ...(p.output_agent_variables ?? {}), ...(p.final_agent_variables ?? {}) },
      transcript: turns.map((m: any) => ({ role: m?.role === "user" ? "user" : "agent", text: str(m?.indic_text) || str(m?.en_text) })),
      sessionId,
    };
  }

  sellerForApp(appId: string): SellerContext | null {
    return this.d.sellers.list().find((s) => this.configOf(s.config.slug)?.appId === appId) ?? null;
  }

  /** Every few minutes, each Sarvam seller's new calls (a webhook can be missed; browser calls have none). */
  start() {
    const minutes = this.d.syncMinutes ?? config.SARVAM_SYNC_MINUTES;
    if (!minutes || this.timer) return;
    const run = async () => {
      if (!this.apiKey) return;
      for (const s of this.d.sellers.list()) if (this.ready(this.configOf(s.config.slug))) await this.sync(s);
    };
    this.timer = setInterval(() => void run(), minutes * 60_000);
    this.timer.unref?.();
    setTimeout(() => void run(), 30_000).unref?.();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}

const toIso = (v: unknown): string | null => {
  const s = str(v, 40);
  if (!s) return null;
  const t = Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(s) ? s : `${s}Z`);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
};

/** What a Sarvam error means for whoever set the agent up. */
export function problemText(status: number, body = ""): string {
  if (status === 401 || status === 403) return "Key rejected: Sarvam refused SARVAM_API_KEY, or it isn't for this org and workspace";
  if (status === 404) return "Agent not found, or it has no committed version (check the agent ID, org and workspace)";
  if (status === 422) return `Sarvam rejected the request: ${body.slice(0, 200)}`;
  if (status === 429) return "Rate limited by Sarvam: try again in a minute";
  if (status === 402) return "Sarvam credits are used up";
  return `Sarvam answered HTTP ${status}`;
}

/** Checks a signed webhook delivery: `Sarvam-Signature: sha256=<hex>` over "<timestamp>.<raw body>", at most 5 minutes old. */
export function verifySignature(secret: string, timestamp: string | undefined, raw: Buffer, signature: string | undefined, now = Date.now()): boolean {
  if (!timestamp || !signature || !/^\d{9,12}$/.test(timestamp)) return false;
  if (Math.abs(now / 1000 - Number(timestamp)) > 300) return false;
  const expected = `sha256=${createHmac("sha256", secret).update(`${timestamp}.`).update(raw).digest("hex")}`;
  const a = Buffer.from(expected);
  const b = Buffer.from(signature.trim());
  return a.length === b.length && timingSafeEqual(a, b);
}

export function mountSarvam(app: Express, sarvam: Sarvam) {
  const { db, sellers } = sarvam.d;
  const perIp = new RateLimiter(6, 60_000);
  const cbPerIp = new RateLimiter(5, 3_600_000);
  const cbPerMobileShort = new RateLimiter(1, 10 * 60_000);
  const cbPerMobileDay = new RateLimiter(3, 86_400_000);
  const cbPerSellerDay = new RateLimiter(sarvam.d.callbacksPerDay ?? config.SARVAM_CALLBACKS_PER_DAY, 86_400_000);
  const endedPerIp = new RateLimiter(20, 60_000);
  const refs = new Map<string, { slug: string; at: number }>();

  const sellerFor = (req: Request, res: Response): SellerContext | null => {
    const seller = sellers.get(String(req.params.seller));
    if (!seller) return void res.status(404).json({ error: "Unknown seller" }), null;
    if (!sarvam.d.originAllowed(req, seller)) return void res.status(403).json({ error: "Origin not allowed" }), null;
    return seller;
  };
  const refOf = (slug: string, ref: string) => {
    let r = refs.get(ref) ?? null;
    if (!r) {
      try {
        r = JSON.parse(db.getSetting(`${REF_SETTING}${ref}`) ?? "null");
      } catch {
        r = null;
      }
    }
    return r && r.slug === slug && Date.now() - r.at < REF_TTL_MS ? r : null;
  };

  // The SDK's browser build is bundled into public/vendor/sarvam-sdk.js at build time (npm run build:vendor)
  // and served with the other static files, so the seller's pages load no third-party script host.

  app.get("/api/sarvam/:seller", (req, res) => {
    const seller = sellerFor(req, res);
    if (!seller) return;
    const o = sarvam.offer(seller);
    const number = callNumberFor(seller, db.getSetting(callNumberSetting(seller.config.slug)));
    res.setHeader("Cache-Control", "no-store");
    // The ids are not secret (they name the agent); the key never leaves this server.
    res.json({
      web: o.web,
      callback: o.callback,
      number,
      name: seller.config.name,
      ...(o.web && o.config ? { org_id: sarvam.org(o.config), workspace_id: sarvam.workspace(o.config), app_id: o.config.appId } : {}),
    });
  });

  // What the Web SDK asks for (its baseUrl is /api/sarvam/<slug>/rt/): the ids in the path are the page's and
  // are ignored; the seller's own config and the workspace key are used.
  app.get("/api/sarvam/:seller/rt/orgs/:org/workspaces/:ws/apps/:app/url", async (req, res) => {
    const seller = sellerFor(req, res);
    if (!seller) return;
    const o = sarvam.offer(seller);
    if (!o.web || !o.config) return void res.status(404).json({ error: "Browser calls are not set up for this seller" });
    if (!perIp.allow(req.ip ?? "unknown")) return void res.status(429).setHeader("x-retry-after", "60").json({ error: "Too many calls. Please wait a minute." });
    try {
      const r = await sarvam.signedUrl(o.config);
      if (!r.ok) {
        console.error(`[sarvam] signed URL for ${seller.config.slug}: ${r.error}`);
        return void res.status(r.status === 429 ? 429 : 502).json({ error: "The call could not be started. Please try again." });
      }
      const now = Date.now();
      for (const [k, v] of refs) if (now - v.at > REF_TTL_MS) refs.delete(k);
      refs.set(r.referenceId, { slug: seller.config.slug, at: now });
      db.setSetting(`${REF_SETTING}${r.referenceId}`, JSON.stringify({ slug: seller.config.slug, at: now }));
      db.pruneSettings(REF_SETTING, new Date(now - REF_TTL_MS).toISOString());
      res.setHeader("Cache-Control", "no-store");
      res.json({ url: r.url, reference_id: r.referenceId });
    } catch (err) {
      console.error(`[sarvam] signed URL for ${seller.config.slug} failed: ${err instanceof Error ? err.message : String(err)}`);
      res.status(502).json({ error: "The call could not be started. Please try again." });
    }
  });

  // A browser call ended: read its record from Sarvam a little later (the page's own captions are not stored).
  app.post("/api/sarvam/:seller/calls/:ref/ended", express.json({ limit: "2kb" }), (req, res) => {
    const seller = sellerFor(req, res);
    if (!seller) return;
    if (!endedPerIp.allow(req.ip ?? "unknown")) return void res.status(429).end();
    const ref = String(req.params.ref);
    if (!/^[A-Za-z0-9._:-]{4,128}$/.test(ref) || !refOf(seller.config.slug, ref)) return void res.status(404).end();
    setTimeout(() => void sarvam.sync(seller, { sinceMs: Date.now() - 2 * 3_600_000 }), sarvam.d.readAfterMs ?? 75_000).unref?.();
    res.status(204).end();
  });

  app.post("/api/sarvam/:seller/callback", express.json({ limit: "2kb" }), async (req, res) => {
    const seller = sellerFor(req, res);
    if (!seller) return;
    const o = sarvam.offer(seller);
    const c = o.config;
    if (!o.callback || !c) return void res.status(404).json({ error: "Call back is not set up for this seller" });
    const b = (req.body ?? {}) as Record<string, unknown>;
    const mobile = normalizeMobile(str(b.mobile, 20));
    if (!mobile) return void res.status(400).json({ error: "Please enter a 10-digit mobile number." });
    if (b.consent !== true) return void res.status(400).json({ error: "Please tick that the assistant may call you." });
    const ip = req.ip ?? "unknown";
    if (!cbPerIp.allow(ip) || !cbPerMobileShort.allow(mobile) || !cbPerMobileDay.allow(mobile)) return void res.status(429).json({ error: "We have already asked the assistant to call this number. Please wait a few minutes." });
    if (!cbPerSellerDay.allow(seller.config.slug)) return void res.status(429).json({ error: "Call backs are busy today. Please dial the number instead." });
    const name = str(b.name, 80);
    const product = str(b.product, 160);
    const token = randomBytes(24).toString("base64url");
    const session = `sarvam-cb-${token.slice(0, 16)}`;
    const origin = `${req.protocol}://${req.headers.host}`;
    const body = {
      app_config: {
        app_id: c.appId,
        app_version: c.version,
        connection_config: { connection_id: c.connectionId, agent_phone_number: sarvam.agentNumber(seller, c) },
        agent_variables: { seller_name: seller.config.name, source: "callback", ...(name ? { buyer_name: name } : {}), ...(product ? { product_name: product } : {}), buyer_mobile: mobile },
      },
      user_config: { user_phone_number: `+91${mobile}` },
      webhook_config: { url: `${origin}/api/sarvam/hook/${token}`, metadata: { seller: seller.config.slug } },
    };
    try {
      const r = await sarvam.outbound(c, body);
      if (!r.ok) {
        console.error(`[sarvam] call back for ${seller.config.slug}: ${r.error}`);
        return void res.status(502).json({ error: "The call back could not be placed. Please dial the number instead." });
      }
      const attempt = r.attemptId;
      const now = Date.now();
      db.setSetting(`${HOOK_SETTING}${token}`, JSON.stringify({ slug: seller.config.slug, session, attempt, at: now }));
      db.setSetting(`${ATTEMPT_SETTING}${attempt}`, JSON.stringify({ slug: seller.config.slug, session, at: now }));
      db.pruneSettings(HOOK_SETTING, new Date(now - HOOK_TTL_MS).toISOString());
      db.pruneSettings(ATTEMPT_SETTING, new Date(now - HOOK_TTL_MS).toISOString());
      // The request itself is a lead: a buyer left a mobile and asked to be called.
      db.insertLead({
        createdAt: new Date(now).toISOString(),
        seller: seller.config.slug,
        sessionId: session,
        mobile,
        name,
        product,
        requirements: "Asked for a call back",
        quantity: "",
        city: "",
        mobileVerified: false,
        channel: "sarvam-callback",
        pageUrl: str(b.page, 500) || undefined,
      });
      console.log(`[sarvam] call back placed for ${seller.config.slug}`);
      res.json({ ok: true, message: "Thank you. Our sales assistant will call you in a minute." });
    } catch (err) {
      console.error(`[sarvam] call back for ${seller.config.slug} failed: ${err instanceof Error ? err.message : String(err)}`);
      res.status(502).json({ error: "The call back could not be placed. Please dial the number instead." });
    }
  });

  // A call me back finished (Sarvam posts to the one-time URL it was given; the token is the proof).
  app.post("/api/sarvam/hook/:token", express.json({ limit: "512kb" }), (req, res) => {
    const token = String(req.params.token);
    if (!TOKEN_RE.test(token)) return void res.status(404).end();
    let hook: { slug: string; session: string; at: number } | null = null;
    try {
      hook = JSON.parse(db.getSetting(`${HOOK_SETTING}${token}`) ?? "null");
    } catch {
      hook = null;
    }
    const seller = hook && Date.now() - hook.at < HOOK_TTL_MS ? sellers.get(hook.slug) : null;
    if (!hook || !seller) return void res.status(404).end();
    const p = req.body as Record<string, unknown>;
    const call = sarvam.fromWebhook(p, hook.session);
    if (call) sarvam.importCall(seller, call);
    else {
      const status = str(p?.connectivity_status, 30) || str(p?.completion_status, 30) || "not connected";
      db.updateLead(seller.config.slug, hook.session, { product: "", requirements: "Asked for a call back", quantity: "", city: "", mobileVerified: false, channel: "sarvam-callback", callSummary: `Call back not answered (${status.replace(/_/g, " ")})` });
      console.log(`[sarvam] call back for ${seller.config.slug} did not connect: ${status}`);
    }
    res.status(204).end();
  });

  // Landline calls: the inbound deployments' call-completion webhook (a stored webhook config, so signed).
  app.post("/api/sarvam/webhook", express.raw({ type: "*/*", limit: "512kb" }), (req, res) => {
    const secret = sarvam.d.webhookSecret ?? config.SARVAM_WEBHOOK_SECRET;
    if (!secret) return void res.status(404).end();
    const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from("");
    if (!verifySignature(secret, req.header("Sarvam-Timestamp"), raw, req.header("Sarvam-Signature"))) return void res.status(401).end();
    let p: any;
    try {
      p = JSON.parse(raw.toString("utf8"));
    } catch {
      return void res.status(400).end();
    }
    const seller = sarvam.sellerForApp(str(p?.app_id, 128));
    if (!seller) {
      console.warn("[sarvam] webhook for an agent no seller uses");
      return void res.status(204).end();
    }
    const call = sarvam.fromWebhook(p);
    if (call) sarvam.importCall(seller, call);
    res.status(204).end();
  });
}
