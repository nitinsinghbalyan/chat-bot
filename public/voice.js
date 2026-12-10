/*
 * "Talk to us": a live voice call with the seller's bot, on the seller's pages (docs/VOICE.md).
 *
 *   <script src="https://YOUR-BOT-HOST/voice.js" defer data-seller="seller-slug"></script>
 *
 * Shows nothing unless the seller has voice set up (/api/voice/:slug). ElevenLabs Agents carries
 * the call (the browser SDK, served from /vendor/elevenlabs-client.js); this bot writes every reply.
 * The live transcript, and the reply buttons, product cards and summary of the latest turn, show
 * beside the call. A tapped button is sent through the call as the buyer's answer.
 */
(function () {
  "use strict";
  if (window.SellerVoice) return;
  var script = document.currentScript || document.querySelector('script[src*="voice.js"]');
  var ds = (script && script.dataset) || {};
  var slug = ds.seller;
  var API = (ds.api || (script ? new URL(script.src, location.href).origin : "")).replace(/\/$/, "");
  if (!slug) return;

  var host, root, panel, statusEl, logEl, chipsEl, cardsEl, summaryEl, callBtn, endBtn, muteBtn;
  var conv = null;
  var sessionId = null;
  var poll = null;
  var lastTurn = -1;
  var muted = false;
  var cfg = null;

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  var CSS =
    ":host{all:initial}" +
    "*{box-sizing:border-box;font-family:system-ui,-apple-system,'Segoe UI',Roboto,sans-serif}" +
    ".call{position:fixed;right:20px;bottom:92px;z-index:2147483000;display:flex;align-items:center;gap:8px;padding:10px 16px;border:0;border-radius:999px;background:var(--c);color:#fff;font-size:15px;font-weight:600;cursor:pointer;box-shadow:0 6px 20px rgba(0,0,0,.22)}" +
    ".call:hover{filter:brightness(1.08)}.call:focus-visible,button:focus-visible{outline:3px solid #1d2433;outline-offset:2px}" +
    ".call svg{width:18px;height:18px}" +
    ".panel{position:fixed;right:20px;bottom:92px;z-index:2147483001;width:380px;max-width:calc(100vw - 40px);height:560px;max-height:calc(100vh - 120px);background:#fff;border-radius:16px;box-shadow:0 12px 40px rgba(0,0,0,.25);display:flex;flex-direction:column;overflow:hidden;color:#1d2433}" +
    ".panel[hidden]{display:none}" +
    ".head{background:var(--c);color:#fff;padding:14px 16px;display:flex;align-items:center;gap:10px}" +
    ".head .t{flex:1;min-width:0}.head b{display:block;font-size:15px}.head span{font-size:12.5px;opacity:.9}" +
    ".dot{width:10px;height:10px;border-radius:50%;background:#bfc6d4;flex:none}.dot.live{background:#3ad07a;box-shadow:0 0 0 0 rgba(58,208,122,.6);animation:pulse 1.6s infinite}" +
    "@keyframes pulse{0%{box-shadow:0 0 0 0 rgba(58,208,122,.6)}70%{box-shadow:0 0 0 8px rgba(58,208,122,0)}100%{box-shadow:0 0 0 0 rgba(58,208,122,0)}}" +
    "@media (prefers-reduced-motion:reduce){.dot.live{animation:none}}" +
    ".head button{background:rgba(255,255,255,.16);border:0;color:#fff;border-radius:8px;padding:6px 10px;font-size:13px;cursor:pointer}" +
    ".head button.end{background:#d93b3b}" +
    ".log{flex:1;overflow-y:auto;padding:14px;display:flex;flex-direction:column;gap:8px;background:#f6f7fa}" +
    ".m{max-width:85%;padding:8px 12px;border-radius:12px;font-size:14px;line-height:1.4;white-space:pre-wrap;word-wrap:break-word}" +
    ".m.agent{background:#fff;border:1px solid #e3e7ee;align-self:flex-start}.m.user{background:var(--c);color:#fff;align-self:flex-end}" +
    ".m.note{align-self:center;background:transparent;color:#6e7380;font-size:12.5px;padding:2px}" +
    ".side{border-top:1px solid #e6e8ee;padding:10px 14px;display:flex;flex-direction:column;gap:8px;max-height:45%;overflow-y:auto}" +
    ".side:empty{display:none}" +
    ".chips{display:flex;flex-wrap:wrap;gap:6px}.chips:empty,.cards:empty{display:none}" +
    ".chip{border:1px solid var(--c);color:var(--c);background:#fff;border-radius:999px;padding:6px 12px;font-size:13.5px;cursor:pointer}" +
    ".chip:hover{background:#f2f5fb}.chip[disabled]{opacity:.5;cursor:default}" +
    ".cards{display:flex;gap:8px;overflow-x:auto}" +
    ".card{flex:none;width:150px;border:1px solid #e3e7ee;border-radius:10px;overflow:hidden;text-decoration:none;color:#1d2433;background:#fff}" +
    ".card img{display:block;width:100%;height:90px;object-fit:cover;background:#eef1f5}.card .ph{height:90px;background:#eef1f5}" +
    ".card div{padding:6px 8px;font-size:12.5px;line-height:1.3;display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden}.card small{display:block;color:#6e7380;margin-top:2px}" +
    ".summary{border:1px solid #e3e7ee;border-radius:10px;padding:8px 10px;font-size:13px;background:#fff}.summary:empty{display:none}" +
    ".summary b{display:block;margin-bottom:4px}.summary dl{margin:0;display:grid;grid-template-columns:auto 1fr;gap:2px 10px}.summary dt{color:#6e7380}.summary dd{margin:0}" +
    ".foot{padding:8px 14px 12px;font-size:11.5px;color:#8a909a;text-align:center}" +
    "@media (max-width:480px){.panel{left:0;right:0;bottom:0;width:100vw;max-width:100vw;height:100%;max-height:100%;border-radius:0}.call{right:16px;bottom:88px}}";

  var PHONE = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M22 16.9v3a2 2 0 0 1-2.2 2 19.8 19.8 0 0 1-8.6-3.1 19.5 19.5 0 0 1-6-6A19.8 19.8 0 0 1 2.1 4.2 2 2 0 0 1 4.1 2h3a2 2 0 0 1 2 1.7c.1 1 .4 1.9.7 2.8a2 2 0 0 1-.5 2.1L8 9.9a16 16 0 0 0 6 6l1.3-1.3a2 2 0 0 1 2.1-.4c.9.3 1.8.6 2.8.7a2 2 0 0 1 1.7 2z"/></svg>';

  function build() {
    host = el("div");
    host.setAttribute("data-seller-voice", slug);
    root = host.attachShadow({ mode: "open" });
    root.innerHTML = "<style>" + CSS + "</style>";
    host.style.setProperty("--c", cfg.color || "#0b5cad");
    callBtn = el("button", "call");
    callBtn.type = "button";
    callBtn.innerHTML = PHONE + "<span>Talk to us</span>";
    callBtn.setAttribute("aria-label", "Talk to us: start a voice call with " + cfg.name);
    callBtn.addEventListener("click", start);
    panel = el("section", "panel");
    panel.setAttribute("role", "dialog");
    panel.setAttribute("aria-label", "Voice call with " + cfg.name);
    panel.hidden = true;
    var head = el("div", "head");
    var dot = el("span", "dot");
    var t = el("div", "t");
    t.appendChild(el("b", null, cfg.name));
    statusEl = el("span", null, "");
    statusEl.setAttribute("aria-live", "polite");
    t.appendChild(statusEl);
    muteBtn = el("button", null, "Mute");
    muteBtn.type = "button";
    muteBtn.addEventListener("click", function () {
      if (!conv) return;
      muted = !muted;
      try {
        conv.setMicMuted(muted);
      } catch (e) {}
      muteBtn.textContent = muted ? "Unmute" : "Mute";
    });
    endBtn = el("button", "end", "End call");
    endBtn.type = "button";
    endBtn.addEventListener("click", stop);
    head.appendChild(dot);
    head.appendChild(t);
    head.appendChild(muteBtn);
    head.appendChild(endBtn);
    logEl = el("div", "log");
    logEl.setAttribute("aria-live", "polite");
    var side = el("div", "side");
    chipsEl = el("div", "chips");
    cardsEl = el("div", "cards");
    summaryEl = el("div", "summary");
    side.appendChild(chipsEl);
    side.appendChild(cardsEl);
    side.appendChild(summaryEl);
    panel.appendChild(head);
    panel.appendChild(logEl);
    panel.appendChild(side);
    panel.appendChild(el("div", "foot", "Voice assistant · speak freely, you can interrupt"));
    panel._dot = dot;
    root.appendChild(callBtn);
    root.appendChild(panel);
    document.body.appendChild(host);
  }

  function setStatus(text, live) {
    statusEl.textContent = text;
    panel._dot.className = "dot" + (live ? " live" : "");
  }
  function line(role, text) {
    if (!text) return;
    var m = el("div", "m " + role, text);
    logEl.appendChild(m);
    logEl.scrollTop = logEl.scrollHeight;
  }

  /** Why a call ended (not by the buyer), so the server log shows it. */
  function report(d) {
    try {
      fetch(API + "/api/voice/" + encodeURIComponent(slug) + "/ended", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId: sessionId, reason: d.reason, message: d.message || "", closeCode: d.closeCode || 0, closeReason: d.closeReason || "", context: (d.context && (d.context.reason || d.context.type)) || "" }),
        keepalive: true,
      }).catch(function () {});
    } catch (e) {}
  }

  function loadSdk() {
    if (window.ElevenLabsClient) return Promise.resolve(window.ElevenLabsClient);
    return new Promise(function (resolve, reject) {
      var s = document.createElement("script");
      s.src = API + "/vendor/elevenlabs-client.js";
      s.onload = function () {
        window.ElevenLabsClient ? resolve(window.ElevenLabsClient) : reject(new Error("SDK missing"));
      };
      s.onerror = function () {
        reject(new Error("SDK failed to load"));
      };
      document.head.appendChild(s);
    });
  }

  function start() {
    if (conv) return;
    callBtn.hidden = true;
    panel.hidden = false;
    logEl.textContent = "";
    chipsEl.textContent = "";
    cardsEl.textContent = "";
    summaryEl.textContent = "";
    lastTurn = -1;
    muted = false;
    muteBtn.textContent = "Mute";
    endBtn.textContent = "End call";
    setStatus("Starting the call…", false);
    fetch(API + "/api/voice/" + encodeURIComponent(slug) + "/session", { method: "POST" })
      .then(function (r) {
        return r.json().then(function (j) {
          if (!r.ok) throw new Error(j.error || "The call could not be started.");
          return j;
        });
      })
      .then(function (s) {
        sessionId = s.sessionId;
        return loadSdk().then(function (sdk) {
          return sdk.Conversation.startSession({
            signedUrl: s.signedUrl,
            // No customLlmExtraBody: ElevenLabs closes the call when the agent doesn't allow that override.
            // Fills "Call id: {{session_id}}" in the agent's system prompt, so each turn names its call.
            dynamicVariables: { session_id: s.sessionId },
            onConnect: function () {
              setStatus("Connected · listening", true);
              startPolling();
            },
            onDisconnect: function (d) {
              var why = d && d.reason !== "user" ? (d.message || d.closeReason || (d.context && d.context.reason) || "") : "";
              if (d && d.reason !== "user") {
                if (why) line("note", "The call ended: " + why);
                report(d);
              }
              ended("Call ended");
            },
            onError: function (msg) {
              line("note", typeof msg === "string" ? msg : "Something went wrong with the call.");
            },
            onModeChange: function (m) {
              if (conv) setStatus(m && m.mode === "speaking" ? "Speaking…" : "Listening…", true);
            },
            onMessage: function (p) {
              var role = p.role === "user" || p.source === "user" ? "user" : "agent";
              line(role, p.message);
            },
          });
        });
      })
      .then(function (c) {
        conv = c;
      })
      .catch(function (err) {
        line("note", (err && err.message) || "The call could not be started.");
        if (err && /permission|denied|NotAllowed/i.test(String(err.name || err.message))) line("note", "Please allow the microphone to talk to us.");
        ended("Call not started");
      });
  }

  function stop() {
    if (!conv) return ended("Call ended");
    var c = conv;
    conv = null;
    c.endSession().catch(function () {});
    ended("Call ended");
  }

  function ended(text) {
    conv = null;
    if (poll) clearInterval(poll);
    poll = null;
    setStatus(text, false);
    endBtn.textContent = "Close";
    endBtn.onclick = function () {
      panel.hidden = true;
      callBtn.hidden = false;
      endBtn.onclick = null;
    };
    if (sessionId) refresh();
  }

  function startPolling() {
    if (poll) clearInterval(poll);
    poll = setInterval(refresh, 1500);
  }

  function refresh() {
    if (!sessionId) return;
    fetch(API + "/api/voice/" + encodeURIComponent(slug) + "/ui?sessionId=" + encodeURIComponent(sessionId))
      .then(function (r) {
        return r.ok ? r.json() : null;
      })
      .then(function (j) {
        if (!j || !j.ui || j.ui.turn === lastTurn) return;
        lastTurn = j.ui.turn;
        render(j.ui);
      })
      .catch(function () {});
  }

  function render(ui) {
    chipsEl.textContent = "";
    (ui.chips || []).forEach(function (c) {
      var b = el("button", "chip", c);
      b.type = "button";
      b.addEventListener("click", function () {
        if (!conv) return;
        try {
          conv.sendUserMessage(c);
        } catch (e) {
          return;
        }
        line("user", c);
        Array.prototype.forEach.call(chipsEl.children, function (x) {
          x.disabled = true;
        });
      });
      chipsEl.appendChild(b);
    });
    cardsEl.textContent = "";
    (ui.cards || []).forEach(function (c) {
      var a = el("a", "card");
      if (/^https?:\/\//.test(c.url)) a.href = c.url;
      a.target = "_blank";
      a.rel = "noopener";
      if (c.thumb && /^https?:\/\//.test(c.thumb)) {
        var img = el("img");
        img.src = c.thumb;
        img.alt = "";
        img.loading = "lazy";
        a.appendChild(img);
      } else a.appendChild(el("span", "ph"));
      var d = el("div", null, c.title);
      if (c.subtitle) d.appendChild(el("small", null, c.subtitle));
      a.appendChild(d);
      cardsEl.appendChild(a);
    });
    summaryEl.textContent = "";
    if (ui.summary && ui.summary.rows && ui.summary.rows.length) {
      summaryEl.appendChild(el("b", null, "Your enquiry"));
      var dl = el("dl");
      ui.summary.rows.forEach(function (r) {
        dl.appendChild(el("dt", null, r.label));
        dl.appendChild(el("dd", null, r.value));
      });
      summaryEl.appendChild(dl);
      if (ui.summary.note) summaryEl.appendChild(el("small", null, ui.summary.note));
    }
  }

  fetch(API + "/api/voice/" + encodeURIComponent(slug))
    .then(function (r) {
      return r.ok ? r.json() : null;
    })
    .then(function (j) {
      if (!j || !j.enabled) return;
      cfg = j;
      if (document.body) build();
      else document.addEventListener("DOMContentLoaded", build);
    })
    .catch(function () {});

  window.SellerVoice = {
    start: function () {
      if (callBtn) start();
    },
    end: stop,
  };
})();
