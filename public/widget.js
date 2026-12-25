/*
 * Seller enquiry chat widget. Embed on any page:
 *
 *   <script src="https://YOUR-BOT-HOST/widget.js" defer data-seller="jayshree-machinetools"></script>
 *
 * Renders a chat bubble fixed to the bottom-right corner (or bottom-left, if the seller's
 * widgetPosition is "left" or the tag has data-position="left"), styled for that seller.
 * Styles are isolated in a Shadow DOM. Without data-seller nothing shows until a page calls:
 *
 *   SellerChat.open("seller-slug", { message: "optional first message" })
 *   SellerChat.close()
 *   SellerChat.reset()   // start a new conversation (the header's "New chat" button does the same)
 *   SellerChat.call("seller-slug")   // opens the chat and starts a voice call (when the seller has voice)
 *
 * Voice calls (docs/VOICE.md) happen inside this chat: the header's phone button starts one, the
 * buyer's words and the bot's replies appear in the thread as they are spoken, with the same buttons,
 * product, video and brochure cards and summary. The call runs in this chat's session, so the bot
 * knows what was typed before, and the buyer can keep typing or tapping during the call.
 */
(function () {
  "use strict";
  if (window.SellerChat) return;

  var script = document.currentScript || document.querySelector('script[src*="widget.js"]');
  var ds = (script && script.dataset) || {};
  var API = (ds.api || (script ? new URL(script.src, location.href).origin : "")).replace(/\/$/, "");
  /** Shown when the server answers with a page instead of JSON (a restart after a deploy takes about 30 s). */
  var RESTARTING = "The server is restarting. Please try again in a minute.";
  var DEMO = ds.demo === "true";
  var TTL = 2 * 60 * 60 * 1000;

  var configs = {}; // slug -> config from /api/sellers/:slug
  var current = null; // slug
  var state = null; // per-seller chat state
  var sending = false;
  var voiceOn = {}; // slug -> whether the seller takes voice calls
  var call = null; // the live call: { slug, id, conv, lastTurn, pending, ... }

  function storeKey(slug) {
    return "sellerChat:" + API + ":" + slug;
  }
  function load(slug) {
    var s = null;
    try {
      s = JSON.parse(localStorage.getItem(storeKey(slug)) || "null");
    } catch (e) {
      s = null;
    }
    if (!s || !s.sessionId || Date.now() - (s.updatedAt || 0) > TTL) s = { sessionId: newId(), history: [], askFor: "mobile" };
    return s;
  }
  function persist() {
    if (!current || !state) return;
    state.updatedAt = Date.now();
    state.history = state.history.slice(-40);
    try {
      localStorage.setItem(storeKey(current), JSON.stringify(state));
    } catch (e) {
      /* storage unavailable: chat still works for this page view */
    }
  }
  function newId() {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
    return "s" + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
  }
  function fetchConfig(slug) {
    if (configs[slug]) return Promise.resolve(configs[slug]);
    return fetch(API + "/api/sellers/" + encodeURIComponent(slug))
      .then(function (r) {
        if (!r.ok) throw new Error("Unknown seller");
        return r.json();
      })
      .then(function (c) {
        if (ds.title && slug === ds.seller) c.name = ds.title;
        if (ds.color && slug === ds.seller && /^#[0-9a-f]{6}$/i.test(ds.color)) c.color = ds.color;
        configs[slug] = c;
        return c;
      });
  }

  var host = document.createElement("div");
  host.setAttribute("data-seller-chat", "");
  document.body.appendChild(host);
  var root = host.attachShadow({ mode: "open" });
  // data-bubble="desktop": the page has its own Chat button on phones (the seller site's bottom bar), so the round bubble shows on wider screens only.
  if (ds.bubble === "desktop") host.setAttribute("data-bubble", "desktop");

  var ICON = { mic: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0"/><path d="M12 18v3"/></svg>', send: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M22 2 11 13"/><path d="M22 2 15 22l-4-9-9-4z"/></svg>', micOff: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 9.3V6a3 3 0 0 0-5.7-1.3"/><path d="M9 9v2a3 3 0 0 0 5.1 2.1"/><path d="M17 16.9A7 7 0 0 1 5 11"/><path d="M19 11a7 7 0 0 1-.3 2"/><path d="M12 18v3"/><path d="M3 3l18 18"/></svg>', chat: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/><path d="M8 9h8"/><path d="M8 13h5"/></svg>', down: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>', hang: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10.7 13.3a16 16 0 0 0 3.4 2.6l1.3-1.3a2 2 0 0 1 2.1-.4c.9.3 1.8.6 2.8.7a2 2 0 0 1 1.7 2v3a2 2 0 0 1-2.2 2 19.8 19.8 0 0 1-8.6-3.1 19.4 19.4 0 0 1-3.3-2.7m-2.8-3.6A19.8 19.8 0 0 1 2.1 4.2 2 2 0 0 1 4.1 2h3a2 2 0 0 1 2 1.7c.1 1 .4 1.9.7 2.8a2 2 0 0 1-.5 2.1L8 9.9"/><path d="M22 2 2 22"/></svg>' };
  root.innerHTML =
    "<style>" +
    ":host{all:initial}" +
    "*{box-sizing:border-box;font-family:Inter,system-ui,-apple-system,'Segoe UI',Roboto,'Noto Sans',sans-serif}" +
    "[hidden]{display:none!important}" +
    ".bubble{position:fixed;right:24px;bottom:24px;z-index:2147483000;height:54px;padding:0 20px 0 9px;border:0;border-radius:999px;cursor:pointer;background:#1c1917;color:#fff;box-shadow:0 8px 24px rgba(28,25,23,.18);display:flex;align-items:center;gap:10px;font-size:14px;font-weight:500;transition:transform .15s}" +
    ".bubble:hover{transform:translateY(-1px)}.bubble .ic{width:36px;height:36px;border-radius:50%;background:#fff;color:#1c1917;display:flex;align-items:center;justify-content:center}.bubble svg{width:18px;height:18px}" +
    ".panel{position:fixed;right:24px;bottom:24px;z-index:2147483000;width:384px;max-width:calc(100vw - 32px);height:660px;max-height:calc(100vh - 48px);background:#fff;color:#1c1917;border:1px solid #e7e5e4;border-radius:20px;box-shadow:0 16px 48px rgba(28,25,23,.18);display:none;flex-direction:column;overflow:hidden}" +
    ".panel.open{display:flex}" +
    ".head{background:var(--c);color:#fff;padding:14px 10px 14px 16px;display:flex;align-items:center;gap:10px}" +
    ".head .av{flex:none;width:36px;height:36px;border-radius:10px;background:#fff;color:var(--c);display:flex;align-items:center;justify-content:center;font-weight:700;font-size:13px}" +
    ".head .t{font-weight:600;font-size:14px;flex:1;min-width:0;line-height:1.25}.head .s{font-size:11.5px;opacity:.85;font-weight:400;margin-top:1px}.head .tn,.head .s{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}" +
    ".head .wave{display:flex;gap:2px;align-items:center;height:18px}.head .wave i{width:3px;border-radius:2px;background:rgba(255,255,255,.7);animation:w 1s ease-in-out infinite}" +
    ".head .wave i:nth-child(1){height:8px}.head .wave i:nth-child(2){height:16px;animation-delay:.15s}.head .wave i:nth-child(3){height:11px;animation-delay:.3s}.head .wave i:nth-child(4){height:14px;animation-delay:.45s}" +
    "@keyframes w{0%,100%{transform:scaleY(.5)}50%{transform:scaleY(1)}}" +
    ".head button{width:36px;height:36px;background:transparent;border:0;color:#fff;cursor:pointer;font-size:22px;line-height:1;border-radius:8px;display:flex;align-items:center;justify-content:center}" +
    ".head button:hover{background:rgba(255,255,255,.16)}.head button:disabled{opacity:.45;cursor:default;background:transparent}.head .new svg{width:18px;height:18px}" +
    ".notice{padding:8px 16px;background:#f1f4fa;font-size:11.5px;line-height:1.45;color:#44403c}" +
    ".cbar{display:flex;align-items:center;gap:8px;padding:7px 10px 7px 16px;background:#ecfdf3;border-bottom:1px solid #d1f0dc;color:#166534;font-size:12.5px;font-weight:500}" +
    ".cbar .st{flex:1;min-width:0}" +
    ".cbar button{height:30px;border:1px solid #bfe3cc;background:#fff;color:#1c1917;border-radius:8px;padding:0 10px;font-size:12.5px;cursor:pointer}" +
    ".cbar button.end{background:#d93b3b;border-color:#d93b3b;color:#fff}" +
    ".cbar .dot{width:9px;height:9px;border-radius:50%;background:#a8a29e;flex:none}.cbar .dot.live{background:#22a35a;animation:pulse 1.6s infinite}" +
    "@keyframes pulse{0%{box-shadow:0 0 0 0 rgba(34,163,90,.6)}70%{box-shadow:0 0 0 7px rgba(34,163,90,0)}100%{box-shadow:0 0 0 0 rgba(34,163,90,0)}}" +
    "@media (prefers-reduced-motion:reduce){.cbar .dot.live,.head .wave i{animation:none}}" +
    ".log{flex:1;min-height:0;overflow-y:auto;padding:14px 14px 10px;display:flex;flex-direction:column;gap:10px;background:#fff}" +
    ".m{flex-shrink:0;max-width:86%;padding:9px 12px;border-radius:14px;font-size:13.5px;line-height:1.5;white-space:pre-wrap;word-wrap:break-word}" +
    ".m.bot{background:#f5f5f4;align-self:flex-start;border-bottom-left-radius:4px}" +
    ".m.me{background:var(--c);color:#fff;align-self:flex-end;max-width:82%;border-bottom-right-radius:4px}" +
    ".m .vt{display:flex;gap:4px;align-items:center;font-size:10.5px;opacity:.8;margin-top:4px}.m .vt svg{width:11px;height:11px}" +
    ".m a{color:inherit;text-decoration:underline}" +
    ".m.note{align-self:center;background:transparent;color:#78716c;font-size:12px;padding:2px 6px;text-align:center}" +
    ".m.ok{align-self:center;background:#ecfdf3;color:#166534;font-size:12px;font-weight:500;padding:6px 12px;border-radius:999px;text-align:center}" +
    ".typing{display:inline-flex;gap:4px}.typing i{width:6px;height:6px;border-radius:50%;background:#a8a29e;animation:b 1s infinite}.typing i:nth-child(2){animation-delay:.15s}.typing i:nth-child(3){animation-delay:.3s}" +
    "@keyframes b{0%,80%,100%{opacity:.3}40%{opacity:1}}" +
    ".chips{display:flex;flex-shrink:0;flex-wrap:wrap;gap:6px;align-self:flex-start;max-width:94%;padding-left:2px;margin-top:-2px}" +
    ".chip{min-height:32px;border:1px solid var(--c);border-color:color-mix(in srgb,var(--c) 32%,#fff);color:var(--c);background:#fff;border-radius:999px;padding:5px 12px;font-size:12.5px;font-weight:500;line-height:1.3;cursor:pointer;text-align:left}" +
    ".chips.live .chip:hover{background:var(--c);border-color:var(--c);color:#fff}" +
    ".chips.used .chip{cursor:default;opacity:.45;border-color:#d6d3d1;color:#78716c}" +
    ".chips.used .chip.picked{opacity:1;border-color:var(--c);color:var(--c)}" +
    ".fb{display:flex;flex-shrink:0;gap:2px;align-items:center;align-self:flex-start;margin:0 0 0 4px;font-size:12px;color:#78716c}.fb span{margin-right:4px}" +
    ".fb button{border:0;background:transparent;cursor:pointer;font-size:13px;line-height:1;padding:3px 5px;border-radius:6px;opacity:.45;filter:grayscale(1)}" +
    ".fb button:hover{opacity:.9;background:#f0efed}.fb button.on{opacity:1;filter:none;background:#f0efed}" +
    "form{display:flex;gap:8px;align-items:center;padding:10px 12px 12px;border-top:1px solid #edecea;background:#fff}" +
    "input{flex:1;height:42px;border:1px solid #e7e5e4;border-radius:21px;padding:0 14px;font-size:14px;outline:none;min-width:0;color:#1c1917;background:#fafaf9}" +
    "input:focus{border-color:var(--c);background:#fff}" +
    "form button{flex:none;width:44px;height:44px;border:0;border-radius:50%;background:var(--c);color:#fff;cursor:pointer;display:flex;align-items:center;justify-content:center}" +
    "form button svg{width:18px;height:18px}form button.hang{background:#d93b3b}" +
    "form button:disabled{opacity:.5;cursor:default}" +
    ".hint{font-size:11px;color:#78716c;padding:0 16px 6px;background:#fff}" +
    ":host([data-pos=left]) .bubble,:host([data-pos=left]) .panel{right:auto;left:24px}" +
    ".cards{display:flex;flex-shrink:0;gap:8px;overflow-x:auto;padding:2px 2px 6px;align-self:stretch;scroll-snap-type:x mandatory;scrollbar-width:thin}" +
    ".card{flex:0 0 150px;scroll-snap-align:start;background:#fff;border:1px solid #edecea;border-radius:14px;overflow:hidden;display:flex;flex-direction:column;cursor:pointer;text-align:left;padding:0;font:inherit;color:#1c1917;text-decoration:none}" +
    ".card:hover{border-color:var(--c)}" +
    ".card .th{position:relative;width:100%;height:104px;background:#f5f5f4 center/cover no-repeat;display:flex;align-items:center;justify-content:center}" +
    ".card .th img{width:100%;height:100%;object-fit:cover;display:block}" +
    ".card .play{position:absolute;width:38px;height:38px;border-radius:50%;background:rgba(0,0,0,.6);display:flex;align-items:center;justify-content:center}.card .play svg{width:16px;height:16px;fill:#fff;margin-left:2px}" +
    ".card .pdf{font-weight:700;font-size:15px;color:#b42318;border:2px solid #b42318;border-radius:6px;padding:6px 8px}" +
    ".card .cb{padding:7px 9px 9px;display:flex;flex-direction:column;gap:2px}" +
    ".card .ct{font-size:12.5px;font-weight:600;line-height:1.3;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}" +
    ".card .cs{font-size:11px;color:#78716c;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}" +
    ".card .ca{font-size:11.5px;color:var(--c);font-weight:600;margin-top:2px}" +
    ".sum{flex-shrink:0;align-self:stretch;background:#fff;border:1px solid #edecea;border-top:3px solid var(--c);border-radius:14px;padding:10px 12px;font-size:13px;color:#1c1917}" +
    ".sum h4{margin:0 0 6px;font-size:13px;font-weight:700;color:var(--c)}" +
    ".sum dl{display:grid;grid-template-columns:minmax(80px,auto) 1fr;gap:4px 12px;margin:0}" +
    ".sum dt{color:#78716c;overflow-wrap:anywhere}.sum dd{margin:0;font-weight:600;overflow-wrap:anywhere}" +
    ".sum .n{margin-top:8px;padding-top:7px;border-top:1px solid #f3f2f0;font-size:12px;color:#57534e}" +
    ".lb{position:fixed;inset:0;z-index:2147483001;background:rgba(10,14,20,.88);display:none;align-items:center;justify-content:center;padding:48px 16px 16px}" +
    ".lb.open{display:flex}.lb .lbx{position:absolute;top:10px;right:14px;background:transparent;border:0;color:#fff;font-size:30px;cursor:pointer;line-height:1}" +
    ".lb .lbc{max-width:min(960px,100%);max-height:100%;width:100%;display:flex;flex-direction:column;align-items:center;gap:10px}" +
    ".lb img{max-width:100%;max-height:calc(100vh - 130px);object-fit:contain;border-radius:8px;background:#fff}" +
    ".lb iframe,.lb video{width:100%;aspect-ratio:16/9;max-height:calc(100vh - 130px);border:0;border-radius:8px;background:#000}" +
    ".lb .lbt{color:#fff;font-size:14px;text-align:center}.lb .lbt a{color:#fff}" +
    // The voice screen on a call (like a voice assistant app): one warm orb for every seller, the chat keeps filling behind it.
    ".cbar button.voice{background:#fff4ec;border-color:#f6cdb5;color:#9a3412}" +
    ".vs{position:absolute;inset:0;z-index:5;background:#faf8f5;color:#1c1917;display:flex;flex-direction:column}.vs[hidden]{display:none}" +
    ".vs .vtop{display:flex;align-items:center;gap:10px;padding:14px 10px 0 16px}" +
    ".vs .vav{flex:none;width:30px;height:30px;border-radius:9px;background:#1c1917;color:#fff;display:flex;align-items:center;justify-content:center;font-weight:700;font-size:11px}" +
    ".vs .vname{flex:1;min-width:0;font-size:13px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}" +
    ".vs .vtime{font-size:12.5px;color:#78716c;font-variant-numeric:tabular-nums}" +
    ".vs .vmin{flex:none;width:36px;height:36px;border:0;background:transparent;border-radius:10px;cursor:pointer;color:#57534e;display:flex;align-items:center;justify-content:center}.vs .vmin:hover{background:#efebe6}.vs .vmin svg{width:20px;height:20px}" +
    ".vs .vmid{flex:1;min-height:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:16px;padding:8px 20px}" +
    ".orb{--s:1;--g:0;flex:none;width:168px;height:168px;margin:22px 0;border-radius:50%;position:relative;transform:scale(var(--s));transition:transform .09s linear,filter .5s,opacity .5s;background:radial-gradient(circle at 34% 30%,#ffe3d1 0%,#f8a77c 36%,#ea7650 66%,#d65a3b 100%);box-shadow:0 0 calc(36px + 64px * var(--g)) rgba(234,118,80,calc(.22 + .45 * var(--g)))}" +
    ".orb::after{content:'';position:absolute;inset:0;border-radius:50%;background:conic-gradient(from 0deg,rgba(255,255,255,0) 0deg,rgba(255,255,255,.55) 70deg,rgba(255,255,255,0) 150deg);opacity:0;transition:opacity .4s}" +
    ".orb.connecting{filter:saturate(.55);animation:breathe 2.2s ease-in-out infinite}.orb.thinking::after{opacity:1;animation:spin 1.4s linear infinite}.orb.muted{filter:grayscale(1);opacity:.7}" +
    "@keyframes breathe{0%,100%{opacity:.55}50%{opacity:1}}@keyframes spin{to{transform:rotate(360deg)}}" +
    ".vs .vst{font-size:15px;font-weight:600;color:#44403c}" +
    ".vs .vcap{min-height:66px;max-width:320px;text-align:center;font-size:15px;line-height:1.45;color:#1c1917;overflow-wrap:anywhere}.vs .vcap.me{color:#8a817a}" +
    ".vs .vpills{display:flex;flex-wrap:wrap;justify-content:center;gap:6px;max-width:330px;min-height:32px}" +
    ".vs .vpill{min-height:32px;border:1px solid #e2d9cf;background:#fff;border-radius:999px;padding:5px 12px;font:inherit;font-size:12.5px;font-weight:500;cursor:pointer;color:#1c1917;text-align:left}.vs .vpill:hover{border-color:#ea7650}" +
    ".vs .vpill.info{background:#fff4ec;border-color:#f6cdb5;color:#9a3412}" +
    ".vs .vbot{display:flex;justify-content:center;gap:26px;padding:12px 16px 22px}" +
    ".vs .vctl{display:flex;flex-direction:column;align-items:center;gap:6px;font-size:11.5px;color:#57534e}" +
    ".vs .vbtn{position:relative;width:56px;height:56px;border-radius:50%;border:0;cursor:pointer;background:#efebe6;color:#1c1917;display:flex;align-items:center;justify-content:center}.vs .vbtn:hover{background:#e6dfd7}.vs .vbtn svg{width:22px;height:22px}" +
    ".vs .vbtn.end{background:#d93b3b;color:#fff}.vs .vbtn.end:hover{background:#c22f2f}.vs .vbtn[aria-pressed=true]{background:#1c1917;color:#fff}" +
    ".vs .vbtn .nd{position:absolute;top:5px;right:5px;width:11px;height:11px;border-radius:50%;background:#ea7650;border:2px solid #faf8f5}.vs .vbtn .nd[hidden]{display:none}" +
    "@media (prefers-reduced-motion:reduce){.orb{transform:none!important;transition:none}.orb.connecting,.orb.thinking::after{animation:none}}" +
    "@media (max-width:760px){:host([data-bubble=desktop]) .bubble{display:none}}" +
    "@media (max-width:480px){.panel,:host([data-pos=left]) .panel{left:0;right:0;top:0;bottom:0;width:100vw;max-width:100vw;height:100%;max-height:100%;border-radius:0;border:0}.bubble{right:16px;bottom:16px}:host([data-pos=left]) .bubble{left:16px}}" +
    "</style>" +
    '<button class="bubble" aria-label="Chat with us" aria-expanded="false" hidden><span class="ic"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg></span><span class="bl">Ask our AI assistant</span></button>' +
    '<section class="panel" role="dialog" aria-label="Chat">' +
    '<div class="head"><span class="av" aria-hidden="true"></span><div class="t"></div>' +
    '<span class="wave" aria-hidden="true" hidden><i></i><i></i><i></i><i></i></span>' +
    '<button type="button" class="new" aria-label="Start a new chat" title="New chat"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 3v6h-6"/></svg></button>' +
    '<button type="button" class="x" aria-label="Close chat" title="Close">×</button></div>' +
    '<div class="notice"></div>' +
    '<div class="cbar" role="status" hidden><span class="dot"></span><span class="st"></span><button type="button" class="voice">Voice</button><button type="button" class="mute" aria-pressed="false">Mute</button><button type="button" class="end">End call</button></div>' +
    '<div class="log" role="log" aria-live="polite"></div>' +
    '<div class="hint" hidden></div>' +
    '<form><input aria-label="Type your message" autocomplete="off" maxlength="1000"/><button type="submit" class="go" aria-label="Send"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M22 2 11 13"/><path d="M22 2 15 22l-4-9-9-4z"/></svg></button></form>' +
    '<div class="vs" role="dialog" aria-label="Voice call" hidden>' +
    '<div class="vtop"><span class="vav" aria-hidden="true"></span><span class="vname"></span><span class="vtime" aria-label="Call time">0:00</span><button type="button" class="vmin" aria-label="Show the chat" title="Show the chat">' + ICON.down + "</button></div>" +
    '<div class="vmid"><div class="orb connecting" aria-hidden="true"></div><div class="vst" aria-live="polite">Connecting…</div><div class="vcap"></div><div class="vpills" role="group" aria-label="Replies and shared items"></div></div>' +
    '<div class="vbot"><div class="vctl"><button type="button" class="vbtn vmute" aria-pressed="false" aria-label="Mute">' + ICON.mic + '</button><span class="vml">Mute</span></div>' +
    '<div class="vctl"><button type="button" class="vbtn end vend" aria-label="End call">' + ICON.hang + "</button><span>End</span></div>" +
    '<div class="vctl"><button type="button" class="vbtn vchat" aria-label="Show the chat">' + ICON.chat + '<span class="nd" hidden></span></button><span>Chat</span></div></div>' +
    "</div>" +
    "</section>" +
    '<div class="lb" role="dialog" aria-label="Media viewer"><button type="button" class="lbx" aria-label="Close">×</button><div class="lbc"></div></div>';

  var bubble = root.querySelector(".bubble");
  var panel = root.querySelector(".panel");
  var log = root.querySelector(".log");
  var hint = root.querySelector(".hint");
  var form = root.querySelector("form");
  var input = root.querySelector("input");
  var sendBtn = root.querySelector("form button");
  var titleEl = root.querySelector(".t");
  var newBtn = root.querySelector(".new");
  var avatarEl = root.querySelector(".head .av");
  var waveEl = root.querySelector(".head .wave");
  var noticeEl = root.querySelector(".notice");
  var cbar = root.querySelector(".cbar");
  var cbarDot = root.querySelector(".cbar .dot");
  var cbarStatus = root.querySelector(".cbar .st");
  var muteBtn = root.querySelector(".cbar .mute");
  var endBtn = root.querySelector(".cbar .end");
  var voiceBtn = root.querySelector(".cbar .voice");
  var stageEl = root.querySelector(".vs");
  var orbEl = root.querySelector(".orb");
  var stageStatus = root.querySelector(".vs .vst");
  var stageCap = root.querySelector(".vs .vcap");
  var stagePillsEl = root.querySelector(".vs .vpills");
  var stageTime = root.querySelector(".vs .vtime");
  var stageMute = root.querySelector(".vs .vmute");
  var stageMuteLabel = root.querySelector(".vs .vml");
  var stageDot = root.querySelector(".vs .vchat .nd");
  var lightbox = root.querySelector(".lb");
  var lightboxBody = root.querySelector(".lbc");

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }
  function linkify(text) {
    return escapeHtml(text).replace(/\bhttps?:\/\/[^\s<]+[^\s<.,;:!?)]/g, function (url) {
      return '<a href="' + url + '" target="_blank" rel="noopener noreferrer">' + url + "</a>";
    });
  }
  var VOICE_TAG = '<span class="vt">' + ICON.mic + "Voice</span>";
  /** One message in the thread; `voice` marks the buyer's words heard on a call. */
  function addMsg(who, text, voice) {
    var el = document.createElement("div");
    el.className = "m " + who;
    el.innerHTML = linkify(text) + (voice && who === "me" ? VOICE_TAG : "");
    log.appendChild(el);
    log.scrollTop = log.scrollHeight;
    return el;
  }
  function safeHref(u) {
    try {
      var x = new URL(u);
      return x.protocol === "https:" || x.protocol === "http:" ? x.href : null;
    } catch (e) {
      return null;
    }
  }
  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text) e.textContent = text;
    return e;
  }
  function openLightbox(card) {
    lightboxBody.innerHTML = "";
    var href = safeHref(card.url);
    if (card.type === "image") {
      var img = el("img");
      img.src = safeHref(card.url) || "";
      img.alt = card.title || "";
      img.referrerPolicy = "no-referrer";
      lightboxBody.appendChild(img);
    } else if (card.type === "video") {
      var embed = safeHref(card.embed);
      if (embed && /\.(mp4|webm)(\?|$)/i.test(embed)) {
        var v = el("video");
        v.src = embed;
        v.controls = true;
        v.autoplay = true;
        lightboxBody.appendChild(v);
      } else if (embed) {
        var f = el("iframe");
        f.src = embed;
        f.title = card.title || "Video";
        f.allow = "autoplay; encrypted-media; picture-in-picture; fullscreen";
        f.allowFullscreen = true;
        f.referrerPolicy = "strict-origin-when-cross-origin";
        lightboxBody.appendChild(f);
      }
    }
    var cap = el("div", "lbt", card.title || "");
    if (href) {
      cap.appendChild(document.createTextNode(card.title ? " · " : ""));
      var a = el("a", "", card.type === "video" ? "Open video" : "Open full size");
      a.href = href;
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      cap.appendChild(a);
    }
    lightboxBody.appendChild(cap);
    lightbox.classList.add("open");
  }
  function closeLightbox() {
    lightbox.classList.remove("open");
    lightboxBody.innerHTML = "";
  }
  function cardEl(card) {
    var href = safeHref(card.url);
    if (!href) return null;
    var lightboxable = card.type === "image" || (card.type === "video" && safeHref(card.embed));
    var c;
    if (lightboxable) {
      c = el("button", "card");
      c.type = "button";
      c.addEventListener("click", function () {
        openLightbox(card);
      });
    } else {
      c = el("a", "card");
      c.href = href;
      c.target = "_blank";
      c.rel = "noopener noreferrer";
    }
    var th = el("div", "th");
    var thumb = safeHref(card.thumb);
    if (thumb) {
      var img = el("img");
      img.src = thumb;
      img.alt = "";
      img.loading = "lazy";
      img.referrerPolicy = "no-referrer";
      img.onerror = function () {
        img.remove();
      };
      th.appendChild(img);
    } else if (card.type === "document") {
      th.appendChild(el("span", "pdf", "PDF"));
    }
    if (card.type === "video") {
      var play = el("span", "play");
      play.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5v14l11-7z"/></svg>';
      th.appendChild(play);
    }
    c.appendChild(th);
    var body = el("div", "cb");
    body.appendChild(el("div", "ct", card.title || ""));
    if (card.subtitle) body.appendChild(el("div", "cs", card.subtitle));
    body.appendChild(el("div", "ca", { product: "View product", image: "View photo", video: "Play video", document: "Open PDF" }[card.type] || "Open"));
    c.appendChild(body);
    c.setAttribute("aria-label", ({ product: "Product", image: "Photo", video: "Video", document: "Document" }[card.type] || "") + ": " + (card.title || ""));
    return c;
  }
  function addCards(cards) {
    if (!cards || !cards.length) return;
    var wrap = el("div", "cards");
    cards.forEach(function (card) {
      var c = cardEl(card);
      if (c) wrap.appendChild(c);
    });
    if (!wrap.children.length) return;
    log.appendChild(wrap);
    log.scrollTop = log.scrollHeight;
  }
  /** The enquiry summary card (built by the server from the saved enquiry); text only, never HTML. */
  function addSummary(summary) {
    if (!summary || !summary.rows || !summary.rows.length) return;
    var box = el("div", "sum");
    box.setAttribute("role", "group");
    box.setAttribute("aria-label", "Your enquiry");
    box.appendChild(el("h4", "", "Your enquiry"));
    var dl = el("dl");
    summary.rows.forEach(function (r) {
      dl.appendChild(el("dt", "", String(r.label || "")));
      dl.appendChild(el("dd", "", String(r.value || "")));
    });
    box.appendChild(dl);
    if (summary.note) box.appendChild(el("div", "n", String(summary.note)));
    log.appendChild(box);
    var c = configs[current];
    log.appendChild(el("div", "m ok", "✓ Requirement sent to " + (c ? c.name + "'s" : "our") + " team"));
    log.scrollTop = log.scrollHeight;
  }
  /**
   * "Was this helpful? 👍 👎", once per chat: under the latest enquiry summary (only when the
   * server records feedback). The vote is kept for the chat and sent with that reply's trace.
   */
  function addFeedback(entry) {
    var c = configs[current];
    if (!c || !c.feedback || !entry || !entry.traceId || !entry.summary) return;
    Array.prototype.forEach.call(log.querySelectorAll(".fb"), function (x) { x.remove(); });
    var row = document.createElement("div");
    row.className = "fb";
    row.appendChild(el("span", "", "Was this helpful?"));
    [
      [1, "\uD83D\uDC4D", "Helpful"],
      [-1, "\uD83D\uDC4E", "Not helpful"],
    ].forEach(function (o) {
      var b = document.createElement("button");
      b.type = "button";
      b.textContent = o[1];
      b.title = o[2];
      b.setAttribute("aria-label", o[2]);
      b.setAttribute("aria-pressed", state.vote === o[0] ? "true" : "false");
      if (state.vote === o[0]) b.className = "on";
      b.onclick = function () {
        if (state.vote === o[0]) return;
        state.vote = o[0];
        Array.prototype.forEach.call(row.querySelectorAll("button"), function (x) {
          x.className = "";
          x.setAttribute("aria-pressed", "false");
        });
        b.className = "on";
        b.setAttribute("aria-pressed", "true");
        persist();
        fetch(API + "/api/feedback", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ seller: current, sessionId: state.sessionId, traceId: entry.traceId, value: o[0] }),
        }).catch(function () {
          /* feedback is best-effort */
        });
      };
      row.appendChild(b);
    });
    log.appendChild(row);
    log.scrollTop = log.scrollHeight;
  }

  /**
   * Reply buttons inline in the conversation, right under the bot message that asked. Tapping one
   * sends it as the buyer's answer. Once the buyer replies, the row stays as a greyed-out record
   * with the chosen option highlighted (`picked`). Only the newest row is live.
   */
  function addChips(list, opts) {
    opts = opts || {};
    if (!list || !list.length) return null;
    var row = document.createElement("div");
    row.className = "chips " + (opts.live ? "live" : "used");
    row.setAttribute("role", "group");
    row.setAttribute("aria-label", "Suggested replies");
    list.forEach(function (label) {
      var b = document.createElement("button");
      b.className = "chip" + (opts.picked === label ? " picked" : "");
      b.type = "button";
      b.textContent = label;
      if (opts.live) {
        b.onclick = function () {
          send(opts.prefix ? opts.prefix + label : label, label);
        };
      } else b.disabled = true;
      row.appendChild(b);
    });
    log.appendChild(row);
    log.scrollTop = log.scrollHeight;
    return row;
  }
  /** Retires the live chip row once the buyer answers; returns the option they tapped or typed, if any. */
  function retireChips(text, tapped) {
    var row = log.querySelector(".chips.live");
    if (!row) return null;
    row.className = "chips used";
    var picked = null;
    Array.prototype.forEach.call(row.querySelectorAll(".chip"), function (b) {
      b.disabled = true;
      b.onclick = null;
      if (b.textContent === tapped || (!tapped && b.textContent.toLowerCase() === text.toLowerCase())) {
        b.className = "chip picked";
        picked = b.textContent;
      }
    });
    return picked;
  }

  function greeting(c) {
    // The same opening for every seller (sent by the server): the buyer logs in first, so it asks for the mobile number.
    return c.greeting || "Welcome to " + c.name + ". Please share your 10-digit mobile number to get started.";
  }
  function setAskFor(kind) {
    if (state) state.askFor = kind;
    input.value = "";
    input.type = "text";
    input.removeAttribute("inputmode");
    input.setAttribute("autocomplete", "off");
    input.maxLength = 1000;
    hint.hidden = true;
    if (kind === "mobile") {
      input.type = "tel";
      input.setAttribute("inputmode", "tel");
      input.setAttribute("autocomplete", "tel-national");
      input.maxLength = 14;
      input.placeholder = "10-digit mobile number";
    } else if (kind === "otp") {
      input.setAttribute("inputmode", "numeric");
      input.setAttribute("autocomplete", "one-time-code");
      input.maxLength = 8;
      input.placeholder = "Enter the OTP";
      if (DEMO || configs[current] && configs[current].demo) {
        hint.textContent = "Demo mode: the OTP is 12345";
        hint.hidden = false;
      }
    } else if (kind === "name") {
      input.setAttribute("autocomplete", "name");
      input.maxLength = 100;
      input.placeholder = "Your name";
    } else {
      input.placeholder = current && voiceOn[current] ? "Tap the mic or type your message" : "Type your message…";
    }
    updateGo();
  }

  function render() {
    var c = configs[current];
    root.host.style.setProperty("--c", c.color || "#0b5cad");
    root.host.setAttribute("data-pos", (ds.position || c.position) === "left" ? "left" : "right");
    titleEl.innerHTML = '<div class="tn"></div><div class="s"></div>';
    titleEl.querySelector(".tn").textContent = c.name;
    titleEl.title = c.name;
    avatarEl.textContent = initials(c.name);
    noticeEl.textContent = "You're talking to " + c.name + "'s AI assistant. Our team confirms price, freight and delivery.";
    bubble.setAttribute("aria-label", "Ask " + c.name + "'s AI assistant");
    headLine();
    log.innerHTML = "";
    addMsg("bot", greeting(c));
    var last = state.history.length - 1;
    var lastSummary = -1;
    state.history.forEach(function (h, i) {
      if (h.summary) lastSummary = i;
    });
    state.history.forEach(function (h, i) {
      if (h.text) addMsg(h.who, h.text, h.voice);
      addCards(h.cards);
      addSummary(h.summary);
      // Older saved chats kept the last options only in state.chips.
      var rowChips = h.chips || (i === last && h.who === "bot" ? state.chips : null);
      if (rowChips) addChips(rowChips, i === last && state.chips ? { live: true } : { picked: h.picked });
      if (i === lastSummary) addFeedback(h);
    });
    setAskFor(state.askFor);
  }

  function fetchVoice(slug) {
    if (slug in voiceOn) return;
    voiceOn[slug] = false;
    fetch(API + "/api/voice/" + encodeURIComponent(slug))
      .then(function (r) {
        return r.ok ? r.json() : null;
      })
      .then(function (j) {
        voiceOn[slug] = !!(j && j.enabled);
        if (slug === current) {
          headLine();
          updateGo();
        }
      })
      .catch(function () {});
  }

  function select(slug) {
    if (call && call.slug !== slug) endCall();
    fetchVoice(slug);
    return fetchConfig(slug).then(function () {
      if (current !== slug) {
        persist();
        current = slug;
        state = load(slug);
      }
      if (!panel.classList.contains("open")) bubble.hidden = false;
      render();
    });
  }

  function initials(name) {
    var w = String(name || "").replace(/[^A-Za-z0-9 ]+/g, " ").trim().split(/\s+/).filter(Boolean);
    return ((w[0] || "?").charAt(0) + (w[1] ? w[1].charAt(0) : "")).toUpperCase();
  }
  /** The header's second line: what this assistant does (or the call's state). */
  function headLine(text) {
    var sub = titleEl.querySelector(".s");
    if (!sub) return;
    sub.textContent = text || (voiceOn[current] ? "AI sales assistant · voice and chat" : "AI sales assistant · answers from our catalogue");
  }
  /** The round button beside the message box: mic (start a call) when it's empty, send when there's text, end on a call. */
  function updateGo() {
    var typed = !!input.value.trim();
    var mode = typed ? "send" : call ? "hang" : current && voiceOn[current] ? "mic" : "send";
    if (call) input.placeholder = "Speak, or type here…";
    if (sendBtn.getAttribute("data-mode") === mode) return;
    sendBtn.setAttribute("data-mode", mode);
    sendBtn.className = "go" + (mode === "hang" ? " hang" : "");
    sendBtn.innerHTML = ICON[mode];
    var label = { send: "Send", mic: "Talk to us: start a voice call", hang: "End call" }[mode];
    sendBtn.setAttribute("aria-label", label);
    sendBtn.title = label;
  }

  function openPanel() {
    panel.classList.add("open");
    bubble.hidden = true;
    bubble.setAttribute("aria-expanded", "true");
    input.focus();
  }
  function closePanel() {
    panel.classList.remove("open");
    if (current) bubble.hidden = false;
    bubble.setAttribute("aria-expanded", "false");
  }

  function send(text, tapped) {
    text = (text || "").trim();
    if (!text || sending || !current) return;
    if (call) {
      // On a call, a typed message or a tapped button goes through the call as the buyer's words.
      if (call.conv) callSay(text, tapped);
      return;
    }
    sending = true;
    sendBtn.disabled = true;
    newBtn.disabled = true;
    var picked = retireChips(text, tapped);
    var prev = state.history[state.history.length - 1];
    if (picked && prev && prev.who === "bot" && prev.chips) prev.picked = picked;
    state.chips = null;
    var seller = current;
    var display = state.askFor === "otp" ? "•".repeat(Math.min(text.length, 8)) : text;
    addMsg("me", display);
    state.history.push({ who: "me", text: display });
    setAskFor(null);
    var botEl = addMsg("bot", "");
    botEl.innerHTML = '<span class="typing"><i></i><i></i><i></i></span>';
    var reply = "";
    var replyCards = null;
    var replyChips = null;
    var replyTrace = null;
    var replySummary = null;

    fetch(API + "/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ seller: seller, sessionId: state.sessionId, message: text, pageUrl: location.href }),
    })
      .then(function (res) {
        if (!res.ok || !res.body) {
          return res.json().then(
            function (j) {
              throw new Error(j.error || "Request failed");
            },
            function () {
              throw new Error(RESTARTING);
            },
          );
        }
        var reader = res.body.getReader();
        var decoder = new TextDecoder();
        var buf = "";
        function pump() {
          return reader.read().then(function (r) {
            if (r.done) return;
            buf += decoder.decode(r.value, { stream: true });
            var parts = buf.split("\n\n");
            buf = parts.pop();
            parts.forEach(handleEvent);
            return pump();
          });
        }
        function handleEvent(raw) {
          var ev = "message";
          var data = "";
          raw.split("\n").forEach(function (line) {
            if (line.indexOf("event: ") === 0) ev = line.slice(7);
            else if (line.indexOf("data: ") === 0) data += line.slice(6);
          });
          var payload = {};
          try {
            payload = JSON.parse(data || "{}");
          } catch (e) {
            return;
          }
          if (ev === "session" && payload.sessionId) state.sessionId = payload.sessionId;
          else if (ev === "text") {
            reply += payload.text;
            botEl.innerHTML = linkify(reply.replace(/^\s+/, ""));
            log.scrollTop = log.scrollHeight;
          } else if (ev === "cards") replyCards = payload.cards || null;
          else if (ev === "trace") replyTrace = payload.traceId || null;
          else if (ev === "summary") replySummary = payload.summary || null;
          else if (ev === "ui") {
            state.askFor = payload.askFor || null;
            replyChips = payload.chips && payload.chips.length ? payload.chips : null;
          }
          else if (ev === "error") throw new Error(payload.error);
        }
        return pump();
      })
      .catch(function (err) {
        reply = reply || (err && err.message) || "Sorry, something went wrong. Please try again.";
      })
      .then(function () {
        reply = reply.trim() || "Sorry, something went wrong. Please try again.";
        botEl.innerHTML = linkify(reply);
        addCards(replyCards);
        addSummary(replySummary);
        var entry = { who: "bot", text: reply };
        if (replyCards) entry.cards = replyCards;
        if (replySummary) entry.summary = replySummary;
        if (replyChips) entry.chips = replyChips;
        if (replyTrace) entry.traceId = replyTrace;
        state.history.push(entry);
        state.chips = replyChips;
        addChips(replyChips, { live: true });
        addFeedback(entry);
        sending = false;
        sendBtn.disabled = false;
        newBtn.disabled = false;
        setAskFor(state.askFor);
        persist();
        input.focus();
      });
  }

  // ---- voice calls inside the chat ----

  function addNote(text) {
    addMsg("note", text);
    state.history.push({ who: "note", text: text });
    persist();
  }
  function setCallUi(text, live) {
    cbar.hidden = false;
    noticeEl.hidden = true;
    waveEl.hidden = !live;
    cbarStatus.textContent = text;
    cbarDot.className = "dot" + (live ? " live" : "");
    headLine(live ? "On a voice call · " + (/speaking/.test(text) ? "speaking" : "listening") : "Connecting the call…");
  }
  function loadSdk() {
    if (window.ElevenLabsClient) return Promise.resolve(window.ElevenLabsClient);
    return new Promise(function (resolve, reject) {
      var s = document.createElement("script");
      s.src = API + "/vendor/elevenlabs-client.js";
      s.onload = function () {
        window.ElevenLabsClient ? resolve(window.ElevenLabsClient) : reject(new Error("The call could not be started."));
      };
      s.onerror = function () {
        reject(new Error("The call could not be started."));
      };
      document.head.appendChild(s);
    });
  }
  /**
   * The call ended: why (when the buyer didn't end it), and its ElevenLabs conversation id, so the
   * server logs ElevenLabs' timings for each turn. Once per call.
   */
  function reportEnd(me, d) {
    if (me.reported) return;
    me.reported = true;
    d = d || {};
    var conv = "";
    try {
      conv = (me.conv && me.conv.getId && me.conv.getId()) || "";
    } catch (e) {}
    fetch(API + "/api/voice/" + encodeURIComponent(me.slug) + "/ended", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId: me.id, conversationId: conv, reason: d.reason || "user", message: d.message || "", closeCode: d.closeCode || 0, closeReason: d.closeReason || "", context: (d.context && (d.context.reason || d.context.type)) || "" }),
      keepalive: true,
    }).catch(function () {});
  }

  /** Starts a voice call in this chat: the same session, so the bot carries on from what was typed. */
  function startCall() {
    if (call || sending || !current || !state || !voiceOn[current]) return;
    var me = { slug: current, id: null, conv: null, lastTurn: -1, lastSeq: -1, pending: null, skipAgentUntil: 0, poll: null, muted: false, ended: false };
    call = me;
    openPanel();
    newBtn.disabled = true;
    muteBtn.textContent = "Mute";
    setCallUi("Starting the call…", false);
    stageCap.textContent = "";
    stageCap.className = "vcap";
    stagePillsEl.innerHTML = "";
    stageTime.textContent = "0:00";
    syncMute();
    setStage("connecting");
    showStage();
    setAskFor(null);
    updateGo();
    addNote("Voice call started");
    fetch(API + "/api/voice/" + encodeURIComponent(me.slug) + "/session", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chatSessionId: state.sessionId }),
    })
      .then(function (r) {
        return r.json().then(
          function (j) {
            if (!r.ok) throw new Error(j.error || "The call could not be started.");
            return j;
          },
          function () {
            // Not JSON: the host's own error page, e.g. while the server restarts after a deploy.
            throw new Error(RESTARTING);
          },
        );
      })
      .then(function (s) {
        if (call !== me) return null;
        me.id = s.sessionId;
        return loadSdk().then(function (sdk) {
          if (call !== me) return null;
          return sdk.Conversation.startSession({
            signedUrl: s.signedUrl,
            // Fills "Call id: {{session_id}}" in the agent's system prompt, so each turn finds this chat.
            dynamicVariables: { session_id: s.sessionId },
            onConnect: function () {
              if (call !== me) return;
              setCallUi("On the call · listening", true);
              setStage("listening");
              startClock();
              pollCall(me);
            },
            onDisconnect: function (d) {
              if (d && d.reason !== "user") {
                var why = d.message || d.closeReason || (d.context && d.context.reason) || "";
                if (why && !me.ended) addNote("The call ended: " + why);
              }
              reportEnd(me, d);
              callEnded(me);
            },
            onError: function (msg) {
              if (!me.ended) addNote(typeof msg === "string" ? msg : "Something went wrong with the call.");
            },
            onModeChange: function (m) {
              if (call !== me) return;
              var speaking = !!(m && m.mode === "speaking");
              if (me.conv) setCallUi(speaking ? "On the call · speaking" : "On the call · listening", true);
              if (speaking && stage.mode !== "speaking") captionAgentStart();
              if (!speaking && stage.mode === "speaking") captionFinish();
              // Listening after the agent spoke (or on connect); "thinking" lasts from the buyer's words until it speaks.
              if (speaking) setStage("speaking");
              else if (stage.mode !== "thinking") setStage("listening");
            },
            onAudioAlignmentPlayback: function (p) {
              if (call === me) captionAligned(p && p.alignment);
            },
            onInterruption: function () {
              if (call !== me) return;
              captionFinish();
              setStage("listening");
            },
            onMessage: function (p) {
              if (me.ended || !p || !p.message) return;
              if (p.role === "user" || p.source === "user") {
                // A silence comes as "..." : not an answer, so the buttons stay.
                if (!hasWords(p.message)) return;
                // A tapped button or typed words already shown (the call may echo them back as a transcript).
                if (me.lastSent && sameWords(me.lastSent.text, p.message) && Date.now() - me.lastSent.at < 8000) return void (me.lastSent = null);
                // Words the turn already answered, transcribed late (shown with the turn, in order).
                if (lateEcho(me, p.message)) return;
                // The reply already started (no interruption): this is the turn's own words, transcribed
                // late. Shown before the reply, without stopping it.
                var speaking = stage.mode === "speaking" && (me.pending || (me.turnEntry && me.turnEl ? { el: me.turnEl, entry: me.turnEntry } : null));
                if (speaking) return void heardBefore(me, p.message, speaking);
                heard(me, p.message);
              } else agentSaid(me, p.message);
            },
          });
        });
      })
      .then(function (conv) {
        if (!conv) return;
        if (call !== me) return void conv.endSession().catch(function () {});
        me.conv = conv;
      })
      .catch(function (err) {
        if (me.ended) return;
        addNote((err && err.message) || "The call could not be started.");
        if (err && /permission|denied|NotAllowed/i.test(String(err.name || err.message))) addNote("Please allow the microphone to talk to us.");
        callEnded(me);
      });
  }


  // ---- the voice screen: an orb that follows the voices, one status word, the words as a caption ----
  // The thread behind it keeps filling as the call goes (addMsg, addCards, addSummary, addChips).
  var stage = { mode: "connecting", vol: 0, raf: 0, clock: 0, startedAt: 0, capTimer: 0, capWords: null, capStartedAt: 0, aligned: false, think: 0 };
  var STAGE_WORD = { connecting: "Connecting…", listening: "Listening", thinking: "Thinking…", speaking: "Speaking" };

  function stageShown() {
    return !!call && !stageEl.hidden;
  }
  function showStage() {
    if (!call) return;
    var c = configs[call.slug];
    root.querySelector(".vs .vname").textContent = c ? c.name : "";
    root.querySelector(".vs .vav").textContent = c ? initials(c.name) : "";
    stageEl.hidden = false;
    stageDot.hidden = true;
    startOrb();
    root.querySelector(".vs .vend").focus();
  }
  /** Shows the chat thread (the call goes on; the bar's Voice button comes back here). */
  function hideStage(scrollTo) {
    stageEl.hidden = true;
    stopOrb();
    if (scrollTo) scrollTo.scrollIntoView({ block: "start" });
    else log.scrollTop = log.scrollHeight;
    if (call) input.focus();
  }
  function setStage(mode) {
    if (mode) stage.mode = mode;
    var muted = !!(call && call.muted);
    orbEl.className = "orb " + stage.mode + (muted ? " muted" : "");
    stageStatus.textContent = muted && stage.mode !== "speaking" && stage.mode !== "connecting" ? "Muted" : STAGE_WORD[stage.mode];
  }
  /** The orb follows the buyer's voice while listening and the agent's while speaking (the SDK's levels, eased). */
  function orbFrame() {
    stage.raf = 0;
    if (!stageShown()) return;
    var v = 0;
    try {
      var conv = call.conv;
      if (conv && stage.mode === "speaking") v = conv.getOutputVolume();
      else if (conv && stage.mode === "listening" && !call.muted) v = conv.getInputVolume();
    } catch (e) {}
    v = Math.min(1, Math.max(0, (Number(v) || 0) * 2.4));
    stage.vol += (v - stage.vol) * (v > stage.vol ? 0.35 : 0.12);
    orbEl.style.setProperty("--s", (1 + stage.vol * 0.26).toFixed(3));
    orbEl.style.setProperty("--g", stage.vol.toFixed(3));
    stage.raf = requestAnimationFrame(orbFrame);
  }
  function startOrb() {
    if (!stage.raf) stage.raf = requestAnimationFrame(orbFrame);
  }
  function stopOrb() {
    if (stage.raf) cancelAnimationFrame(stage.raf);
    stage.raf = 0;
    stage.vol = 0;
    orbEl.style.setProperty("--s", "1");
    orbEl.style.setProperty("--g", "0");
  }
  function startClock() {
    stage.startedAt = Date.now();
    clearInterval(stage.clock);
    var tick = function () {
      var t = Math.floor((Date.now() - stage.startedAt) / 1000);
      stageTime.textContent = Math.floor(t / 60) + ":" + String(t % 60).padStart(2, "0");
    };
    tick();
    stage.clock = setInterval(tick, 1000);
  }
  /** The newest words only: about the last three lines. */
  function capTail(text) {
    if (text.length <= 150) return text;
    var cut = text.slice(text.length - 150);
    var sp = cut.indexOf(" ");
    return "…" + (sp > 0 ? cut.slice(sp + 1) : cut);
  }
  function clearCaption() {
    clearInterval(stage.capTimer);
    stage.capTimer = 0;
    stage.capWords = null;
    stage.aligned = false;
    stage.al = newTimeline();
  }
  /** The buyer's words, shown in grey until the agent answers. */
  function captionMe(text) {
    clearCaption();
    stageCap.className = "vcap me";
    stageCap.textContent = capTail(text);
  }
  /**
   * The agent's caption: exactly the words being spoken, as they are spoken.
   * Audio chunks come with each character's time inside the chunk (onAudioAlignmentPlayback); they play
   * one after another, so each chunk is queued after the previous one ends (timings never overlap).
   * What has been spoken is counted in whole words, and those words are shown from the agent's own
   * message (what the call says, filler and options included) once it arrives, else from the audio's
   * characters. The written reply (with digits, without the options) goes to the chat thread, never here.
   */
  function newTimeline() {
    return { text: "", times: [], end: 0 };
  }
  stage.al = newTimeline();
  stage.said = "";
  /** A new agent reply starts: its words appear as they are spoken. */
  function captionAgentStart() {
    // The reply's message can arrive just before its audio starts: keep it.
    var keep = stage.said && Date.now() - stage.capStartedAt < 2500;
    clearCaption();
    if (!keep) stage.said = "";
    stageCap.className = "vcap";
    stageCap.textContent = "";
    if (keep) startPaced();
  }
  function wordList(text) {
    return String(text || "").split(/\s+/).filter(Boolean);
  }
  /** How many whole words of the audio's text have finished playing by `now`. */
  function wordsSpoken(al, now) {
    var n = 0;
    while (n < al.times.length && al.times[n] <= now) n++;
    var played = al.text.slice(0, n);
    var words = wordList(played).length;
    // The last word counts once the character after it (a space) has played, or the audio is over.
    if (words && n < al.text.length && !/\s/.test(al.text.charAt(n)) && !/\s$/.test(played)) words--;
    if (n >= al.text.length && now < al.end && !/\s$/.test(played) && words) words--;
    return words;
  }
  function renderAligned() {
    var al = stage.al;
    var now = Date.now();
    var said = wordList(stage.said);
    var heard = wordList(al.text);
    var src = said.length >= heard.length ? said : heard;
    // Between chunks (the filler, then the reply) everything queued so far has played; the full
    // message shows only when the reply is over (captionFinish).
    var k = now >= al.end ? heard.length : wordsSpoken(al, now);
    stageCap.textContent = capTail(src.slice(0, k).join(" "));
    if (now >= al.end + 400 && stage.capTimer) {
      clearInterval(stage.capTimer);
      stage.capTimer = 0;
    }
  }
  /** Without audio timings: the agent's message at a speaking pace (about three words a second). */
  function startPaced() {
    clearInterval(stage.capTimer);
    var words = wordList(stage.said);
    var n = 0;
    stage.capWords = words;
    var tick = function () {
      if (stage.aligned) return;
      n = Math.min(words.length, n + 1);
      stageCap.textContent = capTail(words.slice(0, n).join(" "));
      if (n >= words.length) {
        clearInterval(stage.capTimer);
        stage.capTimer = 0;
      }
    };
    tick();
    stage.capTimer = setInterval(tick, 320);
  }
  /** The agent's message (onMessage): the words the call speaks for this reply. */
  function captionAgent(text) {
    text = String(text || "").trim();
    if (!text) return;
    stage.said = text;
    stage.capStartedAt = Date.now();
    stageCap.className = "vcap";
    if (stage.aligned) return renderAligned();
    startPaced();
  }
  /** One audio chunk as it starts playing: queued after the previous chunk (not sent on WebRTC). */
  function captionAligned(a) {
    if (!a || !a.chars || !a.chars.length) return;
    var al = stage.al;
    if (!stage.aligned) {
      clearInterval(stage.capTimer);
      stage.capTimer = 0;
      stage.aligned = true;
    }
    var now = Date.now();
    var base = Math.max(now, al.end);
    var starts = a.char_start_times_ms || [];
    var durs = a.char_durations_ms || [];
    var last = 0;
    a.chars.forEach(function (ch, i) {
      var t = Math.max(0, Number(starts[i]) || 0);
      al.text += ch;
      al.times.push(base + t);
      last = Math.max(last, t + (Number(durs[i]) || 0));
    });
    al.end = base + last;
    stageCap.className = "vcap";
    if (!stage.capTimer) stage.capTimer = setInterval(renderAligned, 80);
    renderAligned();
  }
  /** The reply finished or was cut off: what it said in full. */
  function captionFinish() {
    clearInterval(stage.capTimer);
    stage.capTimer = 0;
    var text = stage.said || (stage.capWords ? stage.capWords.join(" ") : "") || stage.al.text;
    if (text) stageCap.textContent = capTail(wordList(text).join(" "));
    stage.capWords = null;
  }
  /** This turn's buttons (tap to answer) and what landed in the chat (cards, summary): a tap opens it there. */
  function stagePills(ui, where) {
    stagePillsEl.innerHTML = "";
    (ui.chips || []).forEach(function (label) {
      var b = el("button", "vpill", label);
      b.type = "button";
      b.onclick = function () {
        stagePillsEl.innerHTML = "";
        send(label, label);
      };
      stagePillsEl.appendChild(b);
    });
    var info = function (text, target) {
      var b = el("button", "vpill info", text);
      b.type = "button";
      b.onclick = function () {
        hideStage(target);
      };
      stagePillsEl.appendChild(b);
    };
    var cards = ui.cards || [];
    if (cards.length) {
      var docs = cards.filter(function (c) { return c.type === "document"; }).length;
      var what = docs === cards.length ? (cards.length === 1 ? cards[0].title || "1 document" : cards.length + " documents") : cards.length === 1 ? "1 item" : cards.length + " items";
      info(what + " shared · View", where.cards);
    }
    if (ui.summary) info("Your enquiry summary · View", where.summary);
    if ((cards.length || ui.summary || (ui.chips && ui.chips.length)) && !stageEl.hidden) stageDot.hidden = false;
  }

  /** Letters or digits in any script: "..." (a silence on the call) has none. */
  function hasWords(text) {
    return /[\p{L}\p{N}]/u.test(String(text || ""));
  }
  function wordsOf(text) {
    return String(text || "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  }
  function sameWords(a, b) {
    return wordsOf(a) === wordsOf(b);
  }
  /** The buyer's words, heard on the call (or typed or tapped during it). */
  function heard(me, text, tapped, typed) {
    if (current !== me.slug) return;
    var picked = retireChips(text, tapped);
    var prev = state.history[state.history.length - 1];
    if (picked && prev && prev.who === "bot" && prev.chips) prev.picked = picked;
    state.chips = null;
    var spoken = !tapped && !typed;
    var mine = spoken ? { who: "me", text: text, voice: true } : { who: "me", text: text };
    Object.defineProperty(mine, "el", { value: addMsg("me", text, spoken), enumerable: false, writable: true });
    state.history.push(mine);
    me.turnHeard = null;
    me.pending = null;
    me.skipAgentUntil = 0;
    me.turnAnswered = true;
    // The last few things the buyer said, for telling a late turn's buttons from the current ones.
    me.heardLog = (me.heardLog || []).concat(wordsOf(text)).slice(-6);
    persist();
    // Answered: the buttons go (the next turn brings its own).
    stagePillsEl.innerHTML = "";
    captionMe(text);
    setStage("thinking");
    // If no reply comes (a dropped turn), back to listening.
    clearTimeout(stage.think);
    stage.think = setTimeout(function () {
      if (call === me && stage.mode === "thinking") setStage("listening");
    }, 15000);
  }
  function callSay(text, tapped) {
    try {
      call.conv.sendUserMessage(text);
    } catch (e) {
      return;
    }
    call.lastSent = { text: text, at: Date.now() };
    input.value = "";
    heard(call, text, tapped, true);
    updateGo();
  }
  /** The server's fillers (src/voice.ts FILLERS) and the older "Ji." / "Okay.", said alone. */
  var FILLER_ONLY = /^\s*(?:ji|okay|ok|sure|right|achha)?[,.…\s]*(?:ek second|dekhta hoon|ek pal|one moment|let me check|one second)?[.…\s]*$/i;
  /** What the agent said, as the call transcribed it: shown at once, replaced by the written reply when its turn's details arrive. */
  function agentSaid(me, text) {
    if (current !== me.slug) return;
    // Only the short filler ("Ji, ek second.", "Sure, one moment.") said while a reply was on its way (the buyer went on talking): not a reply.
    if (FILLER_ONLY.test(text)) return;
    if (call === me) captionAgent(text);
    if (me.skipAgentUntil && Date.now() < me.skipAgentUntil) {
      // This turn's written reply is already in the thread.
      me.skipAgentUntil = 0;
      return;
    }
    var entry = { who: "bot", text: text, voice: true };
    var el = addMsg("bot", text);
    state.history.push(entry);
    me.pending = { el: el, entry: entry };
    persist();
  }
  /** The buyer's words for a turn are the server's `heard`; a transcript that repeats them shortly after is dropped. */
  function contains(all, part) {
    var a = " " + wordsOf(all) + " ";
    var b = wordsOf(part);
    return !!b && a.indexOf(" " + b + " ") >= 0;
  }
  function lateEcho(me, text) {
    return !!(me.turnHeard && Date.now() - me.turnHeardAt < 8000 && contains(me.turnHeard, text));
  }
  /**
   * One buyer bubble per call turn, right before the turn's reply, with the words the server heard: a
   * transcript that came after the reply started, or in two pieces (a pause), is merged and moved there.
   */
  function placeHeard(me, heardText, entry) {
    if (!heardText || !entry) return;
    var h = state.history;
    var at = h.indexOf(entry);
    if (at < 0) return;
    var from = at;
    while (from > 0 && h[from - 1].who !== "bot") from--;
    var mine = [];
    for (var i = from; i < h.length; i++) {
      if (i === at || h[i].who !== "me") continue;
      if (i > at && !(h[i].voice && contains(heardText, h[i].text))) continue;
      // Typed or tapped words are shown as sent: leave the turn as it is.
      if (!h[i].voice) return;
      mine.push(h[i]);
    }
    // The pieces as shown, joined; the server's words when they say more (a piece not transcribed yet).
    var joined = mine.map(function (m) { return m.text; }).join(" ");
    var text = !joined ? heardText : contains(joined, heardText) || !contains(heardText, joined) ? joined : heardText;
    var ok = mine.length === 1 && h.indexOf(mine[0]) === at - 1 && mine[0].text === text;
    me.turnHeard = text;
    me.turnHeardAt = Date.now();
    if (ok) return;
    mine.forEach(function (m) {
      h.splice(h.indexOf(m), 1);
      if (m.el && m.el.parentNode) m.el.parentNode.removeChild(m.el);
    });
    var one = { who: "me", text: text, voice: true };
    h.splice(h.indexOf(entry), 0, one);
    var el = document.createElement("div");
    el.className = "m me";
    el.innerHTML = linkify(text) + VOICE_TAG;
    if (me.turnEl && me.turnEl.parentNode === log) log.insertBefore(el, me.turnEl);
    else log.appendChild(el);
    Object.defineProperty(one, "el", { value: el, enumerable: false, writable: true });
  }
  function heardBefore(me, text, pending) {
    if (current !== me.slug) return;
    var mine = { who: "me", text: text, voice: true };
    var el = document.createElement("div");
    el.className = "m me";
    el.innerHTML = linkify(text) + VOICE_TAG;
    if (pending.el && pending.el.parentNode === log) log.insertBefore(el, pending.el);
    else log.appendChild(el);
    Object.defineProperty(mine, "el", { value: el, enumerable: false, writable: true });
    var i = state.history.indexOf(pending.entry);
    state.history.splice(i < 0 ? state.history.length : i, 0, mine);
    me.heardLog = (me.heardLog || []).concat(wordsOf(text)).slice(-6);
    persist();
  }
  /** A turn's details from the server, if newer than what the page has. */
  function applyUi(me, ui) {
    if (!ui || current !== me.slug) return;
    var seq = typeof ui.seq === "number" ? ui.seq : ui.turn * 2 + 1;
    if (seq <= me.lastSeq) return;
    var update = ui.turn === me.lastTurn;
    me.lastSeq = seq;
    me.lastTurn = ui.turn;
    showTurn(me, ui, update);
  }
  function uiUrl(me) {
    return API + "/api/voice/" + encodeURIComponent(me.slug) + "/ui?sessionId=" + encodeURIComponent(me.id);
  }
  /** The latest turn's written reply, buttons, cards and summary (the server keeps them for the call). */
  function refreshCall(me) {
    if (!me.id) return;
    fetch(uiUrl(me))
      .then(function (r) {
        return r.ok ? r.json() : null;
      })
      .then(function (j) {
        applyUi(me, j && j.ui);
      })
      .catch(function () {});
  }
  /**
   * During the call: asks for anything newer than what the page has; the server answers the moment a
   * turn's buttons are spoken (or after 15 s with nothing), and the page asks again straight away.
   */
  function pollCall(me) {
    if (me.ended || !me.id || me.polling) return;
    me.polling = true;
    var waits = false;
    fetch(uiUrl(me) + "&after=" + me.lastSeq)
      .then(function (r) {
        return r.ok ? r.json() : null;
      })
      .then(function (j) {
        waits = !!(j && j.longPoll);
        if (!me.ended) applyUi(me, j && j.ui);
      })
      .catch(function () {})
      .then(function () {
        me.polling = false;
        // A server that doesn't wait (an older one, or an error): every 1.2 s, as before.
        if (!me.ended) me.poll = setTimeout(function () {
          pollCall(me);
        }, waits ? 0 : 1200);
      });
  }
  /**
   * A turn's details: first while it runs (its reply so far and buttons, the moment they are spoken),
   * then complete (`update`: the same turn again, with its cards and summary).
   */
  function showTurn(me, ui, update) {
    var entry;
    if (update && me.turnEntry) {
      entry = me.turnEntry;
      if (ui.reply && ui.reply !== entry.text) {
        if (me.turnEl) me.turnEl.innerHTML = linkify(ui.reply);
        else me.turnEl = addMsg("bot", ui.reply);
        entry.text = ui.reply;
      }
    } else if (me.pending) {
      entry = me.pending.entry;
      me.turnEl = me.pending.el;
      if (ui.reply) {
        me.pending.el.innerHTML = linkify(ui.reply);
        entry.text = ui.reply;
      }
      me.pending = null;
    } else {
      entry = { who: "bot", text: ui.reply || "", voice: true };
      me.turnEl = entry.text ? addMsg("bot", entry.text) : null;
      state.history.push(entry);
      me.skipAgentUntil = Date.now() + 10000;
    }
    if (!update) me.turnAnswered = false;
    me.turnEntry = entry;
    // The buyer's words for this turn, once, right before the reply.
    if (ui.heard) placeHeard(me, ui.heard, entry);
    // The caption is what the call says (captionAgent); the written reply only goes to the thread.
    var where = {};
    if (ui.cards && ui.cards.length) {
      entry.cards = ui.cards;
      var n0 = log.children.length;
      addCards(ui.cards);
      where.cards = log.children.length > n0 ? log.children[n0] : null;
    }
    if (ui.summary) {
      entry.summary = ui.summary;
      var before = log.children.length;
      addSummary(ui.summary);
      where.summary = log.children.length > before ? log.children[before] : null;
    }
    // The buyer already answered by voice before this turn's buttons arrived: don't offer them again.
    // (Only when the turn clearly answered something said before the latest words; a transcript that
    // doesn't match anything never hides the buttons.)
    var stale = false;
    if (ui.heard && me.heardLog && me.heardLog.length > 1) {
      var said = wordsOf(ui.heard);
      var latest = me.heardLog[me.heardLog.length - 1];
      var earlier = me.heardLog.slice(0, -1).some(function (h) {
        return h && said.slice(-h.length) === h;
      });
      stale = earlier && said.slice(-latest.length) !== latest;
    }
    // Answered (spoken, tapped or typed) since this turn's buttons first showed: not offered again.
    if (stale || (update && me.turnAnswered)) ui = Object.assign({}, ui, { chips: [] });
    var chips = ui.chips && ui.chips.length ? ui.chips : null;
    var key = chips ? chips.join("\n") : "";
    // The complete turn usually has the buttons already shown: keep them (a tap may be on its way).
    var sameChips = update && key === (me.turnChips || "");
    if (!sameChips || where.cards || where.summary) stagePills(ui, where);
    if (!sameChips) {
      retireChips("", null);
      if (chips) addChips(chips, { live: true });
    }
    me.turnChips = key;
    entry.chips = chips || undefined;
    state.chips = chips;
    state.askFor = ui.askFor || null;
    persist();
  }
  function endCall() {
    var me = call;
    if (!me) return;
    if (me.conv) {
      reportEnd(me, { reason: "user" });
      me.conv.endSession().catch(function () {});
    }
    callEnded(me);
  }
  function callEnded(me) {
    if (me.ended) return;
    me.ended = true;
    if (me.poll) clearTimeout(me.poll);
    if (call === me) call = null;
    clearInterval(stage.clock);
    clearCaption();
    stagePillsEl.innerHTML = "";
    if (!stageEl.hidden) hideStage();
    cbar.hidden = true;
    noticeEl.hidden = false;
    waveEl.hidden = true;
    headLine();
    newBtn.disabled = false;
    updateGo();
    if (current !== me.slug) return;
    addNote("Call ended");
    setAskFor(state.askFor);
    // The last turn's cards and summary can land just after the call ends.
    if (me.id) {
      refreshCall(me);
      setTimeout(function () {
        refreshCall(me);
      }, 2500);
    }
  }
  /** The mute state on both the call bar and the voice screen. */
  function syncMute() {
    var m = !!(call && call.muted);
    muteBtn.textContent = m ? "Unmute" : "Mute";
    muteBtn.setAttribute("aria-pressed", m ? "true" : "false");
    stageMute.setAttribute("aria-pressed", m ? "true" : "false");
    stageMute.setAttribute("aria-label", m ? "Unmute" : "Mute");
    stageMute.innerHTML = m ? ICON.micOff : ICON.mic;
    stageMuteLabel.textContent = m ? "Unmute" : "Mute";
    setStage();
  }
  function toggleMute() {
    if (!call || !call.conv) return;
    call.muted = !call.muted;
    try {
      call.conv.setMicMuted(call.muted);
    } catch (e) {}
    syncMute();
  }
  muteBtn.addEventListener("click", toggleMute);
  stageMute.addEventListener("click", toggleMute);
  endBtn.addEventListener("click", endCall);
  root.querySelector(".vs .vend").addEventListener("click", endCall);
  root.querySelector(".vs .vmin").addEventListener("click", function () {
    hideStage();
  });
  root.querySelector(".vs .vchat").addEventListener("click", function () {
    hideStage();
  });
  voiceBtn.addEventListener("click", showStage);

  /** Starts a fresh conversation: new session id, empty history. The old chat stays on the server for the team. */
  function reset(ask) {
    if (sending || call || !current || !state) return false;
    if (ask && state.history.length && !window.confirm("Start a new chat? This conversation will be cleared.")) return false;
    state = { sessionId: newId(), history: [], askFor: "mobile", chips: null };
    persist();
    render();
    input.focus();
    return true;
  }

  newBtn.addEventListener("click", function () {
    reset(true);
  });
  bubble.addEventListener("click", openPanel);
  root.querySelector(".x").addEventListener("click", closePanel);
  lightbox.querySelector(".lbx").addEventListener("click", closeLightbox);
  lightbox.addEventListener("click", function (e) {
    if (e.target === lightbox) closeLightbox();
  });
  document.addEventListener("keydown", function (e) {
    if (e.key === "Escape" && lightbox.classList.contains("open")) closeLightbox();
    else if (e.key === "Escape" && stageShown()) hideStage();
  });
  form.addEventListener("submit", function (e) {
    e.preventDefault();
    if (!input.value.trim()) {
      // An empty box: the button is the mic (start a call) or, on a call, the end button.
      if (call) endCall();
      else if (current && voiceOn[current]) startCall();
      return;
    }
    send(input.value);
    updateGo();
  });
  input.addEventListener("input", updateGo);

  window.SellerChat = {
    /** Opens the chat for a seller (switching seller if needed), optionally sending a first message. */
    open: function (slug, opts) {
      opts = opts || {};
      return select(slug || current || ds.seller)
        .then(function () {
          openPanel();
          if (opts.message) send(opts.message);
        })
        .catch(function (err) {
          console.error("[SellerChat]", err);
        });
    },
    close: closePanel,
    /** Starts a new conversation with the current seller (no confirmation). */
    reset: function () {
      return reset(false);
    },
    /** Opens the chat and starts a voice call (only when the seller takes calls). */
    call: function (slug) {
      return window.SellerChat.open(slug).then(startCall);
    },
    endCall: endCall,
  };

  if (ds.seller) {
    select(ds.seller).catch(function (err) {
      console.error("[SellerChat]", err);
    });
  }
})();
