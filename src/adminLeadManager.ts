/**
 * Lead Manager preview: how a seller would see the AI sales agent's work, in the redesign's app frame
 * (LeadManager, LeadAfterCall, AgentSettings, LeadLive, LeadBuyLead and LeadChat boards, and their phone
 * versions): top bar, icon rail, conversation list, phone tab bar. The seller's own name and colour; no
 * marketplace branding. Real data: this seller's leads and chats. The PNS pickup, BuyLead call and buyer
 * chat screens use sample data.
 *
 * It sits on the seller's own website address, behind the admin password (it shows real buyers):
 *   /s/<slug>/lead-manager                 inbox and actionable leads
 *   /s/<slug>/lead-manager/leads/<id>      one lead after the chat or call
 *   /s/<slug>/lead-manager/calls/<chatId>  one call to the bot, with its transcript (every call is listed,
 *                                          also one that ended before the agent saved a lead)
 *   /s/<slug>/lead-manager/settings        the agent's settings (listed price on calls is live)
 *   /s/<slug>/lead-manager/preview/<live|buylead|chat>   sample-data screens
 * The older /admin/sellers/<slug>/lead-manager… addresses redirect here.
 */
import type { Express, NextFunction, Request, Response } from "express";
import type { ChatDb, ChatRow, ChatTurnRow, StoredLead } from "./db.js";
import type { SellerContext, SellerRegistry } from "./sellers.js";
import { esc } from "./site/html.js";
import { voiceAgentSetting, voicePriceSetting } from "./voice.js";

type Mw = (req: Request, res: Response, next: NextFunction) => void;

export interface LeadManagerDeps {
  db: ChatDb;
  sellers: SellerRegistry;
  requireAdmin: Mw;
  fmtIST: (v: string) => string;
  /** Whether the server has the ElevenLabs key (voice calls can run). */
  voiceReady: () => boolean;
}

/** Where a seller's Lead Manager lives. */
export const leadManagerPath = (slug: string) => `/s/${encodeURIComponent(slug)}/lead-manager`;

const SVG = (d: string, size = 16) =>
  `<svg aria-hidden="true" width="${size}" height="${size}" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">${d}</svg>`;
const SVG24 = (d: string, size = 20) =>
  `<svg aria-hidden="true" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${d}</svg>`;
const I = {
  phone: SVG('<path d="M14 11.3v2a1.3 1.3 0 0 1-1.5 1.3A13 13 0 0 1 1.4 3.5 1.3 1.3 0 0 1 2.7 2h2a1.3 1.3 0 0 1 1.3 1.1c.1.6.3 1.3.5 1.9a1.3 1.3 0 0 1-.3 1.4l-.8.8a10.7 10.7 0 0 0 4 4l.8-.8a1.3 1.3 0 0 1 1.4-.3c.6.2 1.3.4 1.9.5a1.3 1.3 0 0 1 1.1 1.3z"/>'),
  chat: SVG('<path d="M14 8a6 6 0 0 1-8.8 5.3L2 14l.8-3.1A6 6 0 1 1 14 8z"/>'),
  ai: SVG('<path d="M8 1.5v2M8 12.5v2M1.5 8h2M12.5 8h2"/><rect x="4" y="4" width="8" height="8" rx="2"/><path d="M6.5 8h3"/>'),
  aiSm: SVG('<path d="M8 1.5v2M8 12.5v2M1.5 8h2M12.5 8h2"/><rect x="4" y="4" width="8" height="8" rx="2"/><path d="M6.5 8h3"/>', 12),
  lock: SVG('<rect x="3" y="7" width="10" height="7" rx="1.5"/><path d="M5 7V5a3 3 0 0 1 6 0v2"/>', 12),
  check: SVG('<path d="m3 8.5 3 3 7-7"/>', 14),
  right: SVG('<path d="m6 3 5 5-5 5"/>', 14),
  back: SVG('<path d="m10 3-5 5 5 5"/>', 18),
  play: SVG('<path d="M5 3.5v9l7-4.5z"/>', 14),
  search: SVG('<circle cx="7" cy="7" r="4.5"/><path d="m13.5 13.5-3.2-3.2"/>'),
  bell: SVG24('<path d="M6 16V11a6 6 0 0112 0v5l2 2H4zM10 21h4"/>', 18),
  globe: SVG('<circle cx="8" cy="8" r="6"/><path d="M2 8h12"/><path d="M8 2a9 9 0 0 1 0 12 9 9 0 0 1 0-12z"/>', 14),
  tour: SVG24('<circle cx="12" cy="12" r="9"/><path d="M10 8.5v7l6-3.5z"/>'),
  chart: SVG24('<path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/>'),
};
/** The rail and tab bar icons, from the design. */
const R = {
  dashboard: '<path d="M3 11l9-7 9 7v9h-6v-6H9v6H3z"/>',
  profile: '<circle cx="12" cy="8" r="4"/><path d="M4 21c0-4 4-6 8-6s8 2 8 6"/>',
  leads: '<path d="M21 12a8 8 0 01-11.6 7.1L4 20l1-4.6A8 8 0 1121 12z"/>',
  agent: '<path d="M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8zM19 16l.8 2.2L22 19l-2.2.8L19 22l-.8-2.2L16 19l2.2-.8z"/>',
  buyleads: '<path d="M3 17l6-6 4 4 8-8M15 7h6v6"/>',
  products: '<path d="M3 4h2l2 11h11l2-8H6"/><circle cx="9" cy="19" r="1.5"/><circle cx="17" cy="19" r="1.5"/>',
  photos: '<path d="M7 18a5 5 0 01-.5-10A6 6 0 0118 9a4.5 4.5 0 01-1 9M12 12v8M9 15l3-3 3 3"/>',
  invoices: '<path d="M6 3h12v18l-3-2-3 2-3-2-3 2zM9 8h6M9 12h6"/>',
  tools: '<path d="M4 8h16v12H4zM9 8V5h6v3"/>',
  settings: '<circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3M5 5l2 2M17 17l2 2M5 19l2-2M17 7l2-2"/>',
  partners: '<path d="M4 10h16v10H4zM3 7h18v3H3zM12 7v13M12 7c-2-4-6-3-5 0M12 7c2-4 6-3 5 0"/>',
  tally: '<path d="M5 4h11l3 3v13H5zM9 10h6M9 14h6"/>',
  website: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 010 18 14 14 0 010-18z"/>',
  more: '<path d="M4 6h16M4 12h16M4 18h16"/>',
};

const ASKED: Record<string, string> = { discount: "Discount", freight: "Freight", delivery_date: "Delivery date", samples: "Samples", site_visit: "Site visit", payment_terms: "Payment terms", other: "Other" };
const FLAGS: Record<string, string> = { job_seeker: "Job seeker", spam: "Spam", cannot_supply: "Can't supply" };
const LANG: Record<string, string> = { en: "English", hi: "Hindi", hinglish: "Hinglish" };

/** "10 Dec" / "12:06 pm" in IST; today shows only the time, yesterday says so. */
function when(v: string): string {
  const dt = new Date(v);
  if (isNaN(dt.getTime())) return "";
  const ist = (d: Date) => d.toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
  const time = dt.toLocaleString("en-IN", { timeZone: "Asia/Kolkata", hour: "numeric", minute: "2-digit", hour12: true });
  if (ist(dt) === ist(new Date())) return time;
  if (ist(dt) === ist(new Date(Date.now() - 864e5))) return "Yesterday";
  return dt.toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short" });
}

const initial = (name: string) => esc((name.trim().charAt(0) || "?").toUpperCase());
/** A small label chip; tones: ai, hot, warn, ok, err, info. */
const chip = (text: string, tone = "", title?: string) => `<span class="lm-chip${tone ? ` ${tone}` : ""}"${title ? ` title="${esc(title)}"` : ""}>${text}</span>`;
const isCall = (l: StoredLead) => l.channel === "voice";
const telOf = (mobile: string) => `tel:${esc(mobile.replace(/[^\d+]/g, ""))}`;
const captured = (l: StoredLead) => !!(l.quantity && l.city);

/** What the agent did, in one line ("AI answered a call on your website · requirement captured"). */
function activity(l: StoredLead): string {
  const how = isCall(l) ? "AI answered a call on your website" : "AI chatted on your website";
  return `${how} · ${captured(l) ? "requirement captured" : "enquiry started"}`;
}

/** "75 mm acid proof bricks · about 5,000 pieces · by 20 Dec" from the lead's fields. */
function needLine(l: StoredLead): string {
  return [l.product, l.quantity, l.timeframe ? `${/^(by|in|within|immediately)/i.test(l.timeframe) ? "" : "by "}${l.timeframe}` : "", l.city ? `to ${l.city}` : ""].filter(Boolean).join(" · ");
}

function leadChips(l: StoredLead): string {
  return [
    l.flag ? chip(esc(FLAGS[l.flag] ?? l.flag), "err") : "",
    chip(isCall(l) ? "AI answered a call" : "AI chat", "ai"),
    l.mobileVerified === false ? chip("Mobile not verified", "warn", "Taken on a call, without an OTP") : "",
    ...(l.buyerAsked ?? []).map((a) => chip(`${esc(ASKED[a] ?? a)} asked · your call`, "warn")),
    l.callback ? chip(`Callback ${esc(l.callback)}`) : "",
  ]
    .filter(Boolean)
    .join("");
}

/** A safe CSS colour from the seller config (the mark in the top bar). */
const brandColour = (c: unknown) => (typeof c === "string" && /^#[0-9a-f]{3,8}$/i.test(c.trim()) ? c.trim() : "#1c1917");

export function mountLeadManager(app: Express, d: LeadManagerDeps) {
  const { db, sellers } = d;
  const root = (s: SellerContext) => leadManagerPath(s.config.slug);
  const site = (s: SellerContext) => `/s/${encodeURIComponent(s.config.slug)}/`;

  /** Every chat of this seller with a call in it (calls can start inside a typed chat), newest first. */
  const callsOf = (s: SellerContext) => db.listChats({ seller: s.config.slug, called: true }, { limit: 300 }).rows;
  /** This seller's leads, newest first; a lead whose chat had a call counts as a call. */
  function leadsOf(s: SellerContext, calls = callsOf(s)): StoredLead[] {
    const called = new Set(calls.map((c) => c.chatId));
    return db
      .listLeads(500, s.config.slug)
      .map((l) => (l.chatId && called.has(l.chatId) && l.channel !== "voice" ? { ...l, channel: "voice" } : l))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }
  /** Calls with no lead saved yet (the buyer hung up before giving a number, say). */
  const callsWithoutLead = (calls: ChatRow[], leads: StoredLead[]) => {
    const withLead = new Set(leads.map((l) => l.chatId).filter(Boolean));
    return calls.filter((c) => !withLead.has(c.chatId));
  };
  /** The spoken turns of a chat, and how long the call ran (first to last spoken turn). */
  function callTurns(chatId: string): { turns: ChatTurnRow[]; typed: number; at: string; minutes: string } {
    const all = db.chatTurns(chatId);
    const turns = all.filter((t) => t.voice);
    const first = turns[0]?.at ?? all[0]?.at ?? "";
    const last = turns[turns.length - 1]?.at ?? first;
    const secs = Math.max(0, Math.round((new Date(last).getTime() - new Date(first).getTime()) / 1000));
    const minutes = secs < 10 ? "" : secs < 60 ? `${secs} s` : `${Math.floor(secs / 60)} min ${String(secs % 60).padStart(2, "0")} s`;
    return { turns, typed: all.length - turns.length, at: first, minutes };
  }
  /** The call's words as chat bubbles. */
  const transcript = (turns: ChatTurnRow[]) =>
    turns.length
      ? `<div class="lm-thread">${turns.map((t) => `${t.buyer.trim() ? bubble("buyer", t.buyer, when(t.at)) : ""}${t.reply.trim() ? bubble("ai", t.reply) : ""}`).join("")}</div>`
      : `<p class="lm-empty">No spoken turns were logged for this call.</p>`;
  const callName = (c: ChatRow) => c.buyerName || "Website caller";

  type Screen = "home" | "lead" | "settings" | "live" | "buylead" | "chat" | "missing";

  /** The app frame: top bar, rail, optional conversation list, the screen, phone tab bar. */
  function page(s: SellerContext, o: { screen: Screen; title: string; main: string; list?: string }): string {
    const r = root(s);
    const home = o.screen === "home";
    const agent = o.screen === "settings";
    const name = esc(s.config.name);
    const off = (key: keyof typeof R, label: string, badge = "") => `<span class="lm-ri" aria-disabled="true" title="Not in this preview">${SVG24(R[key])}<span>${label}</span>${badge}</span>`;
    const on = (key: keyof typeof R, label: string, href: string, current: boolean) => `<a class="lm-ri" href="${href}"${current ? ' aria-current="page"' : ""}>${SVG24(R[key])}<span>${label}</span></a>`;
    const tabOn = (key: keyof typeof R, label: string, href: string, current: boolean) => `<a class="lm-tab" href="${href}"${current ? ' aria-current="page"' : ""}>${SVG24(R[key], 22)}<span>${label}</span></a>`;
    const tabOff = (key: keyof typeof R, label: string) => `<span class="lm-tab" aria-disabled="true" title="Not in this preview">${SVG24(R[key], 22)}<span>${label}</span></span>`;
    return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><link rel="icon" href="data:,"><title>${esc(o.title)} · ${name}</title><link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin><link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&display=swap"><link rel="stylesheet" href="/admin.css"><style>:root{--lm-brand:${brandColour(s.config.color)}}</style></head>
<body class="lm-app ${home ? "pg-home" : "pg-detail"}">
<header class="lm-top">
  <a class="lm-brand" href="${r}"><span class="lm-mark" aria-hidden="true">${initial(s.config.name)}</span><span class="lm-brand-name">${name}</span></a>
  <label class="lm-srch"><span class="sr-only">Search conversations</span>${I.search}<input type="search" data-lm-search placeholder="Search a buyer, product or city"></label>
  <nav class="lm-switch" aria-label="Switch view"><a href="${site(s)}">${I.globe} Website</a><a href="${r}" aria-current="page">Lead Manager</a></nav>
  <button class="lm-ib lm-bell" type="button" disabled aria-label="Notifications (not in this preview)">${I.bell}</button>
  <a class="lm-me" href="/admin/sellers/${encodeURIComponent(s.config.slug)}" title="Admin: ${name}" aria-label="Open this seller in the admin">A</a>
</header>
<div class="lm-body">
  <nav class="lm-rail" aria-label="Seller menu">
    ${off("dashboard", "Dashboard")}${off("profile", "Profile")}${on("leads", "Lead Manager", r, !agent)}${on("agent", "AI Agent", `${r}/settings`, agent)}${off("buyleads", "BuyLeads")}${off("products", "Products")}${off("photos", "Photos &amp; Docs")}${off("invoices", "Invoices")}${off("tools", "Buyer Tools")}${off("settings", "Settings")}${off("partners", "Partnerships", '<span class="lm-new">NEW</span>')}${off("tally", "Tally on web")}
  </nav>
  ${o.list ?? ""}
  ${o.main}
</div>
<nav class="lm-tabbar" aria-label="Seller menu">${tabOn("leads", "Leads", r, !agent)}${tabOn("agent", "AI Agent", `${r}/settings`, agent)}${tabOn("website", "Website", site(s), false)}${tabOff("dashboard", "Dashboard")}${tabOff("more", "More")}</nav>
<script>
(function () {
  var boxes = document.querySelectorAll("[data-lm-search]"), items = document.querySelectorAll("[data-lm-item]");
  function apply(v) {
    var t = v.trim().toLowerCase(), shown = 0;
    boxes.forEach(function (b) { if (b.value !== v) b.value = v; });
    items.forEach(function (it) { var hit = !t || it.getAttribute("data-lm-item").indexOf(t) !== -1; it.hidden = !hit; if (hit) shown++; });
    var none = document.querySelector("[data-lm-none]");
    if (none) none.hidden = shown > 0 || !t;
  }
  boxes.forEach(function (b) { b.addEventListener("input", function () { apply(b.value); }); });
  document.querySelectorAll("select[data-lm-go]").forEach(function (s) { s.addEventListener("change", function () { location.href = s.value; }); });
})();
</script>
</body></html>`;
  }

  /** The conversation list: this seller's leads (newest first), filter pills, then the sample screens. */
  function convList(s: SellerContext, leads: StoredLead[], view: string, current?: number | string, calls: ChatRow[] = callsOf(s)): string {
    const r = root(s);
    const views: Array<[string, string, (l: StoredLead) => boolean]> = [
      ["all", "All", () => true],
      ["captured", "AI captured", captured],
      ["calls", "Calls", isCall],
      ["follow", "Follow-ups", (l) => !!l.callback],
      ["flagged", "Flagged", (l) => !!l.flag],
    ];
    const v = views.find((x) => x[0] === view) ?? views[0];
    const loose = callsWithoutLead(calls, leads);
    const showLoose = v[0] === "all" || v[0] === "calls";
    type Row = { at: string; html: () => string };
    const rows: Row[] = [
      ...leads.filter(v[2]).map((l) => ({ at: l.createdAt, html: () => item(l) })),
      ...(showLoose ? loose.map((c) => ({ at: c.lastAt, html: () => callItem(c) })) : []),
    ]
      .sort((a, b) => b.at.localeCompare(a.at))
      .slice(0, 80);
    const item = (l: StoredLead) => {
      const here = l.id === current;
      const search = [l.name, l.product, l.city, l.mobile, l.firm].filter(Boolean).join(" ").toLowerCase();
      return `<a class="lm-item${here ? " on" : ""}" data-lm-item="${esc(search)}" href="${r}/leads/${l.id}${v[0] !== "all" ? `?view=${v[0]}` : ""}"${here ? ' aria-current="page"' : ""}>
  <span class="lm-av" aria-hidden="true">${initial(l.name || "?")}</span>
  <span class="lm-item-body"><span class="lm-item-top"><b>${esc(l.name || "Buyer")}</b><span class="lbl">${esc(when(l.createdAt))}</span></span>
  <span class="lbl lm-item-meta">${esc(l.city || "City not given")}${l.flag ? chip(esc(FLAGS[l.flag] ?? l.flag), "err") : l.callback ? chip("Follow up", "warn") : l.mobileVerified !== false && l.mobile ? chip("Verified", "ok") : ""}</span>
  ${l.product ? `<span class="lm-chip lm-prod">${esc(l.product)}</span>` : ""}
  <span class="lm-item-act">${chip(`${I.aiSm}AI`, "ai")}<span>${esc(activity(l))}</span></span></span>
</a>`;
    };
    const callItem = (c: ChatRow) => {
      const here = c.chatId === current;
      const search = [c.buyerName, c.product, c.buyerMobile, "call"].filter(Boolean).join(" ").toLowerCase();
      return `<a class="lm-item${here ? " on" : ""}" data-lm-item="${esc(search)}" href="${r}/calls/${encodeURIComponent(c.chatId)}"${here ? ' aria-current="page"' : ""}>
  <span class="lm-av" aria-hidden="true">${c.buyerName ? initial(c.buyerName) : I.phone}</span>
  <span class="lm-item-body"><span class="lm-item-top"><b>${esc(callName(c))}</b><span class="lbl">${esc(when(c.lastAt))}</span></span>
  <span class="lbl lm-item-meta">${esc(c.buyerMobile ? `+91 ${c.buyerMobile}` : "Number not saved")}${chip("No lead yet", "warn")}</span>
  ${c.product ? `<span class="lm-chip lm-prod">${esc(c.product)}</span>` : ""}
  <span class="lm-item-act">${chip(`${I.aiSm}AI`, "ai")}<span>AI answered a call on your website · ${c.turns} turn${c.turns === 1 ? "" : "s"}</span></span></span>
</a>`;
    };
    const sample = (screen: Screen, href: string, who: string, where: string, prod: string, act: string) =>
      `<a class="lm-item lm-sample-item${current === screen ? " on" : ""}" data-lm-item="${esc(`${who} ${prod} ${where} sample`.toLowerCase())}" href="${href}"${current === screen ? ' aria-current="page"' : ""}>
  <span class="lm-av" aria-hidden="true">${initial(who)}</span>
  <span class="lm-item-body"><span class="lm-item-top"><b>${esc(who)}</b>${chip("Sample")}</span>
  <span class="lbl lm-item-meta">${esc(where)}</span>
  <span class="lm-chip lm-prod">${esc(prod)}</span>
  <span class="lm-item-act">${chip(`${I.aiSm}AI`, "ai")}<span>${esc(act)}</span></span></span>
</a>`;
    return `<section class="lm-list" aria-label="Conversations">
  <div class="lm-list-head">
    <h2>Conversations <span class="lbl">${leads.length + loose.length}</span></h2>
    <label class="lm-list-srch"><span class="sr-only">Search conversations</span>${I.search}<input type="search" data-lm-search placeholder="Name, product or mobile"></label>
    <nav class="lm-pills" aria-label="Filter conversations">${views
      .map(([k, label, fn]) => `<a class="lm-pill${k === "captured" ? " ai" : ""}" href="${r}${k === "all" ? "" : `?view=${k}`}"${k === v[0] ? ' aria-current="page"' : ""}>${k === "captured" ? I.aiSm : ""}${label} <b>${leads.filter(fn).length + (k === "all" || k === "calls" ? loose.length : 0)}</b></a>`)
      .join("")}</nav>
    <div class="lbl">Activity date · newest first</div>
  </div>
  ${rows.map((x) => x.html()).join("") || `<p class="lm-empty">No leads here yet.</p>`}
  <p class="lm-empty" data-lm-none hidden>No conversation matches.</p>
  <div class="lm-group">Sample journeys <span class="lbl">· not live yet</span></div>
  ${sample("live", `${r}/preview/live`, "+91 98XXX XXXXX", "Vadodara · PNS call", "Acid Proof Bricks", "AI picked up your PNS call · live")}
  ${sample("buylead", `${r}/preview/buylead`, "Anil Patel", "Ankleshwar · BuyLead", "Acid Proof Tiles", "BuyLead consumed · AI call 3 min · enriched")}
  ${sample("chat", `${r}/preview/chat`, "Ashok", "New Delhi · buyer chat", "9.5 mm Binding Wire", "Buyer chat with quick replies")}
</section>`;
  }

  /** The detail screens' header: Back (phone), avatar, title lines, actions. */
  const chead = (s: SellerContext, av: string, title: string, lines: string[], acts = "") => `<header class="lm-chead">
  <a class="lm-ib lm-back" href="${root(s)}" aria-label="Back to conversations">${I.back}</a>
  ${av}
  <div class="lm-chead-text"><div class="lm-chead-title">${title}</div>${lines.map((x) => `<div class="lbl">${x}</div>`).join("")}</div>
  ${acts ? `<div class="lm-acts">${acts}</div>` : ""}
</header>`;
  const pane = (label: string, head: string, body: string, sample = false) =>
    `<main class="lm-pane" aria-label="${esc(label)}">${head}<div class="lm-pbody">${sample ? `<p class="lm-sample">${I.ai} Preview with sample data: this journey is not live yet.</p>` : ""}${body}</div></main>`;

  function sellerOr404(req: Request, res: Response): SellerContext | null {
    const s = sellers.get(String(req.params.seller));
    if (!s) res.status(404).send(`<!doctype html><title>Not found</title><p>Seller not found. <a href="/admin">Back to the admin</a></p>`);
    return s ?? null;
  }

  /** Home: every call in the period, with or without a lead, newest first. */
  function recentCalls(s: SellerContext, calls: ChatRow[], leads: StoredLead[], since: number, days: number): string {
    const r = root(s);
    const inPeriod = calls.filter((c) => new Date(c.lastAt).getTime() >= since);
    const byChat = new Map(leads.filter((l) => l.chatId).map((l) => [l.chatId as string, l]));
    const withLead = inPeriod.filter((c) => byChat.has(c.chatId)).length;
    const row = (c: ChatRow) => {
      const l = byChat.get(c.chatId);
      return `<a class="lm-call" href="${l ? `${r}/leads/${l.id}` : `${r}/calls/${encodeURIComponent(c.chatId)}`}">
  <span class="lm-av" aria-hidden="true">${I.phone}</span>
  <span class="lm-call-text"><b>${esc(l?.name || callName(c))}</b><span class="lbl">${esc([c.product, when(c.lastAt), `${c.turns} turn${c.turns === 1 ? "" : "s"}`].filter(Boolean).join(" · "))}</span></span>
  ${l ? chip("Lead saved", "ok") : chip("No lead yet", "warn")}${I.right}
</a>`;
    };
    return `<section class="lm-box" aria-label="Calls">
  <div class="lm-box-head"><div><h2>Calls to your AI agent</h2><div class="lbl">${inPeriod.length ? `${inPeriod.length} call${inPeriod.length === 1 ? "" : "s"} in the last ${days} days · ${withLead} with a lead` : `No calls in the last ${days} days`}. Every call is kept here with its transcript.</div></div></div>
  ${inPeriod
    .slice(0, 6)
    .map(row)
    .join("")}
  ${inPeriod.length > 6 ? `<a class="lm-box-foot" href="${r}?view=calls">All calls</a>` : ""}
</section>`;
  }

  // ---- Home: actionable leads ----
  app.get("/s/:seller/lead-manager", d.requireAdmin, (req, res) => {
    const s = sellerOr404(req, res);
    if (!s) return;
    const r = root(s);
    const view = String(req.query.view ?? "all");
    const days = req.query.days === "30" ? 30 : 7;
    const show = String(req.query.show ?? "all");
    const calls = callsOf(s);
    const leads = leadsOf(s, calls);
    const since = Date.now() - days * 864e5;
    const recent = leads.filter((l) => new Date(l.createdAt).getTime() >= since && !l.flag);
    const groups: Array<[string, string, (l: StoredLead) => boolean]> = [
      ["all", "All", () => true],
      ["captured", "AI captured", captured],
      ["follow", "Follow-ups", (l) => !!l.callback],
    ];
    const g = groups.find((x) => x[0] === show) ?? groups[0];
    const qs = (o: Record<string, string>) => {
      const p = new URLSearchParams({ ...(view !== "all" ? { view } : {}), ...(days === 30 ? { days: "30" } : {}), ...(show !== "all" ? { show } : {}), ...o });
      for (const [k, val] of [...p]) if (val === "" || (k === "show" && val === "all") || (k === "days" && val === "7")) p.delete(k);
      return p.size ? `?${p}` : "";
    };
    const cards = recent.filter(g[2]).slice(0, 12);

    // A call is "live" while its chat had a turn in the last two minutes.
    const live = calls[0];
    const liveNow = live && Date.now() - new Date(live.lastAt).getTime() < 120_000;
    const voiceOn = !!db.getSetting(voiceAgentSetting(s.config.slug)) && d.voiceReady();

    const row = (l: StoredLead) => `<div class="lm-lead">
  <span class="lm-av lg ai" aria-hidden="true">${initial(l.name || "?")}</span>
  <div class="lm-lead-text">
    <div class="lm-lead-top"><b>${esc(l.name || "Buyer")}</b><span class="lbl">${esc([l.city, when(l.createdAt)].filter(Boolean).join(" · "))}</span></div>
    <p class="lm-need">${l.callSummary ? `“${esc(l.callSummary.length > 160 ? `${l.callSummary.slice(0, 157)}…` : l.callSummary)}”` : esc(needLine(l) || "Requirement not captured yet")}</p>
    <div class="lm-chips">${leadChips(l)}</div>
  </div>
  <div class="lm-acts"><a class="btn" href="${r}/leads/${l.id}">View</a>${l.mobile ? `<a class="btn dark" href="${telOf(l.mobile)}">${I.phone} Call buyer</a>` : l.chatId && db.hasChat(l.chatId) ? `<a class="btn dark" href="/admin/chats/${encodeURIComponent(l.chatId)}">${I.chat} Chat</a>` : ""}</div>
</div>`;

    const main = `<main class="lm-dash">
  <div class="lm-hello"><h1>Hello</h1><p>Here are the leads that need your attention.</p></div>
  ${
    liveNow
      ? `<a class="lm-live" href="/admin/chats/${encodeURIComponent(live.chatId)}"><span class="lm-live-ic">${I.phone}</span><span class="lm-live-text"><b><span class="lm-live-dot">● Live</span> · AI agent is on a call${live.buyerName ? ` with ${esc(live.buyerName)}` : ""}</b><span class="lbl">Started ${esc(when(live.startedAt))} · on your website</span></span><span class="btn">Open the call</span></a>`
      : ""
  }
  <section class="lm-box">
    <div class="lm-box-head"><div><h2>Actionable leads</h2><div class="lbl">Take action on the leads that matter most</div></div>
      <label><span class="sr-only">Period</span><select data-lm-go><option value="${r}${qs({ days: "7" })}"${days === 7 ? " selected" : ""}>Last 7 days</option><option value="${r}${qs({ days: "30" })}"${days === 30 ? " selected" : ""}>Last 30 days</option></select></label></div>
    <nav class="lm-pills lm-box-pills" aria-label="Lead type">${groups
      .map(([k, label, fn]) => `<a class="lm-pill${k === "captured" ? " ai" : ""}" href="${r}${qs({ show: k })}"${k === g[0] ? ' aria-current="page"' : ""}>${k === "captured" ? I.aiSm : ""}${label} <b>${recent.filter(fn).length}</b></a>`)
      .join("")}</nav>
    ${cards.length ? cards.map(row).join("") : `<p class="lm-empty lm-box-row">No leads in the last ${days} days${g[0] !== "all" ? " for this filter" : ""}.</p>`}
    <a class="lm-box-foot" href="/admin/leads?seller=${encodeURIComponent(s.config.slug)}">View all leads</a>
  </section>
  ${recentCalls(s, calls, leads, since, days)}
  <div class="lm-tiles">
    <a class="lm-tile ai" href="${r}/settings"><span class="lm-tile-ic">${SVG24(R.agent)}</span><span><b>AI Sales Agent · On</b><span class="lbl">Website chat${voiceOn ? " and calls" : ""} · PNS pickup and BuyLead call coming soon</span></span>${I.right}</a>
    <div class="lm-tile" aria-disabled="true"><span class="lm-tile-ic ok">${I.tour}</span><span><b>Guided product tour</b><span class="lbl">Coming soon</span></span></div>
    <div class="lm-tile" aria-disabled="true"><span class="lm-tile-ic">${I.chart}</span><span><b>Performance reports</b><span class="lbl">Coming soon</span></span></div>
  </div>
</main>`;
    res.send(page(s, { screen: "home", title: "Lead Manager", main, list: convList(s, leads, view, undefined, calls) }));
  });

  // ---- One lead after the chat or call ----
  app.get("/s/:seller/lead-manager/leads/:id", d.requireAdmin, (req, res) => {
    const s = sellerOr404(req, res);
    if (!s) return;
    const calls = callsOf(s);
    const leads = leadsOf(s, calls);
    const view = String(req.query.view ?? "all");
    const l = leads.find((x) => x.id === Number(req.params.id));
    if (!l) {
      res.status(404).send(page(s, { screen: "missing", title: "Lead not found", list: convList(s, leads, view, undefined, calls), main: pane("Lead not found", chead(s, "", "<b>Lead not found</b>", []), `<p class="lm-empty">This lead isn't in ${esc(s.config.name)}'s leads. <a href="${root(s)}">Back to Lead Manager</a></p>`) }));
      return;
    }
    const chat = l.chatId && db.hasChat(l.chatId) ? db.chat(l.chatId) : null;
    const lines = chat ? db.chatTurns(chat.chatId).length : 0;
    const sayPrice = db.getSetting(voicePriceSetting(s.config.slug)) !== "off";
    const reqs = (l.requirements ?? "")
      .split(/\s*;\s*/)
      .map((x) => x.trim())
      .filter(Boolean)
      .map((x) => {
        const i = x.indexOf(":");
        return i > 0 ? [x.slice(0, i).trim(), x.slice(i + 1).trim()] : ["Detail", x];
      });
    const kv = (k: string, v: string | undefined, extra = "") => (v ? `<div class="lm-kv"><dt>${esc(k)}</dt><dd>${esc(v)}${extra}</dd></div>` : "");
    const summary =
      l.callSummary ||
      [
        l.product ? `Needs ${l.product}${l.quantity ? `, ${l.quantity}` : ""}.` : "",
        l.application ? `For ${l.application}.` : "",
        l.city ? `Delivery to ${l.city}${l.timeframe ? `, ${l.timeframe.toLowerCase()}` : ""}.` : "",
        l.buyerAsked?.length ? `Asked about ${l.buyerAsked.map((a) => (ASKED[a] ?? a).toLowerCase()).join(" and ")}: left for you to decide.` : "",
        l.relatedProduct ? `Also asked about ${l.relatedProduct}.` : "",
      ]
        .filter(Boolean)
        .join(" ");
    const decisions = [
      ...(l.buyerAsked ?? []).map((a) => `<div class="lm-kv"><dt>${esc(ASKED[a] ?? a)}</dt><dd>Asked · your call</dd></div>`),
      isCall(l) ? `<div class="lm-kv"><dt>Rate</dt><dd>${sayPrice ? "Listed rate only, said as indicative" : "Not said: your team shares every price"}</dd></div>` : `<div class="lm-kv"><dt>Rate</dt><dd>Not said in chat: your team shares the price</dd></div>`,
    ];
    const left = `${kv("Product", l.product)}${reqs.map(([k, v]) => kv(k, v)).join("")}${kv("Quantity", l.quantity)}${kv("Application", l.application)}${kv("Buyer", [l.buyerType, l.firm].filter(Boolean).join(" · ") || undefined)}`;
    const right = `${kv("Time frame", l.timeframe)}${kv("Delivery", l.city)}${kv("Callback", l.callback)}${kv("Language", l.language ? LANG[l.language] ?? l.language : undefined)}${kv(
      "Mobile",
      l.mobile,
      l.mobileVerified === false ? ` ${chip("not verified", "warn")}` : ` ${chip("OTP verified", "ok")}`,
    )}${l.relatedProduct ? `<div class="lm-kv"><dt>Also asked</dt><dd>${esc(l.relatedProduct)}</dd></div>` : ""}`;
    const head = chead(
      s,
      `<span class="lm-av lg ai" aria-hidden="true">${initial(l.name || "?")}</span>`,
      `<b>${esc(l.name || "Buyer")}</b>${l.flag ? chip(esc(FLAGS[l.flag] ?? l.flag), "err") : ""}${l.test ? chip("Test", "info") : ""}`,
      [esc([l.firm, l.city].filter(Boolean).join(" · ") || "Firm and city not given"), `${isCall(l) ? "Call" : "Chat"} at ${esc(d.fmtIST(l.createdAt))} · handled by ${chip(`${I.aiSm}AI`, "ai")} Sales Agent`],
      `${l.mobile ? `<a class="btn" href="${telOf(l.mobile)}">${I.phone} Call buyer</a>` : ""}${chat ? `<a class="btn dark" href="/admin/chats/${encodeURIComponent(chat.chatId)}">${I.chat} View transcript</a>` : ""}`,
    );
    const body = `<section class="lm-card">
  <div class="lm-card-head"><h2><span class="lm-ai-ic">${I.ai}</span>AI ${isCall(l) ? "call" : "chat"} summary</h2><span class="lbl">${esc([chat ? `${lines} turn${lines === 1 ? "" : "s"}` : "", l.language ? LANG[l.language] ?? l.language : "", isCall(l) ? "voice call" : "website chat"].filter(Boolean).join(" · "))}</span></div>
  <p class="lm-summary">${esc(summary || "No summary yet: the enquiry stopped before the requirement was captured.")}</p>
</section>
<section class="lm-card">
  <div class="lm-card-head"><h2>Captured requirement</h2><span class="lbl">Written by the AI agent from the ${isCall(l) ? "call" : "chat"}</span></div>
  <div class="lm-kv-cols"><dl>${left}</dl><dl>${right}</dl></div>
  <div class="lm-decide"><h3>Needs your decision</h3><dl>${decisions.join("")}</dl></div>
  ${l.notes?.length ? `<div class="lm-unanswered"><h3>Couldn't answer</h3><ul>${l.notes.map((n) => `<li>${esc(n)}</li>`).join("")}</ul><a class="lm-link" href="/admin/sellers/${encodeURIComponent(s.config.slug)}#unanswered">Teach the agent${I.right}</a></div>` : ""}
</section>
${callCard(l.chatId && calls.some((c) => c.chatId === l.chatId) ? l.chatId : null)}
<p class="lbl lm-safe">${I.check} Answered only from your knowledge base · no discount or freight was promised.</p>`;
    res.send(page(s, { screen: "lead", title: `${l.name || "Lead"} · Lead Manager`, list: convList(s, leads, view, l.id, calls), main: pane("Lead", head, body) }));
  });

  /** The call transcript card (lead detail and call screens). */
  function callCard(chatId: string | null): string {
    if (!chatId) return "";
    const c = callTurns(chatId);
    return `<section class="lm-card">
  <div class="lm-card-head"><h2><span class="lm-ai-ic">${I.phone}</span>Call transcript</h2><span class="lbl">${esc([c.at ? d.fmtIST(c.at) : "", c.minutes, `${c.turns.length} spoken turn${c.turns.length === 1 ? "" : "s"}`].filter(Boolean).join(" · "))}</span></div>
  ${transcript(c.turns)}
  ${c.typed ? `<p class="lbl">${c.typed} typed message${c.typed === 1 ? "" : "s"} in the same chat: <a href="/admin/chats/${encodeURIComponent(chatId)}">open the whole chat</a>.</p>` : ""}
</section>`;
  }

  // ---- One call (also one that ended before a lead was saved) ----
  app.get("/s/:seller/lead-manager/calls/:chatId", d.requireAdmin, (req, res) => {
    const s = sellerOr404(req, res);
    if (!s) return;
    const calls = callsOf(s);
    const leads = leadsOf(s, calls);
    const chatId = String(req.params.chatId);
    const c = calls.find((x) => x.chatId === chatId);
    const lead = leads.find((l) => l.chatId === chatId);
    if (lead) return void res.redirect(302, `${root(s)}/leads/${lead.id}`);
    if (!c) {
      res.status(404).send(page(s, { screen: "missing", title: "Call not found", list: convList(s, leads, "calls", undefined, calls), main: pane("Call not found", chead(s, "", "<b>Call not found</b>", []), `<p class="lm-empty">This call isn't in ${esc(s.config.name)}'s calls. <a href="${root(s)}">Back to Lead Manager</a></p>`) }));
      return;
    }
    const head = chead(
      s,
      `<span class="lm-av lg ai" aria-hidden="true">${c.buyerName ? initial(c.buyerName) : I.phone}</span>`,
      `<b>${esc(callName(c))}</b>${chip("Call", "ai")}${chip("No lead yet", "warn")}`,
      [esc(c.buyerMobile ? `Mobile +91 ${c.buyerMobile}` : "Number not saved on the call"), `Call at ${esc(d.fmtIST(c.startedAt))} · handled by ${chip(`${I.aiSm}AI`, "ai")} Sales Agent`],
      `<a class="btn dark" href="/admin/chats/${encodeURIComponent(c.chatId)}">${I.chat} Open in Chats</a>`,
    );
    const body = `<section class="lm-card">
  <div class="lm-card-head"><h2><span class="lm-ai-ic">${I.ai}</span>What the call captured</h2></div>
  <dl>${[
    ["Buyer", c.buyerName ?? ""],
    ["Mobile", c.buyerMobile ? `+91 ${c.buyerMobile} (masked)` : "Not given"],
    ["Product", c.product ?? ""],
    ["Turns", String(c.turns)],
  ]
    .filter(([, v]) => v)
    .map(([k, v]) => `<div class="lm-kv"><dt>${esc(k)}</dt><dd>${esc(v)}</dd></div>`)
    .join("")}</dl>
  <div class="lm-decide"><h3>No lead yet</h3><p class="lm-note">The call ended before the agent saved the buyer's number, so no lead was sent. The call is kept here so you can read what the buyer asked.</p></div>
</section>
${callCard(c.chatId)}`;
    res.send(page(s, { screen: "lead", title: `${callName(c)} · call`, list: convList(s, leads, "all", c.chatId, calls), main: pane("Call", head, body) }));
  });

  // ---- Agent settings ----
  app.get("/s/:seller/lead-manager/settings", d.requireAdmin, (req, res) => {
    const s = sellerOr404(req, res);
    if (!s) return;
    const slug = encodeURIComponent(s.config.slug);
    const agent = db.getSetting(voiceAgentSetting(s.config.slug)) ?? "";
    const voiceOn = !!agent && d.voiceReady();
    const sayPrice = db.getSetting(voicePriceSetting(s.config.slug)) !== "off";
    const unanswered = db.unansweredQuestions(s.config.slug, 50).length;
    const choice = (opts: string[]) => `<div class="lm-choice" aria-disabled="true">${opts.map((o, i) => `<span class="lm-pill"${i === 0 ? ' aria-current="true"' : ""}>${o}</span>`).join("")}</div>`;
    const row = (title: string, sub: string, ctl: string, extra = "") => `<div class="lm-set"><div class="lm-set-row"><span><b>${title}</b><span class="lbl">${sub}</span></span>${ctl}</div>${extra}</div>`;
    const guard = (t: string, sub: string) => `<li>${I.check}<span><b>${t}</b><span class="lbl">${sub}</span></span></li>`;
    const head = chead(
      s,
      `<span class="lm-av lg ai" aria-hidden="true">${SVG24(R.agent)}</span>`,
      `<b>AI Sales Agent</b>${chip(voiceOn ? "On" : "Chat on · calls off", voiceOn ? "ok" : "warn")}`,
      [`${esc(s.config.name)} · persona from this bot, plus the catalogue, FAQs and product cards. Every conversation ends as a structured lead in Lead Manager.`],
    );
    const body = `${req.query.saved === "1" ? `<p class="flash ok">Saved.</p>` : ""}
<section class="lm-card">
  <h2 class="lm-h">Where the agent works</h2>
  ${row(
    "Website and catalogue agent",
    "Chat on the seller site, plus voice calls from the chat's mic button",
    `<input class="sw" type="checkbox" role="switch" disabled${voiceOn ? " checked" : ""} aria-label="Voice calls on the website" title="${voiceOn ? "Calls are on" : agent ? "Needs ELEVENLABS_API_KEY on the server" : "Add the ElevenLabs agent id on the seller page"}">`,
    voiceOn ? "" : `<p class="lbl">Chat is on. For calls, add the agent id in the <a href="/admin/sellers/${slug}#voice">AI sales agent card</a>.</p>`,
  )}
  ${row("Pick up unanswered PNS calls", "The seller's phone rings first. If no one answers, the agent picks up the same call.", chip("Coming soon"), choice(["Ring me for 30 s", "20 s", "45 s"]))}
  ${row("BuyLead callback", "The agent calls the buyer soon after a BuyLead is consumed, while intent is fresh.", chip("Coming soon"), choice(["Within 5 min", "15 min", "1 hour"]))}
</section>
<section class="lm-card">
  <h2 class="lm-h">What the agent can say</h2>
  ${row(
    "Share listed catalogue price",
    "On calls only: says the listed rate as indicative; the final price comes in the quotation. In chat the bot never says a price.",
    `<form method="post" action="/admin/sellers/${slug}/voice-price"><input type="hidden" name="back" value="lead-manager"><button class="sw-btn" type="submit" name="price" value="${sayPrice ? "off" : "on"}" role="switch" aria-checked="${sayPrice}" aria-label="Share listed catalogue price on calls"><span></span></button></form>`,
  )}
  ${row("Discounts, negotiation, freight", "Always the seller's to decide. The agent notes the request on the lead and passes it on.", chip(`${I.lock} Seller only`))}
</section>
<section class="lm-card">
  <h2 class="lm-h">Languages and hours</h2>
  ${row("Languages", "Understands them and replies in the buyer's language", `<span class="lm-val">Hindi · English · Hinglish</span>`)}
  ${row("Working hours", "Outside these hours the agent would answer every PNS call", chip("Coming soon"))}
</section>
<section class="lm-card">
  <div class="lm-card-head"><div><h2>Teach the agent</h2><p class="lbl">The questions it could not answer${unanswered ? `: <b>${unanswered}</b> so far` : ""}. Add the answers to the FAQ and the agent uses them from the next chat or call.</p></div><a class="btn" href="/admin/sellers/${slug}#unanswered">Answer questions</a></div>
</section>
<section class="lm-card">
  <div class="lm-card-head"><div><h2>Always on</h2><p class="lbl">These guardrails can't be turned off.</p></div></div>
  <ul class="lm-guards">
    ${guard("Knowledge base only", "Anything else: “the seller will confirm”")}
    ${guard("Listed price only", "On calls; no discount, rate lock, freight or delivery promise")}
    ${guard("Says it is your AI assistant", "At the start of every conversation")}
    ${guard("Details stay inside Lead Manager", "Nothing is sent on WhatsApp")}
    ${guard("Hands over when unsure", "Notes the question and offers a callback slot")}
    ${guard("Every call recorded", "Transcript in Chats for audit")}
  </ul>
</section>`;
    res.send(page(s, { screen: "settings", title: "AI Agent settings", main: pane("Agent settings", head, body) }));
  });

  // ---- Preview screens with sample data (journeys not live yet) ----
  const bubble = (who: "buyer" | "ai" | "seller", text: string, meta = "") => `<div class="lm-msg ${who}"><span class="lm-who">${who === "buyer" ? "Buyer" : who === "ai" ? `${I.aiSm} AI agent` : "You"}</span><p>${esc(text)}</p>${meta ? `<span class="lm-time">${esc(meta)}</span>` : ""}</div>`;
  const dl = (rows: Array<[string, string, string?]>) => `<dl>${rows.map(([k, v, t]) => `<div class="lm-kv"><dt>${esc(k)}</dt><dd>${t ? chip(esc(v), t) : esc(v)}</dd></div>`).join("")}</dl>`;

  app.get("/s/:seller/lead-manager/preview/:screen", d.requireAdmin, (req, res) => {
    const s = sellerOr404(req, res);
    if (!s) return;
    const name = esc(s.config.name);
    const screen = String(req.params.screen);
    const list = () => convList(s, leadsOf(s), "all", screen as Screen);
    if (screen === "live") {
      const head = chead(
        s,
        `<span class="lm-av lg" aria-hidden="true">+</span>`,
        `<b>+91 98XXX XXXXX</b>${chip("● Live", "err")}${chip("Sample")}`,
        ["Vadodara, Gujarat · called the PNS number at 10:42 am", "Rang the seller for 30 s with no answer: the AI agent picked up the same call."],
        `<button class="btn" type="button" disabled>Listen in</button><button class="btn dark" type="button" disabled>Join call</button>`,
      );
      const body = `<div class="lm-cols">
<section class="lm-card"><div class="lm-card-head"><h2>Live call with AI Sales Agent</h2><span class="lbl">01:24 · Hinglish</span></div>
<div class="lm-thread">${bubble("buyer", "Acid plant ke floor ke liye bricks chahiye.")}${bubble("ai", "Ji, acid proof bricks 230×115 mm hain, 38 mm aur 75 mm thickness mein. Floor pe kaunsa acid aata hai, aur kitna area hai?")}${bubble("buyer", "Sulphuric acid, lagbhag 1,200 sq ft. Rate kya hai?")}${bubble("ai", "Listing par ₹18 se ₹28 per piece hai; final price seller ki quotation mein aayega. 75 mm wali chahiye?")}${bubble("buyer", "Haan, 75 mm. Discount milega?")}<p class="lm-typing">AI agent is answering…</p></div></section>
<section class="lm-card"><div class="lm-card-head"><h2>Requirement so far</h2>${chip("Filling live", "ai")}</div>
${dl([["Product", "Acid proof bricks"], ["Size", "230×115×75 mm"], ["Application", "Acid plant floor"], ["Chemical", "Sulphuric acid"], ["Area", "About 1,200 sq ft"], ["Quantity", "Estimating…"], ["Rate", "Listed ₹18–28 / piece shared"], ["Discount", "Asked · for you to decide", "warn"], ["Delivery", "Not asked yet"]])}
<p class="lbl lm-safe">${I.check} The agent answers only from ${name}'s knowledge base. Discount, freight and the final price stay with you.</p></section>
</div>`;
      res.send(page(s, { screen: "live", title: "Live call (preview)", list: list(), main: pane("Live call (sample)", head, body, true) }));
      return;
    }
    if (screen === "buylead") {
      const head = chead(
        s,
        `<span class="lm-av lg ai" aria-hidden="true">A</span>`,
        `<b>Anil Patel</b>${chip("Verified", "ok")}${chip("Sample")}`,
        ["Ankleshwar, Gujarat · BuyLead consumed at 9:00 am", `The AI Sales Agent called at 9:02 am as ${name}'s assistant · 3 min 20 s`],
        `<button class="btn dark" type="button" disabled>${I.phone} Call buyer</button>`,
      );
      const body = `<section class="lm-card lm-brief"><div class="lm-card-head"><h2>Pre-call brief for you</h2>${chip("Callback booked: today, 4 pm", "ok")}</div><p class="lm-summary">Buyer is comparing two suppliers and wants samples before ordering. Confirm tile and mortar quantities, share a quotation with freight to Ankleshwar, and offer a site visit.</p></section>
<div class="lm-cols">
<section class="lm-card"><div class="lm-card-head"><h2>What the BuyLead said</h2><span class="lbl">4 fields: a thin requirement</span></div>${dl([["Product", "Acid proof tiles"], ["Quantity", "2,000 sq ft"], ["Location", "Ankleshwar"], ["Requirement", "“Need acid resistant tiles for plant”"]])}</section>
<section class="lm-card"><div class="lm-card-head"><h2>What the AI call added</h2></div>${dl([["Size", "+ 300×300×20 mm", "ok"], ["Use", "+ Effluent treatment area", "ok"], ["Chemical", "+ Hydrochloric acid", "ok"], ["Joints", "+ Needs acid proof mortar", "ok"], ["Timeline", "+ Order in 2 weeks", "ok"], ["Decision", "+ Buyer is the plant head", "ok"], ["Rate shared", "Listed rate, indicative"], ["Asked", "Sample tiles · your call", "warn"]])}
<p class="lm-play">${I.play} Call recording · 3 min 20 s</p></section>
</div>`;
      res.send(page(s, { screen: "buylead", title: "BuyLead call (preview)", list: list(), main: pane("BuyLead call (sample)", head, body, true) }));
      return;
    }
    if (screen === "chat") {
      const head = chead(
        s,
        `<span class="lm-av lg" aria-hidden="true">A</span>`,
        `<b>Ashok</b>${chip("Online", "ok")}${chip("Sample")}`,
        ["Sample Industries · New Delhi", `${chip(`${I.check} Mobile`, "ok")} ${chip(`${I.check} Email`, "ok")} ${chip(`${I.check} GST`, "ok")}`],
        `<button class="btn" type="button" disabled>${I.phone} Call</button>`,
      );
      const body = `<section class="lm-card lm-chat">
<div class="lm-chat-prod"><span class="lm-prod-img" aria-hidden="true"></span><div><b>9.5 mm Double Loop Binding Wire</b><p class="lbl">Enquiry · sample product</p></div></div>
<div class="lm-thread">${bubble("buyer", "Please send us quotation & details quickly, as I am interested in your product and services.", "09:51 am")}${bubble("buyer", "Send us quotation & details of 9.5 mm Double Loop Binding Wire.", "12 Nov · 04:08 pm")}${bubble("seller", "Hi Ashok, कृपया 9.5mm Double Loop Binding Wire की quotation, minimum order quantity aur delivery details share kar dijiye.", "Yesterday · 06:25 pm")}</div>
<div class="lm-quick">${["Kitne ka hai?", "Hi Ashok", "Product ki photos?", "Product ki details?", "Product available hai?"].map((q) => `<span class="lm-pill">${q}</span>`).join("")}</div>
<div class="lm-compose"><input type="text" placeholder="Message" disabled aria-label="Message (preview)"><button class="btn dark" type="button" disabled>Send</button></div>
</section>`;
      res.send(page(s, { screen: "chat", title: "Buyer chat (preview)", list: list(), main: pane("Buyer chat (sample)", head, body, true) }));
      return;
    }
    res.redirect(302, root(s));
  });

  // The preview used to live in the admin: keep those links working.
  app.get(/^\/admin\/sellers\/([^/]+)\/lead-manager(\/.*)?$/, d.requireAdmin, (req, res) => {
    const slug = decodeURIComponent((req.params as Record<string, string>)[0]);
    const rest = (req.params as Record<string, string | undefined>)[1] ?? "";
    const q = req.originalUrl.includes("?") ? req.originalUrl.slice(req.originalUrl.indexOf("?")) : "";
    if (!sellers.get(slug)) return void res.status(404).send("Seller not found");
    res.redirect(302, `${leadManagerPath(slug)}${rest.replace(/[^\w/-]/g, "")}${q}`);
  });
}
