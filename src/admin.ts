/**
 * Team-only admin pages (HTTP Basic auth, any username, ADMIN_PASSWORD): sellers, adding a seller
 * from a KB JSON, knowledge base uploads, crawls, brand personas, the common prompts, leads and
 * chat transcripts.
 */
import { timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import express, { type Express, type NextFunction, type Request, type Response } from "express";
import type { BotKey, ChatDb, PromptVersion, SellerPersona, StoredLead } from "./db.js";
import { generateBotKey } from "./botKeys.js";
import { diffLines } from "./diff.js";
import { activeVersionId, COMMON_SCOPE, recordVersion, sellerScope } from "./promptVersions.js";
import { defaultSystemTemplate, REQUIRED_PLACEHOLDERS, sharedGuardrails, validateSystemTemplate } from "./prompts.js";
import { SELLER_KB_TEMPLATE, validateSellerKb, type KbSummary } from "./sellerKb.js";
import { isZip, PACK_ZIP_LIMIT, parseSellerCard, readSarvamPacks, type SarvamPack } from "./sarvamPack.js";
import { callNumberFor, callNumberSetting, cleanCallNumber, defaultCallNumber, sellerIdOf } from "./callNumbers.js";
import { FAQ_LIMIT_BYTES, parseFaq, unknownSellerNames, type FaqStore } from "./faq.js";
import { isSellerFileKind, SELLER_FILES, type SellerFileKind } from "./sellerFiles.js";
import { parseSellerFile, sellerConfigSchema, SLUG_RE, type SellerContext, type SellerRegistry } from "./sellers.js";
import { esc } from "./site/html.js";
import { mountChats } from "./adminChats.js";
import { leadManagerPath, mountLeadManager } from "./adminLeadManager.js";
import { backupName, RESTORE_LIMIT_BYTES, stageRestore, writeBackup } from "./backup.js";
import { buildCommit, config, paths } from "./config.js";
import { llmKey } from "./llmKey.js";
import { isJevMode, JEV_MODE_SETTING, type JevMode, type JevService } from "./jev.js";
import { engineSetting, isReplyEngine, type ReplyEngine } from "./jevEngine.js";
import { agentExpect, VOICE_MODEL_ID, VOICE_PROMPT_LINE, voiceAgentSetting, voiceGreeting, voicePriceSetting } from "./voice.js";
import type { AgentCheck, VoiceAgents } from "./voiceAgent.js";
import { cleanSarvamForm, sarvamSetting, type Sarvam } from "./sarvam.js";
import { pickProducts, TEMPLATE_PARAMS, type WhatsApp } from "./whatsapp.js";
import { normalizeMobile } from "./tools.js";
import { langfuseSessionUrl, type ConnectionTest, type TracingStatus } from "./tracing.js";

/** Maximum characters for each brand persona prompt. */
export const PERSONA_LIMITS = { system: 4000, user: 2000 } as const;

export interface AdminDeps {
  sellers: SellerRegistry;
  db: ChatDb;
  adminPassword?: string;
  recrawl?: (seller: SellerContext) => Promise<void>;
  /** True when `url` points at this server (same host as the request). */
  sameHost: (req: Request, url: string | undefined) => boolean;
  /** Langfuse status, shown on the dashboard when traces are not getting through. */
  tracing?: TracingStatus;
  /** Runs the "Test Langfuse" check (see Tracing.testConnection). */
  testTracing?: () => Promise<ConnectionTest>;
  /** The common FAQ (Excel), managed on /admin/prompts. */
  faq?: FaqStore;
  /** DATA_DIR: what Download backup zips and Restore replaces. Default: paths.data. */
  dataDir?: string;
  /** Jev product pick (src/jev.ts): the mode switch and its status card on the Sellers page. */
  jev?: JevService;
  /** Restarts the server after a restore is staged (server.ts exits; Render or systemd starts it again). Unset: the restore waits for the next restart. */
  restart?: () => void;
  /** Reads and sets up the sellers' ElevenLabs agents (src/voiceAgent.ts) for the Voice card. */
  voiceAgents?: VoiceAgents;
  /** Sarvam Voice Agents (src/sarvam.ts): the seller page's Sarvam agent card, its Check and Import calls. */
  sarvam?: Sarvam;
  /** WhatsApp sends during Sarvam calls (src/whatsapp.ts): the card's WhatsApp part, its Check and Send a test. */
  whatsapp?: WhatsApp;
}

/** Quotes a CSV cell and defuses spreadsheet formulas (a buyer could type "=HYPERLINK(...)"). */
export function csvCell(value: string): string {
  const v = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return `"${v.replace(/"/g, '""')}"`;
}

/** "14 Oct 2026, 12:48 pm IST". */
export function fmtIST(value: string | Date | null | undefined): string {
  if (!value) return "never";
  const d = typeof value === "string" ? new Date(value) : value;
  if (isNaN(d.getTime())) return "never";
  return `${d.toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit", hour12: true })} IST`;
}

/** "5 min ago", "3 h ago", "2 days ago". */
export function ago(value: string | Date | null | undefined): string {
  if (!value) return "";
  const d = typeof value === "string" ? new Date(value) : value;
  const mins = Math.round((Date.now() - d.getTime()) / 60000);
  if (isNaN(mins)) return "";
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins} min ago`;
  const h = Math.round(mins / 60);
  if (h < 48) return `${h} h ago`;
  return `${Math.round(h / 24)} days ago`;
}

type Nav = "sellers" | "leads" | "chats" | "prompts" | "";

/** Inline icons from the design, on a 16px grid, stroked with the text colour. */
type ViewKind = "kb" | SellerFileKind;

const ICONS = {
  external: '<path d="M6 3H3.5A1.5 1.5 0 0 0 2 4.5v8A1.5 1.5 0 0 0 3.5 14h8a1.5 1.5 0 0 0 1.5-1.5V10"/><path d="M9 2h5v5"/><path d="M14 2 7 9"/>',
  chevron: '<path d="m4 6 4 4 4-4"/>',
  right: '<path d="m6 4 4 4-4 4"/>',
  search: '<circle cx="7" cy="7" r="4.5"/><path d="m10.5 10.5 3.5 3.5"/>',
  refresh: '<path d="M13 8a5 5 0 1 1-1.5-3.6"/><path d="M13 2.5v4h-4"/>',
  download: '<path d="M8 2v8"/><path d="m4.5 7 3.5 3.5L11.5 7"/><path d="M2.5 12v1A1.5 1.5 0 0 0 4 14.5h8a1.5 1.5 0 0 0 1.5-1.5v-1"/>',
  plus: '<path d="M8 3v10"/><path d="M3 8h10"/>',
  key: '<circle cx="5.5" cy="10.5" r="3"/><path d="m7.5 8.5 6-6"/><path d="m11.5 4 1.5 1.5"/><path d="m9.5 6 1.5 1.5"/>',
  warning: '<path d="M8 2.5 2 13h12z"/><path d="M8 6.5v3"/><path d="M8 11.5h.01"/>',
  info: '<circle cx="8" cy="8" r="6"/><path d="M8 7v4"/><path d="M8 5h.01"/>',
  close: '<path d="m4 4 8 8"/><path d="m12 4-8 8"/>',
  eye: '<path d="M1.5 8S4 3.5 8 3.5 14.5 8 14.5 8 12 12.5 8 12.5 1.5 8 1.5 8z"/><circle cx="8" cy="8" r="2"/>',
  store: '<path d="M2.5 6.5 3.5 2.5h9l1 4"/><path d="M2.5 6.5h11v1.5a1.8 1.8 0 0 1-3.7 0 1.8 1.8 0 0 1-3.6 0 1.8 1.8 0 0 1-3.7 0z"/><path d="M3.5 9.5v4h9v-4"/>',
  inbox: '<path d="M2 9.5 4 3h8l2 6.5"/><path d="M2 9.5h3.5l1 1.5h3l1-1.5H14V13H2z"/>',
  chat: '<path d="M13.5 10a1.5 1.5 0 0 1-1.5 1.5H5L2.5 14V3.5A1.5 1.5 0 0 1 4 2h8a1.5 1.5 0 0 1 1.5 1.5z"/>',
  doc: '<path d="M9.5 1.5H4A1.5 1.5 0 0 0 2.5 3v10A1.5 1.5 0 0 0 4 14.5h8a1.5 1.5 0 0 0 1.5-1.5V5.5z"/><path d="M9.5 1.5v4h4"/><path d="M5.5 8.5h5"/><path d="M5.5 11h5"/>',
  lock: '<rect x="3" y="7" width="10" height="7" rx="1.5"/><path d="M5 7V5a3 3 0 0 1 6 0v2"/>',
  globe: '<circle cx="8" cy="8" r="6"/><path d="M2 8h12"/><path d="M8 2a9 9 0 0 1 0 12 9 9 0 0 1 0-12z"/>',
} as const;
const icon = (name: keyof typeof ICONS, size = 16) =>
  `<svg aria-hidden="true" width="${size}" height="${size}" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">${ICONS[name]}</svg>`;

/** Breadcrumb: links, then the current page's name. */
const crumbs = (...parts: Array<[string, string] | string>) =>
  `<nav class="crumb" aria-label="Breadcrumb">${parts.map((p, i) => `${i ? icon("right", 14) : ""}${typeof p === "string" ? `<span>${esc(p)}</span>` : `<a href="${p[1]}">${esc(p[0])}</a>`}`).join("")}</nav>`;

/** Mapping notes that need a fix (the rest are worth a check). */
const warnFlag = (f: string) => /not in the MCAT file|no spec questions|in no category|No MCAT specifications file/i.test(f);

/** The sidebar's counts (sellers, real leads, chats), set when the admin is mounted. */
let navCounts: () => { sellers: number; leads: number; chats: number } = () => ({ sellers: 0, leads: 0, chats: 0 });

function shell(title: string, body: string, active: Nav = ""): string {
  let n = { sellers: 0, leads: 0, chats: 0 };
  try {
    n = navCounts();
  } catch {
    /* counts are decoration: never break a page */
  }
  const link = (key: Nav, href: string, label: string, ic: keyof typeof ICONS, count?: number) =>
    `<a class="nav" href="${href}"${active === key ? ' aria-current="page"' : ""}>${icon(ic, 18)}<span class="nav-label">${label}</span>${count !== undefined ? `<span class="nav-count tnum">${count.toLocaleString("en-IN")}</span>` : ""}</a>`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><link rel="icon" href="data:,"><title>${esc(title)} · Admin</title><link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin><link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&family=JetBrains+Mono:wght@400;500&display=swap"><link rel="stylesheet" href="/admin.css"></head>
<body>
<div class="app">
<aside class="side">
<a class="side-brand" href="/admin"><span class="side-logo" aria-hidden="true">S</span><span class="side-name"><b>Seller assistants</b><span>Admin</span></span></a>
<nav class="side-nav" aria-label="Primary">${link("sellers", "/admin", "Sellers", "store", n.sellers)}${link("leads", "/admin/leads", "Leads", "inbox", n.leads)}${link("chats", "/admin/chats", "Chats", "chat", n.chats)}${link("prompts", "/admin/prompts", "Common prompts", "doc")}</nav>
<a class="nav side-pub" href="/" target="_blank" rel="noopener">${icon("globe", 18)}<span class="nav-label">Public site</span>${icon("external", 14)}</a>
</aside>
<main class="wrap">${llmKey.rejectedAt !== null ? `<p class="small warn-text key-rejected" role="alert">Anthropic rejected <code>ANTHROPIC_API_KEY</code>, so the bot can't reply: buyers get the fallback message in chat and calls stop after the greeting. Create a new key in the Claude Console and replace <code>ANTHROPIC_API_KEY</code> on Render.</p>` : ""}${body}</main>
</div>
</body></html>`;
}

/** The deployed commit (see buildCommit) and when this process started: shown on the Sellers page and on /health, so a deploy can be confirmed. */
const BUILD_COMMIT = buildCommit() ?? "local";
const STARTED_AT = new Date().toISOString();

/** A status badge; `plain` leaves out the status dot (for counts such as "3 extra files"). */
const badge = (text: string, tone: "ok" | "warn" | "err" | "info" | "" = "", title?: string, plain = false) =>
  `<span class="badge ${tone}${plain ? " plain" : ""}"${title ? ` title="${esc(title)}"` : ""}>${esc(text)}</span>`;

const plural = (n: number, word: string, pl = `${word}s`) => `${n.toLocaleString("en-IN")} ${n === 1 ? word : pl}`;

/** The Sellers page: filters the rows by the search box and the status chips. */
const LIST_SCRIPT = `<script>
(function () {
  var f = document.getElementById("seller-filter"), sort = document.getElementById("seller-sort"), chips = document.querySelectorAll(".chip[data-filter]");
  var rows = document.querySelectorAll("[data-seller-row]"), empty = document.querySelector(".empty-filter"), status = "all";
  function match(r) {
    if (status === "all") return true;
    if (status === "stale") return r.getAttribute("data-stale") === "true";
    if (status === "no-persona") return r.getAttribute("data-persona") !== "custom";
    if (status === "crawl-failed") return r.getAttribute("data-crawl") === "failed";
    if (status === "crawl-partial") return r.getAttribute("data-crawl") === "partial";
    return true;
  }
  function apply() {
    var t = f ? f.value.trim().toLowerCase() : "", shown = 0;
    rows.forEach(function (r) {
      var hit = (!t || r.getAttribute("data-search").indexOf(t) !== -1) && match(r);
      r.hidden = !hit;
      if (hit) shown++;
    });
    if (empty) empty.hidden = shown > 0;
  }
  function order() {
    var by = sort ? sort.value : "name";
    ["tbody", ".scards"].forEach(function (sel) {
      var box = document.querySelector(sel);
      if (!box) return;
      Array.prototype.slice.call(box.children).sort(function (a, b) {
        if (by === "updated") return Number(b.getAttribute("data-updated")) - Number(a.getAttribute("data-updated"));
        if (by === "products") return Number(b.getAttribute("data-products")) - Number(a.getAttribute("data-products"));
        return a.getAttribute("data-name").localeCompare(b.getAttribute("data-name"));
      }).forEach(function (el) { box.appendChild(el); });
    });
  }
  if (f) f.addEventListener("input", apply);
  if (sort) sort.addEventListener("change", order);
  chips.forEach(function (c) {
    c.addEventListener("click", function () {
      status = c.getAttribute("data-filter");
      chips.forEach(function (x) { x.setAttribute("aria-pressed", x === c ? "true" : "false"); });
      apply();
    });
  });
})();
</script>`;

/** The seller page: the Manage menu, the Replace buttons (reveal a file's drop zone) and the #keys anchor. */
const MENU_SCRIPT = `<script>
(function () {
  var menus = document.querySelectorAll("details.menu");
  document.addEventListener("click", function (e) { menus.forEach(function (m) { if (!m.contains(e.target)) m.open = false; }); });
  document.addEventListener("keydown", function (e) { if (e.key === "Escape") menus.forEach(function (m) { m.open = false; }); });
  menus.forEach(function (m) { m.addEventListener("toggle", function () { if (m.open) menus.forEach(function (x) { if (x !== m) x.open = false; }); }); });
  document.querySelectorAll("[data-replace]").forEach(function (b) {
    b.addEventListener("click", function () {
      var z = document.getElementById(b.getAttribute("data-replace"));
      if (!z) return;
      z.hidden = false;
      z.scrollIntoView({ block: "center", behavior: "smooth" });
      var input = z.querySelector("input[type=file]");
      if (input) input.click();
    });
  });
  if (location.hash === "#keys") {
    // The browser's own jump to the anchor runs after this script and clears focus, so focus the label after load.
    var focusLabel = function () { setTimeout(function () { var label = document.getElementById("key-label"); if (label) label.focus({ preventScroll: true }); }, 0); };
    if (document.readyState === "complete") focusLabel(); else window.addEventListener("load", focusLabel);
  }
})();
</script>`;

/**
 * The file viewer on the seller page: a View button ([data-view]) opens one shared dialog that
 * fetches the stored file and shows it as text (never as HTML). JSON gets a Formatted / Raw toggle.
 */
const VIEWER_SCRIPT = `<script>
(function () {
  var dlg = document.getElementById("viewer");
  if (!dlg || !dlg.showModal) return;
  var body = dlg.querySelector(".viewer-body");
  var title = dlg.querySelector("#viewer-title");
  var meta = dlg.querySelector(".viewer-meta");
  var seg = dlg.querySelector(".seg");
  var dl = dlg.querySelector("[data-download]");
  var copy = dlg.querySelector("[data-copy]");
  var state = { raw: "", formatted: null, mode: "formatted", token: 0 };
  function size(n) { return n >= 1048576 ? (n / 1048576).toFixed(1) + " MB" : n >= 1024 ? Math.round(n / 1024) + " KB" : n + " bytes"; }
  function show(mode) {
    state.mode = state.formatted === null ? "raw" : mode;
    var text = state.mode === "formatted" ? state.formatted : state.raw;
    body.textContent = text;
    body.scrollTop = 0;
    seg.querySelectorAll("button").forEach(function (b) { b.setAttribute("aria-pressed", String(b.getAttribute("data-mode") === state.mode)); });
    var lines = text ? text.split("\\n").length : 0;
    meta.textContent = [size(new Blob([state.raw]).size), lines.toLocaleString("en-IN") + " lines", dlg.getAttribute("data-when")].filter(Boolean).join(" · ");
  }
  document.querySelectorAll("[data-view]").forEach(function (btn) {
    btn.addEventListener("click", function () {
      var url = btn.getAttribute("data-view");
      var json = btn.getAttribute("data-format") === "json";
      var token = ++state.token;
      title.textContent = btn.getAttribute("data-title") || "File";
      dlg.setAttribute("data-when", btn.getAttribute("data-when") || "");
      meta.textContent = "Loading…";
      body.textContent = "";
      seg.hidden = !json;
      copy.disabled = true;
      dl.href = url + (url.indexOf("?") < 0 ? "?" : "&") + "download=1";
      dlg.showModal();
      fetch(url, { credentials: "same-origin", cache: "no-store" })
        .then(function (r) { if (!r.ok) throw new Error("HTTP " + r.status); return r.text(); })
        .then(function (text) {
          if (token !== state.token) return;
          state.raw = text;
          state.formatted = null;
          if (json) { try { state.formatted = JSON.stringify(JSON.parse(text.replace(/^\\uFEFF/, "")), null, 2); } catch (e) { state.formatted = null; } }
          seg.hidden = state.formatted === null;
          copy.disabled = false;
          show("formatted");
        })
        .catch(function (e) { if (token === state.token) { meta.textContent = "Could not load the file (" + e.message + ")."; } });
    });
  });
  seg.querySelectorAll("button").forEach(function (b) { b.addEventListener("click", function () { show(b.getAttribute("data-mode")); }); });
  copy.addEventListener("click", function () {
    var text = body.textContent;
    navigator.clipboard.writeText(text).then(function () { copy.textContent = "Copied"; setTimeout(function () { copy.textContent = "Copy"; }, 1500); });
  });
  dlg.querySelector("[data-close]").addEventListener("click", function () { dlg.close(); });
  dlg.addEventListener("click", function (e) { if (e.target === dlg) dlg.close(); });
  dlg.addEventListener("close", function () { state.token++; body.textContent = ""; state.raw = ""; state.formatted = null; });
})();
</script>`;

/** The dialog the View buttons open (one per seller page). */
const VIEWER_DIALOG = `<dialog class="viewer" id="viewer" aria-labelledby="viewer-title">
  <div class="viewer-head">
    <div class="viewer-title"><h2 id="viewer-title">File</h2><p class="viewer-meta"></p></div>
    <div class="btn-row">
      <div class="seg" role="group" aria-label="View as"><button type="button" data-mode="formatted" aria-pressed="true">Formatted</button><button type="button" data-mode="raw" aria-pressed="false">Raw</button></div>
      <button class="btn small" type="button" data-copy>Copy</button>
      <a class="btn small" data-download href="#">${icon("download", 14)} Download</a>
      <button class="btn ghost small" type="button" data-close aria-label="Close">${icon("close", 14)}</button>
    </div>
  </div>
  <pre class="viewer-body" tabindex="0"></pre>
</dialog>`;

/** Upload script shared by the seller rows (replace a KB) and the Add seller page. */
const DROPZONE_SCRIPT = `<script>
(function () {
  function list(out, items, label) {
    if (!items || !items.length) return;
    var wrap = document.createElement(label ? "details" : "div");
    if (label) { var s = document.createElement("summary"); s.textContent = label; wrap.appendChild(s); }
    var ul = document.createElement("ul");
    items.slice(0, 25).forEach(function (m) { var li = document.createElement("li"); li.textContent = m; ul.appendChild(li); });
    wrap.appendChild(ul);
    out.appendChild(wrap);
  }
  /** Notes about records the importer repaired or skipped (not the standing guardrail note). */
  window.fixCount = function (warnings) {
    return (warnings || []).filter(function (w) { return /generated|skipped|ignored|used twice/.test(w); }).length;
  };
  window.isLarge = function (warnings) {
    return (warnings || []).some(function (w) { return /^Large catalogue/.test(w); });
  };
  window.adminShow = function (out, kind, text, items, itemsLabel) {
    out.className = "dz-result " + kind;
    out.textContent = text;
    list(out, items, itemsLabel);
  };
  // After an upload: go to the zone's data-done page (a reload when it is this page).
  function done(zone) {
    var u = new URL(zone.getAttribute("data-done") || location.href, location.href);
    if (u.pathname === location.pathname && u.search === location.search) { location.hash = u.hash; location.reload(); } else location.href = u.href;
  }
  document.querySelectorAll(".dropzone").forEach(function (zone) {
    var input = zone.querySelector("input[type=file]");
    ["dragenter", "dragover"].forEach(function (t) { zone.addEventListener(t, function (e) { e.preventDefault(); zone.classList.add("drag"); }); });
    ["dragleave", "drop"].forEach(function (t) { zone.addEventListener(t, function () { zone.classList.remove("drag"); }); });
    zone.addEventListener("drop", function (e) {
      e.preventDefault();
      if (e.dataTransfer.files[0]) zone.dispatchEvent(new CustomEvent("file", { detail: e.dataTransfer.files[0] }));
    });
    input.addEventListener("change", function () { if (input.files[0]) zone.dispatchEvent(new CustomEvent("file", { detail: input.files[0] })); });
  });
  // Extra files and the FAQ: text, JSON or binary bodies; the server answers {ok, summary, warnings} or {ok:false, errors}.
  document.querySelectorAll(".dropzone[data-file-upload]").forEach(function (zone) {
    var out = zone.parentNode.querySelector(".dz-result");
    var format = zone.getAttribute("data-format");
    zone.addEventListener("file", function (e) {
      var file = e.detail;
      if (zone.getAttribute("data-confirm") && !confirm(zone.getAttribute("data-confirm"))) return;
      adminShow(out, "busy", "Checking " + file.name + "…");
      (format === "binary" ? file.arrayBuffer() : file.text()).then(function (body) {
        if (format === "json") { try { JSON.parse(body); } catch (err) { throw new Error("This file is not valid JSON: " + err.message); } }
        var type = format === "binary" ? "application/octet-stream" : format === "json" ? "application/json" : "text/plain";
        return fetch(zone.getAttribute("data-file-upload"), { method: "POST", headers: { "Content-Type": type }, body: body, credentials: "same-origin" });
      }).then(function (res) {
        return res.json().catch(function () { return { ok: false, errors: ["Upload failed (HTTP " + res.status + ")"] }; });
      }).then(function (r) {
        if (r.ok) {
          adminShow(out, "ok", "✓ Uploaded: " + r.summary + ". " + (r.note || "Live from the next chat message."), r.warnings, "Notes");
          setTimeout(function () { done(zone); }, r.delay || (r.warnings && r.warnings.length ? 6000 : 1800));
        } else adminShow(out, "err", "Not uploaded. Fix these and try again:", r.errors);
      }).catch(function (err) { adminShow(out, "err", err.message); });
    });
  });
  document.querySelectorAll(".dropzone[data-upload]").forEach(function (zone) {
    var out = zone.parentNode.querySelector(".dz-result");
    zone.addEventListener("file", function (e) {
      var file = e.detail;
      adminShow(out, "busy", "Checking " + file.name + "…");
      var zip = /\.zip$/i.test(file.name);
      (zip ? file.arrayBuffer() : file.text()).then(function (body) {
        if (!zip) { try { JSON.parse(body); } catch (err) { throw new Error("This file is not valid JSON: " + err.message); } }
        return fetch(zone.getAttribute("data-upload"), { method: "POST", headers: { "Content-Type": zip ? "application/zip" : "application/json" }, body: body, credentials: "same-origin" });
      }).then(function (res) {
        return res.json().catch(function () { return { ok: false, errors: ["Upload failed (HTTP " + res.status + ")"] }; });
      }).then(function (r) {
        if (r.ok) {
          var fixed = fixCount(r.warnings), large = isLarge(r.warnings);
          adminShow(out, "ok", "✓ Uploaded: " + r.summary.products + " products, " + r.summary.categories + " categories, " + r.summary.images + " photos, " + r.summary.videos + " videos, " + r.summary.documents + " PDFs. Live from the next chat message." + (fixed ? " " + fixed + " record" + (fixed === 1 ? " was" : "s were") + " fixed or skipped: see Notes." : "") + (large ? " Large catalogue: see Notes." : ""), r.warnings, "Notes");
          setTimeout(function () { done(zone); }, fixed || large ? 6000 : 1800);
        } else adminShow(out, "err", "Not uploaded. Fix these and try again:", r.errors);
      }).catch(function (err) { adminShow(out, "err", err.message); });
    });
  });
})();
</script>`;

/** The Langfuse panel on the dashboard: status, the latest upload, a Test Langfuse button and its last result. */
function tracingNote(t: TracingStatus | undefined, canTest: boolean): string {
  if (!t) return "";
  if (t.state === "off") {
    return `<div class="card strip-card tracing" id="tracing"><div class="tracing-text"><span class="dot"></span><b>Langfuse tracing is off</b><span class="muted">Add LANGFUSE_PUBLIC_KEY and LANGFUSE_SECRET_KEY on Render to turn it on.</span></div></div>`;
  }
  const button = canTest
    ? `<form class="inline" method="post" action="/admin/tracing/test"><button class="btn outline small" type="submit" onclick="this.disabled=true;this.textContent='Testing… (up to 30s)';this.form.submit()">Test Langfuse</button></form>`
    : "";
  const uploads = t.lastExportAt
    ? `Last upload ${t.lastExportOk ? "OK" : "failed"} at ${esc(fmtIST(t.lastExportAt))} · ${t.exports} upload${t.exports === 1 ? "" : "s"}, ${t.spansExported.toLocaleString("en-IN")} span${t.spansExported === 1 ? "" : "s"}${t.exportErrors ? `, ${t.exportErrors} failed` : ""} since the last deploy.`
    : "No uploads since the last deploy yet (one is sent within a few seconds of a chat message).";
  const where = `${esc(t.host ?? "")}${t.version ? ` · Langfuse ${esc(t.version)}` : ""}`;
  let head: string;
  let tone: "ok" | "warn" | "err" = "ok";
  if (t.state === "auth_failed") {
    head = `<div class="flash err"><b>Langfuse traces are not being recorded.</b> ${esc(t.message)}</div>`;
    tone = "err";
  } else if (t.exportErrors && !t.lastExportOk) {
    head = `<div class="flash warn"><b>Trace uploads to Langfuse are failing</b> (${where}). Last error: ${esc(t.lastExportError ?? "unknown")}</div>`;
    tone = "warn";
  } else if (t.state === "unreachable" || /no OpenTelemetry endpoint/.test(t.message)) {
    head = `<div class="flash warn">${esc(t.message)}</div>`;
    tone = "warn";
  } else head = "";
  const test = t.lastTest ? testResult(t.lastTest) : "";
  return `${head}<div class="card strip-card tracing" id="tracing"><div class="tracing-text"><span class="dot ${tone}"></span><b>Langfuse tracing is on</b><span class="muted">${where}</span><span class="vr" aria-hidden="true"></span><span class="muted">${uploads}</span></div>${button}</div>${test}`;
}

function testResult(r: ConnectionTest): string {
  const icon = (ok: boolean | null) => (ok === true ? "✓" : ok === false ? "✗" : "–");
  return `<div class="flash ${r.ok ? "ok" : "warn"} tracing-test"><b>Langfuse test, ${esc(fmtIST(r.at))}:</b> ${esc(r.verdict)}
<ul>${r.steps.map((s) => `<li><span class="step-${s.ok === true ? "ok" : s.ok === false ? "bad" : "na"}">${icon(s.ok)}</span> <b>${esc(s.label)}</b>: ${esc(s.detail)}</li>`).join("")}</ul>
${r.traceUrl ? `<a class="btn small" href="${esc(r.traceUrl)}" target="_blank" rel="noopener">Open the test trace in Langfuse ↗</a>` : ""}</div>`;
}

export function mountAdmin(app: Express, d: AdminDeps) {
  const { sellers, db, adminPassword } = d;
  navCounts = () => {
    const chats = db.chatCounts();
    return { sellers: sellers.list().length, leads: Object.values(db.leadCounts()).reduce((a, b) => a + b, 0), chats: Object.values(chats).reduce((a, b) => a + b, 0) };
  };

  function requireAdmin(req: Request, res: Response, next: NextFunction) {
    if (!adminPassword) {
      res.status(404).send("Not found");
      return;
    }
    const header = req.headers.authorization ?? "";
    const supplied = header.startsWith("Basic ") ? Buffer.from(header.slice(6), "base64").toString("utf8").split(":").slice(1).join(":") : "";
    const a = Buffer.from(supplied);
    const b = Buffer.from(adminPassword);
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      res.setHeader("WWW-Authenticate", 'Basic realm="Chatbot admin", charset="UTF-8"');
      res.status(401).send("Authentication required");
      return;
    }
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Robots-Tag", "noindex");
    // A flag (no secret) that lets the seller websites show this browser the Website | Lead Manager switch.
    const https = req.secure || String(req.headers["x-forwarded-proto"] ?? "").split(",")[0].trim() === "https";
    res.append("Set-Cookie", `sa_admin=1; Path=/; Max-Age=2592000; SameSite=Lax${https ? "; Secure" : ""}`);
    next();
  }

  /** Browsers resend Basic auth automatically, so admin POSTs must come from this site (CSRF guard). */
  function sameOriginPost(req: Request, res: Response, next: NextFunction) {
    if (!d.sameHost(req, req.headers.origin ?? req.headers.referer)) {
      res.status(403).send("Cross-site request blocked");
      return;
    }
    next();
  }

  const sellerParam = (req: Request) => sellers.get(String(req.params.seller));
  const sellerFilter = (req: Request): string | undefined => {
    const s = typeof req.query.seller === "string" ? req.query.seller : undefined;
    return s && sellers.get(s) ? s : undefined;
  };
  const notFound = (res: Response) => res.status(404).send(shell("Not found", `<div class="panel empty">Not found. <a href="/admin">Back to sellers</a></div>`));

  /** Writes a file atomically so a crash mid-write never leaves half a file on the disk. */
  function writeAtomic(file: string, data: string | Buffer) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, data);
    fs.renameSync(tmp, file);
  }

  // ---- Sarvam KB zips (src/sarvamPack.ts) ----

  const packSellerId = (p: SarvamPack): string => {
    const id = (p.companyData as { seller?: { seller_id?: unknown } } | null)?.seller?.seller_id;
    return id === undefined || id === null ? "" : String(id).trim();
  };

  /** Stores (or with null removes) the seller card from a Sarvam KB zip. */
  function saveSellerCard(s: SellerContext, md: string | null) {
    if (md === null) {
      fs.rmSync(s.sellerCardFile, { force: true });
      sellers.setSellerCard(s.config.slug, null);
      return;
    }
    writeAtomic(s.sellerCardFile, md);
    sellers.setSellerCard(s.config.slug, parseSellerCard(md));
  }

  const slugOf = (name: string) =>
    name
      .toLowerCase()
      .replace(/\b(private|pvt|limited|ltd|llp|inc)\b\.?/g, "")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 60)
      .replace(/-+$/, "");

  const httpUrl = (u: unknown): string | null => {
    try {
      const url = new URL(String(u ?? "").trim());
      return url.protocol === "http:" || url.protocol === "https:" ? url.href : null;
    } catch {
      return null;
    }
  };

  interface PackImport {
    source: string;
    name?: string;
    slug?: string;
    created?: boolean;
    summary?: KbSummary;
    warnings?: string[];
    call?: string | null;
    errors?: string[];
  }

  /** Imports one seller from a Sarvam pack: updates the seller with the same seller_id or web address, else adds it. */
  function importPack(p: SarvamPack): PackImport {
    const kb = validateSellerKb(p.companyData);
    if (!kb.ok) return { source: p.source, errors: kb.errors };
    const company = kb.kb.seller;
    const name = String(company.company_name ?? "").trim();
    const id = packSellerId(p);
    let s = id ? sellers.list().find((x) => sellerIdOf(x) === id) : undefined;
    const slug = slugOf(name);
    if (!s && slug) s = sellers.get(slug) ?? undefined;
    let created = false;
    if (s) {
      writeAtomic(s.uploadedKbFile, JSON.stringify(p.companyData));
      sellers.setUploadedKb(s.config.slug, kb.kb);
    } else {
      const site = httpUrl(company.website_url) ?? httpUrl(kb.kb.products.find((x) => httpUrl(x.product_url))?.product_url);
      const errors: string[] = [];
      if (name.length < 2) errors.push("seller.company_name is missing");
      if (!SLUG_RE.test(slug)) errors.push(`can't make a web address from "${name}"`);
      if (!site) errors.push("seller.website_url (or a product_url) is needed for the seller's website link");
      if (errors.length) return { source: p.source, name, errors };
      const logo = httpUrl(company.logo_url);
      const cfg = sellerConfigSchema.parse({ name: name.slice(0, 120), slug, siteUrl: site, allowedOrigins: [new URL(site!).origin], ...(logo ? { logoUrl: logo } : {}) });
      const dir = path.join(sellers.dataRootDir(), cfg.slug);
      writeAtomic(path.join(dir, "seller_kb.json"), JSON.stringify(p.companyData));
      writeAtomic(path.join(dir, "seller.json"), JSON.stringify(cfg, null, 2) + "\n");
      s = sellers.addSeller(cfg, kb.kb);
      created = true;
    }
    saveSellerCard(s, p.sellerMd);
    const call = callNumberFor(s, d.db.getSetting(callNumberSetting(s.config.slug)));
    return { source: p.source, name: s.config.name, slug: s.config.slug, created, summary: kb.summary, warnings: kb.warnings, call };
  }

  // ---- Sellers ----

  function crawlBadge(s: SellerContext): string {
    const c = s.lastCrawl;
    if (!c) return badge(s.crawled.length ? "Crawl: not run since restart" : "Crawl: not run yet", "", s.crawledAt ? `Last good crawl ${fmtIST(s.crawledAt)}` : undefined);
    if (c.status === "ok") return badge("Crawl OK", "ok", `${c.message} · ${fmtIST(c.at)}`);
    if (c.status === "partial") return badge("Crawl partial", "warn", `${c.message} · ${fmtIST(c.at)}`);
    return badge("Crawl failed", "err", `${c.message} · ${fmtIST(c.at)}`);
  }

  function personaState(s: SellerContext): { label: string; tone: "ok" | "info" | ""; text: string } {
    const saved = db.getPrompts(s.config.slug);
    if (saved.system || saved.user) return { label: "Persona: custom", tone: "ok", text: saved.system || saved.user };
    if (s.defaultPersona.system || s.defaultPersona.user) return { label: "Persona: default", tone: "info", text: s.defaultPersona.system || s.defaultPersona.user };
    return { label: "No persona", tone: "", text: "" };
  }

  const fileCount = (s: SellerContext) => Object.keys(s.files).length;
  const FILE_KEY: Record<SellerFileKind, keyof SellerContext["files"]> = { "business-card": "businessCard", mcat: "mcat", "product-cards": "productCards" };

  /** The Extra files card: business card (.md), MCAT specifications and product cards, each optional, with Download / Replace / Remove. */
  /**
   * The stored file behind a View button: the uploaded KB JSON or extra file as it was saved, else
   * (KB folder sellers) the folder's own seller_kb.json, product_cards.json or business_card.json.
   */
  function viewSource(s: SellerContext, kind: ViewKind): { file: string; format: "json" | "text"; title: string; from: "upload" | "folder"; when: string | null } | null {
    const stamp = (file: string) => fs.statSync(file).mtime.toISOString();
    if (kind === "kb") {
      for (const [file, from] of [[s.uploadedKbFile, "upload"], [path.join(s.dir, "seller_kb.json"), "folder"]] as const) {
        if (fs.existsSync(file)) return { file, format: "json", title: "Knowledge base JSON", from, when: s.uploaded?.uploadedAt ?? stamp(file) };
      }
      return null;
    }
    const meta = SELLER_FILES[kind];
    const uploaded = path.join(s.filesDir, meta.file);
    if (fs.existsSync(uploaded)) return { file: uploaded, format: meta.format === "json" ? "json" : "text", title: meta.label, from: "upload", when: s.files[FILE_KEY[kind]]?.uploadedAt ?? stamp(uploaded) };
    if (s.source !== "repo") return null;
    const folder = kind === "product-cards" ? "product_cards.json" : kind === "business-card" ? "business_card.json" : null;
    const file = folder ? path.join(s.dir, folder) : "";
    return file && fs.existsSync(file) ? { file, format: "json", title: `${meta.label.replace(/ \((JSON|Markdown)\)$/, "")} (KB folder)`, from: "folder", when: stamp(file) } : null;
  }

  function viewButton(s: SellerContext, kind: ViewKind): string {
    const src = viewSource(s, kind);
    if (!src) return "";
    const when = src.from === "upload" ? `uploaded ${fmtIST(src.when)}` : `KB folder file`;
    return `<button class="btn small" type="button" data-view="/admin/sellers/${esc(s.config.slug)}/view/${kind}" data-format="${src.format}" data-title="${esc(src.title)}" data-when="${esc(when)}">${icon("eye", 14)} View</button>`;
  }

  /** One row of the Knowledge sources card: kind tile, title, meta line, actions, then its hidden dropzone. */
  function sourceRow(o: { id: string; kind: string; active?: boolean; title: string; meta: string; extra?: string; actions: string; dropzone: string }): string {
    return `<article class="source" id="${o.id}">
  <div class="source-row">
    <span class="kind${o.active ? " on" : ""}" aria-hidden="true">${o.kind}</span>
    <div class="source-text"><h3>${o.title}</h3><span class="source-meta">${o.meta}</span></div>
    <div class="btn-row">${o.actions}</div>
  </div>${o.extra ?? ""}
  ${o.dropzone}
  <div class="dz-result" aria-live="polite"></div>
</article>`;
  }

  /** The Knowledge sources card: the knowledge base JSON and the three extra files, each with View, Download, Replace and Remove. */
  function sourcesCard(s: SellerContext): string {
    const slug = esc(s.config.slug);
    const u = s.uploaded;
    const kbRow = sourceRow({
      id: "kb",
      kind: "JSON",
      active: true,
      title: `Knowledge base ${u ? badge("Active", "ok") : badge("KB folder files", "info")}`,
      meta: u
        ? `Seller export · uploaded ${esc(fmtIST(u.uploadedAt))} (${esc(ago(u.uploadedAt))}) · products, categories and FAQs`
        : `Using the KB folder files · ${plural(s.fileKb.productCards.length, "product card")} · upload the seller export JSON to replace them`,
      actions: `${viewButton(s, "kb")}${u ? `<a class="btn small" href="/admin/sellers/${slug}/kb.json">${icon("download", 14)} Download</a>` : ""}<button class="btn small" type="button" data-replace="dz-kb">${u ? "Replace" : "Upload"}</button>${
        u && s.source === "repo"
          ? `<form class="inline" method="post" action="/admin/sellers/${slug}/kb/delete" onsubmit="return confirm('Remove the uploaded knowledge base? The bot goes back to the KB folder files.')"><button class="btn ghost danger small" type="submit">Remove</button></form>`
          : ""
      }`,
      dropzone: `<div class="dropzone" id="dz-kb" hidden data-upload="/admin/sellers/${slug}/kb" data-slug="${slug}" data-done="/admin/sellers/${slug}?kb=1">
    <input type="file" accept=".json,application/json,.zip,application/zip" aria-label="${u ? "Replace" : "Upload"} the knowledge base JSON or Sarvam KB zip for ${esc(s.config.name)}">
    <div class="dz-text">Drop a JSON or zip file here or <b>choose a file</b> to ${u ? "replace" : "upload"} the knowledge base</div>
    <span class="dz-sub">Seller export version 5.0 or 3.0, or the seller's Sarvam KB zip (its company_data.json and seller.md)</span>
  </div>`,
    });
    const hints: Record<SellerFileKind, string> = {
      "business-card": "The seller's policy card. Every section becomes a handling rule for the bot; GST numbers, bank, turnover, staff and ratings are left out and amounts, percentages and payment or delivery terms are removed.",
      mcat: "Spec questions per MCAT, generated for this seller. Used when the buyer's product has no card with must-ask specs, and to fill a card spec that lists fewer than two values.",
      "product-cards": u ? "The first source of spec questions: each card's must-ask (ASK) specs, in the seller's order, with the card's values as buttons. Also added to the products from the knowledge base JSON." : "Replaces the KB folder's product_cards.json.",
    };
    const files = (Object.keys(SELLER_FILES) as SellerFileKind[]).map((kind) => {
      const meta = SELLER_FILES[kind];
      const f = s.files[FILE_KEY[kind]];
      const base = `/admin/sellers/${slug}/files/${kind}`;
      const src = viewSource(s, kind);
      const status = f ? `${esc(f.summary)} · uploaded ${esc(ago(f.uploadedAt))}` : src ? `Not uploaded · the KB folder's <code>${esc(path.basename(src.file))}</code> is shown by View` : "Not uploaded · optional";
      let use = "";
      if (kind === "mcat" && f) {
        const m = s.mcatUse;
        use = m.matched.length
          ? `Matches this seller: ${esc(m.matched.slice(0, 8).join(", "))}${m.matched.length > 8 ? ` and ${m.matched.length - 8} more` : ""}.${m.filled.length ? ` ISQs added to: ${esc(m.filled.slice(0, 8).join("; "))}${m.filled.length > 8 ? ` and ${m.filled.length - 8} more` : ""}.` : " Every matching category already has its own ISQs."}`
          : "No MCAT in the file matches what this seller deals in.";
      }
      const notes = f?.warnings.length ? `<details class="notes"><summary>${icon("right", 14)}<span>Notes</span></summary><ul>${f.warnings.map((w) => `<li>${esc(w)}</li>`).join("")}</ul></details>` : "";
      const about = `<details class="notes about"><summary>${icon("right", 14)}<span>What it does</span></summary><p class="card-desc">${hints[kind]}</p>${use ? `<p class="use">${use}</p>` : ""}</details>`;
      return sourceRow({
        id: `file-${kind}`,
        kind: meta.format === "json" ? "JSON" : "MD",
        title: esc(meta.label.replace(/ \((JSON|Markdown)\)$/, "")),
        meta: status,
        extra: `<div class="source-more">${about}${notes}</div>`,
        actions: `${viewButton(s, kind)}${
          f
            ? `<a class="btn small" href="${base}">Download</a><button class="btn small" type="button" data-replace="dz-${kind}">Replace</button><form class="inline" method="post" action="${base}/delete" onsubmit="return confirm('Remove this file? The bot stops using it from the next message.')"><button class="btn ghost danger small" type="submit">Remove</button></form>`
            : `<button class="btn small" type="button" data-replace="dz-${kind}">Upload</button>`
        }`,
        dropzone: `<div class="dropzone" id="dz-${kind}" hidden data-file-upload="${base}" data-format="${meta.format}" data-done="/admin/sellers/${slug}?file=${kind}#file-${kind}">
    <input type="file" accept="${meta.accept}" aria-label="${f ? "Replace" : "Upload"} the ${esc(meta.label.toLowerCase())} for ${esc(s.config.name)}">
    <div class="dz-text">Drop a file here or <b>choose one</b> to ${f ? "replace" : "upload"} the ${esc(meta.label.toLowerCase())}</div>
  </div>`,
      });
    });
    return `<section class="card sources" id="files">
  <div class="card-head"><div><h2>Knowledge sources</h2><p class="card-desc">The seller export the bot answers from, plus three optional files that shape how it handles this seller.</p></div></div>
  ${kbRow}${files.join("")}
</section>`;
  }

  /** The Bot API card (docs/BOT_API.md): how to connect, the seller's keys (live or test), generate and revoke. */
  function keysCard(s: SellerContext, origin: string, keys: BotKey[]): string {
    const slug = esc(s.config.slug);
    const rawId = s.uploaded?.view.kb.seller.seller_id;
    const exportId = rawId === undefined || rawId === null || rawId === "" ? "" : String(rawId);
    const active = keys.filter((k) => !k.revokedAt);
    const tests = db.testLeadCount(s.config.slug);
    const list = keys.length
      ? `<ul class="keys">${keys
          .map(
            (k) =>
              `<li${k.revokedAt ? ' class="revoked"' : ""}><div class="key-text"><div><code>${esc(k.prefix)}…</code>${badge(k.kind === "live" ? "Live" : "Test", k.kind === "live" ? "ok" : "", k.kind === "live" ? "Real buyers: real leads" : "Simulators: test leads, traces tagged eval", true)}</div><span class="muted small">${k.label ? `${esc(k.label)} · ` : "No label · "}created ${esc(ago(k.createdAt))}${k.revokedAt ? ` · revoked ${esc(ago(k.revokedAt))}` : k.lastUsedAt ? ` · last used ${esc(ago(k.lastUsedAt))}` : " · never used"}</span></div>${
                k.revokedAt
                  ? ""
                  : ` <form class="inline" method="post" action="/admin/sellers/${slug}/keys/${k.id}/revoke" onsubmit="return confirm('Revoke this key? Anything using it stops working at once.')"><button class="btn small" type="submit">Revoke</button></form>`
              }</li>`,
          )
          .join("")}</ul>`
      : "";
    return `<section class="card card-aside" id="keys">
  <div class="card-head"><div><h2>Bot API</h2></div><a class="small" href="https://github.com/nitinsinghbalyan/chat-bot/blob/main/docs/BOT_API.md" target="_blank" rel="noopener">Reference ↗</a></div>
  <p class="card-desc">Lets another platform or a chat simulator talk to this bot. A <b>Live</b> key's chats save real leads; a <b>Test</b> key (the AI Assistant Auditor) saves test leads${tests ? ` (<a href="/admin/leads?seller=${slug}&amp;test=1">${tests} so far</a>)` : ""}. Both run the real journey.</p>
  <dl class="kv"><dt>Base URL</dt><dd><code>${esc(origin)}</code></dd><dt>Bot slug</dt><dd><code>${slug}</code></dd>${exportId ? `<dt>Seller id</dt><dd><code>${esc(exportId)}</code></dd>` : ""}<dt>Header</dt><dd><code>X-Bot-Key</code></dd><dt>Calls</dt><dd><code>GET /api/v1/bots/${slug}</code><br><code>POST /api/v1/bots/${slug}/conversations</code><br><code>POST /api/v1/bots/${slug}/chat</code></dd></dl>
  ${list}
  <form class="keygen" method="post" action="/admin/sellers/${slug}/keys">
    <label for="key-label">New key label <span class="muted">(optional)</span></label>
    <input id="key-label" type="text" name="label" maxlength="60" placeholder="e.g. Auditor, IndiaMART">
    <div class="kind-choice" role="radiogroup" aria-label="Key kind">
      <label class="check"><input type="radio" name="kind" value="test" checked> Test <span class="muted">· simulators; test leads</span></label>
      <label class="check"><input type="radio" name="kind" value="live"> Live <span class="muted">· real buyers; real leads</span></label>
    </div>
    <button class="btn primary" type="submit">${icon("key")} Generate key</button>
    <span class="small muted">${plural(active.length, "active key")}${keys.length > active.length ? `, ${keys.length - active.length} revoked` : ""}.</span>
  </form>
</section>`;
  }

  /** The Knowledge mapping card: how the KB JSON, MCAT file, product cards, FAQs and policy card join up for this seller. */
  function mappingCard(s: SellerContext): string {
    const m = s.mapping;
    const slug = esc(s.config.slug);
    if (!m) return `<section class="card" id="mapping"><div class="card-head"><div><h2>Knowledge mapping</h2><p class="card-desc">Upload the knowledge base JSON to see how categories, MCATs, product cards and FAQs join up.</p></div></div></section>`;
    const mcatName = (x: { id: string; name: string | null; products: number; inFile: boolean }) => `${x.name ? esc(x.name) : `MCAT ${esc(x.id)}`}${x.inFile ? "" : ' <span class="badge warn" title="Not in the MCAT file">missing</span>'} <span class="muted small">(${x.products})</span>`;
    const rows = m.categories
      .map(
        (c) => `<tr${c.flags.length ? ' class="flagged"' : ""}><td>${esc(c.name)}<br><span class="muted small">${plural(c.products, "product")}</span></td><td>${c.mainMcat ? mcatName(c.mainMcat) : '<span class="muted">none</span>'}${
          c.otherMcats.length ? `<br><span class="muted small">+ ${c.otherMcats.slice(0, 4).map(mcatName).join(", ")}${c.otherMcats.length > 4 ? ` and ${c.otherMcats.length - 4} more` : ""}</span>` : ""
        }</td><td>${
          c.questions.isqs.length
            ? `<span class="badge ${c.questions.source === "mcat" ? "ok" : "info"}">${c.questions.source === "mcat" ? "MCAT file" : "derived"}</span> <ol class="isqs">${c.questions.isqs.map((q) => `<li>${esc(q.question)}${q.from ? ` <span class="badge ${q.from === "products" ? "ok" : q.from === "derived" ? "info" : ""}" title="${q.from === "products" ? "An MCAT file spec these products carry" : q.from === "derived" ? "From the products' own specification values" : "An MCAT file spec no product lists: the MCAT's standard question"}">${q.from === "products" ? "on products" : q.from === "derived" ? "derived" : "MCAT standard"}</span>` : ""}${q.type ? ` <span class="badge" title="ISQ type from the MCAT file">${esc(q.type)}</span>` : ""} <span class="muted small">${esc(q.options.join(" / "))}</span></li>`).join("")}</ol>`
            : '<span class="badge warn">no questions</span>'
        }${c.flags.length ? `<div class="muted small">${c.flags.map(esc).join("; ")}</div>` : ""}</td></tr>`,
      )
      .join("");
    const mapped = m.cards.filter((c) => c.how !== "none").length;
    const asking = m.cards.filter((c) => c.questions.length).length;
    const cardQs = (c: (typeof m.cards)[number]) =>
      c.questions.length
        ? `<br><span class="small">Must-ask: ${c.questions.map((q) => `${esc(q.question)}${q.options.length ? ` <span class="muted">(${esc(q.options.join(" / "))})</span>` : ' <span class="badge warn">in words</span>'}`).join("; ")}</span>`
        : '<br><span class="small muted">No must-ask specs: the MCAT file\'s questions are used</span>';
    const cardRows = m.cards.length
      ? `<details class="notes"><summary>${icon("right", 14)}<span>${plural(m.cards.length, "product card")}: ${mapped} mapped, ${asking} with must-ask specs</span></summary><ul>${m.cards
          .map((c) => `<li>${esc(c.name)} → ${c.how === "none" ? '<span class="badge warn">no match</span>' : `${esc(c.category ?? "no category")}${c.mcat ? ` · ${esc(c.mcat.name ?? `MCAT ${c.mcat.id}`)}` : ""} <span class="muted small">(by ${c.how})</span>`}${cardQs(c)}</li>`)
          .join("")}</ul></details>`
      : "";
    const mf = m.mcatFile;
    const fileLine = mf.uploaded
      ? `MCAT file: ${mf.entries} entries, ${mf.usedById} used by the products' MCAT ids${mf.usedByName.length ? `, ${mf.usedByName.length} by name` : ""}${mf.unused.length ? `, ${mf.unused.length} unused` : ""}${mf.missing.length ? `; <b>${mf.missing.length} MCAT id${mf.missing.length === 1 ? "" : "s"} missing from the file</b>` : ""}.`
      : "No MCAT file uploaded.";
    const faqLine = `FAQs: ${plural(m.faqs.product, "product FAQ")} in the KB JSON${m.faqs.productPriced ? ` (${m.faqs.productPriced} left out for stating a price)` : ""}.`;
    const cardLine = m.policyCard ? `Policy card: ${plural(m.policyCard.sections.length, "section")} kept (${esc(m.policyCard.sections.join(", "))})${m.policyCard.stripped ? `, ${m.policyCard.stripped} amounts or terms removed` : ""}.` : "No policy card uploaded.";
    return `<section class="card mapping" id="mapping">
  <div class="card-head"><div><h2>Knowledge mapping <span class="muted">${plural(m.categories.length, "category", "categories")} · ${m.flags.length ? `<a href="#attention">${plural(m.flags.length, "note")}</a>` : "all mapped"}</span></h2><p class="card-desc">Each category's main MCAT and the questions asked when only the category is known. When the buyer names a product, its own MCAT's questions are used instead.</p></div><a class="btn ghost small" href="/admin/sellers/${slug}/mapping.json">mapping.json ${icon("external", 14)}</a></div>
  <div class="tiles">
    <div class="tile"><b class="tnum">${mf.uploaded ? mf.entries : "–"}</b><span>${mf.uploaded ? `MCAT entries, ${mf.usedById} used by products` : "no MCAT file uploaded"}</span></div>
    <div class="tile"><b class="tnum">${m.faqs.product}</b><span>product FAQs in the KB JSON</span></div>
    <div class="tile"><b class="tnum">${m.policyCard ? m.policyCard.sections.length : "–"}</b><span>${m.policyCard ? "policy-card sections kept" : "no policy card uploaded"}</span></div>
    <div class="tile"><b class="tnum">${mapped} / ${m.cards.length}</b><span>product cards mapped</span></div>
  </div>
  <p class="small muted">${fileLine} ${faqLine} ${cardLine}${m.looseProducts ? ` ${plural(m.looseProducts, "product")} in no category.` : ""}</p>
  <div class="stack">
    <details class="notes"><summary>${icon("right", 14)}<span>Categories, MCATs and questions</span></summary><div class="table-wrap"><table class="map"><thead><tr><th>Category</th><th>MCATs</th><th>Questions</th></tr></thead><tbody>${rows}</tbody></table></div></details>
    ${cardRows}
  </div>
</section>`;
  }

  /** The numbers shown for a seller on the list row, the summary card and the stat strip. */
  function sellerStats(s: SellerContext, leads: number) {
    const u = s.uploaded;
    const keys = db.listBotKeys(s.config.slug);
    return {
      leads,
      products: s.catalogue.list("product").length,
      categories: s.catalogue.list("category").length,
      fromKb: u ? u.view.catalogueEntries().length : 0,
      photos: u?.summary.images,
      videos: u?.summary.videos,
      pdfs: u?.summary.documents,
      files: fileCount(s),
      keys,
      activeKeys: keys.filter((k) => !k.revokedAt).length,
    };
  }
  const crawlKey = (s: SellerContext) => s.lastCrawl?.status ?? "none";
  const personaKey = (p: ReturnType<typeof personaState>) => (p.label === "No persona" ? "none" : p.tone === "ok" ? "custom" : "default");
  const sourceLabel = (s: SellerContext) => (s.source === "admin" ? "added in admin" : "KB folder in the repo");
  const initialOf = (s: SellerContext) => esc(s.config.name.charAt(0).toUpperCase());

  /** The badges shown on the list row and the seller page: knowledge base, crawl, persona, extra files, API keys. */
  function sellerBadges(s: SellerContext, st: ReturnType<typeof sellerStats>, persona: ReturnType<typeof personaState>): string {
    return `<div class="badges">${s.uploaded ? badge("JSON knowledge base", "ok") : badge("KB folder files", "info")}${crawlBadge(s)}${badge(persona.label, persona.tone)}${
      st.files ? badge(plural(st.files, "extra file"), "", undefined, true) : ""
    }${st.activeKeys ? badge(plural(st.activeKeys, "API key"), "", "Keys for the bot API (integrations and simulators)", true) : ""}</div>`;
  }

  /** Each seller's avatar in its brand colour (a style block: the admin pages keep no inline styles). */
  const brandStyles = (list: SellerContext[]) =>
    `<style>${list
      .map((s) => (typeof s.config.color === "string" && /^#[0-9a-f]{3,8}$/i.test(s.config.color.trim()) ? `[data-seller="${esc(s.config.slug)}"] .sav{background:${s.config.color.trim()}}` : ""))
      .join("")}</style>`;

  /** When the seller's catalogue last changed (KB JSON upload or crawl), and whether that is over 30 days ago. */
  function catalogueAge(s: SellerContext) {
    const times = [s.uploaded ? new Date(s.uploaded.uploadedAt) : null, s.crawledAt].filter((d): d is Date => !!d && !isNaN(d.getTime()));
    const at = times.length ? new Date(Math.max(...times.map((d) => d.getTime()))) : null;
    return { at, stale: !at || Date.now() - at.getTime() > 30 * 864e5 };
  }

  /** One seller on the Sellers page: a table row (desktop) and a card (phone), per the Sellers board. The name opens the seller's page. */
  function sellerListRow(s: SellerContext, leads: number): { row: string; card: string } {
    const slug = esc(s.config.slug);
    const persona = personaState(s);
    const st = sellerStats(s, leads);
    const bc = s.kb.businessCard;
    const city = String(bc.location ?? "").split("(")[0].trim();
    const sub = [bc.nature?.join(", "), city].filter(Boolean).join(" · ") || `${s.config.slug} · ${sourceLabel(s)}`;
    const cards = s.kb.productCards.length;
    const { at, stale } = catalogueAge(s);
    const crawl = crawlKey(s);
    const cats = s.catalogue.list("category").map((c) => c.title).filter(Boolean);
    const topCats = cats.length
      ? `<div class="scats">${cats
          .slice(0, 2)
          .map((c) => `<span class="schip">${esc(c)}</span>`)
          .join("")}${cats.length > 2 ? `<span class="schip more">+${cats.length - 2} more</span>` : ""}</div>`
      : '<span class="lbl">No categories</span>';
    const tags = [
      personaKey(persona) === "custom" ? '<span class="schip ok">✓ Brand persona</span>' : "",
      engineOf(s) === "jev" ? '<span class="schip info">Jev engine</span>' : "",
      crawl === "failed" ? '<span class="schip err">Crawl failed</span>' : crawl === "partial" ? '<span class="schip warn">Crawl partial</span>' : "",
      `<a class="schip link" href="/admin/leads?seller=${slug}" title="This seller's leads">${plural(st.leads, "lead")}</a>`,
    ].join("");
    const pages = s.sitemapPages;
    const updated = `<div class="supd${stale ? " stale" : ""}"${at ? ` title="${esc(fmtIST(at.toISOString()))}"` : ""}><span class="dot ${stale ? "warn" : "ok"}" aria-hidden="true"></span><span>${at ? esc(ago(at)) : "Never updated"}</span></div>
<div class="lbl">${stale ? `${plural(pages, "page")} · <a href="/admin/sellers/${slug}#catalogue">Re-crawl</a>` : `${plural(pages, "page")} in sitemap`}</div>`;
    const name = `<a class="sname" href="/admin/sellers/${slug}">${esc(s.config.name)}</a>`;
    const av = `<span class="sav" aria-hidden="true">${initialOf(s)}</span>`;
    const keysTitle = `${plural(st.activeKeys, "API key")} for the bot API (integrations and chat simulators)`;
    const acts = (cls: string) => `<a class="btn ${cls}" href="/s/${slug}/" target="_blank" rel="noopener">Visit site</a><a class="btn ${cls}" href="/admin/sellers/${slug}/prompts">Prompts</a><a class="btn ${cls}" href="/admin/sellers/${slug}#keys" data-keys="${slug}" title="${esc(keysTitle)}">API key</a>`;
    const data = `data-seller-row data-seller="${slug}" data-search="${esc(`${s.config.name} ${s.config.slug} ${sub}`.toLowerCase())}" data-crawl="${crawl}" data-persona="${personaKey(persona)}" data-stale="${stale}" data-name="${esc(s.config.name.toLowerCase())}" data-updated="${at ? at.getTime() : 0}" data-products="${st.products}"`;
    const row = `<tr class="srow" id="seller-${slug}" ${data}>
  <td><div class="swho">${av}<div class="swho-text">${name}<div class="lbl">${esc(sub)}</div><div class="stags">${tags}</div></div></div></td>
  <td><div class="snum">${plural(st.products, "product")}</div><div class="lbl">${plural(st.categories, "category", "categories")} · ${plural(cards, "card")}</div></td>
  <td>${updated}</td>
  <td>${topCats}</td>
  <td><div class="sacts">${acts("small")}</div></td>
</tr>`;
    const card = `<li class="scard" ${data}>
  <div class="swho">${av}<div class="swho-text">${name}<div class="lbl">${esc(sub)}</div><div class="stags">${tags}</div></div></div>
  <div class="scard-nums"><span><b>${st.products}</b> ${st.products === 1 ? "product" : "products"}</span><span><b>${st.categories}</b> ${st.categories === 1 ? "category" : "categories"}</span><span><b>${cards}</b> ${cards === 1 ? "card" : "cards"}</span></div>
  <div class="scard-upd">${updated}</div>
  ${topCats}
  <div class="sacts">${acts("")}</div>
</li>`;
    return { row, card };
  }

  /** The Manage menu on the seller page. */
  function manageMenu(s: SellerContext): string {
    const slug = esc(s.config.slug);
    const canCrawl = !!d.recrawl && sellers.crawlUrls(s).length > 0;
    return `<details class="menu"><summary class="btn primary" aria-haspopup="menu">Manage ${icon("chevron", 14)}</summary><div class="menu-list" role="menu">
${s.uploaded ? `<a role="menuitem" href="/admin/sellers/${slug}/kb.json">Download KB JSON</a>` : ""}
<a role="menuitem" href="/admin/sellers/${slug}/prompts">Edit persona</a>
<a role="menuitem" href="/admin/chats?seller=${slug}">Chats</a>
<a role="menuitem" href="${leadManagerPath(s.config.slug)}">Lead Manager (preview)</a>
<form method="post" action="/admin/sellers/${slug}/recrawl"><button role="menuitem" type="submit"${canCrawl ? "" : " disabled"}>Re-crawl</button></form>
${s.source === "admin" ? `<form method="post" action="/admin/sellers/${slug}/delete" onsubmit="return confirm('Delete ${esc(s.config.name).replace(/'/g, "\\'")}? Its website and bot stop working. Leads and chats are kept.')"><button role="menuitem" class="danger" type="submit">Delete seller</button></form>` : ""}
</div></details>`;
  }

  /** The seller page's header (avatar, name, ids, status chips, actions) and its stat strip. */
  function summaryCard(s: SellerContext, st: ReturnType<typeof sellerStats>, persona: ReturnType<typeof personaState>): string {
    const slug = esc(s.config.slug);
    const canCrawl = !!d.recrawl && sellers.crawlUrls(s).length > 0;
    const rawId = s.uploaded?.view.kb.seller.seller_id;
    const exportId = rawId === undefined || rawId === null || rawId === "" ? "" : String(rawId);
    const cell = (n: number | string | undefined, label: string, href?: string) =>
      href ? `<a class="stat" href="${href}"><b class="tnum">${n ?? "–"}</b><span>${label} · view →</span></a>` : `<div class="stat"><b class="tnum">${n ?? "–"}</b><span>${label}</span></div>`;
    return `<header class="seller-head">
  <span class="avatar xl" aria-hidden="true">${initialOf(s)}</span>
  <div class="seller-id"><h1>${esc(s.config.name)}</h1><div class="seller-tags"><span class="mono-meta">${slug}${exportId ? ` · seller ${esc(exportId)}` : ""} · ${sourceLabel(s)}</span>${badge(engineOf(s) === "jev" ? "Jev only" : "Haiku", "", "Reply engine", true)}${sellerBadges(s, st, persona)}</div></div>
  <div class="btn-row">
    <a class="btn" href="/s/${slug}/" target="_blank" rel="noopener">View site ${icon("external", 14)}</a>
    <form class="inline" method="post" action="/admin/sellers/${slug}/recrawl"><button class="btn" type="submit"${canCrawl ? "" : " disabled"}>${icon("refresh", 14)} Re-crawl</button></form>
    ${manageMenu(s)}
  </div>
</header>
<section class="card statbar" aria-label="Seller numbers">${cell(st.leads, st.leads === 1 ? "Lead" : "Leads", `/admin/leads?seller=${slug}`)}${cell(st.products, "Products")}${cell(st.categories, "Categories")}${cell(st.photos?.toLocaleString("en-IN"), "Photos")}${cell(st.videos?.toLocaleString("en-IN"), "Videos")}${cell(st.pdfs?.toLocaleString("en-IN"), "PDFs")}</section>`;
  }

  /** Needs attention: what to fix or check on this seller, from the crawl, persona, voice set-up and mapping notes. */
  function attentionCard(s: SellerContext, persona: ReturnType<typeof personaState>): string {
    const slug = esc(s.config.slug);
    const items: { fix: boolean; text: string; href: string; link: string }[] = [];
    if (s.lastCrawl?.status === "failed") items.push({ fix: true, text: `The last crawl failed: ${s.lastCrawl.message}`, href: "#catalogue", link: "See crawl" });
    if (persona.label === "No persona") items.push({ fix: true, text: "No brand persona yet: the bot speaks with the common prompt only", href: `/admin/sellers/${slug}/prompts`, link: "Set up persona" });
    if (db.getSetting(voiceAgentSetting(s.config.slug)) && !config.ELEVENLABS_API_KEY) items.push({ fix: true, text: "A voice agent is saved but the server has no ELEVENLABS_API_KEY, so calls are off", href: "#voice", link: "Voice set-up" });
    for (const f of s.mapping?.flags ?? []) items.push({ fix: warnFlag(f), text: f, href: "#mapping", link: warnFlag(f) ? "Open mapping" : "Review" });
    if (!items.length) return "";
    items.sort((a, b) => Number(b.fix) - Number(a.fix));
    return `<section class="card" id="attention">
  <div class="card-head"><div><h2>Needs attention <span class="muted">${plural(items.length, "item")}${s.mapping?.flags.length ? " · from the last mapping check" : ""}</span></h2></div></div>
  <ul class="att">${items.map((i) => `<li>${i.fix ? '<span class="tag warn">Fix</span>' : '<span class="tag">Check</span>'}<span class="att-text">${esc(i.text)}</span><a href="${i.href}">${i.link}</a></li>`).join("")}</ul>
</section>`;
  }

  function catalogueCard(s: SellerContext, st: ReturnType<typeof sellerStats>): string {
    const c = s.lastCrawl;
    const total = s.catalogue.size;
    const crawled = s.crawled.length;
    const pct = total ? Math.min(100, Math.round((crawled / total) * 100)) : 0;
    const chip = c ? badge(c.status === "ok" ? "Crawl OK" : c.status === "partial" ? "Crawl partial" : "Crawl failed", c.status === "ok" ? "ok" : c.status === "partial" ? "warn" : "err") : badge(s.crawledAt ? "Not run since restart" : "Not crawled yet");
    const when = c ? `Last crawl ${esc(fmtIST(c.at))}` : s.crawledAt ? `Last good crawl ${esc(fmtIST(s.crawledAt))}` : "Crawls run on start and every 24 hours";
    const detail = c
      ? `<p class="small ${c.status === "ok" ? "muted" : c.status === "partial" ? "warn-text" : "err-text"}">${esc(c.message)}${c.status === "partial" ? " The previous catalogue was kept, so the bot still answers from the fuller set." : ""}</p>`
      : "";
    return `<section class="card" id="catalogue">
  <div class="card-head"><div><h2>Website catalogue</h2></div>${chip}</div>
  <div class="progress-line"><span><b class="tnum">${crawled.toLocaleString("en-IN")}</b> of ${total.toLocaleString("en-IN")} pages crawled</span><span class="muted small">${when}</span></div>
  <div class="progress" role="img" aria-label="${crawled} of ${total} pages crawled"><span style="width:${pct}%"></span></div>
  <p class="muted small">${total.toLocaleString("en-IN")} pages in total${s.uploaded ? `, ${st.fromKb.toLocaleString("en-IN")} listed in the knowledge base JSON` : ""}${total > crawled ? ` · ${(total - crawled).toLocaleString("en-IN")} not reached yet` : ""}. Pages crawled from the seller's site enrich the knowledge base.</p>
  ${detail}
</section>`;
  }

  function personaCard(s: SellerContext, persona: ReturnType<typeof personaState>): string {
    const slug = esc(s.config.slug);
    return `<section class="card card-aside" id="persona">
  <div class="card-head"><div><h2>Brand persona</h2></div>${persona.text ? badge(persona.label.replace("Persona: ", ""), persona.tone) : ""}</div>
  <p class="card-desc">${persona.text ? esc(persona.text.length > 160 ? `${persona.text.slice(0, 160)}…` : persona.text) : "No persona yet. Give the bot this seller's tone, greeting and the words it should prefer."}</p>
  <a class="btn${persona.text ? "" : " primary"} self-start" href="/admin/sellers/${slug}/prompts">${persona.text ? "Edit persona" : "Set up persona"}</a>
</section>`;
  }

  function dangerCard(s: SellerContext): string {
    if (s.source !== "admin") return "";
    const slug = esc(s.config.slug);
    return `<section class="danger-row" id="remove">
  <div><b>Remove this seller</b><span class="muted small">Deletes the bot, knowledge base, files and keys. Leads are kept.</span></div>
  <form method="post" action="/admin/sellers/${slug}/delete" onsubmit="return confirm('Delete ${esc(s.config.name).replace(/'/g, "\\'")}? Its website and bot stop working. Leads and chats are kept.')"><button class="btn danger-outline" type="submit">Remove</button></form>
</section>`;
  }

  /** The flash on the seller page after an add, upload, crawl, file change or key revoke. */
  function sellerFlash(s: SellerContext, query: Request["query"]): string {
    const q = (k: string) => (typeof query[k] === "string" ? String(query[k]) : "");
    if (q("added")) return `<div class="flash ok">✓ ${esc(s.config.name)} was added. <a href="/s/${esc(s.config.slug)}/" target="_blank" rel="noopener">Open its website ↗</a></div>`;
    if (q("kb")) return `<div class="flash ok">✓ The knowledge base was updated.</div>`;
    if (q("crawl")) return `<div class="flash ok">Re-crawl started. It takes a few minutes; refresh this page to see the result.</div>`;
    if (q("key") === "revoked") return `<div class="flash ok">✓ Key revoked.</div>`;
    if (q("call")) {
      const n = callNumberFor(s, db.getSetting(callNumberSetting(s.config.slug)));
      return `<div class="flash ok">✓ Phone agent: ${n ? `the Call buttons dial ${esc(n)}` : "Call buttons turned off"}.</div>`;
    }
    if (q("sarvam") === "saved") return `<div class="flash ok">✓ Sarvam agent saved. Use <b>Check</b> to test it.</div>`;
    if (q("sarvam") === "off") return `<div class="flash ok">✓ Sarvam agent removed: the Call buttons dial the number again.</div>`;
    if (q("sarvam") === "synced") return `<div class="flash ok">✓ Calls read from Sarvam: ${esc(q("n") || "0")} new. <a href="/admin/chats?seller=${esc(s.config.slug)}&amp;tag=sarvam">See them in Chats</a></div>`;
    if (q("voice")) {
      const what: Record<string, string> = { off: "calls turned off", saved: "agent saved", setup: "the agent now uses this bot (Custom LLM, system prompt, first message, backup LLM off). Try a call", "price-on": "calls will say the listed rate, as indicative", "price-off": "calls won't say any price" };
      return `<div class="flash ok">✓ Voice: ${what[q("voice")] ?? "saved"}.</div>`;
    }
    if (q("engine")) return `<div class="flash ok">✓ Reply engine set to ${engineOf(s) === "jev" ? "Jev only" : "Haiku"}.</div>`;
    const kind = q("file");
    if (kind && isSellerFileKind(kind)) {
      const present = !!s.files[FILE_KEY[kind]];
      return `<div class="flash ok">✓ ${esc(SELLER_FILES[kind].label)} ${present ? "updated" : "removed"}.</div>`;
    }
    return "";
  }

  const originOf = (req: Request) => `${req.protocol}://${req.headers.host}`;

  /** One seller's page: summary, knowledge base, extra files, mapping and catalogue; keys, persona and delete in the side column. */
  function sellerPage(s: SellerContext, req: Request, agentCheck: AgentCheck | null = null): string {
    const slug = esc(s.config.slug);
    const counts = db.leadCounts();
    const persona = personaState(s);
    const st = sellerStats(s, counts[s.config.slug] ?? 0);
    const origin = originOf(req);
    return shell(
      s.config.name,
      `${crumbs(["Sellers", "/admin"], s.config.name)}
${sellerFlash(s, req.query)}
${summaryCard(s, st, persona)}
<div class="cols">
  <div class="cols-main">${attentionCard(s, persona)}${sourcesCard(s)}${mappingCard(s)}${catalogueCard(s, st)}${unansweredCard(s)}</div>
  <aside class="cols-aside">${engineCard(s)}${phoneAgentCard(s)}${sarvamCard(s, origin)}${voiceCard(s, origin, agentCheck)}${keysCard(s, origin, st.keys)}${personaCard(s, persona)}${dangerCard(s)}</aside>
</div>
<p class="note">Bot slug <code>${slug}</code> · website <a href="/s/${slug}/" target="_blank" rel="noopener">/s/${slug}/</a></p>
${VIEWER_DIALOG}
${DROPZONE_SCRIPT}${MENU_SCRIPT}${VIEWER_SCRIPT}`,
      "sellers",
    );
  }

  app.get("/admin", requireAdmin, (req, res) => {
    const counts = db.leadCounts();
    const list = sellers.list();
    const totalLeads = Object.values(counts).reduce((a, b) => a + b, 0);
    const q = (k: string) => (typeof req.query[k] === "string" ? String(req.query[k]) : "");
    // Older links land on the seller's own page now.
    for (const k of ["added", "kb", "crawl"] as const) {
      if (q(k) && sellers.get(q(k))) {
        res.redirect(302, `/admin/sellers/${encodeURIComponent(q(k))}?${k}=1`);
        return;
      }
    }
    const flash = q("deleted") ? `<div class="flash ok">✓ ${esc(q("deleted"))} was deleted. Its leads and chats are kept.</div>` : "";
    const by = (f: (s: SellerContext) => boolean) => list.filter(f).length;
    const chip = (key: string, label: string, n: number, dot?: "err" | "warn" | "") =>
      `<button type="button" class="chip" data-filter="${key}" aria-pressed="${key === "all" ? "true" : "false"}">${dot ? `<span class="dot ${dot}" aria-hidden="true"></span>` : ""}<span>${label}</span><span class="n tnum">${n}</span></button>`;
    const failed = by((s) => crawlKey(s) === "failed");
    const partial = by((s) => crawlKey(s) === "partial");
    const filters = `<div class="filters sfilters">
  <label class="sr-only" for="seller-filter">Filter sellers by name or slug</label>
  <div class="search">${icon("search", 16)}<input id="seller-filter" type="search" placeholder="Filter sellers"></div>
  <div class="chips" role="group" aria-label="Show">${chip("all", "All", list.length)}${chip("stale", "Catalogue over 30 days old ·", by((s) => catalogueAge(s).stale), "warn")}${chip("no-persona", "No brand persona ·", by((s) => personaKey(personaState(s)) !== "custom"))}${failed ? chip("crawl-failed", "Crawl failed ·", failed, "err") : ""}${partial ? chip("crawl-partial", "Crawl partial ·", partial, "warn") : ""}</div>
  <label class="sr-only" for="seller-sort">Sort sellers</label>
  <select id="seller-sort" class="ssort"><option value="name">Name A–Z</option><option value="updated">Recently updated</option><option value="products">Most products</option></select>
</div>`;
    const rows = [...list].sort((a, b) => a.config.name.localeCompare(b.config.name)).map((s) => sellerListRow(s, counts[s.config.slug] ?? 0));
    const table = `<div class="stable"><table class="stbl">
  <thead><tr><th scope="col" class="c-seller">Seller</th><th scope="col" class="c-cat">Catalogue</th><th scope="col" class="c-upd">Last updated</th><th scope="col" class="c-top">Top categories</th><th scope="col" class="c-acts">Actions</th></tr></thead>
  <tbody>${rows.map((r) => r.row).join("")}</tbody>
</table></div>
<ul class="scards" aria-label="Sellers">${rows.map((r) => r.card).join("")}</ul>
<p class="empty-filter" hidden>No seller matches that filter.</p>
<p class="lbl">A catalogue is marked when its last update is over 30 days old. Re-crawl to refresh products, categories and FAQs.</p>`;
    const jevNote = q("jev") === "saved" ? `<div class="flash ok">✓ Jev product pick saved: <b>${esc(d.jev?.mode() ?? "off")}</b>. It applies from the next chat message.</div>` : "";
    const restoredNote = q("restored") === "1" ? `<div class="flash ok">✓ Restored from the backup. Check the sellers, leads and prompts below; the replaced data is kept on the disk in a <code>.before-restore-…</code> folder.</div>` : "";
    const info = `<div class="info-cards">
  <div class="card"><span class="overline">What the bot reads</span>
    <p class="card-desc">The knowledge base JSON is the seller export (version 5.0 or 3.0): <code>seller</code> <code>company_pages</code> <code>photo_gallery</code> <code>categories</code> <code>products</code> with their <code>faqs</code>.</p>
    <p class="card-desc">Prices, delivery and payment terms, turnover, staff numbers, year of establishment, GST, bank and rating details are never given to the bot. The website still shows listed starting prices.</p></div>
  <div class="card"><span class="overline">Deployment</span>
    <p class="card-desc">Build <code>${esc(BUILD_COMMIT)}</code> · running since ${esc(fmtIST(STARTED_AT))}</p>
    <p class="card-desc">Bot API keys (for integrations and chat simulators): open a seller and use <b>API key</b>. A Live key's chats save real leads; a Test key's are saved as test leads.</p></div>
  ${jevCard()}
  <div class="card backup-card" id="backup"><span class="overline">Backup</span>
    <p class="card-desc">Everything on the data disk in one zip: leads, chats, prompts and their versions, bot API keys, uploaded knowledge bases and extra files, crawls and the common FAQ. It holds GST, bank and buyer details: keep it private.</p>
    <div class="btn-row"><a class="btn small" href="/admin/backup" download>${icon("download", 14)} Download backup</a></div>
    <details class="notes"><summary>Restore from a backup</summary>
      <p class="card-desc">Replaces <b>all</b> data on this server with the backup's, then restarts the server (about 20 seconds). The data it replaces is kept on the disk in a <code>.before-restore-…</code> folder. Use it to move to a new server.</p>
      <div class="dropzone" data-file-upload="/admin/backup/restore" data-format="binary" data-done="/admin?restored=1#backup" data-confirm="Replace ALL data on this server with this backup? The server restarts.">
        <input type="file" accept=".zip,application/zip" aria-label="Restore from a backup zip">
        <div class="dz-text">Drop a backup zip here or <b>choose a file</b></div>
      </div>
      <div class="dz-result" aria-live="polite"></div>
    </details></div>
</div>`;
    res.send(
      shell(
        "Sellers",
        `<div class="page-head"><div><h1>Sellers</h1><p>${plural(list.length, "seller")}, each with its own assistant · ${plural(totalLeads, "lead")}. Open one to manage its knowledge base, prompts and keys.</p></div>
<div class="btn-row"><a class="btn ghost" href="/admin/kb-template.json">${icon("download")} Download JSON template</a><a class="btn primary" href="/admin/sellers/new">${icon("plus")} Add seller</a></div></div>
${flash}
${tracingNote(d.tracing, !!d.testTracing)}
${list.length ? `${brandStyles(list)}${filters}\n${table}` : `<div class="card empty">No sellers yet. <a href="/admin/sellers/new">Add the first one</a> by uploading its JSON.</div>`}
${restoredNote}
${jevNote}
${info}
${LIST_SCRIPT}${DROPZONE_SCRIPT}`,
        "sellers",
      ),
    );
  });

  // ---- Add a seller from a KB JSON ----

  app.get("/admin/sellers/new", requireAdmin, (_req, res) => {
    const taken = JSON.stringify(sellers.list().map((s) => s.config.slug));
    res.send(
      shell(
        "Add seller",
        `${crumbs(["Sellers", "/admin"], "Add a seller")}
<div class="page-head"><div><h1>Add a seller</h1><p class="muted">Upload the seller's knowledge base JSON. Their website, chat assistant and lead capture go live straight away; no deploy needed.</p></div></div>
<section class="panel" id="import-zip">
  <div class="field">
    <label>Sarvam KB zip: one or more sellers at once</label>
    <div class="dropzone" id="zip-drop">
      <input type="file" accept=".zip,application/zip" aria-label="Sarvam KB zip">
      <div class="dz-text">Drop the Sarvam KB zip here or <b>choose a file</b></div>
      <span class="dz-sub">Each seller folder's company_data.json becomes its knowledge base and seller.md its website card. A seller already here (same seller ID or web address) is updated. Phone agent numbers are set from the seller ID.</span>
    </div>
    <div class="dz-result" id="zip-result" aria-live="polite"></div>
  </div>
</section>
<p class="muted or-line">Or add one seller from its knowledge base JSON:</p>
<form class="panel" id="add-seller" novalidate>
  <div class="field">
    <label>1. Knowledge base JSON</label>
    <div class="dropzone" id="add-drop">
      <input type="file" accept=".json,application/json" aria-label="Seller knowledge base JSON">
      <div class="dz-text">Drop the seller's JSON here or <b>choose a file</b></div>
    </div>
    <div class="dz-result" id="add-file" aria-live="polite"></div>
    <span class="hint">Format: the seller export, version 3.0. <a href="/admin/kb-template.json">Download a template</a>.</span>
  </div>
  <fieldset id="details" class="fieldset-plain" disabled>
    <div class="field"><label>2. Check the details</label><span class="hint">Filled in from the file; change anything you need.</span></div>
    <div class="grid-2">
      <div class="field"><label for="name">Display name</label><input type="text" id="name" required maxlength="120"></div>
      <div class="field"><label for="slug">Web address</label><input type="text" id="slug" required maxlength="60" pattern="[a-z0-9][a-z0-9-]*"><span class="hint" id="slug-hint">/s/<b>…</b>/ · lowercase letters, digits and dashes</span></div>
      <div class="field"><label for="siteUrl">Seller's website</label><input type="url" id="siteUrl" required placeholder="https://www.example.com/"></div>
      <div class="field"><label for="origins">Websites allowed to embed the chat</label><input type="text" id="origins" placeholder="https://www.example.com"><span class="hint">Comma-separated. The seller's own website goes here.</span></div>
      <div class="field"><label for="color">Brand colour</label><div class="btn-row"><input type="color" id="color" value="#0b5cad"><span class="hint">Used for the website header, buttons and chat.</span></div></div>
    </div>
    <div class="btn-row"><button class="btn primary" type="submit" id="create">Add seller</button><a class="btn" href="/admin">Cancel</a></div>
    <div class="dz-result" id="add-result" aria-live="polite"></div>
  </fieldset>
</form>
${DROPZONE_SCRIPT}
<script>
(function () {
  var taken = ${taken};
  var kb = null, slugEdited = false;
  var $ = function (id) { return document.getElementById(id); };
  $("zip-drop").addEventListener("file", function (e) {
    var out = $("zip-result"), file = e.detail;
    if (!/\.zip$/i.test(file.name)) return adminShow(out, "err", "Choose a .zip file.");
    adminShow(out, "busy", "Importing " + file.name + "…");
    file.arrayBuffer().then(function (body) {
      return fetch("/admin/sellers/import", { method: "POST", headers: { "Content-Type": "application/zip" }, body: body, credentials: "same-origin" });
    }).then(function (res) {
      return res.json().catch(function () { return { ok: false, errors: ["Upload failed (HTTP " + res.status + ")"] }; });
    }).then(function (r) {
      if (!r.results) return adminShow(out, "err", "Not imported. Fix these and try again:", r.errors);
      var lines = r.results.map(function (x) {
        if (x.errors) return "✗ " + (x.name || x.source) + ": " + x.errors.join("; ");
        return "✓ " + x.name + " (" + (x.created ? "added" : "updated") + "): " + x.summary.products + " products, " + x.summary.categories + " categories" + (x.call ? " · Call " + x.call : " · no phone agent");
      }).concat((r.skipped || []).map(function (m) { return "Skipped " + m; }));
      var ok = r.results.filter(function (x) { return !x.errors; }).length;
      adminShow(out, r.ok ? "ok" : "err", ok + " of " + r.results.length + " seller" + (r.results.length === 1 ? "" : "s") + " imported. Live now.", lines);
      if (r.ok) taken = taken.concat(r.results.map(function (x) { return x.slug; }).filter(Boolean));
    }).catch(function (err) { adminShow(out, "err", err.message); });
  });
  function slugify(s) {
    return String(s || "").toLowerCase().replace(/\\b(private|pvt|limited|ltd|llp|inc)\\b\\.?/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60).replace(/-+$/, "");
  }
  function slugHint() {
    var v = $("slug").value, bad = !/^[a-z0-9](?:[a-z0-9-]{0,58}[a-z0-9])?$/.test(v), dup = taken.indexOf(v) >= 0;
    $("slug-hint").innerHTML = "";
    $("slug-hint").appendChild(document.createTextNode(dup ? "Already used by another seller; pick another." : bad ? "Use lowercase letters, digits and dashes." : "Website: /s/" + v + "/"));
    $("slug-hint").style.color = dup || bad ? "var(--err)" : "";
    return !dup && !bad;
  }
  $("slug").addEventListener("input", function () { slugEdited = true; slugHint(); });
  $("name").addEventListener("input", function () { if (!slugEdited) { $("slug").value = slugify($("name").value); slugHint(); } });
  $("add-drop").addEventListener("file", function (e) {
    var out = $("add-file");
    adminShow(out, "busy", "Reading " + e.detail.name + "…");
    e.detail.text().then(function (text) {
      try { kb = JSON.parse(text); } catch (err) { kb = null; throw new Error("This file is not valid JSON: " + err.message); }
      var s = kb && kb.seller || {};
      var products = Array.isArray(kb.products) ? kb.products.length : 0, cats = Array.isArray(kb.categories) ? kb.categories.length : 0;
      if (!s.company_name || !products) throw new Error("This doesn't look like a seller export: it needs seller.company_name and at least one product.");
      adminShow(out, "ok", "✓ " + e.detail.name + ": " + s.company_name + " · " + products + " products · " + cats + " categories");
      $("details").disabled = false;
      $("name").value = String(s.company_name).trim();
      if (!slugEdited) $("slug").value = slugify(s.company_name);
      slugHint();
      var site = String(s.website_url || "").trim();
      $("siteUrl").value = site;
      try { $("origins").value = site ? new URL(site).origin : ""; } catch (_) {}
      $("name").focus();
    }).catch(function (err) { $("details").disabled = true; adminShow(out, "err", err.message); });
  });
  $("add-seller").addEventListener("submit", function (e) {
    e.preventDefault();
    if (!kb || !slugHint()) return;
    var out = $("add-result");
    var config = {
      name: $("name").value.trim(),
      slug: $("slug").value.trim(),
      siteUrl: $("siteUrl").value.trim(),
      color: $("color").value,
      allowedOrigins: $("origins").value.split(",").map(function (o) { return o.trim(); }).filter(Boolean),
    };
    $("create").disabled = true;
    adminShow(out, "busy", "Checking the knowledge base and creating the seller…");
    fetch("/admin/sellers", { method: "POST", headers: { "Content-Type": "application/json" }, credentials: "same-origin", body: JSON.stringify({ config: config, kb: kb }) })
      .then(function (res) { return res.json().catch(function () { return { ok: false, errors: ["Failed (HTTP " + res.status + ")"] }; }); })
      .then(function (r) {
        if (r.ok) {
          var fixed = fixCount(r.warnings), go = function () { location.href = "/admin/sellers/" + encodeURIComponent(r.slug) + "?added=1"; };
          var large = isLarge(r.warnings);
          if (!fixed && !large) return go();
          adminShow(out, "ok", "✓ Added." + (fixed ? " " + fixed + " record" + (fixed === 1 ? " was" : "s were") + " fixed or skipped (see Notes)." : "") + (large ? " Large catalogue (see Notes)." : "") + " Opening the sellers page…", r.warnings, "Notes");
          out.querySelector("details").open = true;
          setTimeout(go, 6000);
        }
        else { adminShow(out, "err", "Not added. Fix these and try again:", r.errors); $("create").disabled = false; }
      })
      .catch(function (err) { adminShow(out, "err", err.message); $("create").disabled = false; });
  });
})();
</script>`,
        "sellers",
      ),
    );
  });

  // One seller's page (after /admin/sellers/new, which this pattern would otherwise swallow).
  app.get("/admin/sellers/:seller", requireAdmin, async (req, res) => {
    const s = sellerParam(req);
    if (!s) return void notFound(res);
    // The Voice card's agent check (cached 5 minutes; "Check again" asks ElevenLabs afresh).
    const agent = db.getSetting(voiceAgentSetting(s.config.slug));
    const va = d.voiceAgents;
    let check: AgentCheck | null = null;
    if (agent && va?.enabled) {
      check = await va.check(agent, agentExpect(s, originOf(req)), { fresh: req.query.recheck === "1" });
    }
    res.send(sellerPage(s, req, check));
  });

  app.post("/admin/tracing/test", requireAdmin, sameOriginPost, async (_req, res) => {
    if (!d.testTracing) {
      res.status(404).send("Not found");
      return;
    }
    // The result is kept on the tracing status, so the dashboard shows it after the redirect.
    await d.testTracing().catch((err) => console.error("[tracing] test failed", err));
    res.redirect(303, "/admin#tracing");
  });

  app.post("/admin/sellers", requireAdmin, sameOriginPost, express.json({ limit: "40mb" }), (req, res) => {
    const errors: string[] = [];
    const cfg = sellerConfigSchema.safeParse(req.body?.config);
    if (!cfg.success) for (const i of cfg.error.issues) errors.push(`${i.path.join(".") || "details"}: ${i.message}`);
    else if (!SLUG_RE.test(cfg.data.slug)) errors.push("slug: use lowercase letters, digits and dashes");
    else if (sellers.has(cfg.data.slug)) errors.push(`slug: "${cfg.data.slug}" is already used by another seller`);
    const kb = validateSellerKb(req.body?.kb);
    if (!kb.ok) errors.push(...kb.errors);
    if (errors.length || !cfg.success || !kb.ok) {
      res.status(400).json({ ok: false, errors });
      return;
    }
    const dir = path.join(sellers.dataRootDir(), cfg.data.slug);
    writeAtomic(path.join(dir, "seller_kb.json"), JSON.stringify(req.body.kb));
    writeAtomic(path.join(dir, "seller.json"), JSON.stringify(cfg.data, null, 2) + "\n");
    const s = sellers.addSeller(cfg.data, kb.kb);
    res.json({ ok: true, slug: s.config.slug, summary: kb.summary, warnings: kb.warnings });
  });

  // A Sarvam KB zip with one or more sellers: each is added, or updated when it already exists.
  app.post("/admin/sellers/import", requireAdmin, sameOriginPost, express.raw({ type: "*/*", limit: PACK_ZIP_LIMIT }), (req, res) => {
    const r = readSarvamPacks(Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0));
    if (!r.ok) {
      res.status(400).json({ ok: false, errors: r.errors });
      return;
    }
    const results = r.packs.map((p) => {
      try {
        return importPack(p);
      } catch (err) {
        console.error(`[admin] Sarvam import failed for ${p.source}`, err);
        return { source: p.source, errors: [(err as Error).message] } as PackImport;
      }
    });
    res.json({ ok: results.some((x) => !x.errors), results, skipped: r.skipped });
  });

  app.post("/admin/sellers/:seller/delete", requireAdmin, sameOriginPost, (req, res) => {
    const s = sellerParam(req);
    if (!s || s.source !== "admin") {
      res.status(s ? 400 : 404).send(s ? "Only sellers added in admin can be deleted here; remove a repo seller's KB folder instead." : "Not found");
      return;
    }
    sellers.removeSeller(s.config.slug);
    fs.rmSync(s.dataDir, { recursive: true, force: true });
    res.redirect(303, `/admin?deleted=${encodeURIComponent(s.config.name)}`);
  });

  // ---- Extra files (per seller): business card .md, MCAT specifications, product cards ----

  const fileKind = (req: Request): SellerFileKind | null => (isSellerFileKind(String(req.params.kind)) ? (String(req.params.kind) as SellerFileKind) : null);

  app.post("/admin/sellers/:seller/files/:kind", requireAdmin, sameOriginPost, express.text({ type: "*/*", limit: "10mb" }), (req, res) => {
    const s = sellerParam(req);
    const kind = fileKind(req);
    if (!s || !kind) return void notFound(res);
    const raw = typeof req.body === "string" ? req.body : "";
    const r = parseSellerFile(kind, raw);
    if (!r.ok) {
      res.status(400).json({ ok: false, errors: r.errors });
      return;
    }
    writeAtomic(path.join(s.filesDir, SELLER_FILES[kind].file), raw);
    sellers.setSellerFile(s.config.slug, kind, { value: r.value, uploadedAt: new Date().toISOString(), summary: r.summary, warnings: r.warnings });
    let summary = r.summary;
    if (kind === "mcat") summary += s.mcatUse.matched.length ? `, ${s.mcatUse.matched.length} match${s.mcatUse.matched.length === 1 ? "es" : ""} this seller, ISQs added to ${plural(s.mcatUse.filled.length, "category or card", "categories or cards")}` : ", none match this seller";
    res.json({ ok: true, summary, warnings: r.warnings });
  });

  // The file viewer: the stored file as it was uploaded (or the KB folder's file), as plain text. Holds GST and bank data: never cached.
  app.get("/admin/sellers/:seller/view/:kind", requireAdmin, (req, res) => {
    const s = sellerParam(req);
    const kind = String(req.params.kind);
    const src = s && (kind === "kb" || isSellerFileKind(kind)) ? viewSource(s, kind as ViewKind) : null;
    if (!s || !src) return void notFound(res);
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    if (req.query.download === "1") res.setHeader("Content-Disposition", `attachment; filename="${s.config.slug}-${path.basename(src.file)}"`);
    res.type(src.format === "json" ? "application/json; charset=utf-8" : "text/plain; charset=utf-8").send(fs.readFileSync(src.file));
  });

  app.get("/admin/sellers/:seller/files/:kind", requireAdmin, (req, res) => {
    const s = sellerParam(req);
    const kind = fileKind(req);
    const file = s && kind ? path.join(s.filesDir, SELLER_FILES[kind].file) : "";
    if (!s || !kind || !fs.existsSync(file)) return void notFound(res);
    res.setHeader("Content-Disposition", `attachment; filename="${s.config.slug}-${SELLER_FILES[kind].file}"`);
    res.type(SELLER_FILES[kind].format === "json" ? "application/json" : "text/markdown").send(fs.readFileSync(file));
  });

  app.post("/admin/sellers/:seller/files/:kind/delete", requireAdmin, sameOriginPost, (req, res) => {
    const s = sellerParam(req);
    const kind = fileKind(req);
    if (!s || !kind) return void notFound(res);
    fs.rmSync(path.join(s.filesDir, SELLER_FILES[kind].file), { force: true });
    sellers.setSellerFile(s.config.slug, kind, null);
    res.redirect(303, `/admin/sellers/${encodeURIComponent(s.config.slug)}?file=${kind}#file-${kind}`);
  });

  // ---- Common FAQ (Excel or CSV) ----

  app.post("/admin/faq", requireAdmin, sameOriginPost, express.raw({ type: "*/*", limit: FAQ_LIMIT_BYTES }), async (req, res) => {
    const faq = d.faq;
    if (!faq) return void notFound(res);
    const buf = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    const r = await parseFaq(buf);
    if (!r.ok) {
      res.status(400).json({ ok: false, errors: r.errors });
      return;
    }
    const format = r.format ?? "xlsx";
    writeAtomic(faq.pathFor(format), buf);
    fs.rmSync(faq.pathFor(format === "xlsx" ? "csv" : "xlsx"), { force: true });
    faq.set({ rows: r.value, uploadedAt: new Date().toISOString(), format, summary: r.summary, warnings: r.warnings });
    res.json({ ok: true, summary: r.summary, warnings: r.warnings });
  });

  app.get("/admin/faq.:format", requireAdmin, (req, res) => {
    const faq = d.faq;
    const format = req.params.format === "csv" ? "csv" : req.params.format === "xlsx" ? "xlsx" : null;
    if (!faq || !format || !fs.existsSync(faq.pathFor(format))) return void notFound(res);
    res.setHeader("Content-Disposition", `attachment; filename="common-faq.${format}"`);
    res.type(format === "csv" ? "text/csv" : "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet").send(fs.readFileSync(faq.pathFor(format)));
  });

  app.post("/admin/faq/delete", requireAdmin, sameOriginPost, (_req, res) => {
    const faq = d.faq;
    if (!faq) return void notFound(res);
    for (const f of ["xlsx", "csv"] as const) fs.rmSync(faq.pathFor(f), { force: true });
    faq.set(null);
    res.redirect(303, "/admin/prompts#faq");
  });

  // ---- Reply engine (src/jevEngine.ts): Haiku, or Jev with template replies ----

  /** A seller's reply engine; Haiku unless Jev was chosen and can run (KB JSON seller, Jev key). */
  function engineOf(s: SellerContext): ReplyEngine {
    const v = db.getSetting(engineSetting(s.config.slug));
    return isReplyEngine(v) && v === "jev" && s.uploaded && d.jev?.hasKey ? "jev" : "haiku";
  }

  /** The Reply engine card on the seller page: who writes the bot's replies. */
  function engineCard(s: SellerContext): string {
    const slug = esc(s.config.slug);
    const current = engineOf(s);
    const blocked = !s.uploaded ? "Needs the knowledge base JSON." : !d.jev?.hasKey ? "Needs a Jev key on the server (JEV_API_KEY)." : "";
    const option = (value: ReplyEngine, label: string, desc: string) =>
      `<label class="opt"><input type="radio" name="engine" value="${value}"${current === value ? " checked" : ""}${value === "jev" && blocked ? " disabled" : ""}><span><b>${label}</b><span class="muted small">${desc}</span></span></label>`;
    return `<section class="card card-aside" id="engine">
  <div class="card-head"><div><h2>Reply engine</h2></div>${badge(current === "jev" ? "Jev only" : "Haiku", current === "jev" ? "info" : "")}</div>
  <form class="engine-form" method="post" action="/admin/sellers/${slug}/engine">
    <div class="kind-choice" role="radiogroup" aria-label="Reply engine">
      ${option("haiku", "Haiku", "Claude writes each reply from the seller's products and spec questions")}
      ${option("jev", "Jev only", "No LLM: fixed English or Hinglish template replies")}
    </div>
    <button class="btn small primary" type="submit">Save</button>
    ${blocked ? `<p class="small muted">Jev only: ${esc(blocked)}</p>` : ""}
  </form>
</section>`;
  }

  app.post("/admin/sellers/:seller/engine", requireAdmin, sameOriginPost, express.urlencoded({ extended: false, limit: "1kb" }), (req, res) => {
    const s = sellers.get(String(req.params.seller));
    if (!s) return notFound(res);
    const engine = String((req.body as Record<string, unknown>)?.engine ?? "");
    if (!isReplyEngine(engine)) return void res.status(400).send(shell("Reply engine", `<div class="panel empty">Choose Haiku or Jev only. <a href="/admin/sellers/${esc(s.config.slug)}#engine">Back</a></div>`));
    if (engine === "jev" && (!s.uploaded || !d.jev?.hasKey)) return void res.status(400).send(shell("Reply engine", `<div class="panel empty">Jev only needs the knowledge base JSON and a Jev key. <a href="/admin/sellers/${esc(s.config.slug)}#engine">Back</a></div>`));
    db.setSetting(engineSetting(s.config.slug), engine);
    console.log(`[engine] ${s.config.slug} replies with ${engine}`);
    res.redirect(303, `/admin/sellers/${encodeURIComponent(s.config.slug)}?engine=saved#engine`);
  });

  // ---- Voice channel (src/voice.ts, docs/VOICE.md): ElevenLabs Agents with this bot as its Custom LLM ----

  /** The Voice card on the seller page: the ElevenLabs agent id, and what to set on the agent. */
  /** Whether the agent really uses this bot, item by item, and the one-click fix. */
  function agentCheckBlock(s: SellerContext, c: AgentCheck | null): string {
    if (!c) return "";
    const slug = esc(s.config.slug);
    const tone = c.error ? "warn" : c.ok ? "ok" : c.usesBot ? "warn" : "err";
    const label = c.error ? "Not checked" : c.ok ? "Ready" : c.usesBot ? "Tidy up" : "Not this bot";
    const list = c.error
      ? `<p class="small">Couldn't read the agent: ${esc(c.error)}.</p>`
      : `<ul class="agent-checks">${c.items.map((i) => `<li class="${i.ok ? "ok" : i.blocking ? "bad" : "warn"}"><span aria-hidden="true">${i.ok ? "✓" : "✗"}</span> ${esc(i.text)}</li>`).join("")}</ul>`;
    const fix =
      !c.error && !c.ok
        ? `<form class="voice-form" method="post" action="/admin/sellers/${slug}/voice/setup" onsubmit="return confirm('Set up the ElevenLabs agent for this bot? It makes a new Live key, saves it as a secret in ElevenLabs and replaces the agent\\'s LLM, system prompt and first message.')">
    <button class="btn primary small" type="submit">Set up the agent for me</button>
    <span class="small muted">Makes a new Live key (kept only in ElevenLabs, as a secret), then sets the agent to Custom LLM on this server, our system prompt line and first message, and turns its backup LLM off. Voice and language stay as they are.</span>
  </form>`
        : "";
    return `<div class="agent-check" id="voice-check">
  <div class="agent-check-head"><b>Agent check</b>${badge(label, tone)}<a class="small" href="/admin/sellers/${slug}?recheck=1#voice-check">Check again</a></div>
  ${!c.error && !c.usesBot ? `<p class="small warn-text">Calls are not answered by this bot: the agent follows its own prompt, so the flow, knowledge base and price rules don't apply.</p>` : ""}
  ${list}${fix}
</div>`;
  }

  function voiceCard(s: SellerContext, origin: string, check: AgentCheck | null = null): string {
    const slug = esc(s.config.slug);
    const agent = db.getSetting(voiceAgentSetting(s.config.slug)) ?? "";
    const hasKey = !!config.ELEVENLABS_API_KEY;
    const on = !!agent && hasKey;
    const sayPrice = db.getSetting(voicePriceSetting(s.config.slug)) !== "off";
    const row = (label: string, sub: string, ctl: string) => `<div class="sw-row"><span><b>${label}</b><span class="muted small">${sub}</span></span>${ctl}</div>`;
    return `<section class="card card-aside" id="voice">
  <div class="card-head"><div><h2>AI sales agent (voice)</h2></div>${agent && d.voiceAgents?.keyRejectedAt != null ? badge(d.voiceAgents.keyProblem?.kind === "permission" ? "Key lacks permission" : "Key rejected", "err") : on && check && !check.error && !check.usesBot ? badge("Not this bot", "err") : badge(on ? "On" : agent ? "Needs the key" : "Off", on ? "ok" : agent ? "warn" : "")}</div>
  <p class="card-desc">One agent, three journeys. It uses this bot's persona and knowledge base, and every call ends as a lead with notes. ElevenLabs listens and speaks; this bot writes every reply.</p>
  <div class="sw-list">
    ${row("Website and catalogue", "The mic button in the chat widget: the call shows in the chat as it happens", `<input class="sw" type="checkbox" role="switch" disabled${on ? " checked" : ""} aria-label="Website and catalogue calls" title="On when an agent id is saved and the server has the ElevenLabs key">`)}
    ${row("Unanswered PNS calls", "Picks up after the seller's ring time", `<span class="tag">Coming soon</span>`)}
    ${row("BuyLead callback", "Calls the buyer within 5 min of consumption", `<span class="tag">Coming soon</span>`)}
    ${row("Discounts, negotiation, freight", "Always the seller's call: noted on the lead, never promised", `<span class="tag">${icon("lock", 12)} Seller only</span>`)}
  </div>
  ${hasKey ? "" : `<p class="small warn-text">Add <code>ELEVENLABS_API_KEY</code> on the server to turn calls on.</p>`}
  ${
    d.voiceAgents?.keyRejectedAt == null
      ? ""
      : d.voiceAgents.keyProblem?.kind === "permission"
        ? `<p class="small warn-text key-rejected" role="alert">The server's ElevenLabs key works but is missing the permission <code>${esc(d.voiceAgents.keyProblem.permission)}</code>, so calls can't start. In ElevenLabs, edit that key and set <b>ElevenLabs Agents</b> to <b>Write</b> (or turn off Restrict key). The value on Render stays the same.</p>`
        : `<p class="small warn-text key-rejected" role="alert">ElevenLabs rejected the server's API key, so calls can't start. Create a new key in ElevenLabs (with Agents access) and replace <code>ELEVENLABS_API_KEY</code> on Render.</p>`
  }
  <form class="voice-form" method="post" action="/admin/sellers/${slug}/voice">
    <label for="voice-agent" class="lbl">ElevenLabs agent id</label>
    <div class="input-row"><input id="voice-agent" type="text" name="agent" maxlength="80" value="${esc(agent)}" placeholder="agent_…" pattern="[A-Za-z0-9_-]*"><button class="btn primary" type="submit">Save</button></div>
  </form>
  ${agentCheckBlock(s, check)}
  <form class="voice-form" method="post" action="/admin/sellers/${slug}/voice-price">
    <span class="lbl">Listed price on calls</span>
    <div class="kind-choice" role="radiogroup" aria-label="Listed price on calls">
      <label class="check"><input type="radio" name="price" value="on"${sayPrice ? " checked" : ""}> Say it <span class="muted">· the listed rate, as indicative</span></label>
      <label class="check"><input type="radio" name="price" value="off"${sayPrice ? "" : " checked"}> Don't <span class="muted">· our team shares every price</span></label>
    </div>
    <button class="btn small" type="submit">Save</button>
  </form>
  <details class="notes"><summary>${icon("right", 14)}<span>Set up the agent in ElevenLabs</span></summary>
  <dl class="kv voice-kv"><dt>Custom LLM URL</dt><dd><code>${esc(origin)}/api/v1/bots/${slug}/voice/v1</code></dd><dt>Model id</dt><dd><code>${VOICE_MODEL_ID}</code></dd><dt>API key</dt><dd>a <b>Live</b> key from the Bot API card, saved as a secret on the agent</dd><dt>System prompt</dt><dd><code>Sales assistant for ${esc(s.config.name)}. ${esc(VOICE_PROMPT_LINE)}</code><br><span class="small muted">Paste exactly: the call id line is how each turn finds its call.</span></dd><dt>First message</dt><dd><code>${esc(voiceGreeting(s.config.name))}</code><br><span class="small muted">The call takes the mobile first (no OTP), then the product, its specs, quantity, time frame and city; listed prices and PDF quotations on calls only. The rules are in <code>prompts/voice.md</code>; set-up in docs/VOICE.md.</span></dd></dl>
  </details>
  <p class="muted small">Every call is recorded with a transcript in <a href="/admin/chats?seller=${slug}">Chats</a>.</p>
</section>`;
  }

  /** The Phone agent card: the number the website's Call buttons and /call dial (src/callNumbers.ts). */
  function phoneAgentCard(s: SellerContext): string {
    const slug = esc(s.config.slug);
    const setting = db.getSetting(callNumberSetting(s.config.slug));
    const number = callNumberFor(s, setting);
    const def = defaultCallNumber(s);
    const from = setting === "off" ? "Turned off" : setting ? "Set here" : def ? `Default for seller ID ${esc(sellerIdOf(s))}` : "Not set";
    return `<section class="card card-aside" id="phone-agent">
  <div class="card-head"><div><h2>Phone agent</h2></div>${badge(number ? "On" : "Off", number ? "ok" : "")}</div>
  <p class="card-desc">When set, the website and <a href="/call">/call</a> show a <b>Call</b> button that dials this number, where the seller's phone agent answers. The chat's mic (in-browser voice) is hidden for this seller; typed chat stays.</p>
  <form class="voice-form" method="post" action="/admin/sellers/${slug}/call-number">
    <label for="call-number" class="lbl">Agent phone number</label>
    <div class="input-row"><input id="call-number" type="tel" name="number" maxlength="24" value="${esc(number ?? "")}" placeholder="+91 79658 64704" inputmode="tel"><button class="btn primary" type="submit">Save</button></div>
    <span class="small muted">${from}${number ? ` · <a href="/s/${slug}/">See the website</a>` : ""}. Clear the box and save to turn the Call button off${def && setting ? `; <button class="linkish" type="submit" name="reset" value="1">use the default ${esc(def)}</button>` : ""}.</span>
  </form>
</section>`;
  }

  /** The latest Check of each seller's Sarvam agent (in memory: it is a test, not a setting). */
  const sarvamChecks = new Map<string, { ok: boolean; text: string; at: number }>();

  /** The Sarvam agent card: Talk now and Call me back reach the seller's Sarvam agent from our pages (src/sarvam.ts). */
  function sarvamCard(s: SellerContext, origin: string): string {
    const sv = d.sarvam;
    if (!sv) return "";
    const slug = esc(s.config.slug);
    const c = sv.configOf(s.config.slug);
    const o = sv.offer(s);
    const missing = [!sv.apiKey && "SARVAM_API_KEY", c && !sv.org(c) && "SARVAM_ORG_ID", c && !sv.workspace(c) && "SARVAM_WORKSPACE_ID"].filter(Boolean) as string[];
    const check = sarvamChecks.get(s.config.slug);
    const state = sv.keyRejectedAt !== null && c ? badge("Key rejected", "err") : o.web || o.callback ? badge("On", "ok") : c ? badge(missing.length ? "Needs the key" : "Off", "warn") : badge("Off");
    const val = (v: string | number | undefined) => esc(v === undefined ? "" : String(v));
    const agentNumber = c ? sv.agentNumber(s, c) : null;
    return `<section class="card card-aside" id="sarvam">
  <div class="card-head"><div><h2>Sarvam agent</h2></div>${state}</div>
  <p class="card-desc">Buyers reach the seller's Sarvam agent from the website and <a href="/call">/call</a>: <b>Talk now</b> (in the browser) or <b>Call me back</b> (the agent rings their phone). The landline number keeps working and stays as <b>Dial</b>. Every call (landline too) shows in <a href="/admin/chats?seller=${slug}&amp;tag=sarvam">Chats</a>, with a lead when a mobile is known.</p>
  ${missing.length ? `<p class="small warn-text">Add ${missing.map((m) => `<code>${m}</code>`).join(", ")} on the server to turn this on.</p>` : ""}
  ${sv.keyRejectedAt !== null && c ? `<p class="small warn-text key-rejected" role="alert">Sarvam rejected the server's API key. Create a new key in Sarvam (Settings → API keys) and replace <code>SARVAM_API_KEY</code> on Render.</p>` : ""}
  <form class="voice-form" method="post" action="/admin/sellers/${slug}/sarvam">
    <label for="sarvam-app" class="lbl">Agent ID</label>
    <input id="sarvam-app" type="text" name="appId" maxlength="128" value="${val(c?.appId)}" placeholder="From the agent's ··· menu: Copy agent ID">
    <label for="sarvam-version" class="lbl">Version</label>
    <input id="sarvam-version" type="text" name="version" maxlength="6" inputmode="numeric" value="${val(c?.version)}" placeholder="Blank = latest committed">
    <div class="sw-list">
      <div class="sw-row"><span><b>Talk now</b><span class="muted small">A call in the browser, no phone needed</span></span><input class="sw" type="checkbox" role="switch" name="web"${!c || c.web ? " checked" : ""} aria-label="Talk now"></div>
      <div class="sw-row"><span><b>Call me back</b><span class="muted small">The agent rings the buyer's mobile (needs the connection ID and a version)</span></span><input class="sw" type="checkbox" role="switch" name="callback"${c?.callback ? " checked" : ""} aria-label="Call me back"></div>
    </div>
    <details class="notes"${c?.connectionId || c?.orgId ? " open" : ""}><summary>${icon("right", 14)}<span>Call me back and advanced</span></summary>
      <label for="sarvam-conn" class="lbl">Connection ID</label>
      <input id="sarvam-conn" type="text" name="connectionId" maxlength="128" value="${val(c?.connectionId)}" placeholder="Sarvam: the telephony connection the number is on">
      <label for="sarvam-phone" class="lbl">Agent number it calls from</label>
      <input id="sarvam-phone" type="tel" name="agentPhone" maxlength="24" value="${val(c?.agentPhone)}" placeholder="${esc(agentNumber ?? "+91 79658 64701")}">
      <span class="small muted">Blank = the Phone agent number above.</span>
      <label for="sarvam-org" class="lbl">Org ID and workspace ID</label>
      <div class="input-row"><input id="sarvam-org" type="text" name="orgId" maxlength="128" value="${val(c?.orgId)}" placeholder="${esc(config.SARVAM_ORG_ID ?? "org")}"><input type="text" name="workspaceId" maxlength="128" value="${val(c?.workspaceId)}" placeholder="${esc(config.SARVAM_WORKSPACE_ID ?? "workspace")}" aria-label="Workspace ID"></div>
      <span class="small muted">Only if this agent is in another org or workspace than the server's.</span>
    </details>
    <details class="notes"${c?.waCampaign ? " open" : ""}><summary>${icon("right", 14)}<span>WhatsApp during the call (AiSensy)</span></summary>
      <label for="sarvam-wa" class="lbl">AiSensy API campaign</label>
      <input id="sarvam-wa" type="text" name="waCampaign" maxlength="100" value="${val(c?.waCampaign)}" placeholder="${esc(config.AISENSY_CAMPAIGN ?? "Live API campaign name")}">
      <span class="small muted">Blank = <code>AISENSY_CAMPAIGN</code>. The template needs a document header and ${TEMPLATE_PARAMS} values: buyer name, seller name, products, link.</span>
    </details>
    <div class="btn-row"><button class="btn primary" type="submit">Save</button>${c ? `<button class="btn" type="submit" formaction="/admin/sellers/${slug}/sarvam/check">Check</button><button class="btn" type="submit" formaction="/admin/sellers/${slug}/sarvam/sync">Import calls now</button>` : ""}</div>
    <span class="small muted">Clear the agent ID and save to turn this off.</span>
  </form>
  ${check ? `<p class="small ${check.ok ? "ok-text" : "warn-text"}" role="status">${check.ok ? "✓ " : ""}${esc(check.text)} <span class="muted">· ${esc(fmtIST(new Date(check.at).toISOString()))}</span></p>` : ""}
  ${c ? whatsAppBlock(s, origin) : ""}
</section>`;
  }

  /** The Sarvam agent card's WhatsApp part: status, Check, Send a test, the last sends and the agent's tool set-up. */
  function whatsAppBlock(s: SellerContext, origin: string): string {
    const wa = d.whatsapp;
    if (!wa || !d.sarvam) return "";
    const slug = esc(s.config.slug);
    const c = d.sarvam.configOf(s.config.slug);
    const campaign = wa.campaignFor(s.config.slug);
    const missing = [!wa.aisensy.apiKey && "AISENSY_API_KEY", !campaign && "AISENSY_CAMPAIGN", !wa.toolSecret && "SARVAM_TOOL_SECRET"].filter(Boolean) as string[];
    const check = sarvamChecks.get(`wa:${s.config.slug}`);
    const sends = d.db.recentWaSends(s.config.slug, 10);
    const label: Record<string, string> = { sent: "Sent", test: "Test", dry_run: "Not sent (off)", failed: "Failed" };
    const body = JSON.stringify({ app_id: c?.appId ?? "", user_identifier: "@User Identifier", interaction_id: "@Interaction ID", transcript: "@Call Transcript", product: "@product", buyer_mobile: "@buyer_mobile", buyer_name: "@buyer_name" }, null, 1);
    return `<div class="wa-block">
  <div class="card-head"><div><h3>WhatsApp during the call</h3></div>${missing.length ? badge(missing.includes("AISENSY_API_KEY") ? "Dry run" : "Needs set-up", "warn") : badge("On", "ok")}</div>
  <p class="card-desc">When the buyer asks for details on WhatsApp, the agent calls the tool below; we send a PDF of the product and 2–3 related ones, with links, while the call goes on.${missing.length ? ` Missing on the server: ${missing.map((m) => `<code>${m}</code>`).join(", ")}.` : ""}</p>
  <form class="voice-form" method="post" action="/admin/sellers/${slug}/whatsapp/test">
    <label for="wa-test" class="lbl">Send a test to</label>
    <div class="input-row"><input id="wa-test" type="tel" name="mobile" maxlength="14" inputmode="numeric" placeholder="10-digit mobile"><button class="btn" type="submit">Send a test</button></div>
    <div class="btn-row"><button class="btn small" type="submit" formaction="/admin/sellers/${slug}/whatsapp/check">Check WhatsApp</button></div>
  </form>
  ${check ? `<p class="small ${check.ok ? "ok-text" : "warn-text"}" role="status">${check.ok ? "✓ " : ""}${esc(check.text)} <span class="muted">· ${esc(fmtIST(new Date(check.at).toISOString()))}</span></p>` : ""}
  ${
    sends.length
      ? `<ul class="plain-list wa-sends">${sends
          .map((w) => `<li><b>${esc(label[w.status] ?? w.status)}</b> · xxxxxx${esc(w.mobile.slice(-4))} · ${esc(w.data.products.map((p) => p.title).join(", "))} <span class="muted small">· ${esc(fmtIST(w.createdAt))} · <a href="/s/${slug}/brochure/${esc(w.token)}.pdf" target="_blank" rel="noopener">PDF</a>${w.error ? ` · ${esc(w.error)}` : ""}</span></li>`)
          .join("")}</ul>`
      : `<p class="muted small">No WhatsApp sends yet.</p>`
  }
  <details class="notes"><summary>${icon("right", 14)}<span>Set up the tool in Sarvam</span></summary>
  <dl class="kv voice-kv"><dt>Name</dt><dd><code>send_on_whatsapp</code> · runs <b>during conversation</b> · max wait 15 s</dd><dt>Request</dt><dd><code>POST ${esc(origin)}/api/sarvam/tools/whatsapp</code></dd><dt>Auth</dt><dd>Bearer token = the value of <code>SARVAM_TOOL_SECRET</code> (saved as a Sarvam secret)</dd><dt>Body (JSON)</dt><dd><pre class="code-block">${esc(body)}</pre><span class="small muted">Insert the @ values with the variable picker (call context + agent variables <code>product</code>, <code>buyer_mobile</code>, <code>buyer_name</code>).</span></dd><dt>Response</dt><dd>Template: <code>{{say}}</code></dd><dt>Instruction</dt><dd><code>When the buyer asks for details, a PDF or products on WhatsApp, say "Ji, abhi bhejta hoon", set product to the product being discussed, then call tool:send_on_whatsapp and say its reply. If it asks for the WhatsApp number, ask the buyer, set buyer_mobile and call it again. Keep talking with the buyer after it.</code></dd></dl>
  </details>
</div>`;
  }

  app.post("/admin/sellers/:seller/whatsapp/check", requireAdmin, sameOriginPost, express.urlencoded({ extended: false, limit: "2kb" }), async (req, res) => {
    const s = sellers.get(String(req.params.seller));
    if (!s || !d.whatsapp) return notFound(res);
    const wa = d.whatsapp;
    const campaign = wa.campaignFor(s.config.slug);
    let result: { ok: boolean; text: string };
    if (!wa.aisensy.apiKey) result = { ok: false, text: "Add AISENSY_API_KEY on the server first." };
    else if (!campaign) result = { ok: false, text: "Name the AiSensy API campaign (here or AISENSY_CAMPAIGN)." };
    else {
      try {
        const r = await wa.aisensy.details(campaign);
        if (!r.ok) result = { ok: false, text: `AiSensy: ${r.error}` };
        else if (r.params !== TEMPLATE_PARAMS || !r.media) result = { ok: false, text: `Campaign "${campaign}" has ${r.params} template value(s)${r.media ? "" : " and no document header"}; it needs ${TEMPLATE_PARAMS} values and a document header.` };
        else result = { ok: true, text: `Campaign "${campaign}" is ready: ${TEMPLATE_PARAMS} values and a document header.` };
      } catch (err) {
        result = { ok: false, text: `AiSensy could not be reached: ${err instanceof Error ? err.message : String(err)}`.slice(0, 200) };
      }
    }
    sarvamChecks.set(`wa:${s.config.slug}`, { ...result, at: Date.now() });
    res.redirect(303, `/admin/sellers/${encodeURIComponent(s.config.slug)}#sarvam`);
  });

  app.post("/admin/sellers/:seller/whatsapp/test", requireAdmin, sameOriginPost, express.urlencoded({ extended: false, limit: "2kb" }), async (req, res) => {
    const s = sellers.get(String(req.params.seller));
    if (!s || !d.whatsapp) return notFound(res);
    const mobile = normalizeMobile(String((req.body as Record<string, unknown>)?.mobile ?? ""));
    let result: { ok: boolean; text: string };
    if (!mobile) result = { ok: false, text: "Type a 10-digit mobile for the test." };
    else {
      const r = await d.whatsapp.send(s, { mobile, buyerName: "", entries: pickProducts(s, {}), origin: originOf(req), interactionId: "", test: true });
      result =
        r.status === "failed"
          ? { ok: false, text: `Not sent: ${r.error}` }
          : r.status === "dry_run"
            ? { ok: false, text: "Dry run: the PDF was made (see below) but nothing was sent. Add AISENSY_API_KEY and a campaign." }
            : { ok: true, text: `Sent to xxxxxx${mobile.slice(-4)}. AiSensy queued it; delivery shows in its campaign report.` };
    }
    sarvamChecks.set(`wa:${s.config.slug}`, { ...result, at: Date.now() });
    res.redirect(303, `/admin/sellers/${encodeURIComponent(s.config.slug)}#sarvam`);
  });

  app.post("/admin/sellers/:seller/sarvam", requireAdmin, sameOriginPost, express.urlencoded({ extended: false, limit: "4kb" }), (req, res) => {
    const s = sellers.get(String(req.params.seller));
    if (!s) return notFound(res);
    const r = cleanSarvamForm((req.body ?? {}) as Record<string, unknown>);
    if (r.errors.length) return void res.status(400).send(shell("Sarvam agent", `<div class="panel empty">${r.errors.map((e) => `<p>${esc(e)}</p>`).join("")}<a href="/admin/sellers/${esc(s.config.slug)}#sarvam">Back</a></div>`));
    db.setSetting(sarvamSetting(s.config.slug), r.config ? JSON.stringify(r.config) : "");
    sarvamChecks.delete(s.config.slug);
    res.redirect(303, `/admin/sellers/${encodeURIComponent(s.config.slug)}?sarvam=${r.config ? "saved" : "off"}#sarvam`);
  });

  app.post("/admin/sellers/:seller/sarvam/check", requireAdmin, sameOriginPost, express.urlencoded({ extended: false, limit: "4kb" }), async (req, res) => {
    const s = sellers.get(String(req.params.seller));
    if (!s || !d.sarvam) return notFound(res);
    const sv = d.sarvam;
    const c = sv.configOf(s.config.slug);
    let result: { ok: boolean; text: string };
    if (!c) result = { ok: false, text: "Save an agent ID first." };
    else if (!sv.ready(c)) result = { ok: false, text: "The server needs SARVAM_API_KEY, SARVAM_ORG_ID and SARVAM_WORKSPACE_ID." };
    else {
      try {
        // Asks for a signed call URL (it is never used: it expires unused) to prove the key, ids and version.
        const r = await sv.signedUrl(c);
        result = r.ok ? { ok: true, text: `Sarvam answered: the agent is reachable${c.version ? ` (version ${c.version})` : " (latest committed version)"}.` } : { ok: false, text: r.error };
      } catch (err) {
        result = { ok: false, text: `Sarvam could not be reached: ${err instanceof Error ? err.message : String(err)}`.slice(0, 200) };
      }
    }
    sarvamChecks.set(s.config.slug, { ...result, at: Date.now() });
    res.redirect(303, `/admin/sellers/${encodeURIComponent(s.config.slug)}#sarvam`);
  });

  app.post("/admin/sellers/:seller/sarvam/sync", requireAdmin, sameOriginPost, express.urlencoded({ extended: false, limit: "4kb" }), async (req, res) => {
    const s = sellers.get(String(req.params.seller));
    if (!s || !d.sarvam) return notFound(res);
    const r = await d.sarvam.sync(s);
    if (r.error) {
      sarvamChecks.set(s.config.slug, { ok: false, text: `Import: ${r.error}`, at: Date.now() });
      return res.redirect(303, `/admin/sellers/${encodeURIComponent(s.config.slug)}#sarvam`);
    }
    res.redirect(303, `/admin/sellers/${encodeURIComponent(s.config.slug)}?sarvam=synced&n=${r.imported}#sarvam`);
  });

  /** Questions the bot couldn't answer in this seller's enquiries: candidates for the FAQ. */
  function unansweredCard(s: SellerContext): string {
    const rows = db.unansweredQuestions(s.config.slug, 50);
    const list = rows.length
      ? `<ul class="plain-list">${rows
          .map((r) => `<li>${esc(r.question)} <span class="muted small">· ${esc(fmtIST(r.at))}${r.chatId && db.hasChat(r.chatId) ? ` · <a href="/admin/chats/${encodeURIComponent(r.chatId)}">chat</a>` : ""}</span></li>`)
          .join("")}</ul>`
      : `<p class="muted small">None yet. When a buyer asks something the knowledge base doesn't answer, the bot notes it on the enquiry and it shows here.</p>`;
    return `<section class="card" id="unanswered">
  <div class="card-head"><div><h2>Questions the bot couldn't answer</h2><p class="card-desc">From this seller's enquiries (chats and calls), newest first. Add the useful ones to the <a href="/admin/prompts#faq">common FAQ</a> or the seller's product FAQs, so the bot answers them next time.</p></div>${badge(String(rows.length), rows.length ? "info" : "")}</div>
  ${list}
</section>`;
  }

  app.post("/admin/sellers/:seller/call-number", requireAdmin, sameOriginPost, express.urlencoded({ extended: false, limit: "1kb" }), (req, res) => {
    const s = sellers.get(String(req.params.seller));
    if (!s) return notFound(res);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const typed = String(body.number ?? "").trim();
    let value: string;
    if (body.reset === "1") value = "";
    else if (!typed) value = defaultCallNumber(s) ? "off" : "";
    else {
      const n = cleanCallNumber(typed);
      if (!n) return void res.status(400).send(shell("Phone agent", `<div class="panel empty">"${esc(typed)}" isn't a phone number: use 10 to 15 digits, like +91 79658 64704. <a href="/admin/sellers/${esc(s.config.slug)}#phone-agent">Back</a></div>`));
      value = n === defaultCallNumber(s) ? "" : n;
    }
    db.setSetting(callNumberSetting(s.config.slug), value);
    res.redirect(303, `/admin/sellers/${encodeURIComponent(s.config.slug)}?call=saved#phone-agent`);
  });

  app.post("/admin/sellers/:seller/voice-price", requireAdmin, sameOriginPost, express.urlencoded({ extended: false, limit: "1kb" }), (req, res) => {
    const s = sellers.get(String(req.params.seller));
    if (!s) return notFound(res);
    const off = String((req.body as Record<string, unknown>)?.price ?? "") === "off";
    db.setSetting(voicePriceSetting(s.config.slug), off ? "off" : "");
    if ((req.body as Record<string, unknown>)?.back === "lead-manager") return res.redirect(303, `${leadManagerPath(s.config.slug)}/settings?saved=1`);
    res.redirect(303, `/admin/sellers/${encodeURIComponent(s.config.slug)}?voice=${off ? "price-off" : "price-on"}#voice`);
  });

  app.post("/admin/sellers/:seller/voice", requireAdmin, sameOriginPost, express.urlencoded({ extended: false, limit: "1kb" }), (req, res) => {
    const s = sellers.get(String(req.params.seller));
    if (!s) return notFound(res);
    const agent = String((req.body as Record<string, unknown>)?.agent ?? "").trim();
    if (agent && !/^[A-Za-z0-9_-]{4,80}$/.test(agent)) return void res.status(400).send(shell("Voice", `<div class="panel empty">An agent id is letters, digits, - and _. <a href="/admin/sellers/${esc(s.config.slug)}#voice">Back</a></div>`));
    db.setSetting(voiceAgentSetting(s.config.slug), agent);
    res.redirect(303, `/admin/sellers/${encodeURIComponent(s.config.slug)}?voice=${agent ? "saved" : "off"}#voice`);
  });

  // One click: a new Live key, stored only in ElevenLabs as a secret, and the agent pointed at this bot.
  app.post("/admin/sellers/:seller/voice/setup", requireAdmin, sameOriginPost, async (req, res) => {
    const s = sellers.get(String(req.params.seller));
    if (!s) return notFound(res);
    const slug = s.config.slug;
    const agent = db.getSetting(voiceAgentSetting(slug));
    const va = d.voiceAgents;
    const fail = (msg: string) =>
      void res.status(502).send(shell("Voice", `<div class="panel empty"><p>${esc(msg)}</p><p><a href="/admin/sellers/${esc(slug)}#voice">Back to ${esc(s.config.name)}</a></p></div>`));
    if (!agent || !va?.enabled) return fail("Save the agent id first, and add ELEVENLABS_API_KEY on the server.");
    const { key, hash, prefix } = generateBotKey();
    const id = db.createBotKey(slug, hash, prefix, "ElevenLabs voice agent (set up automatically)", "live");
    const r = await va.setup(agent, agentExpect(s, originOf(req)), key);
    if (!r.ok) {
      db.revokeBotKey(slug, id);
      console.error(`[voice] agent setup for ${slug} failed: ${r.error}`);
      return fail(`The agent wasn't changed. ${r.error}`);
    }
    console.log(`[voice] agent ${agent} for ${slug} set up to use this bot`);
    res.redirect(303, `/admin/sellers/${encodeURIComponent(slug)}?voice=setup&recheck=1#voice-check`);
  });

  // ---- Jev product pick (src/jev.ts) ----

  /** The Jev card on the Sellers page: the Off / Shadow / On switch and what Jev has done since the start. */
  function jevCard(): string {
    const j = d.jev;
    if (!j) return "";
    const mode = j.mode();
    const stored = db.getSetting(JEV_MODE_SETTING);
    const chosen: JevMode = isJevMode(stored) ? stored : "off";
    const s = j.stats;
    const status = !j.hasKey
      ? `<p class="card-desc warn-text">No Jev key on this server. Add <code>JEV_API_KEY</code> in Render → Environment (from console.typesafe.ai), then choose a mode here.</p>`
      : `<p class="card-desc muted small">Model <code>${esc(j.model ?? "")}</code> · used at confidence ≥ ${j.minConfidence} · since ${esc(fmtIST(STARTED_AT))}: ${plural(s.calls, "call")}${s.errors ? `, ${plural(s.errors, "error")} (last: ${esc(s.lastError ?? "")})` : ""}${s.calls ? `, ${Math.round(s.totalMs / s.calls)} ms on average` : ""}${s.compared ? `; agreed with word matching on ${s.agreed} of ${s.compared} turns (${Math.round((100 * s.agreed) / s.compared)}%)` : ""}.</p>`;
    const option = (value: JevMode, label: string, desc: string) =>
      `<label class="check"><input type="radio" name="mode" value="${value}"${chosen === value ? " checked" : ""}${!j.hasKey && value !== "off" ? " disabled" : ""}> ${label} <span class="muted">· ${desc}</span></label>`;
    return `<div class="card jev-card" id="jev"><span class="overline">Jev product pick${mode !== "off" ? ` · <span class="jev-mode">${esc(mode)}</span>` : ""}</span>
    <p class="card-desc">Jev (TypeSafe AI) decides which of the seller's products the buyer means; Claude still writes every reply. When Jev is unsure, slow or down, today's word matching decides.</p>
    <form method="post" action="/admin/jev" class="jev-form">
      <div class="kind-choice" role="radiogroup" aria-label="Jev mode">
        ${option("off", "Off", "word matching only")}
        ${option("shadow", "Shadow", "Jev is asked and logged in Langfuse; word matching decides")}
        ${option("on", "On", "Jev decides when it is sure")}
      </div>
      <button class="btn small primary" type="submit">Save</button>
    </form>
    ${status}</div>`;
  }

  app.post("/admin/jev", requireAdmin, sameOriginPost, express.urlencoded({ extended: false, limit: "1kb" }), (req, res) => {
    const mode = String((req.body as Record<string, unknown>)?.mode ?? "");
    if (!d.jev || !isJevMode(mode)) return void res.status(400).send(shell("Jev", `<div class="panel empty">Choose Off, Shadow or On. <a href="/admin#jev">Back</a></div>`));
    if (mode !== "off" && !d.jev.hasKey) return void res.status(400).send(shell("Jev", `<div class="panel empty">Add <code>JEV_API_KEY</code> on the server first. <a href="/admin#jev">Back</a></div>`));
    db.setSetting(JEV_MODE_SETTING, mode);
    console.log(`[jev] product pick set to ${mode}`);
    res.redirect(303, "/admin?jev=saved#jev");
  });

  // ---- Backup and restore (the whole data disk; see src/backup.ts) ----

  const dataDir = d.dataDir ?? paths.data;

  app.get("/admin/backup", requireAdmin, async (_req, res) => {
    res.setHeader("Content-Type", "application/zip");
    res.setHeader("Content-Disposition", `attachment; filename="${backupName()}"`);
    res.setHeader("X-Content-Type-Options", "nosniff");
    try {
      const m = await writeBackup(db, dataDir, res, buildCommit());
      console.log(`[backup] downloaded: ${m.files} files, ${(m.bytes / 1e6).toFixed(1)} MB`);
      res.end();
    } catch (err) {
      console.error("[backup] failed", err);
      if (!res.headersSent) res.status(500).type("text").send("Backup failed");
      else res.destroy(err as Error);
    }
  });

  app.post("/admin/backup/restore", requireAdmin, sameOriginPost, express.raw({ type: "*/*", limit: RESTORE_LIMIT_BYTES }), (req, res) => {
    const buf = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    if (!buf.length) return void res.status(400).json({ ok: false, errors: ["Choose the backup zip to restore."] });
    const r = stageRestore(buf, dataDir);
    if (!r.ok) return void res.status(400).json({ ok: false, errors: [r.error] });
    const summary = `backup of ${fmtIST(r.manifest.createdAt)} with ${plural(r.sellers, "seller folder")}, ${plural(r.leads, "lead")} and ${plural(r.files, "file")}`;
    console.log(`[backup] restore staged: ${summary}`);
    const note = d.restart ? "The server is restarting with it; this page reloads in 20 seconds." : "It is applied on the next restart of the server.";
    res.json({ ok: true, summary, note, delay: d.restart ? 20000 : 4000, warnings: [] });
    if (d.restart) res.on("finish", () => setTimeout(d.restart!, 500));
  });

  /** The Common FAQ panel on /admin/prompts. */
  function faqPanel(): string {
    const faq = d.faq;
    if (!faq) return "";
    const f = faq.file;
    const perSeller = f
      ? sellers
          .list()
          .map((s) => `${esc(s.config.name)}: ${faq.forSeller(s.kb, { ...s.terms, mcats: s.mcatUse.matched }, s.config.name, { slug: s.config.slug, sellerId: s.uploaded?.view.kb.seller.seller_id })?.size ?? 0}`)
          .join(" · ")
      : "";
    const unknown = f ? unknownSellerNames(f.rows, sellers.list().map((s) => ({ name: s.config.name, slug: s.config.slug, sellerId: s.uploaded?.view.kb.seller.seller_id }))) : [];
    const preview = f
      ? `<details class="notes"><summary>First ${Math.min(10, f.rows.length)} of ${plural(f.rows.length, "row")}</summary><table class="faq-preview"><thead><tr><th>Question</th><th>Answer</th><th>Seller / category</th></tr></thead><tbody>${f.rows
          .slice(0, 10)
          .map((r) => `<tr><td>${esc(r.question)}</td><td>${esc(r.answer)}</td><td>${esc([...(r.sellers ?? []), ...r.categories].join(", ") || "all sellers")}</td></tr>`)
          .join("")}</tbody></table></details>`
      : "";
    return `<div class="tab-panel" id="faq" role="tabpanel" aria-labelledby="tab-faq" hidden>
<div class="row"><div><h2 class="sr-only">Common FAQ (Excel)</h2><p class="muted small">One sheet for every seller with the columns <b>Question</b>, <b>Answer</b> and optionally <b>Seller</b> (name, slug or IndiaMART seller id) and <b>Category</b>. A row with a seller is used only for that seller, a row with a category only for sellers that deal in it; <code>{seller_name}</code> is filled in. The bot looks up the rows that match each buyer message; the guardrails still apply, and rows that state a price are left out.</p></div>
<div class="btn-row">${f ? `<a class="btn small" href="/admin/faq.${f.format}">Download</a><form class="inline" method="post" action="/admin/faq/delete" onsubmit="return confirm('Remove the common FAQ? The bot stops using it from the next message.')"><button class="btn small" type="submit">Remove</button></form>` : ""}</div></div>
<p>${f ? `${esc(f.summary)} · uploaded ${esc(ago(f.uploadedAt))} <span class="muted small">(${esc(fmtIST(f.uploadedAt))})</span>` : "No FAQ uploaded."}</p>
${perSeller ? `<p class="muted small">Sheet rows used per seller (their own product FAQs from the KB JSON come on top): ${perSeller}</p>` : ""}
${unknown.length ? `<p class="muted small">Rows for sellers not added here yet: ${esc(unknown.join(", "))}.</p>` : ""}
${f?.warnings.length ? `<details class="notes" open><summary>Notes</summary><ul>${f.warnings.map((w) => `<li>${esc(w)}</li>`).join("")}</ul></details>` : ""}
${preview}
<div class="dropzone" data-file-upload="/admin/faq" data-format="binary" data-done="/admin/prompts#faq">
  <input type="file" accept=".xlsx,.csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,text/csv" aria-label="${f ? "Replace" : "Upload"} the common FAQ">
  <div class="dz-text">Drop an Excel (.xlsx) or CSV file here or <b>choose a file</b> to ${f ? "replace" : "upload"} the FAQ</div>
</div>
<div class="dz-result" aria-live="polite"></div>
</div>`;
  }

  // ---- Knowledge base JSON (per seller) ----

  app.get("/admin/kb-template.json", requireAdmin, (_req, res) => {
    res.setHeader("Content-Disposition", 'attachment; filename="seller-kb-template.json"');
    res.json(SELLER_KB_TEMPLATE);
  });

  app.get("/admin/sellers/:seller/kb.json", requireAdmin, (req, res) => {
    const seller = sellerParam(req);
    if (!seller?.uploaded) {
      res.status(404).send("No uploaded knowledge base");
      return;
    }
    res.setHeader("Content-Disposition", `attachment; filename="${seller.config.slug}-kb.json"`);
    res.json(seller.uploaded.view.kb);
  });

  // Upload: the raw JSON is the request body (the /admin page reads the file and posts it), or a
  // Sarvam KB zip: its company_data.json is the KB and its seller.md the website's seller card.
  app.post("/admin/sellers/:seller/kb", requireAdmin, sameOriginPost, express.raw({ type: "*/*", limit: "40mb" }), (req, res) => {
    const seller = sellerParam(req);
    if (!seller) {
      res.status(404).json({ ok: false, errors: ["Unknown seller"] });
      return;
    }
    const buf = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    let data: unknown;
    let sellerMd: string | null | undefined;
    if (isZip(buf)) {
      const r = readSarvamPacks(buf);
      if (!r.ok) {
        res.status(400).json({ ok: false, errors: r.errors });
        return;
      }
      const id = sellerIdOf(seller);
      const pack = r.packs.length === 1 ? r.packs[0] : r.packs.find((p) => id && packSellerId(p) === id);
      if (!pack) {
        res.status(400).json({ ok: false, errors: [`The zip holds ${r.packs.length} sellers and none has this seller's id${id ? ` (${id})` : ""}. Upload it on Add seller to import them all.`] });
        return;
      }
      data = pack.companyData;
      sellerMd = pack.sellerMd;
    } else {
      try {
        data = JSON.parse(buf.toString("utf8").replace(/^\uFEFF/, ""));
      } catch (err) {
        res.status(400).json({ ok: false, errors: [`Not valid JSON: ${(err as Error).message}`] });
        return;
      }
    }
    const result = validateSellerKb(data);
    if (!result.ok) {
      res.status(400).json({ ok: false, errors: result.errors });
      return;
    }
    writeAtomic(seller.uploadedKbFile, JSON.stringify(data));
    sellers.setUploadedKb(seller.config.slug, result.kb);
    if (sellerMd !== undefined) saveSellerCard(seller, sellerMd);
    res.json({ ok: true, summary: result.summary, warnings: result.warnings });
  });

  app.post("/admin/sellers/:seller/kb/delete", requireAdmin, sameOriginPost, (req, res) => {
    const seller = sellerParam(req);
    if (!seller) return void notFound(res);
    if (seller.source === "admin") {
      res.status(400).send("A seller added in admin needs its knowledge base; replace it instead, or delete the seller.");
      return;
    }
    fs.rmSync(seller.uploadedKbFile, { force: true });
    sellers.setUploadedKb(seller.config.slug, null);
    res.redirect(303, `/admin/sellers/${encodeURIComponent(seller.config.slug)}?kb=1`);
  });

  app.post("/admin/sellers/:seller/recrawl", requireAdmin, sameOriginPost, (req, res) => {
    const seller = sellerParam(req);
    if (!seller || !d.recrawl) return void notFound(res);
    // Crawling takes minutes; run it in the background and show the result on the seller's page.
    void d.recrawl(seller);
    res.redirect(303, `/admin/sellers/${encodeURIComponent(seller.config.slug)}?crawl=1`);
  });

  // ---- Brand persona prompts (per seller) ----

  function counterScript() {
    return `<script>document.querySelectorAll("textarea[data-count]").forEach(function (t) { var c = document.getElementById(t.getAttribute("data-count")); t.addEventListener("input", function () { c.textContent = t.value.length; }); });</script>`;
  }

  // ---- Prompt version history ----

  const SOURCE_LABEL: Record<PromptVersion["source"], [string, "ok" | "info" | "warn" | ""]> = {
    saved: ["Saved", ""],
    reset: ["Reset to default", "warn"],
    restored: ["Restored", "info"],
    "built-in": ["Built-in default", "info"],
  };
  const noteField = `<div class="field note-field"><label for="note">What changed? <span class="muted small">(optional, kept in the version history)</span></label><input type="text" id="note" name="note" maxlength="200" placeholder="e.g. shorter replies, ask mobile number first"></div>`;
  const versionLabel = (v: PromptVersion) => `v${v.number}`;

  /** The Versions panel: newest first, the one in use badged Active, each with Compare (the diff) and Restore. */
  function versionsPanel(scope: string, current: { a: string; b: string }): string {
    const versions = db.listPromptVersions(scope);
    if (!versions.length) return "";
    const active = activeVersionId(versions, current.a, current.b);
    const builtIn = versions.filter((v) => v.source === "built-in").length;
    const rows = versions
      .map((v) => {
        const [label, tone] = SOURCE_LABEL[v.source];
        const when = v.createdAt ? new Date(v.createdAt).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", hour: "numeric", minute: "2-digit", hour12: true }) : "";
        return `<li class="ver${v.id === active ? " active" : ""}">
  <span class="ver-dot" aria-hidden="true"></span><span class="ver-main"><span class="ver-line"><b>${versionLabel(v)}</b>${v.id === active ? ` ${badge("Active", "ok")}` : ""}<span class="ver-when" title="${esc(fmtIST(v.createdAt))}">${esc(when)}</span></span><span class="lbl">${esc(label)}${v.note ? ` · ${esc(v.note)}` : ""}</span></span>
  <span class="ver-acts"><a href="/admin/prompts/versions/${v.id}">Compare</a>${
    v.id === active
      ? ""
      : `<form class="inline" method="post" action="/admin/prompts/versions/${v.id}/restore" onsubmit="return confirm('Restore ${versionLabel(v)}? It becomes the prompt in use straight away.')"><button class="link-btn" type="submit">Restore</button></form>`
  }</span>
</li>`;
      })
      .join("");
    return `<aside class="card versions cols-aside" id="versions" aria-label="Versions"><div class="card-head"><div><h2>Versions</h2></div><span class="lbl">newest 50 kept</span></div>
<ul class="ver-list">${rows}</ul>
<p class="lbl">Every save, reset, restore and shipped default is kept${builtIn ? `; ${builtIn} ${builtIn === 1 ? "is a built-in default" : "are built-in defaults"} shipped with a deploy` : ""}. Compare shows a version against what's in use now.</p></aside>`;
  }

  /** "Jump to" links for a prompt's headings ("# Style", "1. Price"); the script selects that line in the textarea. */
  function jumpNav(target: string, text: string, label: string): string {
    const heads = text.split("\n").map((l) => l.trim()).filter((l) => /^(#{1,3} \S.{0,70}|\d{1,2}\. [A-Z][^.]{0,60})$/.test(l));
    if (!heads.length) return "";
    return `<nav class="jump" aria-label="${esc(label)}"><span class="lbl">${esc(label)}</span>${heads.map((h) => `<button type="button" class="jump-btn" data-jump="${esc(target)}" data-line="${esc(h)}">${esc(h.replace(/^#+\s*/, ""))}</button>`).join("")}</nav>`;
  }

  const PROMPT_TABS_SCRIPT = `<script>
(function () {
  var tabs = document.querySelectorAll("[role=tab]");
  function show(id) {
    tabs.forEach(function (t) { var on = t.getAttribute("aria-controls") === id; t.setAttribute("aria-selected", String(on)); t.tabIndex = on ? 0 : -1; var p = document.getElementById(t.getAttribute("aria-controls")); if (p) p.hidden = !on; });
    var foot = document.querySelector("[data-foot]"); if (foot) foot.hidden = id === "faq";
  }
  tabs.forEach(function (t) { t.addEventListener("click", function () { show(t.getAttribute("aria-controls")); history.replaceState(null, "", "#" + t.getAttribute("aria-controls")); }); });
  var h = location.hash.slice(1);
  if (tabs.length) show(document.getElementById("tab-" + h) ? h : tabs[0].getAttribute("aria-controls"));
  document.querySelectorAll("[data-jump]").forEach(function (b) {
    b.addEventListener("click", function () {
      var ta = document.getElementById(b.getAttribute("data-jump")), line = b.getAttribute("data-line");
      var i = ta.value.indexOf(line); if (i < 0) return;
      ta.focus(); ta.setSelectionRange(i, i + line.length);
      var lh = parseFloat(getComputedStyle(ta).lineHeight) || 20;
      ta.scrollTop = Math.max(0, ta.value.slice(0, i).split("\\n").length - 2) * lh;
    });
  });
})();
</script>`;

  /** Changed lines with 2 lines of context; longer unchanged stretches fold into one "… N unchanged lines" row. */
  function diffHtml(lines: ReturnType<typeof diffLines>): string {
    const near = lines.map((_, i) => lines.slice(Math.max(0, i - 2), i + 3).some((l) => l.op !== "same"));
    const out: string[] = [];
    let skipped = 0;
    const flush = () => {
      if (skipped) out.push(`<span class="d skip">… ${skipped} unchanged line${skipped === 1 ? "" : "s"}</span>`);
      skipped = 0;
    };
    lines.forEach((l, i) => {
      if (!near[i]) return void skipped++;
      flush();
      out.push(`<span class="d ${l.op}">${l.op === "add" ? "+ " : l.op === "del" ? "− " : "  "}${esc(l.text) || " "}</span>`);
    });
    flush();
    return out.join("");
  }

  function diffBlock(title: string, from: string, to: string): string {
    if (from.trim() === to.trim()) return `<div class="field"><label>${esc(title)}</label><p class="muted small">Same as the version in use.</p></div>`;
    const lines = diffLines(to, from);
    const added = lines.filter((l) => l.op === "add").length;
    const removed = lines.filter((l) => l.op === "del").length;
    return `<div class="field"><label>${esc(title)} <span class="muted small">compared with the version in use: <span class="d-add">+${added}</span> <span class="d-del">−${removed}</span> lines</span></label>
<pre class="diff">${diffHtml(lines)}</pre></div>`;
  }

  /** Scope "seller:<slug>" → that seller (or null if it was deleted). */
  const sellerOfScope = (scope: string) => (scope.startsWith("seller:") ? (sellers.get(scope.slice(7)) ?? null) : null);

  function currentOf(scope: string): { a: string; b: string } | null {
    if (scope === COMMON_SCOPE) return { a: sellers.common.system, b: sellers.common.guardrails };
    const s = sellerOfScope(scope);
    return s ? { a: s.persona.system, b: s.persona.user } : null;
  }

  app.get("/admin/prompts/versions/:id", requireAdmin, (req, res) => {
    const v = db.getPromptVersion(Number(req.params.id));
    const current = v && currentOf(v.scope);
    if (!v || !current) return void notFound(res);
    const seller = sellerOfScope(v.scope);
    const labels = seller ? ["System prompt: brand persona", "User prompt: added to every buyer message"] : ["System prompt (common)", "Chat guardrails (common)"];
    const back = seller ? `/admin/sellers/${encodeURIComponent(seller.config.slug)}/prompts#versions` : "/admin/prompts#versions";
    const isActive = activeVersionId(db.listPromptVersions(v.scope), current.a, current.b) === v.id;
    const [label, tone] = SOURCE_LABEL[v.source];
    res.send(
      shell(
        `${versionLabel(v)}: ${seller ? seller.config.name : "Common prompts"}`,
        `<div class="crumb"><a href="${back}">← ${seller ? `Brand persona: ${esc(seller.config.name)}` : "Common prompts"}</a></div>
<div class="page-head"><div><h1>${versionLabel(v)} ${isActive ? badge("Active", "ok") : ""}</h1><p class="muted">${esc(seller ? `Brand persona for ${seller.config.name}` : "Common system prompt and guardrails")} · ${esc(fmtIST(v.createdAt))} · ${badge(label, tone)}${v.note ? ` · ${esc(v.note)}` : ""}</p></div>
${isActive ? "" : `<form method="post" action="/admin/prompts/versions/${v.id}/restore" onsubmit="return confirm('Restore ${versionLabel(v)}? It becomes the prompt in use straight away.')"><button class="btn primary" type="submit">Restore this version</button></form>`}</div>
<div class="panel">${diffBlock(labels[0], v.a, current.a)}${diffBlock(labels[1], v.b, current.b)}</div>
<details class="panel preview"><summary>Full text of ${versionLabel(v)}</summary><h3>${esc(labels[0])}</h3><pre>${esc(v.a) || "<i>(empty)</i>"}</pre><h3>${esc(labels[1])}</h3><pre>${esc(v.b) || "<i>(empty)</i>"}</pre></details>`,
        seller ? "sellers" : "prompts",
      ),
    );
  });

  app.post("/admin/prompts/versions/:id/restore", requireAdmin, sameOriginPost, (req, res) => {
    const v = db.getPromptVersion(Number(req.params.id));
    if (!v || !currentOf(v.scope)) return void notFound(res);
    const note = `Restored ${versionLabel(v)}`;
    if (v.scope === COMMON_SCOPE) {
      const errors = validateSystemTemplate(v.a);
      if (!v.b.trim()) errors.push("The guardrails must not be empty.");
      if (errors.length) {
        res.status(400).send(commonForm({ system: v.a, guardrails: v.b }, { errors }));
        return;
      }
      applyCommon(v.a, v.b.trim());
      recordVersion(db, COMMON_SCOPE, sellers.common.system, sellers.common.guardrails, "restored", note);
      res.redirect(303, `/admin/prompts?restored=${v.number}`);
      return;
    }
    const seller = sellerOfScope(v.scope)!;
    const values: SellerPersona = { system: v.a.trim(), user: v.b.trim() };
    const tooLong = (["system", "user"] as const).find((k) => values[k].length > PERSONA_LIMITS[k]);
    if (tooLong) {
      res.status(400).send(promptsForm(seller, values, { error: `The ${tooLong} prompt is too long to restore (${values[tooLong].length} of ${PERSONA_LIMITS[tooLong]} characters).` }));
      return;
    }
    applyPersona(seller, values);
    recordVersion(db, v.scope, seller.persona.system, seller.persona.user, "restored", note);
    res.redirect(303, `/admin/sellers/${encodeURIComponent(seller.config.slug)}/prompts?restored=${v.number}`);
  });

  /** Saves a persona; the seller's own default (persona.json) is stored as "no override". */
  function applyPersona(seller: SellerContext, values: SellerPersona) {
    const d = seller.defaultPersona;
    const isDefault = values.system === d.system.trim() && values.user === d.user.trim();
    db.savePrompts(seller.config.slug, isDefault ? { system: "", user: "" } : values);
    // Clearing (or saving both empty) goes back to the seller's default persona from persona.json.
    sellers.setPersona(seller.config.slug, isDefault || !(values.system || values.user) ? d : values);
  }

  /** Saves the common prompts, storing only what differs from the defaults so later edits to prompts/ still apply. */
  function applyCommon(system: string, guardrails: string) {
    db.setPlatformPrompt("system", system.trim() === defaultSystemTemplate().trim() ? null : system);
    db.setPlatformPrompt("guardrails", guardrails === sharedGuardrails() ? null : guardrails);
    sellers.setCommonPrompts({ system, guardrails });
  }

  function promptsForm(seller: SellerContext, values: SellerPersona, opts: { saved?: boolean; error?: string; restored?: string } = {}): string {
    const slug = esc(seller.config.slug);
    const updated = db.getPrompts(seller.config.slug).updatedAt;
    const box = (name: "system" | "user", label: string, help: string, placeholder: string, rows: number) => `
<div class="field">
  <label for="${name}">${label}</label>
  <span class="hint">${help}</span>
  <textarea id="${name}" name="${name}" rows="${rows}" maxlength="${PERSONA_LIMITS[name]}" placeholder="${esc(placeholder)}" data-count="${name}-count">${esc(values[name])}</textarea>
  <div class="counter"><span id="${name}-count">${values[name].length}</span> / ${PERSONA_LIMITS[name]} characters</div>
</div>`;
    const hasDefault = seller.defaultPersona.system || seller.defaultPersona.user;
    return shell(
      `Brand persona: ${seller.config.name}`,
      `${crumbs(["Sellers", "/admin"], [seller.config.name, `/admin/sellers/${slug}`], "Brand persona")}
<div class="page-head"><div><h1>Brand persona</h1><p class="muted">${esc(seller.config.name)} · added on top of the <a href="/admin/prompts">common system prompt and guardrails</a>, which always win if anything conflicts.</p></div>
<a class="btn" href="/s/${slug}/" target="_blank" rel="noopener">View site ↗</a></div>
${opts.saved ? '<div class="flash ok">✓ Saved. New chat turns use these prompts straight away.</div>' : ""}
${opts.restored ? `<div class="flash ok">✓ Restored v${esc(opts.restored)}. New chat turns use it straight away.</div>` : ""}
${opts.error ? `<div class="flash err">${esc(opts.error)}</div>` : ""}
<div class="cols prompts-cols">
<form method="post" action="/admin/sellers/${slug}/prompts" class="panel cols-main">
${box(
  "system",
  "System prompt: brand persona",
  "Who the assistant is and how it should come across: its name, tone, greeting style, what to emphasise about the brand. Added to the system prompt once.",
  "Example: You are Jay, the friendly assistant for Jayshree Machinetools. Speak like an experienced machine-tool engineer: practical, confident and concise.",
  12,
)}
${box(
  "user",
  "User prompt: added to every buyer message",
  "A short standing instruction re-sent with each buyer message, for things the assistant must keep in mind on every reply.",
  "Example: Always ask which material and thickness the buyer works with before suggesting a machine.",
  5,
)}
${noteField}
<div class="btn-row"><button class="btn primary" type="submit">Save</button><button class="btn" type="submit" name="clear" value="1" onclick="return confirm('Reset both prompts to this seller\\'s default?')">Reset to default</button><span class="muted small">${updated ? `Last saved ${esc(fmtIST(updated))}` : hasDefault ? `Using the default from <code>persona.json</code>` : "Not saved yet"}</span></div>
</form>
${versionsPanel(sellerScope(seller.config.slug), { a: seller.persona.system, b: seller.persona.user })}
</div>
<details class="panel preview"><summary>Full system prompt preview (as the assistant sees it)</summary><pre>${esc(seller.systemPrompt)}</pre></details>
${counterScript()}`,
      "sellers",
    );
  }

  app.get("/admin/sellers/:seller/prompts", requireAdmin, (req, res) => {
    const seller = sellerParam(req);
    if (!seller) return void notFound(res);
    const restored = typeof req.query.restored === "string" && /^\d+$/.test(req.query.restored) ? req.query.restored : undefined;
    res.send(promptsForm(seller, seller.persona, { saved: req.query.saved === "1", restored }));
  });

  app.post("/admin/sellers/:seller/prompts", requireAdmin, sameOriginPost, express.urlencoded({ extended: false, limit: "64kb" }), (req, res) => {
    const seller = sellerParam(req);
    if (!seller) return void notFound(res);
    const clear = req.body?.clear === "1";
    const values: SellerPersona = clear
      ? { system: "", user: "" }
      : { system: String(req.body?.system ?? "").replace(/\r\n/g, "\n").trim(), user: String(req.body?.user ?? "").replace(/\r\n/g, "\n").trim() };
    const tooLong = (["system", "user"] as const).find((k) => values[k].length > PERSONA_LIMITS[k]);
    if (tooLong) {
      res.status(400).send(promptsForm(seller, values, { error: `The ${tooLong} prompt is too long (${values[tooLong].length} of ${PERSONA_LIMITS[tooLong]} characters).` }));
      return;
    }
    applyPersona(seller, values);
    recordVersion(db, sellerScope(seller.config.slug), seller.persona.system, seller.persona.user, clear ? "reset" : "saved", String(req.body?.note ?? "").trim());
    res.redirect(303, `/admin/sellers/${encodeURIComponent(seller.config.slug)}/prompts?saved=1`);
  });

  // ---- Common system prompt and guardrails (every seller) ----

  function commonForm(values: { system: string; guardrails: string }, opts: { saved?: boolean; errors?: string[]; restored?: string; preview?: string } = {}): string {
    const sys = db.getPlatformPrompt("system");
    const gr = db.getPlatformPrompt("guardrails");
    const own = sellers.list().filter((s) => s.ownGuardrails !== null);
    const preview = (opts.preview && sellers.get(opts.preview)) || sellers.list()[0];
    const n = sellers.size;
    const all = n === 1 ? "the 1 seller" : `all ${n} sellers`;
    const versions = db.listPromptVersions(COMMON_SCOPE);
    const activeId = activeVersionId(versions, sellers.common.system, sellers.common.guardrails);
    const activeV = versions.find((v) => v.id === activeId);
    const tab = (id: string, label: string) => `<button class="tab" type="button" role="tab" id="tab-${id}" aria-controls="${id}" aria-selected="false">${label}</button>`;
    const previewOptions = sellers.list().map((s) => `<option value="${esc(s.config.slug)}"${preview && s.config.slug === preview.config.slug ? " selected" : ""}>${esc(s.config.name)}</option>`).join("");
    return shell(
      "Common prompts",
      `<div class="page-head"><div><h1>Common prompts</h1><p>These apply to <b>${all}</b>. Each seller adds its own knowledge base and brand persona on top.${own.length ? ` Sellers with their own <code>guardrails.md</code> keep it: ${own.map((s) => esc(s.config.name)).join(", ")}.` : ""}</p></div>
${preview ? `<form method="get" action="/admin/prompts" class="preview-pick"><label for="preview-seller">Preview full prompt for</label><select id="preview-seller" name="preview">${previewOptions}</select><button class="btn" type="submit" formaction="/admin/prompts#preview">Open preview</button></form>` : ""}</div>
${opts.saved ? '<div class="flash ok">✓ Saved. Every seller uses these from the next chat turn.</div>' : ""}
${opts.restored ? `<div class="flash ok">✓ Restored v${esc(opts.restored)}. Every seller uses it from the next chat turn.</div>` : ""}
${opts.errors?.length ? `<div class="flash err">Not saved:<ul>${opts.errors.map((e) => `<li>${esc(e)}</li>`).join("")}</ul></div>` : ""}
<div class="cols prompts-cols">
<section class="card tabs-card cols-main">
  <div class="tablist" role="tablist" aria-label="Prompt part">${tab("p-system", "System prompt")}${tab("p-guardrails", "Guardrails")}${d.faq ? tab("faq", "FAQ sheet") : ""}</div>
  <form method="post" action="/admin/prompts" id="common-form">
  <div class="tab-panel" id="p-system" role="tabpanel" aria-labelledby="tab-p-system">
    <div class="tags prompt-meta"><span class="tag mono">prompts/system.md</span>${sys ? `<span class="tag info">edited ${esc(fmtIST(sys.updatedAt))}</span>` : `<span class="tag ok">${activeV ? `${versionLabel(activeV)} · ` : ""}default</span>`}<span class="lbl push">Filled per seller:</span>${REQUIRED_PLACEHOLDERS.map((p) => `<span class="tag info mono">{{${p}}}</span>`).join("")}<span class="tag mono">{{SELLER_NAME}}</span></div>
    ${jumpNav("system", values.system, "Jump to")}
    <label for="system" class="sr-only">System prompt (common)</label>
    <textarea id="system" name="system" rows="22">${esc(values.system)}</textarea>
  </div>
  <div class="tab-panel" id="p-guardrails" role="tabpanel" aria-labelledby="tab-p-guardrails" hidden>
    <div class="tags prompt-meta"><span class="tag mono">prompts/guardrails.md</span>${gr ? `<span class="tag info">edited ${esc(fmtIST(gr.updatedAt))}</span>` : '<span class="tag ok">default</span>'}<span class="lbl push">Inserted at <code>{{GUARDRAILS}}</code></span></div>
    <div class="note-strip">${icon("info", 16)}<span>Code-level checks for prices, freight, contacts, stock, payment and ID, delivery and GST run on every reply, whatever this text says.</span></div>
    ${jumpNav("guardrails", values.guardrails, "Rules")}
    <label for="guardrails" class="sr-only">Chat guardrails (common)</label>
    <textarea id="guardrails" name="guardrails" rows="18">${esc(values.guardrails)}</textarea>
  </div>
  <div class="tab-foot" data-foot>
    <div class="field note-field"><label for="note">What changed? <span class="muted small">Optional, kept in the version history</span></label><input type="text" id="note" name="note" maxlength="200" placeholder="e.g. shorter replies, ask mobile number first"></div>
    <button class="btn" type="submit" name="reset" value="1" onclick="return confirm('Reset both to the defaults in prompts/?')">Reset to default</button>
    <button class="btn primary" type="submit">Save for ${all}</button>
  </div>
  </form>
  ${faqPanel()}
</section>
${versionsPanel(COMMON_SCOPE, { a: sellers.common.system, b: sellers.common.guardrails })}
</div>
${DROPZONE_SCRIPT}
${preview ? `<details class="panel preview" id="preview"${opts.preview ? " open" : ""}><summary>Preview: full system prompt for ${esc(preview.config.name)}</summary><pre>${esc(preview.systemPrompt)}</pre></details>` : ""}
${PROMPT_TABS_SCRIPT}`,
      "prompts",
    );
  }

  app.get("/admin/prompts", requireAdmin, (req, res) => {
    const restored = typeof req.query.restored === "string" && /^\d+$/.test(req.query.restored) ? req.query.restored : undefined;
    const preview = typeof req.query.preview === "string" && sellers.get(req.query.preview) ? req.query.preview : undefined;
    res.send(commonForm(sellers.common, { saved: req.query.saved === "1", restored, preview }));
  });

  app.post("/admin/prompts", requireAdmin, sameOriginPost, express.urlencoded({ extended: false, limit: "256kb" }), (req, res) => {
    if (req.body?.reset === "1") {
      db.setPlatformPrompt("system", null);
      db.setPlatformPrompt("guardrails", null);
      sellers.setCommonPrompts({ system: null, guardrails: null });
      recordVersion(db, COMMON_SCOPE, sellers.common.system, sellers.common.guardrails, "reset", String(req.body?.note ?? "").trim());
      res.redirect(303, "/admin/prompts?saved=1");
      return;
    }
    const system = String(req.body?.system ?? "").replace(/\r\n/g, "\n");
    const guardrails = String(req.body?.guardrails ?? "").replace(/\r\n/g, "\n").trim();
    const errors = validateSystemTemplate(system);
    if (!guardrails) errors.push("The guardrails must not be empty.");
    if (guardrails.length > 20_000) errors.push(`The guardrails are too long (${guardrails.length} of 20,000 characters).`);
    if (errors.length) {
      res.status(400).send(commonForm({ system, guardrails }, { errors }));
      return;
    }
    applyCommon(system, guardrails);
    recordVersion(db, COMMON_SCOPE, sellers.common.system, sellers.common.guardrails, "saved", String(req.body?.note ?? "").trim());
    res.redirect(303, "/admin/prompts?saved=1");
  });

  app.get("/admin/sellers/:seller/mapping.json", requireAdmin, (req, res) => {
    const s = sellers.get(String(req.params.seller));
    if (!s) return notFound(res);
    res.setHeader("Content-Disposition", `inline; filename="${s.config.slug}-mapping.json"`);
    res.json(s.mapping ?? { error: "No knowledge base JSON uploaded for this seller." });
  });

  // ---- Bot API keys ----

  app.post("/admin/sellers/:seller/keys", requireAdmin, sameOriginPost, express.urlencoded({ extended: false, limit: "4kb" }), (req, res) => {
    const s = sellers.get(String(req.params.seller));
    if (!s) return notFound(res);
    const label = String(req.body?.label ?? "").trim().slice(0, 60);
    const kind = req.body?.kind === "live" ? "live" : "test";
    const { key, hash, prefix } = generateBotKey();
    db.createBotKey(s.config.slug, hash, prefix, label, kind);
    const slug = esc(s.config.slug);
    const kindLabel = kind === "live" ? "Live" : "Test";
    // The key is shown on this page only: just its hash is stored.
    res.setHeader("Cache-Control", "no-store");
    res.send(
      shell(
        `New ${kindLabel.toLowerCase()} API key`,
        `${crumbs(["Sellers", "/admin"], [s.config.name, `/admin/sellers/${slug}#keys`], "New API key")}<div class="page-head"><div><h1>New ${kindLabel.toLowerCase()} API key</h1><p class="muted">${esc(s.config.name)}${label ? ` · ${esc(label)}` : ""} · ${kind === "live" ? "real buyers, real leads" : "simulators, test leads"}</p></div></div>
<div class="card newkey">
  <p><b>Copy this key now.</b> It is shown only once; if you lose it, revoke it and generate another.</p>
  <div class="keybox"><code id="newkey">${esc(key)}</code><button class="btn small" type="button" onclick="navigator.clipboard.writeText(document.getElementById('newkey').textContent).then(()=>{this.textContent='Copied'})">Copy</button></div>
  <dl class="kv"><dt>Base URL</dt><dd><code>${esc(`${req.protocol}://${req.headers.host}`)}</code></dd><dt>Bot slug</dt><dd><code>${slug}</code></dd><dt>Header</dt><dd><code>X-Bot-Key: ${esc(key)}</code></dd><dt>Calls</dt><dd><code>GET /api/v1/bots/${slug}</code><br><code>POST /api/v1/bots/${slug}/conversations</code><br><code>POST /api/v1/bots/${slug}/chat</code></dd></dl>
  <p class="muted small">See docs/BOT_API.md in the repo for the request and reply format. <a href="/admin/sellers/${slug}#keys">Back to ${esc(s.config.name)}</a></p>
</div>`,
        "sellers",
      ),
    );
  });

  app.post("/admin/sellers/:seller/keys/:id/revoke", requireAdmin, sameOriginPost, (req, res) => {
    const s = sellers.get(String(req.params.seller));
    if (!s) return notFound(res);
    db.revokeBotKey(s.config.slug, Number(req.params.id));
    res.redirect(303, `/admin/sellers/${encodeURIComponent(s.config.slug)}?key=revoked#keys`);
  });

  // ---- Leads and transcripts ----

  const ASKED: Record<string, string> = { discount: "discount", freight: "freight", delivery_date: "delivery date", samples: "samples", site_visit: "site visit", payment_terms: "payment terms", other: "other" };
  const FLAGS: Record<string, string> = { job_seeker: "Job seeker", spam: "Spam", cannot_supply: "Can't supply" };
  /** What the bot noted on a lead for the team, as chips under its requirements, plus the call summary as a line. */
  function leadNotes(l: StoredLead): string {
    const chip = (tone: string, text: string, title?: string) => `<span class="tag ${tone}"${title ? ` title="${esc(title)}"` : ""}>${text}</span>`;
    const chips = [
      l.flag ? chip("err", esc(FLAGS[l.flag] ?? l.flag)) : "",
      l.channel === "voice" ? chip("info", "Call") : "",
      l.application ? chip("", `Use: ${esc(l.application)}`) : "",
      l.relatedProduct ? chip("info", `Also: ${esc(l.relatedProduct)}`) : "",
      l.buyerAsked?.length ? chip("orange", `Asked for: ${esc(l.buyerAsked.map((x) => ASKED[x] ?? x).join(", "))}`) : "",
      l.callback ? chip("ok", `Call back: ${esc(l.callback)}`) : "",
      l.notes?.length ? chip("warn", `Couldn't answer: ${l.notes.length}`, l.notes.join("\n")) : "",
    ].filter(Boolean);
    return `${chips.length ? `<div class="tags lead-tags">${chips.join("")}</div>` : ""}${l.callSummary ? `<p class="lead-summary">“${esc(l.callSummary)}”</p>` : ""}`;
  }

  /** A lead's requirement ("Capacity: 100 ton; Bed: 3 m") as chips. */
  function requirementChips(text: string): string {
    const parts = text.split(/\s*;\s*/).map((x) => x.trim()).filter(Boolean);
    return parts.length ? `<div class="tags">${parts.map((x) => `<span class="tag">${esc(x)}</span>`).join("")}</div>` : "";
  }

  /** "10 Dec" and "12:06 pm" in IST. */
  function dayTime(v: string): { day: string; time: string } {
    const dt = new Date(v);
    if (isNaN(dt.getTime())) return { day: "", time: "" };
    return {
      day: dt.toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short" }),
      time: dt.toLocaleString("en-IN", { timeZone: "Asia/Kolkata", hour: "numeric", minute: "2-digit", hour12: true }),
    };
  }

  app.get("/admin/leads.csv", requireAdmin, (req, res) => {
    const cols = ["createdAt", "seller", "name", "mobile", "product", "requirements", "quantity", "buyerType", "firm", "timeframe", "city", "application", "relatedProduct", "callback", "language", "flag", "callSummary", "channel", "pageUrl", "sessionId", "buyerId"] as const;
    const lines = [[...cols, "buyerAsked", "unanswered", "langfuseSession", "mobileVerified", ...(req.query.test === "1" ? ["test"] : [])].join(",")];
    const withTest = req.query.test === "1";
    for (const lead of db.listLeads(10_000, sellerFilter(req), { includeTest: withTest })) {
      lines.push([...cols.map((c) => csvCell(lead[c] ?? "")), csvCell((lead.buyerAsked ?? []).join("; ")), csvCell((lead.notes ?? []).join(" | ")), csvCell(lead.chatId ? `${lead.seller}:${lead.chatId}` : ""), lead.mobileVerified === false ? "no (call)" : "yes", ...(withTest ? [lead.test ? "test" : ""] : [])].join(","));
    }
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="leads${sellerFilter(req) ? `-${sellerFilter(req)}` : ""}.csv"`);
    res.send("﻿" + lines.join("\r\n") + "\r\n");
  });

  app.get("/admin/leads", requireAdmin, (req, res) => {
    const filter = sellerFilter(req);
    const name = (slug: string) => sellers.get(slug)?.config.name ?? slug;
    const withTest = req.query.test === "1";
    const days = req.query.days === "7" || req.query.days === "30" ? Number(req.query.days) : 0;
    const since = days ? Date.now() - days * 86_400_000 : 0;
    const leads = db.listLeads(500, filter, { includeTest: withTest }).filter((l) => !since || new Date(l.createdAt).getTime() >= since);
    const tests = db.testLeadCount(filter);
    const qs = (o: Record<string, string | undefined>) => {
      const p = new URLSearchParams(Object.entries(o).filter((e): e is [string, string] => !!e[1]));
      return p.size ? `?${p}` : "";
    };
    const chatHref = (l: StoredLead) => (l.chatId && db.hasChat(l.chatId) ? `/admin/chats/${encodeURIComponent(l.chatId)}` : `/admin/transcript/${encodeURIComponent(l.sessionId)}${l.chatId ? `?chat=${encodeURIComponent(l.chatId)}` : ""}`);
    const trace = (l: StoredLead, big = false) => {
      const lf = l.chatId ? `${l.seller}:${l.chatId}` : null;
      const url = lf && d.tracing ? langfuseSessionUrl(d.tracing, lf) : null;
      return url ? `<a class="btn${big ? "" : " small"} icon-btn" href="${esc(url)}" target="_blank" rel="noopener" title="Open the trace in Langfuse (${esc(lf!)})" aria-label="Open the trace in Langfuse">${icon("external", 14)}</a>` : `<span class="lbl" title="No trace recorded">No trace</span>`;
    };
    const buyer = (l: StoredLead) =>
      `<div class="strong">${esc(l.name)}${l.test ? ' <span class="badge info">Test</span>' : ""}</div><div class="lbl tnum">${esc(l.mobile)}</div>${l.mobileVerified === false ? '<span class="tag warn" title="Taken on a voice call without an OTP">Call, no OTP</span>' : ""}${l.buyerId ? `<div class="lbl">Buyer id ${esc(l.buyerId)}</div>` : ""}`;
    const closing = (l: StoredLead) => {
      const lines = [
        l.quantity ? esc(l.quantity) : "",
        l.buyerType ? `${esc(l.buyerType.charAt(0).toUpperCase() + l.buyerType.slice(1))}${l.firm ? ` · ${esc(l.firm)}` : ""}` : "",
        l.timeframe ? esc(l.timeframe) : "",
        l.city ? esc(l.city) : "",
      ].filter(Boolean);
      return lines.length ? lines.map((x, i) => `<div${i ? ' class="lbl"' : ""}>${x}</div>`).join("") : '<span class="lbl">Not captured</span>';
    };
    const searchText = (l: StoredLead) => esc([l.name, l.mobile, l.product, l.requirements, name(l.seller), l.city, l.firm ?? "", l.application ?? ""].join(" ").toLowerCase());
    const rows = leads
      .map((l) => {
        const t = dayTime(l.createdAt);
        return `<tr data-q="${searchText(l)}"><td title="${esc(fmtIST(l.createdAt))}"><div class="strong">${esc(t.day)}</div><div class="lbl">${esc(t.time)}</div></td><td>${esc(name(l.seller))}</td><td>${buyer(l)}</td><td class="strong">${esc(l.product)}</td><td>${requirementChips(l.requirements)}${leadNotes(l)}</td><td>${closing(l)}</td><td><div class="acts"><a class="btn small" href="${chatHref(l)}">Chat</a>${trace(l)}</div></td></tr>`;
      })
      .join("");
    const cards = leads
      .map((l) => {
        const t = dayTime(l.createdAt);
        return `<li class="lead-card" data-q="${searchText(l)}"><div class="lead-card-top"><div><div class="lead-card-title">${esc(l.product || "Product not named")}</div><div class="lbl">${esc(name(l.seller))}</div></div><div class="lbl r">${esc(t.day)}<br>${esc(t.time)}</div></div>${requirementChips(l.requirements)}${leadNotes(l)}<div class="lead-card-close">${closing(l)}</div><div class="lead-card-foot"><div>${buyer(l)}</div><a class="btn" href="${chatHref(l)}">Open chat</a>${trace(l, true)}</div></li>`;
      })
      .join("");
    const options = [`<option value="">All sellers</option>`, ...sellers.list().map((s) => `<option value="${esc(s.config.slug)}"${s.config.slug === filter ? " selected" : ""}>${esc(s.config.name)}</option>`)].join("");
    const dayOpt = (v: string, label: string) => `<option value="${v}"${String(days || "") === v ? " selected" : ""}>${label}</option>`;
    res.send(
      shell(
        filter ? `Leads: ${name(filter)}` : "Leads",
        `<div class="page-head"><div><h1>Leads</h1><p>${plural(leads.length, "verified lead")}${filter ? ` for ${esc(name(filter))}` : ""}${days ? ` in the last ${days} days` : ""}${withTest ? ", test chats included" : ""}, newest first. A lead is saved once the buyer verifies their mobile with an OTP (or gives it on a call).</p></div><a class="btn" href="/admin/leads.csv${esc(qs({ seller: filter, test: withTest ? "1" : undefined }))}">${icon("download", 14)} Download CSV</a></div>
<form method="get" class="toolbar">
  <label class="search">${icon("search", 16)}<input type="search" id="lead-filter" aria-label="Search leads" placeholder="Search buyer, product or mobile"></label>
  <select name="seller" aria-label="Seller" onchange="this.form.submit()">${options}</select>
  <select name="days" aria-label="Date range" onchange="this.form.submit()">${dayOpt("", "Any time")}${dayOpt("7", "Last 7 days")}${dayOpt("30", "Last 30 days")}</select>
  <label class="check push"><input type="checkbox" name="test" value="1"${withTest ? " checked" : ""} onchange="this.form.submit()"> Include test chats${tests ? ` <span class="lbl">(${tests})</span>` : ""}</label>
</form>
${
  rows
    ? `<div class="table-wrap lead-table"><table class="t"><thead><tr><th scope="col">Received</th><th scope="col">Seller</th><th scope="col">Buyer</th><th scope="col">Product</th><th scope="col">Requirement</th><th scope="col">Qty · type · when · city</th><th scope="col"><span class="sr-only">Actions</span></th></tr></thead><tbody>${rows}</tbody></table></div>
<ul class="lead-cards" aria-label="Leads">${cards}</ul>
<p class="empty-filter card empty" hidden>No lead matches that search.</p>`
    : '<div class="card empty">No leads yet.</div>'
}
<script>
(function () {
  var q = document.getElementById("lead-filter"), none = document.querySelector(".empty-filter");
  if (!q) return;
  q.addEventListener("input", function () {
    var v = q.value.trim().toLowerCase(), shown = 0;
    document.querySelectorAll("[data-q]").forEach(function (el) { var hit = !v || el.getAttribute("data-q").indexOf(v) >= 0; el.hidden = !hit; if (hit && el.tagName === "TR") shown++; });
    if (none) none.hidden = shown > 0;
  });
})();
</script>`,
        "leads",
      ),
    );
  });

  /** A link to the chat's session in Langfuse, when tracing is on and the project is known. */
  function sessionLink(langfuseSession: string | null): string {
    const url = langfuseSession && d.tracing ? langfuseSessionUrl(d.tracing, langfuseSession) : null;
    return url ? ` <a class="btn small" href="${esc(url)}" target="_blank" rel="noopener" title="${esc(langfuseSession!)}">Langfuse ↗</a>` : "";
  }

  mountChats(app, { db, sellers, requireAdmin, sameOriginPost, shell: (title, body, active) => shell(title, body, active), fmtIST: (v) => fmtIST(v), sessionLink: (lf) => sessionLink(lf) });
  mountLeadManager(app, { db, sellers, requireAdmin, fmtIST: (v) => fmtIST(v), voiceReady: () => !!config.ELEVENLABS_API_KEY });

  app.get("/admin/transcript/:sessionId", requireAdmin, (req, res) => {
    const id = String(req.params.sessionId);
    const seller = sellers.get(id.split(":")[0]);
    const onlyChat = typeof req.query.chat === "string" ? req.query.chat : null;
    const all = db.transcript(id);
    const rows = onlyChat ? all.filter((t) => t.chatId === onlyChat) : all;
    // A browser's conversations, in order; each is one Langfuse session "<seller>:<chat id>".
    let lastChat: string | null | undefined;
    const lines = rows
      .map((t) => {
        let head = "";
        if (t.chatId !== lastChat) {
          lastChat = t.chatId;
          const lf = t.chatId ? `${id.split(":")[0]}:${t.chatId}` : null;
          head = `<div class="chat-head muted small">${lf ? `Conversation · Langfuse session <code>${esc(lf)}</code>${sessionLink(lf)}` : "Conversation (from before chat ids)"}</div>`;
        }
        return head + render(t);
      })
      .join("");
    function render(t: (typeof all)[number]) {
        const m = t.text.match(/\n\[Shared: (.*)\]$/s);
        const text = m ? t.text.slice(0, m.index) : t.text;
        const shared = m ? [...m[1].matchAll(/(\w+) "([^"]*)"/g)].map((x) => `<span>${esc(x[1])}: ${esc(x[2])}</span>`).join("") : "";
        return `<div class="msg ${t.role}"><div class="meta">${t.role === "buyer" ? "Buyer" : "Assistant"} · ${esc(fmtIST(t.at))}${t.guardrails ? ` · corrected: ${esc(t.guardrails)}` : ""}</div>${esc(text)}${shared ? `<div class="shared">${shared}</div>` : ""}</div>`;
    }
    res.send(
      shell(
        "Chat",
        `<div class="crumb"><a href="/admin/leads">← Leads</a></div><div class="page-head"><div><h1>Chat</h1><p class="muted">${seller ? `${esc(seller.config.name)} · ` : ""}<code>${esc(id)}</code></p></div></div>
<div class="chat">${lines || '<div class="panel empty">No messages.</div>'}</div>`,
        "leads",
      ),
    );
  });
}
