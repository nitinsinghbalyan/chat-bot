/*
 * Sarvam agent calls from the seller's pages (docs/SARVAM_WEB_CALLS.md).
 *
 * Every Call button on the site is an <a data-call href="tel:…">. When the seller's Sarvam agent is set up,
 * a tap opens a small sheet instead: Talk now (a call in the browser, with Sarvam's Web SDK), Call me back
 * (the agent rings the buyer's phone) and Dial (the landline, as before). Without a mic, an https page or
 * the agent, the button simply dials. Loaded with data-seller="<slug>" on seller pages; on /call each
 * card's button carries its own data-seller.
 */
(function () {
  "use strict";
  var me = document.currentScript;
  var pageSeller = me && me.getAttribute("data-seller");
  var pageProduct = (me && me.getAttribute("data-product")) || "";
  var offers = {};
  var open = null;

  function offerFor(slug) {
    if (!offers[slug]) {
      offers[slug] = fetch("/api/sarvam/" + encodeURIComponent(slug), { credentials: "same-origin" })
        .then(function (r) { return r.ok ? r.json() : null; })
        .catch(function () { return null; });
    }
    return offers[slug];
  }
  if (pageSeller) offerFor(pageSeller);

  var canTalk = !!(window.isSecureContext && navigator.mediaDevices && navigator.mediaDevices.getUserMedia && (window.AudioContext || window.webkitAudioContext) && window.WebSocket);

  function el(tag, attrs, kids) {
    var e = document.createElement(tag);
    for (var k in attrs || {}) {
      if (k === "text") e.textContent = attrs[k];
      else if (k === "html") e.innerHTML = attrs[k];
      else if (k.slice(0, 2) === "on") e.addEventListener(k.slice(2), attrs[k]);
      else e.setAttribute(k, attrs[k]);
    }
    (kids || []).forEach(function (c) { if (c) e.appendChild(c); });
    return e;
  }
  var PHONE = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M22 16.9v3a2 2 0 0 1-2.2 2 19.8 19.8 0 0 1-8.6-3.1 19.5 19.5 0 0 1-6-6A19.8 19.8 0 0 1 2.1 4.2 2 2 0 0 1 4.1 2h3a2 2 0 0 1 2 1.7c.1 1 .4 1.9.7 2.8a2 2 0 0 1-.5 2.1L8 9.9a16 16 0 0 0 6 6l1.3-1.3a2 2 0 0 1 2.1-.4c.9.3 1.8.6 2.8.7a2 2 0 0 1 1.7 2z"/></svg>';
  var MIC = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><rect x="9" y="2" width="6" height="12" rx="3"/><path d="M5 10a7 7 0 0 0 14 0M12 17v5"/></svg>';
  var BACK = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M3 5h4l2 5-2.5 1.5a11 11 0 0 0 6 6L14 15l5 2v4a2 2 0 0 1-2 2A16 16 0 0 1 1 7a2 2 0 0 1 2-2z"/><path d="M16 3l5 0 0 5M21 3l-6 6"/></svg>';

  function close() {
    if (open) {
      open.remove();
      open = null;
      document.documentElement.classList.remove("sv-lock");
    }
  }
  function shell(cls, label) {
    close();
    var box = el("div", { class: "sv-box", role: "dialog", "aria-modal": "true", "aria-label": label });
    var wrap = el("div", { class: "sv-overlay " + cls, onclick: function (e) { if (e.target === wrap && !wrap.getAttribute("data-busy")) close(); } }, [box]);
    document.body.appendChild(wrap);
    document.documentElement.classList.add("sv-lock");
    open = wrap;
    return box;
  }
  document.addEventListener("keydown", function (e) { if (e.key === "Escape" && open && !open.getAttribute("data-busy")) close(); });

  function sheet(slug, o, tel) {
    var box = shell("sv-sheet", "Talk to " + o.name + "'s sales assistant");
    box.appendChild(el("button", { class: "sv-x", type: "button", "aria-label": "Close", text: "×", onclick: close }));
    box.appendChild(el("p", { class: "sv-eyebrow", text: "AI sales assistant" }));
    box.appendChild(el("h2", { text: "Talk to " + o.name }));
    box.appendChild(el("p", { class: "sv-sub", text: "It answers about the products, takes your requirement, and the team calls you back with a quote." }));
    var list = el("div", { class: "sv-options" });
    if (o.web && canTalk) {
      list.appendChild(el("button", { class: "sv-opt sv-primary", type: "button", onclick: function () { talk(slug, o, tel); } }, [
        el("span", { class: "sv-ico", html: MIC }),
        el("span", {}, [el("b", { text: "Talk now" }), el("small", { text: "In your browser. Free, uses your mic." })]),
      ]));
    }
    if (o.callback) {
      list.appendChild(el("button", { class: "sv-opt", type: "button", onclick: function () { callback(slug, o, tel); } }, [
        el("span", { class: "sv-ico", html: BACK }),
        el("span", {}, [el("b", { text: "Call me back" }), el("small", { text: "The assistant calls your mobile in a minute." })]),
      ]));
    }
    if (tel) {
      list.appendChild(el("a", { class: "sv-opt", href: tel }, [
        el("span", { class: "sv-ico", html: PHONE }),
        el("span", {}, [el("b", { text: "Dial " + (o.number || "") }), el("small", { text: "Call from your phone." })]),
      ]));
    }
    box.appendChild(list);
    var first = list.querySelector("button, a");
    if (first) first.focus();
  }

  function callback(slug, o, tel) {
    var box = shell("sv-sheet", "Call me back");
    box.appendChild(el("button", { class: "sv-x", type: "button", "aria-label": "Close", text: "×", onclick: close }));
    box.appendChild(el("p", { class: "sv-eyebrow", text: o.name }));
    box.appendChild(el("h2", { text: "Call me back" }));
    var msg = el("p", { class: "sv-msg", role: "status" });
    var mobile = el("input", { type: "tel", name: "mobile", inputmode: "numeric", autocomplete: "tel-national", maxlength: "14", required: "required", placeholder: "10-digit mobile", "aria-label": "Your mobile number" });
    var name = el("input", { type: "text", name: "name", autocomplete: "name", maxlength: "80", placeholder: "Your name (optional)", "aria-label": "Your name" });
    var consent = el("input", { type: "checkbox", name: "consent", required: "required" });
    var send = el("button", { class: "btn brand big", type: "submit", text: "Call me" });
    var form = el("form", { class: "sv-form", onsubmit: function (e) {
      e.preventDefault();
      msg.textContent = "";
      send.disabled = true;
      fetch("/api/sarvam/" + encodeURIComponent(slug) + "/callback", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({ mobile: mobile.value, name: name.value, consent: consent.checked, product: pageProduct, page: location.href }),
      })
        .then(function (r) { return r.json().catch(function () { return {}; }).then(function (j) { return { ok: r.ok, j: j }; }); })
        .then(function (r) {
          if (r.ok) {
            form.replaceWith(el("div", { class: "sv-done" }, [el("p", { class: "sv-big", text: "✓ " + (r.j.message || "The assistant will call you in a minute.") }), el("p", { class: "sv-sub", text: "Keep your phone close. The call comes from " + (o.number || "the seller's number") + "." })]));
          } else {
            msg.textContent = r.j.error || "That didn't work. Please try again.";
            send.disabled = false;
          }
        })
        .catch(function () { msg.textContent = "No connection. Please try again."; send.disabled = false; });
    } }, [
      mobile, name,
      el("label", { class: "sv-check" }, [consent, el("span", { text: "The assistant may call me on this number about my enquiry." })]),
      msg, send,
      tel ? el("a", { class: "sv-alt", href: tel, text: "Or dial " + (o.number || "the number") }) : null,
    ]);
    box.appendChild(form);
    mobile.focus();
  }

  var sdk = null;
  function loadSdk() {
    if (!sdk) {
      sdk = new Promise(function (resolve, reject) {
        if (window.SarvamVA) return resolve(window.SarvamVA);
        var s = el("script", { src: "/vendor/sarvam-sdk.js" });
        s.onload = function () { window.SarvamVA ? resolve(window.SarvamVA) : reject(new Error("sdk")); };
        s.onerror = function () { sdk = null; reject(new Error("sdk")); };
        document.head.appendChild(s);
      });
    }
    return sdk;
  }

  function talk(slug, o, tel) {
    var box = shell("sv-call", "Call with " + o.name + "'s sales assistant");
    open.setAttribute("data-busy", "1");
    var status = el("p", { class: "sv-status", role: "status", text: "Connecting…" });
    var orb = el("div", { class: "sv-orb", "aria-hidden": "true" }, [el("span"), el("span")]);
    var them = el("p", { class: "sv-cap sv-cap-agent" });
    var you = el("p", { class: "sv-cap sv-cap-you" });
    var mute = el("button", { class: "sv-btn", type: "button", text: "Mute", "aria-pressed": "false", disabled: "disabled" });
    var end = el("button", { class: "sv-btn sv-end", type: "button", text: "End call" });
    var after = el("div", { class: "sv-after" });
    box.appendChild(el("p", { class: "sv-eyebrow", text: o.name }));
    box.appendChild(orb);
    box.appendChild(status);
    box.appendChild(el("div", { class: "sv-caps", "aria-live": "polite" }, [them, you]));
    box.appendChild(el("div", { class: "sv-controls" }, [mute, end]));
    box.appendChild(after);

    var agent = null;
    var ref = null;
    var chunking = false;
    var ended = false;
    function finish(text, failed) {
      if (ended) return;
      ended = true;
      open && open.removeAttribute("data-busy");
      box.classList.add("sv-over");
      status.textContent = text;
      mute.disabled = true;
      end.textContent = "Close";
      end.onclick = close;
      if (failed && tel) after.appendChild(el("a", { class: "btn brand big", href: tel, html: PHONE + "<span>Dial " + (o.number || "") + "</span>" }));
      if (!failed) after.appendChild(el("p", { class: "sv-sub", text: "Thank you. The team will call you back with a quote." }));
      // The SDK keeps the reference id our server issued with the signed URL (the call's proof for /ended).
      if (agent && !ref) { try { ref = agent.reference_id || null; } catch (e) { ref = null; } }
      if (agent) agent.stop().catch(function () {});
      if (ref && !failed) {
        fetch("/api/sarvam/" + encodeURIComponent(slug) + "/calls/" + encodeURIComponent(ref) + "/ended", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}", credentials: "same-origin", keepalive: true }).catch(function () {});
      }
    }
    end.onclick = function () { finish("Call ended.", false); };
    mute.onclick = function () {
      if (!agent) return;
      var m = agent.isMuted();
      m ? agent.unmute() : agent.mute();
      mute.textContent = m ? "Mute" : "Unmute";
      mute.setAttribute("aria-pressed", String(!m));
      box.classList.toggle("sv-muted", !m);
    };

    // Ask for the mic first: a refusal then gets a clear answer and the Dial button.
    navigator.mediaDevices
      .getUserMedia({ audio: true })
      .then(function (stream) { stream.getTracks().forEach(function (t) { t.stop(); }); return loadSdk(); }, function () { throw new Error("mic"); })
      .then(function (SV) {
        if (ended) return;
        agent = new SV.ConversationAgent({
          apiKey: "",
          platform: "browser",
          baseUrl: "/api/sarvam/" + encodeURIComponent(slug) + "/rt/",
          config: {
            user_identifier_type: "custom",
            user_identifier: "web-" + Math.random().toString(36).slice(2, 12),
            org_id: o.org_id,
            workspace_id: o.workspace_id,
            app_id: o.app_id,
            interaction_type: SV.InteractionType ? SV.InteractionType.CALL : "call",
            input_sample_rate: 16000,
            output_sample_rate: 16000,
            agent_variables: { seller_name: o.name, source: "website", page: location.pathname, product_name: pageProduct },
          },
          audioInterface: new SV.BrowserAudioInterface(),
          // Agent text comes whole or in chunks; the buyer's words come as transcriptions (role + content).
          textCallback: function (m) {
            if (!m || !m.text) return Promise.resolve();
            if (m.type === "server.media.text_chunk") them.textContent = (chunking ? them.textContent : "") + m.text, (chunking = m.status !== "completed" && m.status !== "final");
            else them.textContent = m.text, (chunking = false);
            return Promise.resolve();
          },
          transcriptCallback: function (m) { var t = m && (m.content || m.text); if (t && m.role === "user") you.textContent = "You: " + t; return Promise.resolve(); },
          eventCallback: function (ev) {
            if (ev && ev.type === "server.action.interaction_connected" && ev.reference_id) ref = ev.reference_id;
            if (ev && ev.type === "server.action.interaction_end") finish("Call ended.", false);
            return Promise.resolve();
          },
          stateCallback: function (s) {
            var st = typeof s === "string" ? s : s && s.state;
            box.setAttribute("data-state", st || "");
            if (st === "listening") status.textContent = "Listening…";
            else if (st === "speaking") status.textContent = "Speaking";
            else if (st === "error") finish("The call dropped.", true);
          },
          endCallback: function () { finish("Call ended.", false); return Promise.resolve(); },
        });
        return agent.start().then(function () { return agent.waitForConnect(12); });
      })
      .then(function (ok) {
        if (ended) return;
        if (!ok) return finish("The assistant couldn't be reached.", true);
        try { ref = ref || agent.reference_id || null; } catch (e) {}
        mute.disabled = false;
        status.textContent = "Connected. Say hello.";
      })
      .catch(function (err) {
        var m = err && err.message;
        finish(m === "mic" ? "We need your mic for the call. Allow it in the browser, or dial instead." : "The call couldn't start.", true);
      });
  }

  document.addEventListener(
    "click",
    function (e) {
      var a = e.target && e.target.closest ? e.target.closest("a[data-call]") : null;
      if (!a || e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey) return;
      var slug = a.getAttribute("data-seller") || pageSeller;
      if (!slug) return;
      e.preventDefault();
      var tel = a.getAttribute("href");
      offerFor(slug).then(function (o) {
        if (o && ((o.web && canTalk) || o.callback)) sheet(slug, o, tel);
        else if (tel) location.href = tel;
      });
    },
    false,
  );
})();
