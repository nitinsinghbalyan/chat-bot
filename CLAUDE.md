# Memory

Project memory for **Seller assistants**: an AI chat assistant and generated website for each B2B seller. Detail lives in `memory/`.

## Me
**Nitin** (GitHub `nitinsinghbalyan`) owns this repo: adds sellers, uploads their knowledge base JSON and checks production (Render, moving to a free Oracle server: docs/DEPLOY_ORACLE.md).

## People
| Who | Role |
|-----|------|
| **Nitin** | Project owner; makes product calls (see memory/people/nitin.md) |
| **Nalinbhai Harsora** | CEO of Jayshree Machinetools (business card fact) |
| **Kishan Harsora** | Contact person / owner listed in Jayshree's export |
→ Full list: memory/glossary.md

## Terms
| Term | Meaning |
|------|---------|
| **seller** | One business with its own bot + site at `/s/<slug>/` |
| **KB** | A seller's knowledge base. **Uploaded JSON** (preferred) or the KB folder files |
| **KB JSON / export / master JSON** | Seller export v5.0 (3.0 still loads): `seller` (with `seller_id`), `company_pages`, `photo_gallery`, `categories`, `products` (each with `taxonomy.glmcat_ids` = its MCAT, and `faqs`) |
| **ISQ** | Item Specification Question: asked one per message, options shown as chips, **up to 8**. Source in order (`planFor`, `src/cardQuestions.ts`): the buyer's **product card's must-ask specs** (role `ASK`, in `ask_order`, card values as options; under 2 values filled from the MCAT file, then the products; else asked in words), else the **MCAT file's** specs for the product's MCAT (type order, else file order; seller's values first), else the products' own values. Server picks category + MCAT + card per turn (`<spec_questions>`) |
| **must-ask spec** | A product card attribute with role `ASK` (`required_for_lead`); RARE / DEFER / ON_REQUEST ones are answered only if raised |
| **closing steps** | After the specs: quantity → individual or business (+ firm name) → time frame (chips) → delivery city; server-enforced before the summary (`closingStep` in `src/tools.ts`) |
| **file viewer** | **View** on the seller page's Knowledge base card and each extra file: the stored file in an overlay (formatted/raw, Copy, Download), `GET /admin/sellers/<slug>/view/<kind>` |
| **completion guard** | `save_lead` with `complete: true` shows the summary only when the product is known, all its plan's questions were asked or answered and the closing steps are in; else the tool result names the next step (`notComplete` in `src/tools.ts`) |
| **chips** | Tap-to-reply buttons in the chat (`show_options` tool) |
| **cards / carousel** | Product, photo, video and PDF cards in the chat (`share_media` tool) |
| **persona** | A seller's brand persona: system part + user (per-turn) part |
| **common prompts** | The shared system prompt + chat guardrails for all sellers (`/admin/prompts`) |
| **G1–G9** | The 9 guardrails (G1 price … G9 other products), in `prompts/guardrails.md` |
| **repo seller / admin seller** | Seller from `kb/sellers/<slug>/` vs one added via **+ Add seller** (stored on the data disk) |
| **large catalogue** | KB over ~300k chars: prompt keeps categories, ISQs and a product index; details come per message from catalogue search |
| **prompt versions** | Every save/reset/restore of common prompts and personas, plus each shipped default, kept with View (diff) and Restore |
| **traces** | Langfuse: one per buyer message; Session = one conversation `<seller>:<chatId>`; mobiles masked, OTPs never sent; per-chat cost = `chat_cost_usd` session score; off without `LANGFUSE_*` keys; status on `/health` + `/admin` |
| **extra files** | Per seller (seller page, Extra files card): policy card .md (handling rules, amounts stripped), MCAT specs JSON (the ISQ source), product cards JSON; merged with the KB JSON |
| **Knowledge mapping** | Card on the seller page + `/admin/sellers/<slug>/mapping.json`: categories → MCATs → questions, MCAT file use, cards matched, FAQs, policy card, with flags. `src/mapping.ts` |
| **common FAQ** | One Excel for all sellers (Question, Answer, optional Seller and Category) on /admin/prompts; merged with the seller's own product FAQs (v5 JSON); searched per message as `<faq>` |
| **sellers list / seller page** | `/admin` is a table of sellers per the Sellers board (Seller, Catalogue, Last updated with the 30-day stale dot, Top categories, Visit site / Prompts / API key; cards on phone; search, chips All / Catalogue over 30 days old / No brand persona, sort); the name opens `/admin/sellers/<slug>`, the seller's page with its cards and a **Manage ▾** menu |
| **model** | `claude-haiku-5-5` (since Nov 16; was Sonnet 5.5), effort low, 1M context; system prompt ~43k tokens (Jayshree), cached. `BOT_MODEL` on Render switches it |
| **demo OTP** | `12345`; no SMS gateway yet |
| **retrieval eval** | `npm run retrieval:eval -- <dir>`: catalogue search + server product pick scored on the sellers' test cases (local zip, never committed). Baseline Oct 23: top-1 77%, product discovery 33%. Re-run after search or product-pick changes. memory/projects/seller-assistants.md |
| **backup / restore** | `/admin` Backup card: **Download backup** zips the whole data disk (consistent DB copy + files); **Restore from a backup** stages it and restarts, old data kept in `.before-restore-*`. How data moves between hosts. `src/backup.ts` |
| **Oracle server** | Free production host (Oracle Always Free, Ubuntu ARM, `<ip>.sslip.io`, Caddy HTTPS); `deploy/oracle/` kit: `setup.sh` once, `deploy.sh` timer pulls `main` every 2 min (build per release, `/health` check, rollback), nightly backup. Until Nitin confirms the move, production is still Render |
| **Chats page / chats log** | `/admin/chats`: every conversation of every seller, logged as it happens (`chats` + `chat_turns`), tagged Website / Embedded / Bot API / Test run (each call turn marked `voice`, the chat `called`, so the Voice filter also finds calls started in a typed chat); filter by seller, tag, test run, search; a run shows the comparison tables; a chat shows its transcript with buttons and summary plus each turn's calls (tokens, latency, cost) and picks (word rules / Jev / Haiku ✓✗). Older simulator runs: import (admin form or Test key `POST /api/v1/bots/<slug>/runs/import`). `src/adminChats.ts` |
| **simulator / sim report** | `npm run simulate -- --config sim.config.json`: one Bot API conversation per test scenario (Test keys; Haiku plays the buyer); `npm run sim:report -- runs/<id>`: tokens, latency and cost per call (Haiku replies, Jev, Haiku asked Jev's question) + product-pick accuracy (word rules vs Jev vs Haiku). Test-key replies carry a `debug` block. docs/SIMULATE.md |
| **Jev product pick** | TypeSafe AI's decision model picks which product the buyer means (Choice over the seller's products + companion Nouls); Claude still writes replies. Off by default; `/admin` Jev card: Off / Shadow (asked + logged, word rules decide) / On (decides when sure). Needs `JEV_API_KEY`. Gate: `retrieval:eval --jev` must beat the word rules first. `src/jev.ts` |
| **Jev engine** | Per-seller **Reply engine** (seller page, `/admin`): Haiku (default) or **Jev only**, no LLM. Jev reads each message (product, intent, language, chosen option, FAQ), code reads digits, the server picks the step and replies from English/Hinglish templates (`src/templates.ts`). Needs KB JSON + `JEV_API_KEY`. `src/jevEngine.ts`, `src/jevTurn.ts`, docs/JEV.md |
| **voice / Talk to us** | Live voice calls **inside the chat widget** (the mic button; Dec 10): the call runs in the chat's own session (same history, KB, lead), its words, buttons, cards and summary appear in the chat thread live. ElevenLabs Agents listens and speaks, this bot writes every reply (its **Custom LLM**: `POST /api/v1/bots/<slug>/voice/v1/chat/completions`, SSE, Bearer = a Live bot key). Seller page **Voice calls** card holds the agent id; server needs `ELEVENLABS_API_KEY`. Mobile first without OTP (`save_mobile`), then discovery, specs, quantity, time frame, city (rules in `prompts/voice.md`); listed price, starting price, price-range carousel and PDF quotation on calls only (`find_products`, `share_quotation`, `src/quotation.ts`); buttons read out and shown in the chat. A **voice screen** (Dec 10) covers the chat panel (full screen on phone) during a call: warm orb that follows the voices, status word, live captions, button pills, Mute / End / Chat; the thread keeps filling behind, **Voice** on the call bar returns. The Voice card's **Agent check** reads the ElevenLabs agent (Custom LLM on this server, call id prompt line, backup LLM off, our first message, **Speed** settings) and flags **Not this bot**; **Set up the agent for me** fixes it in one click (new Live key saved only as an ElevenLabs secret, speculative turn off). **Speed** (Dec 10): Jev never waited for on calls (Shadow in background, On ≤ 0.8 s), a spec asked like a shopkeeper (its name + options in one question, "Kaun sa material grade chahiye, 202 ya SS 202?", never "you can say"; the server asks it itself when the model only showed buttons; no buttons with a name/number question; Dec 11), buttons sent to the page (long-poll `/ui?after=`) as soon as show_options runs, one buyer bubble per call turn before the reply (`ui.heard`), dropped requests skipped, captions = the spoken words only; Render logs `[voice] timing …` per turn and `[voice] call metrics …` (ElevenLabs' per-turn timings) per call. Dec 11: the prompt cache is **warmed when a call starts** (`warmCache`, `max_tokens: 0`; a cold first turn took 6 s), the filler is a real sentence ("Ji, ek second."), and Set up gives ElevenLabs a **10 s LLM wait** (`cascade_timeout_seconds`; its 4 s default dropped a slow first turn). A rejected `ELEVENLABS_API_KEY` (401) shows **Key rejected** on the Voice card and `voice.keyRejected` on `/health`; a restricted key without Agents: Write shows **Key lacks permission** (`voice.keyProblem: "permission"`, Dec 18). A rejected `ANTHROPIC_API_KEY` (401) shows a red line on every admin page and `llm.keyRejected` on `/health` (`src/llmKey.ts`); the widget says "The server is restarting" when Render answers with its restart page. `src/voiceAgent.ts`. `src/voice.ts`, `public/widget.js`, docs/VOICE.md |
| **lead notes** | What the bot notes on a lead for the team (chat and calls, Dec 10): use/application, related product, callback slot, language, `buyer_asked` (discount, freight, …), junk `flag`, unanswered `notes` (seller page card → FAQ), `call_summary`, channel. Plus `estimate_quantity` (area → pieces) and returning-buyer recognition. docs/VOICE.md |
| **Lead Manager preview** | `/s/<slug>/lead-manager`, behind the admin password (Dec 10; old `/admin/sellers/<slug>/lead-manager` redirects): how a seller would see the agent's work, in the design's app frame (top bar, icon rail, conversation list, phone tab bar). A **Website · Lead Manager** switch shows bottom-left on the seller site only in a browser that has opened the admin (`sa_admin` flag cookie, no secret). Real data: inbox + actionable leads, **every call** (also calls that ended before a lead was saved: "No lead yet", a call screen `/calls/<chatId>` with its transcript; home box "Calls to your AI agent"), one lead after the chat/call (with the **whole transcript, typed and spoken**, `#transcript`) (summary, captured requirement, "needs your decision"), Agent settings (listed price on calls is live; PNS/BuyLead/hours "Coming soon"). Design controls not built yet (Send quotation, Listen in / Join call, Reply, recording player, Unread / Fresh, PNS / BuyLead selects) show greyed, "Coming soon". Live call, BuyLead call and Buyer chat are sample-data previews. `src/adminLeadManager.ts` |
| **bot API / bot key** | Per-seller `X-Bot-Key` from the seller page's Bot API card (`#keys`), kind **Live** (real leads, traces tagged `api`) or **Test** (the Auditor: test leads, `eval`). `GET /api/v1/bots/<slug>`, `POST …/conversations` (buyer context: name, mobile, `mobileVerified`, `buyerId`; the bot skips what it is given), `POST …/chat` (JSON). docs/BOT_API.md |
→ Full glossary: memory/glossary.md

## Projects
| Name | What |
|------|------|
| **Seller assistants** | This platform: bot, websites, admin. memory/projects/seller-assistants.md |
| **Jayshree** | First seller, `jayshree-machinetools`. memory/projects/jayshree-machinetools.md |
| **More sellers** | Exotica Steel, Herbaveda Overseas, National Industries (NI), Sewa Enterprises, Unicorn Equipment: v5 files received Oct 18, added by uploading them on `/admin`. memory/glossary.md |

## Hard rules (product decisions)
- **The bot never states, confirms or estimates a price**; it says the seller's team confirms prices. The **website still shows** listed starting prices. **Voice calls only** (decided Dec 9–10): the bot may say a product's **listed rate as indicative** (from the export's `price_text`; the output guardrail allows only those amounts), the **starting price** (lowest listed, `find_products`), products in a **price range** (carousel), and a **PDF quotation** with the listed rate per unit (`share_quotation`); never a discount, competitor match, rate lock, GST rate, freight or total.
- The bot is grounded only in the seller's KB (business card, product cards, crawled catalogue). Guardrails win over the persona and seller notes.
- **Never feed the bot** (except the listed rates on voice calls, above) the export's prices, delivery or payment terms, turnover, staff, year of establishment, GST, bank or rating data. Never commit a seller's raw export to git: it holds GST, bank and turnover details. Upload it on `/admin`.
- **Voice calls** (decided Dec 10, order changed the same day): **mobile first** (saved **without OTP**, `save_mobile`, lead marked "Call, no OTP") → name if unknown → **discovery** (product) → **all** its spec questions (card must-ask → MCAT file → products) → quantity → time frame → delivery city → summary in the chat. Never ask individual/business, firm or use on a call (kept if said). Rules in `prompts/voice.md`.
- Chat enquiry order: **login first** (the fixed welcome asks for the mobile) → OTP → **greeting + name** (lead saved) → product if unclear → spec chips (card must-ask → MCAT file → products) → **quantity** → **individual or business (+ firm)** → **time frame** → **delivery city** → **summary card** (buyer can correct). OTP, save and **completion** rules enforced on the server: no summary until every spec question was asked or answered and the closing steps are in; a greeting never names a product, and closing-step replies never switch it. Replies short (1–2 sentences).
- Chat widget sits **bottom-right**. The public directory `/` is **visit-only** (no chat there).

## How we work
- Develop on branch `claude/practical-clarke-0tbalp`, restarted from `origin/main` after each merge. Open a PR and **merge it to `main`**; production deploys it (Render now; the Oracle server pulls `main` within 2 minutes).
- Before a push: `npm test`, `npm run build`, `npm run kb:check`, plus a Chromium check for UI changes and the retrieval eval for search or product-pick changes.
- No vector RAG unless the retrieval eval shows the lexical search can't be fixed: the bot already retrieves per turn (catalogue + FAQ search) and small sellers have the whole KB in the cached prompt.
- Bigger asks often come in plan mode: ask a few sharp questions, then build.
- Make prompt changes yourself in `prompts/*.md` / `persona.json`: on deploy they replace older admin edits automatically (kept in Versions). Don't ask Nitin to click "Use the new built-in".
- Reply in plain language with short summaries. Nitin checks production directly and sends screenshots of problems.
- UI designs come as `.dc.html` mockup uploads; implement them as classes in `public/admin.css` (no inline styles) and keep every existing route and control.

## Environment gotchas (cloud sessions)
- The agent proxy **blocks** jayshreemachinetools.in, imimg.com images and the Render URL (likely the Oracle server too), so production and live crawls can't be checked from here.
- There is no `ANTHROPIC_API_KEY` here. Run the local server with `env -u ANTHROPIC_BASE_URL` and test chat with a scripted fake client.
- Never `pkill -f src/server.ts`: it kills the shell. Find PIDs with `ps -eo pid,args | grep -E "node.*src/server\.ts"`.
- Node `fetch` ignores the agent proxy: run scripts that call an allowed host with `NODE_USE_ENV_PROXY=1 NODE_EXTRA_CA_CERTS=/root/.ccr/ca-bundle.crt`. The Jev key is a proxy-injected secret on the `chat-bot` environment (`JEV_API_KEY=proxy-injected`).
- Playwright: `$(npm root -g)/playwright/index.mjs` with `executablePath: "/opt/pw-browsers/chromium"`.
→ More: memory/context/stack.md
→ Architecture and flows: docs/ARCHITECTURE.md; file tree: docs/REPO_STRUCTURE.md; Jev: docs/JEV.md
