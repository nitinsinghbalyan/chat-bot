/**
 * Lead Manager preview (admin): how a seller would see the AI sales agent's work, per the redesign's
 * LeadManager, LeadAfterCall and AgentSettings boards. Real data: this seller's leads and chats.
 * Journeys 2–3 (PNS pickup, BuyLead call) and the buyer chat are preview screens with sample data.
 *
 * Routes, all under /admin/sellers/<slug>/lead-manager:
 *   (home)          inbox and actionable leads
 *   /leads/<id>     one lead after the chat or call (summary, captured requirement, decisions)
 *   /settings       the agent's settings (listed price on calls is live; the rest show what is coming)
 *   /preview/<live|buylead|chat>   sample-data screens
 */
import type { Express, NextFunction, Request, Response } from "express";
import type { ChatDb, StoredLead } from "./db.js";
import type { SellerContext, SellerRegistry } from "./sellers.js";
import { esc } from "./site/html.js";
import { voiceAgentSetting, voicePriceSetting } from "./voice.js";

type Mw = (req: Request, res: Response, next: NextFunction) => void;

export interface LeadManagerDeps {
  db: ChatDb;
  sellers: SellerRegistry;
  requireAdmin: Mw;
  shell: (title: string, body: string, active?: "sellers") => string;
  fmtIST: (v: string) => string;
  /** Whether the server has the ElevenLabs key (voice calls can run). */
  voiceReady: () => boolean;
}

const SVG = (d: string, size = 16) =>
  `<svg aria-hidden="true" width="${size}" height="${size}" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">${d}</svg>`;
const I = {
  phone: SVG('<path d="M14 11.3v2a1.3 1.3 0 0 1-1.5 1.3A13 13 0 0 1 1.4 3.5 1.3 1.3 0 0 1 2.7 2h2a1.3 1.3 0 0 1 1.3 1.1c.1.6.3 1.3.5 1.9a1.3 1.3 0 0 1-.3 1.4l-.8.8a10.7 10.7 0 0 0 4 4l.8-.8a1.3 1.3 0 0 1 1.4-.3c.6.2 1.3.4 1.9.5a1.3 1.3 0 0 1 1.1 1.3z"/>'),
  chat: SVG('<path d="M14 8a6 6 0 0 1-8.8 5.3L2 14l.8-3.1A6 6 0 1 1 14 8z"/>'),
  ai: SVG('<path d="M8 1.5v2M8 12.5v2M1.5 8h2M12.5 8h2"/><rect x="4" y="4" width="8" height="8" rx="2"/><path d="M6.5 8h3"/>'),
  lock: SVG('<rect x="3" y="7" width="10" height="7" rx="1.5"/><path d="M5 7V5a3 3 0 0 1 6 0v2"/>', 12),
  check: SVG('<path d="m3 8.5 3 3 7-7"/>', 14),
  right: SVG('<path d="m6 3 5 5-5 5"/>', 14),
  play: SVG('<path d="M5 3.5v9l7-4.5z"/>', 14),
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
const tag = (text: string, tone = "", title?: string) => `<span class="tag ${tone}"${title ? ` title="${esc(title)}"` : ""}>${text}</span>`;
const isCall = (l: StoredLead) => l.channel === "voice";

/** What the agent did, in one line ("AI took a call on your website · requirement captured"). */
function activity(l: StoredLead): string {
  const how = isCall(l) ? "AI answered a call on your website" : "AI chatted on your website";
  const done = l.quantity && l.city ? "requirement captured" : "enquiry started";
  return `${how} · ${done}`;
}

/** "75 mm acid proof bricks · about 5,000 pieces · by 20 Dec" from the lead's fields. */
function needLine(l: StoredLead): string {
  return [l.product, l.quantity, l.timeframe ? `${/^(by|in|within|immediately)/i.test(l.timeframe) ? "" : "by "}${l.timeframe}` : "", l.city ? `to ${l.city}` : ""].filter(Boolean).join(" · ");
}

function leadTags(l: StoredLead): string {
  return [
    l.flag ? tag(esc(FLAGS[l.flag] ?? l.flag), "err") : "",
    isCall(l) ? tag("Call", "info") : tag("Chat"),
    l.mobileVerified === false ? tag("Mobile not verified", "warn", "Taken on a call, without an OTP") : "",
    ...(l.buyerAsked ?? []).map((a) => tag(`${esc(ASKED[a] ?? a)} asked · your call`, "orange")),
    l.callback ? tag(`Callback ${esc(l.callback)}`, "ok") : "",
  ]
    .filter(Boolean)
    .join("");
}

export function mountLeadManager(app: Express, d: LeadManagerDeps) {
  const { db, sellers } = d;
  const root = (s: SellerContext) => `/admin/sellers/${encodeURIComponent(s.config.slug)}/lead-manager`;

  function sellerOr404(req: Request, res: Response): SellerContext | null {
    const s = sellers.get(String(req.params.seller));
    if (!s) res.status(404).send(d.shell("Not found", `<h1>Not found</h1><p><a href="/admin">Back to sellers</a></p>`, "sellers"));
    return s ?? null;
  }

  const leadsOf = (s: SellerContext) => db.listLeads(500, s.config.slug).sort((a, b) => b.createdAt.localeCompare(a.createdAt));

  type Tab = "home" | "settings" | "live" | "buylead" | "chat" | "lead";
  /** Page frame: breadcrumb, title with the Preview badge, the screen tabs, then the screen. */
  function frame(s: SellerContext, tab: Tab, title: string, body: string, opts: { list?: string; sample?: boolean } = {}): string {
    const r = root(s);
    const seg = (key: Tab, href: string, label: string) => `<a class="seg" href="${href}"${tab === key ? ' aria-current="page"' : ""}>${label}</a>`;
    const head = `<nav class="crumb" aria-label="Breadcrumb"><a href="/admin">Sellers</a>${I.right}<a href="/admin/sellers/${encodeURIComponent(s.config.slug)}">${esc(s.config.name)}</a>${I.right}<span>Lead Manager</span></nav>
<div class="page-head lm-head"><div><h1>Lead Manager <span class="tag info">Preview</span></h1><p>How ${esc(s.config.name)} would see the AI sales agent's work. ${opts.sample ? "<b>Sample data</b> on this screen: this journey is not live yet." : "Real leads and chats from this seller."}</p></div></div>
<nav class="segs lm-tabs" aria-label="Lead Manager screens">${seg("home", r, "Leads")}${seg("settings", `${r}/settings`, "Agent settings")}${seg("live", `${r}/preview/live`, "Live call")}${seg("buylead", `${r}/preview/buylead`, "BuyLead call")}${seg("chat", `${r}/preview/chat`, "Buyer chat")}</nav>`;
    const main = opts.list !== undefined ? `<div class="lm">${opts.list}<div class="lm-main">${body}</div></div>` : `<div class="lm-main lm-solo">${body}</div>`;
    return d.shell(`${title} · ${s.config.name}`, `${head}${opts.sample ? `<p class="lm-sample">${I.ai} Preview with sample data. Phone journeys (PNS pickup, BuyLead call) and seller replies come later.</p>` : ""}${main}`, "sellers");
  }

  /** The conversation list (left column): this seller's leads, with filter tabs. */
  function convList(s: SellerContext, leads: StoredLead[], view: string, current?: number): string {
    const r = root(s);
    const views: Array<[string, string, (l: StoredLead) => boolean]> = [
      ["all", "All", () => true],
      ["calls", "Calls", isCall],
      ["follow", "Follow-ups", (l) => !!l.callback],
      ["flagged", "Flagged", (l) => !!l.flag],
    ];
    const v = views.find((x) => x[0] === view) ?? views[0];
    const rows = leads.filter(v[2]).slice(0, 60);
    const items = rows.length
      ? rows
          .map(
            (l) => `<li><a class="conv${l.id === current ? " on" : ""}" href="${r}/leads/${l.id}${view !== "all" ? `?view=${view}` : ""}"${l.id === current ? ' aria-current="page"' : ""}>
  <span class="avatar sm" aria-hidden="true">${initial(l.name || "?")}</span>
  <span class="conv-body"><span class="conv-top"><b>${esc(l.name || "Buyer")}</b><span class="muted">${esc(when(l.createdAt))}</span></span>
  <span class="conv-meta">${esc(l.city || "City not given")}${l.flag ? ` ${tag(esc(FLAGS[l.flag] ?? l.flag), "err")}` : l.callback ? ` ${tag("Follow up", "ok")}` : ""}</span>
  ${l.product ? `<span class="conv-prod">${esc(l.product)}</span>` : ""}
  <span class="conv-act">${I.ai}<span>${esc(activity(l))}</span></span></span>
</a></li>`,
          )
          .join("")
      : `<li class="empty small">No leads here yet.</li>`;
    return `<aside class="card lm-list" aria-label="Conversations">
  <div class="lm-list-head"><h2>Conversations</h2><nav class="lm-filter" aria-label="Filter conversations">${views
    .map(([k, label, fn]) => `<a href="${r}${k === "all" ? "" : `?view=${k}`}"${k === v[0] ? ' aria-current="page"' : ""}>${label} <span class="n">${leads.filter(fn).length}</span></a>`)
    .join("")}</nav></div>
  <ul class="lm-convs">${items}</ul>
</aside>`;
  }

  // ---- Home: actionable leads ----
  app.get("/admin/sellers/:seller/lead-manager", d.requireAdmin, (req, res) => {
    const s = sellerOr404(req, res);
    if (!s) return;
    const r = root(s);
    const view = String(req.query.view ?? "all");
    const days = req.query.days === "30" ? 30 : 7;
    const show = String(req.query.show ?? "all");
    const leads = leadsOf(s);
    const since = Date.now() - days * 864e5;
    const recent = leads.filter((l) => new Date(l.createdAt).getTime() >= since && !l.flag);
    const captured = (l: StoredLead) => !!(l.quantity && l.city);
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
    const live = db.listChats({ seller: s.config.slug, source: "voice" }, { limit: 1 }).rows[0];
    const liveNow = live && Date.now() - new Date(live.lastAt).getTime() < 120_000;
    const voiceOn = !!db.getSetting(voiceAgentSetting(s.config.slug)) && d.voiceReady();

    const card = (l: StoredLead) => `<article class="lm-lead">
  <div class="lm-lead-top"><span class="avatar sm" aria-hidden="true">${initial(l.name || "?")}</span><div><b>${esc(l.name || "Buyer")}</b><span class="muted small">${esc([l.city, when(l.createdAt)].filter(Boolean).join(" · "))}</span></div></div>
  <p class="lm-need">${l.callSummary ? `“${esc(l.callSummary.length > 160 ? `${l.callSummary.slice(0, 157)}…` : l.callSummary)}”` : esc(needLine(l) || "Requirement not captured yet")}</p>
  <div class="tags">${leadTags(l)}</div>
  <div class="lm-lead-acts"><a class="btn small" href="${r}/leads/${l.id}">View</a>${l.mobile ? `<a class="btn small primary" href="tel:${esc(l.mobile.replace(/[^\d+]/g, ""))}">${I.phone} Call buyer</a>` : ""}${l.chatId && db.hasChat(l.chatId) ? `<a class="btn small ghost" href="/admin/chats/${encodeURIComponent(l.chatId)}">${I.chat} Chat</a>` : ""}</div>
</article>`;

    const body = `<div class="lm-hello"><h2>Hello</h2><p class="muted">Here are the leads that need your attention.</p></div>
${liveNow ? `<div class="lm-live"><span class="live-dot" aria-hidden="true"></span><span><b>Live</b> · AI agent is on a call${live.buyerName ? ` with ${esc(live.buyerName)}` : ""} · ${esc(when(live.startedAt))}</span><a class="btn small" href="/admin/chats/${encodeURIComponent(live.chatId)}">Open the call</a></div>` : ""}
<section class="card lm-actionable">
  <div class="card-head"><div><h2>Actionable leads</h2><p class="card-desc">Take action on the leads that matter most.</p></div>
  <nav class="segs" aria-label="Period"><a class="seg" href="${r}${qs({ days: "7" })}"${days === 7 ? ' aria-current="page"' : ""}>Last 7 days</a><a class="seg" href="${r}${qs({ days: "30" })}"${days === 30 ? ' aria-current="page"' : ""}>Last 30 days</a></nav></div>
  <div class="chips">${groups.map(([k, label, fn]) => `<a class="chip" href="${r}${qs({ show: k })}" aria-pressed="${k === g[0]}">${label} <span class="n">${recent.filter(fn).length}</span></a>`).join("")}</div>
  ${cards.length ? `<div class="lm-leads">${cards.map(card).join("")}</div>` : `<p class="empty">No leads in the last ${days} days${g[0] !== "all" ? " for this filter" : ""}.</p>`}
  <a class="lm-all" href="/admin/leads?seller=${encodeURIComponent(s.config.slug)}">View all leads ${I.right}</a>
</section>
<a class="card lm-agent" href="${r}/settings"><span class="lm-agent-ic">${I.ai}</span><span><b>AI Sales Agent</b><span class="muted small">On website chat${voiceOn ? " and calls" : ""} · PNS pickup and BuyLead call coming soon</span></span>${I.right}</a>`;
    res.send(frame(s, "home", "Lead Manager", body, { list: convList(s, leads, view) }));
  });

  // ---- One lead after the chat or call ----
  app.get("/admin/sellers/:seller/lead-manager/leads/:id", d.requireAdmin, (req, res) => {
    const s = sellerOr404(req, res);
    if (!s) return;
    const leads = leadsOf(s);
    const l = leads.find((x) => x.id === Number(req.params.id));
    if (!l) {
      res.status(404).send(frame(s, "lead", "Lead not found", `<p class="empty">This lead isn't in ${esc(s.config.name)}'s leads. <a href="${root(s)}">Back to Lead Manager</a></p>`));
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
    const row = (k: string, v: string | undefined, extra = "") => (v ? `<div><dt>${esc(k)}</dt><dd>${esc(v)}${extra}</dd></div>` : "");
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
      ...(l.buyerAsked ?? []).map((a) => `<div><dt>${esc(ASKED[a] ?? a)}</dt><dd>${tag("Asked · your call", "orange")}</dd></div>`),
      isCall(l) ? `<div><dt>Rate</dt><dd>${sayPrice ? "Listed rate only, said as indicative" : "Not said: your team shares every price"}</dd></div>` : `<div><dt>Rate</dt><dd>Not said in chat: your team shares the price</dd></div>`,
    ];
    const body = `<header class="card lm-detail-head">
  <span class="avatar lg" aria-hidden="true">${initial(l.name || "?")}</span>
  <div><h2>${esc(l.name || "Buyer")} ${l.flag ? tag(esc(FLAGS[l.flag] ?? l.flag), "err") : ""}${l.test ? ` ${tag("Test", "info")}` : ""}</h2>
  <p class="muted">${esc([l.firm, l.city].filter(Boolean).join(" · ") || "Firm and city not given")}</p>
  <p class="small muted">${isCall(l) ? "Call" : "Chat"} at ${esc(d.fmtIST(l.createdAt))} · handled by the AI Sales Agent</p></div>
  <div class="lm-detail-acts">${l.mobile ? `<a class="btn primary" href="tel:${esc(l.mobile.replace(/[^\d+]/g, ""))}">${I.phone} Call buyer</a>` : ""}${chat ? `<a class="btn" href="/admin/chats/${encodeURIComponent(chat.chatId)}">${I.chat} View transcript</a>` : ""}</div>
</header>
<section class="card">
  <div class="card-head"><div><h2>AI ${isCall(l) ? "call" : "chat"} summary</h2><p class="card-desc">${esc([chat ? `${lines} turn${lines === 1 ? "" : "s"}` : "", l.language ? LANG[l.language] ?? l.language : "", isCall(l) ? "voice call" : "website chat"].filter(Boolean).join(" · "))}</p></div></div>
  <p class="lm-summary">${esc(summary || "No summary yet: the enquiry stopped before the requirement was captured.")}</p>
</section>
<div class="lm-cols">
<section class="card">
  <div class="card-head"><div><h2>Captured requirement</h2><p class="card-desc">Written by the AI agent from the ${isCall(l) ? "call" : "chat"}.</p></div></div>
  <dl class="lm-dl">${row("Product", l.product)}${reqs.map(([k, v]) => row(k, v)).join("")}${row("Quantity", l.quantity)}${row("Application", l.application)}${row("Buyer", [l.buyerType, l.firm].filter(Boolean).join(" · ") || undefined)}${row("Time frame", l.timeframe)}${row("Delivery", l.city)}${row("Callback", l.callback)}${row("Language", l.language ? LANG[l.language] ?? l.language : undefined)}${row("Mobile", l.mobile, l.mobileVerified === false ? ` ${tag("not verified", "warn")}` : ` ${tag("OTP verified", "ok")}`)}${
      l.relatedProduct ? `<div><dt>Also asked</dt><dd>${esc(l.relatedProduct)}</dd></div>` : ""
    }</dl>
</section>
<section class="card">
  <div class="card-head"><div><h2>Needs your decision</h2></div></div>
  <dl class="lm-dl">${decisions.join("")}</dl>
  ${l.notes?.length ? `<h3 class="lbl lm-sub">Couldn't answer</h3><ul class="plain-list">${l.notes.map((n) => `<li>${esc(n)}</li>`).join("")}</ul><a class="small lm-link" href="/admin/sellers/${encodeURIComponent(s.config.slug)}#unanswered">Teach the agent${I.right}</a>` : ""}
  <p class="lm-safe">${I.check} Answered only from your knowledge base · no discount or freight was promised.</p>
</section>
</div>`;
    res.send(frame(s, "lead", `${l.name || "Lead"} · Lead Manager`, body, { list: convList(s, leads, String(req.query.view ?? "all"), l.id) }));
  });

  // ---- Agent settings ----
  app.get("/admin/sellers/:seller/lead-manager/settings", d.requireAdmin, (req, res) => {
    const s = sellerOr404(req, res);
    if (!s) return;
    const slug = encodeURIComponent(s.config.slug);
    const agent = db.getSetting(voiceAgentSetting(s.config.slug)) ?? "";
    const voiceOn = !!agent && d.voiceReady();
    const sayPrice = db.getSetting(voicePriceSetting(s.config.slug)) !== "off";
    const unanswered = db.unansweredQuestions(s.config.slug, 50).length;
    const choice = (opts: string[]) => `<div class="lm-pills" aria-disabled="true">${opts.map((o, i) => `<span class="lm-pill${i === 0 ? " on" : ""}">${o}</span>`).join("")}</div>`;
    const row = (title: string, sub: string, ctl: string, extra = "") => `<div class="lm-set"><div class="lm-set-row"><span><b>${title}</b><span class="muted small">${sub}</span></span>${ctl}</div>${extra}</div>`;
    const guard = (t: string, sub: string) => `<li>${I.check}<span><b>${t}</b><span class="muted small">${sub}</span></span></li>`;
    const saved = req.query.saved === "1" ? `<p class="flash ok">Saved.</p>` : "";
    const body = `${saved}<section class="card lm-agent-head">
  <div class="card-head"><div><h2>AI Sales Agent ${tag(voiceOn ? "On" : "Chat on · calls off", voiceOn ? "ok" : "warn")}</h2><p class="card-desc">${esc(s.config.name)} · persona from this bot, plus the catalogue, FAQs and product cards. Every conversation ends as a structured lead in Lead Manager.</p></div></div>
</section>
<section class="card">
  <h2 class="lm-h">Where the agent works</h2>
  ${row("Website and catalogue agent", "Chat on the seller site, plus voice calls from the chat's mic button", `<input class="sw" type="checkbox" role="switch" disabled${voiceOn ? " checked" : ""} aria-label="Voice calls on the website" title="${voiceOn ? "Calls are on" : agent ? "Needs ELEVENLABS_API_KEY on the server" : "Add the ElevenLabs agent id on the seller page"}">`, voiceOn ? "" : `<p class="small muted">Chat is on. For calls, add the agent id in the <a href="/admin/sellers/${slug}#voice">AI sales agent card</a>.</p>`)}
  ${row("Pick up unanswered PNS calls", "The seller's phone rings first. If no one answers, the agent picks up the same call.", tag("Coming soon"), choice(["Ring me for 30 s", "20 s", "45 s"]))}
  ${row("BuyLead callback", "The agent calls the buyer soon after a BuyLead is consumed, while intent is fresh.", tag("Coming soon"), choice(["Within 5 min", "15 min", "1 hour"]))}
</section>
<section class="card">
  <h2 class="lm-h">What the agent can say</h2>
  ${row(
    "Share listed catalogue price",
    "On calls only: says the listed rate as indicative; the final price comes in the quotation. In chat the bot never says a price.",
    `<form method="post" action="/admin/sellers/${slug}/voice-price"><input type="hidden" name="back" value="lead-manager"><button class="sw-btn" type="submit" name="price" value="${sayPrice ? "off" : "on"}" role="switch" aria-checked="${sayPrice}" aria-label="Share listed catalogue price on calls"><span></span></button></form>`,
  )}
  ${row("Discounts, negotiation, freight", "Always the seller's to decide. The agent notes the request on the lead and passes it on.", tag(`${I.lock} Seller only`))}
</section>
<section class="card">
  <h2 class="lm-h">Languages and hours</h2>
  ${row("Languages", "Understands them and replies in the buyer's language", `<span class="small">Hindi · English · Hinglish</span>`)}
  ${row("Working hours", "Outside these hours the agent would answer every PNS call", tag("Coming soon"))}
</section>
<section class="card">
  <div class="card-head"><div><h2>Teach the agent</h2><p class="card-desc">The questions it could not answer${unanswered ? `: <b>${unanswered}</b> so far` : ""}. Add the answers to the FAQ and the agent uses them from the next chat or call.</p></div><a class="btn small" href="/admin/sellers/${slug}#unanswered">Answer questions</a></div>
</section>
<section class="card">
  <div class="card-head"><div><h2>Always on</h2><p class="card-desc">These guardrails can't be turned off.</p></div></div>
  <ul class="lm-guards">
    ${guard("Knowledge base only", "Anything else: “the seller will confirm”")}
    ${guard("Listed price only", "On calls; no discount, rate lock, freight or delivery promise")}
    ${guard("Says it is your AI assistant", "At the start of every conversation")}
    ${guard("Details stay inside Lead Manager", "Nothing is sent on WhatsApp")}
    ${guard("Hands over when unsure", "Notes the question and offers a callback slot")}
    ${guard("Every call recorded", "Transcript in Chats for audit")}
  </ul>
</section>`;
    res.send(frame(s, "settings", "Agent settings", body));
  });

  // ---- Preview screens with sample data (journeys not live yet) ----
  const bubble = (who: "buyer" | "ai" | "seller", text: string, meta = "") => `<div class="lm-msg ${who}"><span class="lm-who">${who === "buyer" ? "Buyer" : who === "ai" ? `${I.ai} AI agent` : "You"}</span><p>${esc(text)}</p>${meta ? `<span class="lm-time">${esc(meta)}</span>` : ""}</div>`;
  const dlRows = (rows: Array<[string, string, string?]>) => `<dl class="lm-dl">${rows.map(([k, v, t]) => `<div><dt>${esc(k)}</dt><dd>${t ? tag(esc(v), t) : esc(v)}</dd></div>`).join("")}</dl>`;

  app.get("/admin/sellers/:seller/lead-manager/preview/:screen", d.requireAdmin, (req, res) => {
    const s = sellerOr404(req, res);
    if (!s) return;
    const name = esc(s.config.name);
    const screen = String(req.params.screen);
    if (screen === "live") {
      const body = `<header class="card lm-detail-head"><span class="avatar lg" aria-hidden="true">+</span><div><h2>+91 98XXX XXXXX ${tag('<span class="live-dot" aria-hidden="true"></span> Live', "err")}</h2><p class="muted">Vadodara, Gujarat · called the PNS number at 10:42 am</p><p class="small muted">Rang the seller for 30 s with no answer: the AI agent picked up the same call.</p></div><div class="lm-detail-acts"><button class="btn" type="button" disabled>Listen in</button><button class="btn primary" type="button" disabled>Join call</button></div></header>
<div class="lm-cols">
<section class="card"><div class="card-head"><div><h2>Live call with AI Sales Agent</h2><p class="card-desc">01:24 · Hinglish</p></div></div>
<div class="lm-thread">${bubble("buyer", "Acid plant ke floor ke liye bricks chahiye.")}${bubble("ai", "Ji, acid proof bricks 230×115 mm hain, 38 mm aur 75 mm thickness mein. Floor pe kaunsa acid aata hai, aur kitna area hai?")}${bubble("buyer", "Sulphuric acid, lagbhag 1,200 sq ft. Rate kya hai?")}${bubble("ai", "Listing par ₹18 se ₹28 per piece hai; final price seller ki quotation mein aayega. 75 mm wali chahiye?")}${bubble("buyer", "Haan, 75 mm. Discount milega?")}<p class="lm-typing">AI agent is answering…</p></div></section>
<section class="card"><div class="card-head"><div><h2>Requirement so far</h2></div>${tag("Filling live", "info")}</div>
${dlRows([["Product", "Acid proof bricks"], ["Size", "230×115×75 mm"], ["Application", "Acid plant floor"], ["Chemical", "Sulphuric acid"], ["Area", "About 1,200 sq ft"], ["Quantity", "Estimating…"], ["Rate", "Listed ₹18–28 / piece shared"], ["Discount", "Asked · for you to decide", "orange"], ["Delivery", "Not asked yet"]])}
<p class="lm-safe">${I.check} The agent answers only from ${name}'s knowledge base. Discount, freight and the final price stay with you.</p></section>
</div>`;
      res.send(frame(s, "live", "Live call (preview)", body, { sample: true }));
      return;
    }
    if (screen === "buylead") {
      const body = `<header class="card lm-detail-head"><span class="avatar lg" aria-hidden="true">A</span><div><h2>Anil Patel ${tag("Verified", "ok")}</h2><p class="muted">Ankleshwar, Gujarat · BuyLead consumed at 9:00 am</p><p class="small muted">The AI Sales Agent called at 9:02 am as ${name}'s assistant · 3 min 20 s</p></div><div class="lm-detail-acts"><button class="btn primary" type="button" disabled>${I.phone} Call buyer</button></div></header>
<section class="card lm-brief"><div class="card-head"><div><h2>Pre-call brief for you</h2></div>${tag("Callback booked: today, 4 pm", "ok")}</div><p class="lm-summary">Buyer is comparing two suppliers and wants samples before ordering. Confirm tile and mortar quantities, share a quotation with freight to Ankleshwar, and offer a site visit.</p></section>
<div class="lm-cols">
<section class="card"><div class="card-head"><div><h2>What the BuyLead said</h2><p class="card-desc">4 fields: a thin requirement</p></div></div>${dlRows([["Product", "Acid proof tiles"], ["Quantity", "2,000 sq ft"], ["Location", "Ankleshwar"], ["Requirement", "“Need acid resistant tiles for plant”"]])}</section>
<section class="card"><div class="card-head"><div><h2>What the AI call added</h2></div></div>${dlRows([["Size", "+ 300×300×20 mm", "ok"], ["Use", "+ Effluent treatment area", "ok"], ["Chemical", "+ Hydrochloric acid", "ok"], ["Joints", "+ Needs acid proof mortar", "ok"], ["Timeline", "+ Order in 2 weeks", "ok"], ["Decision", "+ Buyer is the plant head", "ok"], ["Rate shared", "Listed rate, indicative"], ["Asked", "Sample tiles · your call", "orange"]])}
<p class="lm-play">${I.play} Call recording · 3 min 20 s</p></section>
</div>`;
      res.send(frame(s, "buylead", "BuyLead call (preview)", body, { sample: true }));
      return;
    }
    if (screen === "chat") {
      const body = `<section class="card lm-chat">
<header class="lm-chat-head"><span class="avatar" aria-hidden="true">A</span><div><b>Ashok</b> <span class="tag ok">Online</span><p class="small muted">Sample Industries · New Delhi</p></div><div class="tags">${tag(`${I.check} Mobile`, "ok")}${tag(`${I.check} Email`, "ok")}${tag(`${I.check} GST`, "ok")}</div></header>
<div class="lm-chat-prod"><span class="lm-prod-img" aria-hidden="true"></span><div><b>9.5 mm Double Loop Binding Wire</b><p class="small muted">Enquiry · sample product</p></div></div>
<div class="lm-thread">${bubble("buyer", "Please send us quotation & details quickly, as I am interested in your product and services.", "09:51 am")}${bubble("buyer", "Send us quotation & details of 9.5 mm Double Loop Binding Wire.", "12 Nov · 04:08 pm")}${bubble("seller", "Hi Ashok, कृपया 9.5mm Double Loop Binding Wire की quotation, minimum order quantity aur delivery details share kar dijiye.", "Yesterday · 06:25 pm")}</div>
<div class="lm-quick">${["Kitne ka hai?", "Hi Ashok", "Product ki photos?", "Product ki details?", "Product available hai?"].map((q) => `<span class="lm-pill">${q}</span>`).join("")}</div>
<div class="lm-compose"><input type="text" placeholder="Message" disabled aria-label="Message (preview)"><button class="btn primary" type="button" disabled>Send</button></div>
</section>`;
      res.send(frame(s, "chat", "Buyer chat (preview)", body, { sample: true }));
      return;
    }
    res.redirect(302, root(s));
  });
}
