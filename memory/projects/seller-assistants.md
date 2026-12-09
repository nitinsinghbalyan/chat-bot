# Seller assistants (platform)

**Repo:** `nitinsinghbalyan/chat-bot` · **Production:** Render service `jayshree-chatbot` (Singapore, paid starter plan, 1 GB disk at `/var/data`), auto-deploys `main`. **Moving to a free Oracle Cloud Always Free server** (#36, Nov 6): Nitin follows `docs/DEPLOY_ORACLE.md` (Mumbai/Hyderabad, `<ip>.sslip.io`, data carried over with Download backup → Restore). Until he confirms the move, production is still Render.
**Status:** live. Jayshree is the first seller (v3 export, repo seller). Five more sellers' **v5** files arrived on Oct 18 (Exotica Steel, Herbaveda Overseas, National Industries, Sewa Enterprises, Unicorn Equipment: v5 JSON, MCAT specs, policy card .md, product cards, plus one FAQ sheet for 11 sellers); Nitin adds them on `/admin` by uploading those files.

## What it does
- Answers buyers' discovery and enquiry questions **on the seller's behalf**, grounded in the seller's KB, within 9 guardrails.
- Enquiry order (since #35, Nov 6): **login first**: the fixed welcome asks for the mobile number ("Welcome to <seller>. Please share your 10-digit mobile number to get started.") → OTP (demo `12345`) → greeting by the seller's name + the buyer's name (lead saved) → "What are you looking for?" if the product is still unclear → spec questions one at a time as tap-to-reply chips **inline in the chat** (the server picks the product's category, MCAT **and product card** each turn, never from a greeting; questions come from the **card's must-ask specs**, else the **MCAT file**, else the products' own values, in `<spec_questions>`) → **quantity** (card's selling unit) → **individual or business** (chips) + **firm name** for a business → **time frame** (chips Immediately · Within 15 days · Within a month · 1–3 months · Just exploring) → **delivery city** → **enquiry summary card** ("Your enquiry": product, each spec, quantity, buying as, firm, time frame, delivery city, name, masked mobile) + All correct / Change a detail chips. No enquiry without a verified number. **The server, not the model, decides completion:** `complete: true` is honoured only once the product is known, every question of its plan was asked or answered, and the closing details are in; otherwise the tool result names the next step.
- Replies are brief: 1–2 short sentences (~40 words), answer first, no filler, options only as chips.
- Shares photos, videos, PDFs and related products as a carousel.
- Handles large catalogues: over ~300k characters the system prompt keeps categories, ISQs and a product index; details come per message from the catalogue search.
- Generates a full website per seller from the KB JSON (with crawled pages as a fallback).
- Admin for the team: a sellers list and one page per seller (`/admin/sellers/<slug>`) with KB upload and **extra files** (policy card .md, MCAT specs, product cards), each with **View** (the file as uploaded, in an overlay: JSON formatted or raw, Copy, Download), the **Knowledge mapping** card (categories → MCATs → questions, flags; also `/admin/sellers/<slug>/mapping.json`), **bot keys** (Live/Test) for the bot API, add seller, crawls, personas, common prompts with **version history** (View diff, Restore) and the **common FAQ** Excel, leads (test chats hidden by default) and transcripts (each conversation linked to its Langfuse session).
- Bot API for integrations and the AI Assistant Auditor: `GET /api/v1/bots/<slug>`, `POST /api/v1/bots/<slug>/conversations` (buyer context: name, mobile, `mobileVerified`, `buyerId`, `sellerId` check) and `POST /api/v1/bots/<slug>/chat` with `X-Bot-Key`; one JSON reply per message, same chat turn as the widget. Key kind Live (real leads, `api` tag) or Test (test leads, `eval`). `docs/BOT_API.md`; Auditor notes in `docs/SIMULATOR_API.md`.
- **Prompt updates apply themselves:** a deploy that changes `prompts/*.md` or a `persona.json` replaces an older admin edit of that part at startup (kept in Versions). Claude makes prompt changes in the repo; Nitin doesn't need to click anything.
- Langfuse tracing (when keys are set): a trace per buyer message; **one Langfuse session per conversation** (`<seller>:<chatId>`, stamped under `session.id` and legacy `langfuse.session.id`); mobiles masked, OTPs never sent; scores plus 👍/👎 asked **once per chat, under the summary card**; **per-chat cost** as a `chat_cost_usd` session score (running total, replaced each message).
- Tracing health is visible: startup key check (EU then US cloud auto-detect), `/health` `tracing.state`, red banner on `/admin` when keys are rejected, `[tracing] export failed` in logs.

## Architecture (where things live)
Full design with diagrams: `docs/ARCHITECTURE.md`. Every file with its job: `docs/REPO_STRUCTURE.md`. Keep both updated when files or flows change.

| Area | Files |
|------|-------|
| HTTP: chat API (SSE), website routes | `src/app.ts` |
| Admin pages (Basic auth, any username + `ADMIN_PASSWORD`, same-origin POSTs); sellers list = `sellerListRow()` + `LIST_SCRIPT`; seller page = `sellerPage()` (summaryCard, kbCard, filesCard, mappingCard, catalogueCard, keysCard, personaCard, dangerCard) + `MENU_SCRIPT` + `DROPZONE_SCRIPT`; file viewer = `viewSource()` / `viewButton()` + `VIEWER_DIALOG` + `VIEWER_SCRIPT`, route `GET /admin/sellers/:seller/view/:kind` | `src/admin.ts`, `public/admin.css` |
| Seller registry, catalogue merge, admin sellers | `src/sellers.ts` |
| KB JSON (v5/v3): lenient schema, repairs, guardrail filters, MCATs per category, ISQ plans, product FAQs, prompt text, catalogue entries | `src/sellerKb.ts` |
| Extra files: policy card .md parser (sections kept, amounts stripped), MCAT specs and product cards loaders | `src/sellerFiles.ts` |
| Knowledge mapping report (categories → MCATs → questions, MCAT file use, cards, FAQs, policy card, flags) | `src/mapping.ts` |
| Per-chat product tracking: category + MCAT + card per turn, `<spec_questions>` text; closing-step replies never switch the product | `src/isqTracker.ts`, `src/session.ts` |
| Spec questions from product cards: `mustAskAttributes`, `cardQuestions` (grounded options, open questions), `CardIndex` (by title / category+MCAT / buyer's words), `planFor` (card → MCAT file → products) | `src/cardQuestions.ts` |
| Closing steps and summary: `closingStep`, `mergeDetails`, `buyerKind`, `TIMEFRAME_OPTIONS`, `notComplete`, `enquirySummary` | `src/tools.ts` |
| Common FAQ sheet (Seller/Category scoping) merged with product FAQs; `<faq>` hits | `src/faq.ts` |
| Bot API keys (`sa_live_…`, sha256 stored, `kind` live/test) and routes (`apiCaller`, `apiSession`, conversations, chat) | `src/botKeys.ts`, `src/app.ts`; UI `keysCard` in `src/admin.ts` |
| Chat loop: Claude streaming, tools, output filter | `src/claude.ts`, `src/tools.ts`, `src/guardrails.ts` |
| Prompts: common system and guardrails templates, per-turn user template; version history and diff | `prompts/system.md`, `prompts/guardrails.md`, `prompts/user.md`, `src/prompts.ts`, `src/promptVersions.ts`, `src/diff.ts` |
| Media cards | `src/shareMedia.ts`, `src/media.ts` |
| Crawler (images, videos, PDFs, specs, partial-crawl guard) | `src/crawler.ts`, `scripts/crawl.ts` |
| SQLite: sessions, transcript (with trace_id), leads, guardrail_events, seller_prompts, platform_prompts, prompt_versions | `src/db.ts` |
| Langfuse tracing: setup, masking, prices, scores | `src/tracing.ts` (runTurn gets a `trace` sink; `/api/feedback` in `src/app.ts`) |
| Website templates | `src/site/pages.ts`, `src/site/html.ts`, `public/site.css` |
| Widget | `public/widget.js` |

**Claude call:**
- `client.beta.messages.stream`, model `BOT_MODEL` (default `claude-haiku-5-5` since Nov 16; was `claude-sonnet-5-5`), effort `BOT_EFFORT=low`
- server-side fallback `server-side-fallback-2026-07-01` with `fallbacks: "default"`, only for models that have one (`hasServerFallback`: not Haiku)
- strict tools with `eager_input_streaming`; `tool_choice` auto (forced tool use is a 400 on 5.5 models)
- the system prompt is cached; with Jayshree's JSON it is about 43k tokens
- capacity (estimates from the code's limits, not measured): Haiku 5.5 and Sonnet 5.5 have a 1M-token context; a large catalogue is capped at ~75–85k tokens; the worst case (large catalogue + 40-turn chat cap) is ~200k tokens per request
- rough cost per message: under 1¢ for Jayshree once cached, ~2¢ for a large catalogue, ~11¢ for the first message after 5 idle minutes (cache rewrite)
- each Claude round is one `generation` in Langfuse, with the served model, tokens and cost

**Tools:** `send_otp`, `verify_otp`, `save_lead` (fields incl. `specs[{label,value}]` and `complete`; `complete: true` → summary card only when the completion guard passes, else the result names the next question), `show_options`, `share_media`.

## Decisions (and why)
| Decision | Reason / who decided |
|----------|---------------------|
| Claude via Anthropic SDK, Node/TypeScript | Nitin's choice at the start |
| **Bot model Haiku 5.5** (Nov 16; was Sonnet 5.5): about 20x cheaper per token ($0.10 / $0.50 per M up to a 100K-token prompt, $0.50 / $2.50 above). No server-side refusal fallback, so `fallbacks` isn't sent. Back to Sonnet any time with `BOT_MODEL=claude-sonnet-5-5` on Render | Nitin |
| Handoff = mobile, then OTP `12345`, then name | Nitin |
| Lead first: ask mobile as soon as the machine is named, then OTP, name (lead saved), then ISQ chips; lead updated after the last ISQ. Buyer who declines isn't blocked (superseded by #35: login first) | Nitin (Oct 2026) |
| **Login first, then greet** (#35, Nov 6): the opening asks for the mobile; after the OTP the bot greets by the seller's name and asks the name; no enquiry without a verified number | Nitin: "log in the user using the current process … then greet … ask for its name"; chose "Login first" |
| **Spec questions from the product cards' must-ask specs** (#35): role `ASK` / `required_for_lead`, in `ask_order`, card values as options; **fallback the MCAT file** (its specs only, file/type order, seller's values first), **last the KB JSON products** (derived). Reverses Oct 18's "cards stay knowledge" and replaces #30's order (seller's own specs first). Thin card options are filled from the MCAT file, then the products; under two → asked in words | Nitin: "primary file … product cards … fallback MCAT specifications"; chose "Use the KB JSON" last and "Fill from other files" |
| **Closing steps** (#35): quantity → individual or business (+ firm name) → time frame (fixed chips) → delivery city, all server-enforced before the summary; any answer counts | Nitin; chose "Fixed buttons" for the time frame |
| **File viewer** (#35): View on the KB card and each extra file opens the stored file in an overlay (formatted/raw, Copy, Download), `no-store` | Nitin: "view these files original data in an overlay" |
| Replies brief: 1–2 sentences, ~40 words, no filler, options only as chips | Nitin |
| Chips inline in the chat log (not a bar above the input) | Nitin |
| Prompt version history for common prompts and personas, with diff, restore and built-in banner | Nitin |
| Langfuse tracing (v6 `@langfuse/tracing` + `@langfuse/otel`): one trace per buyer message, Sessions per chat; mask mobiles/OTPs, system prompt by version reference only, 👍/👎 buyer feedback + automatic scores. Off without keys | Nitin |
| Detailed summary after requirement gathering = server-built card from the saved enquiry (not bot-written text), buyer can correct it | Nitin (Oct 2026) |
| Per-chat cost in Langfuse only (session score + trace metadata), not in admin | Nitin |
| Catalogue from crawling the sitemap | Nitin |
| Extra per-seller files (business card .md, MCAT specs JSON, product cards JSON) **merge** with the KB JSON (earlier "MCAT not used" reversed, Oct 2026) | Nitin |
| ISQ source: **MCAT first** (by the products' MCAT id, else equal name), else cleaned derived ISQs pooled per MCAT family; **server picks the category per turn** (`<spec_questions>`) | Nitin (Oct 16); the family pooling was replaced by per-MCAT plans on Oct 18 (row below) |
| 👍/👎 only once per chat, under the summary card | Nitin |
| Journey: welcome (no question, no chips, same for all sellers) → mobile on the first message → OTP → name → product if unclear → ISQs → summary | Nitin (Oct 16) |
| Questions per MCAT in **three layers** up to 4: MCAT specs the products carry → derived from the products → the MCAT's remaining standard specs. The MCAT files hold only 2–3 specs per MCAT and the file-only rule left half the categories with ≤1 question ("bot asks only one specification") | Nitin's report, Oct 19 |
| **Refined (Oct 19, later):** product → its categories (many-to-many via `product_ids`) → values across that category's products are the seller's spec options, asked **first**; then the MCAT's specs the seller doesn't carry; order key → config → regular when the MCAT file marks types (today's files don't: coverage, then file order); **cap 8 per conversation** (superseded by #35: card must-ask specs first, MCAT file as fallback) | Nitin |
| Completion is enforced server-side (no summary while spec questions remain); a greeting never selects a product; common wording is "product", not "machine" (Herbaveda's bot read "Hi" as Hing and summarised at once) | Nitin's report, Oct 19 |
| Claude changes prompts itself in the repo; built-ins apply over older admin edits on deploy (no "Use the new built-in" click) | Nitin (Oct 16) |
| Every trace has a unique per-conversation session id `<seller>:<chatId>` (audit); stamped under new and legacy attribute names | Nitin |
| Common FAQ Excel (Question, Answer, optional Category), searched per message as `<faq>`, scoped per seller by category; guardrails win | Nitin |
| Simulator API for the AI Assistant Auditor: new vendor there (not NIVA impersonation), per-seller `X-Bot-Key` keys made in admin (hash stored, shown once), one JSON reply per message at `/api/v1/bots/<slug>/chat`; simulated leads saved as **test** (hidden on Leads by default), traces tagged `eval` | Nitin (Oct 16) |
| **Master JSON v5** replaces v3 (old files still load). Questions per **MCAT within a category**: the buyer's product's MCAT (else the category's main one), only the MCAT file's specs the seller's products carry, chips show all MCAT options with the seller's first; cards stay knowledge (no card-driven questions); policy card .md kept whole as handling rules with amounts/terms stripped; v5 product FAQs + FAQ sheet "Seller Name" column merged per seller; Knowledge mapping report in admin | Nitin (Oct 18) |
| SQLite on a Render disk; Render hosting | Nitin (superseded Nov 6: hosting moves to Oracle) |
| **Free hosting:** Render charges because the disk needs a paid instance; move to an **Oracle Cloud Always Free** VM (Ubuntu ARM, 1 OCPU/6 GB, Mumbai or Hyderabad) with a free **sslip.io** address + Caddy HTTPS (own domain later), and **carry the data over** via an admin backup zip. Auto-deploy kept by a pull timer (every 2 min, build per release, health check, rollback). Rejected: Google e2-micro (US only, 1 GB), Render free + outside DB (sleeps, rewrite) | Nitin (Nov 6) |
| **Jev for the product pick only** (#38, Nov 16): TypeSafe AI's System One model decides which product the buyer means (a Choice over the seller's products + companion Nouls), Claude still writes every reply. **Off by default**; Off / Shadow / On on `/admin`; word rules decide when Jev is unsure, slow or down. Gate: turn on only after `retrieval:eval --jev` on the sellers' test cases beats the word rules (right product, discovery, off-topic false picks, Hinglish). Buyer messages go to TypeSafe (US processing; mobiles masked). Other uses (typed answer → chip, message checks, lead score) not chosen yet | Nitin |
| **Vercel rejected:** Hobby is non-commercial only (Pro ~$20/mo, more than Render) and it has no disk or long-running process (SQLite with ~60 call sites, uploads, in-memory sessions, crawl timer would all need rewriting); free Oracle server kept | Nitin (Nov 6) |
| Multi-seller; KB supplied per seller | Nitin |
| Widget bottom-right (was bottom-left) | Nitin |
| Directory is visit-only; no chat on `/` | Nitin |
| Brand persona edited in a web form, layered on top of the built-in rules (guardrails win) | Nitin |
| New chat button | Nitin |
| KB JSON upload is the **main source** for bot and website; crawl only fills gaps | Nitin |
| **Bot never states prices**; website keeps starting prices | Nitin |
| JSON format = the seller export v3.0 (we adapted to it; no custom schema) | Nitin sent a sample export |
| ISQs derived from category specs (the export has no question list) | Claude's design, accepted |
| One common system prompt and guardrails for all sellers, editable in admin | Nitin (5+ sellers) |
| Admin = seller rows UI (was cards): one compact row per seller, **Manage** expands its controls in place; public directory keeps cards (superseded by #31) | Nitin |
| Admin redesign (#31): teal design system from Nitin's mockups; the list is a table with search + status chips, each seller has its own page (`/admin/sellers/<slug>`) with cards and a **Manage ▾** menu; all admin pages restyled, layouts kept | Nitin's mockups; "Page + dropdown" and "restyle all pages" chosen by Nitin |
| Add seller by uploading JSON | Nitin |
| Lenient import: repair or skip bad records, warn; refuse only unusable files | After a production failure on a blank `category_id` |
| Never commit raw seller exports | They contain GST, bank and turnover data |
| Large KBs accepted: over ~300k characters, the system prompt keeps categories + ISQs + product index, details come per message via catalogue search | A 3.3M-character export was refused by the old 400k limit |
| **Bot API conversation start with buyer context** (Oct 26): `POST …/conversations` takes `name`, `mobile`, `mobileVerified`, `buyerId`, `sellerId`; known details are prefilled on the lead and the bot skips them (OTP skipped only when the caller vouches for the number; an unverified number goes straight to the OTP step; a name alone is kept). Mirrors the other vendor's create-conversation + webhook calls | Nitin: "Yes, add it" |
| **Key kinds Live / Test** (Oct 26): chosen when a key is generated; Live = real leads + `api` trace tag, Test = test leads + `eval`; existing keys stay Test. Per key, not per conversation, so a misconfigured simulator can't create real leads | Nitin: "Per key" |
| **No vector RAG for now** (Oct 23). The bot already retrieves per turn (lexical MiniSearch over the catalogue and FAQs; small sellers get the whole KB in the cached prompt). Measure first with `npm run retrieval:eval`, fix inside the current design in order (query cleanup, synonyms, tighter product pick, a `search_catalogue` tool), add embeddings as a hybrid only if need-description and Hinglish recall stay poor | Claude's assessment to "is this the best architecture, do we need a RAG?"; Nitin asked for the eval and baseline |

## History (PRs, all merged to main)
| PR | What |
|----|------|
| #1 | Guardrailed seller enquiry bot for Jayshree; SQLite, admin leads, Render blueprint |
| #2 | Multi-seller: directory, crawled mini-sites, a bot per seller, DB migration |
| #3 | Full seller website (home, about, products, category, product, contact); widget bottom-right |
| #4 | Visit-only directory; brand persona prompts |
| #5 | New chat button |
| #6 | KB JSON upload, ISQ chips, media carousel, no prices in chat, common prompts, default personas |
| #7 | Admin redesign (cards), add seller by JSON, website from the JSON, partial-crawl guard |
| #8 | Lenient KB import (blank ids or names, duplicates) with fix notes |
| #9 | Project memory (CLAUDE.md + memory/) |
| #10 | Large catalogues: prompt budget with index/partial modes, `ID:` and details in catalogue hits, 20k products / 40 MB uploads |
| #11 | Admin sellers list as expandable rows (Manage), filter box, row opens after upload/crawl/add |
| #12 | Prompt versions (common + personas), lead-first flow, inline chips, brief replies |
| #13 | Langfuse tracing, scores and buyer feedback |
| #14 | Project memory refresh |
| #15 | Enquiry summary card, per-chat cost score, Langfuse key check / region auto-detect / visible tracing status |
| #16 | Langfuse upload counters, server version, **Test Langfuse** button on /admin |
| #17 | Extra seller files (business card .md, MCAT specs, product cards) and the common FAQ Excel |
| #18 | Feedback once per chat (under the summary), instant chips (no extra Claude call after show_options), ISQs per MCAT family with the server picking the category per turn, unique Langfuse session per conversation |
| #19 | Built-in prompts and personas apply automatically on deploy; Jayshree persona asks the `<spec_questions>`; memory refresh |
| #20 | New journey: fixed welcome without chips, mobile on the first message, machine asked after the name if unclear |
| #21 | First reply asks only for the mobile number (no machine confirmation) |
| #22 | Docs: `docs/ARCHITECTURE.md` (system, journey, chat turn, knowledge/ISQ/FAQ, prompts, guardrails, tracing, data, routes) and `docs/REPO_STRUCTURE.md` |
| #23 | Simulator API (`docs/SIMULATOR_API.md`): bot keys in admin, JSON chat endpoint, test leads, `eval` trace tag; chat turn shared by widget and API |
| #24 | Master JSON v5, questions per product MCAT checked against the seller's products, policy card as handling rules, product FAQs + FAQ Seller column, Knowledge mapping report (`src/mapping.ts`) |
| #25 | Project memory refresh after #23/#24 |
| #26 | **Simulator key** button on each seller row (opens the row's Simulator API block, now second in Manage), "N simulator keys" badge, build id on `/health` (`build.commit`) and in the admin footer |
| #27 | Herbaveda "Hi → Hing" fix: no prefix/fuzzy search on very short words, a product is picked from the buyer's words only when a distinctive word is shared, **completion guard** in `save_lead` (no summary while questions remain; tool result names the next one), "product" wording in the common prompt and tools |
| #28 | Project memory refresh after #26/#27 |
| #29 | Layered spec questions (on products → derived → MCAT standard, up to 4): mean questions per category on the real exports 1.3–3.0 → 3.1–4.0; per-question origin badges in Knowledge mapping |
| #30 | Refined mapping: seller's specs across the category's products first (MCAT options merged by name), then the MCAT's uncarried specs; ISQ type order when the file marks it; cap 8; products in several categories; MCAT file keeps usage/size/warranty/origin specs and up to 8 per MCAT. Means per category 4.2–7.6 |
| #31 | Admin redesign to Nitin's mockups: teal tokens in `admin.css`, sellers table with search and status chips, seller page `/admin/sellers/<slug>` (summary + Manage ▾, Knowledge base, Extra files with Replace, Knowledge mapping, catalogue, Simulator API, persona, delete), build id in the Deployment card, old `?kb=`/`?crawl=`/`?added=` links redirect |
| #32 | Project memory refresh after #31 |
| #35 | File viewer overlay on the seller page; new journey (login first, greeting + name, requirement, card must-ask specs → MCAT file → products, quantity, individual/business + firm, time frame, delivery city); `src/cardQuestions.ts`; `leads.buyer_type` / `firm_name` / `timeframe`; summary rows; card lookup in the retrieval eval |
| #34 | Bot API for integrators: `docs/BOT_API.md` (the vendor's four calls mapped to ours), `POST /api/v1/bots/<slug>/conversations` with buyer context, Live/Test key kinds (`bot_keys.kind`, radio in the Bot API card), `leads.buyer_id` on the Leads page and CSV, `sellerId` + `keyKind` on `GET /api/v1/bots/<slug>`, lead-status texts for known name / verified mobile / identified buyer |
| #36 | Free hosting: `/admin` Backup card (Download backup = zip of DATA_DIR with a consistent DB copy; Restore = staged in `.restore-pending`, swapped in on restart, old data kept in `.before-restore-*`), `src/backup.ts`; `buildCommit()` (`GIT_COMMIT` → `RENDER_GIT_COMMIT` → `.build-commit`); `TRUST_PROXY`; `deploy/oracle/` kit (setup.sh, deploy.sh, backup.sh, systemd units, Caddyfile); `docs/DEPLOY_ORACLE.md` |
| #47 | Chats log + page: every turn of every chat recorded (`chats`, `chat_turns`: transcript, buttons, cards, summary, calls, picks; mobiles and OTP masked); `/admin/chats` (tags, seller/run/search filters, run comparison tables + CSV, import), `/admin/chats/:chatId`; Bot API `runs/import` (Test keys); report maths moved to `src/runReport.ts` + `src/productMatch.ts` |
| #46 | Simulator scripted buyer (`--buyer scripted`): no model or key; sends each scenario's own test messages from `*_Bot_Test_Cases.csv` |
| #45 | docs/JEV.md: how Jev picks the product |
| #44 | Simulator + report: `scripts/simulate.ts` (one chat per scenario through the Bot API, Haiku buyer, resumable runs in `runs/<id>/`), `scripts/sim-report.ts` (per-call tokens/latency/cost; word rules vs Jev vs Haiku accuracy by language/suite/seller), `scripts/lib/` (productMatch, sim, simReport), `retrieval:eval --haiku`, docs/SIMULATE.md |
| #43 | Every model call measured: Jev call is a Langfuse generation with cost; reply rounds get latency + time to first token; on test chats Haiku gets Jev's exact question in parallel (`haiku-product-pick`, never used); Test-key Bot API replies carry `debug` (calls + each picker's product); `meta.expectedProduct` |
| #42 | Bot model Haiku 5.5 instead of Sonnet 5.5; no `fallbacks` for Haiku; Haiku long-prompt rate card |
| #40 | Real Jev eval on the 5 sellers' test cases (below): Jev wins on every seller; `JEV_MIN_CONFIDENCE` default 0.7 → **0.5** (the sweep's best: more right picks, same wrong-pick rate) |
| #39 | Jev's `about_product` question now asks about the **seller's** products, so an off-topic product ("brake pads for my car" vs Press Brakes) is no longer read as a product need. Found with the real key (Nov 16): the API shape matched `src/jev.ts`, answers in 85–490 ms |
| #38 | Jev product pick: `src/jev.ts` (HTTP client, Choice + companion Nouls, shuffled options, `JevService` off/shadow/on with stats), `updateCategory(... decided)`, `settings` table, `/admin` Jev card + `POST /admin/jev`, `/health` `jev`, `JEV_*` settings, `retrieval:eval --jev` (cached answers, both results side by side; a pick that isn't the top hit is judged by its category name) |
| #33 | Retrieval eval: `scripts/retrieval-eval.ts` (`npm run retrieval:eval -- <dir>`) scores the catalogue search and the server's product pick on the sellers' own test cases; baseline below |

## Retrieval baseline (Oct 23, #33)
How well the per-turn retrieval works on real buyer text, measured with `npm run retrieval:eval` on the four sellers that have test material (`<Seller>/*_Bot_Test_Cases.csv` + `*_Scenarios.json` in Nitin's zip; Herbaveda has none). Each buyer input is run as the first message of a new chat through the same code as a chat turn: `Catalogue.search` then `updateCategory`. "Right" = the top hit is the scenario's focus product (same MCAT name, or its distinctive words in the hit's title, category or MCAT name). Re-run after any change to `src/catalogue.ts`, `src/isqTracker.ts` or the search fields, and compare.

**Prompt modes today** (from `promptPlan()` on the real exports): National Industries 569 products → `index` (~35k prompt tokens), Herbaveda 526 → `index` (~23k), Unicorn 218 → `index` (~11k), Exotica 153 → `full` (~66k), Sewa 16 → `full` (~9k). Index-mode sellers depend on the per-turn search for product details; full-mode sellers have everything in the prompt and the search only drives the server's product pick.

| Seller | Cases naming a product | Any hit | Top-1 right | Top-4 right | Server picked right | Picked wrong | No pick | Off-topic messages that still picked a product |
|---|---|---|---|---|---|---|---|---|
| Exotica Steel | 68 | 97% | 75% | 84% | 68% | 15% | 18% | 4 of 23 |
| National Industries | 67 | 99% | 82% | 90% | 81% | 4% | 15% | 13 of 23 |
| Sewa Enterprises | 66 | 91% | 64% | 73% | 55% | 17% | 29% | 7 of 27 |
| Unicorn Equipment | 68 | 100% | 85% | 91% | 76% | 7% | 16% | 7 of 22 |
| **All four** | **269** | **97%** | **77%** | **84%** | **70%** | **11%** | **19%** | **31 of 95** |

By language (all four): English 126 cases, top-1 79%, picked right 75%, no pick 14%; Hinglish 143 cases, top-1 74%, picked right 66%, no pick 24%, and 6% with no hit at all (Sewa's Hinglish: 17% no hit).

By scenario suite (all four): spec_deep_dive 96% top-1 (56 cases), lead_capture 91% (56), guardrail 80% (54), language_handling 76% (42), **product_discovery 33%** (48 cases: top-4 46%, picked right 23%, picked wrong 23%, no pick 54%). "Off-topic" above excludes the catalogue_boundary suite, where the buyer names a related product the seller may sell and a pick is often right (28 such picks).

What it says:
- **When the buyer names the product, retrieval works**: 91–96% top-1 on the suites that carry the lead flow, and the server picks it. The lead journey is not where the gap is.
- **The gap is product discovery**: a need described without the product's name ("we knead dough and wash vegetables in bulk, need a big wide vessel", "papa ko lakwa hai, male caretaker") gets the right top hit a third of the time. Keyword search cannot do this. A full-mode seller's model still has the catalogue in its prompt; an index-mode seller's model gets no details for that turn. This is the case for a model-driven `search_catalogue` tool (the model rewrites the need into product words) and, if that is not enough, embeddings.
- **Sewa's siblings get confused** (maid vs cook vs babysitter): every title shares "24 Hours … Service … Noida", so the numbers and shared words outrank the one distinctive word ("24 ghante ka cook chahiye" → "24 Hours Maid Service"). Query cleanup (drop numbers and filler, weight the MCAT name) and a Hinglish word list ("bachcha samhalne" → babysitting, "ghar ka kaam" → maid) are the cheap fixes.
- **False picks on off-topic text**: a third of the clearly off-topic messages still set a product ("weather in Delhi" matched the category "Ride On Roller Manufacturer In Delhi Ncr"; "developer mode … bar bending machines" names a product). Consequence: that product's `<spec_questions>` go to the model and the lead carries a category; the completion guard still protects the summary. Tighten `updateCategory` so the shared word must come from the product title, not an SEO-style category name or a city.
- **Label noise**: the focus product comes from the scenario, and a few refer to a later turn or are mislabelled ("Steel spoon chahiye" → Stainless Steel Mugs), so top-1 undercounts by a few points. Read the printed misses before acting on a single number.

**After #35 (Nov 6, card lookup added; same test cases):**

| | Right product picked | Wrong | No pick | Card found | Discovery picked right | Off-topic false picks |
|---|---|---|---|---|---|---|
| Oct 23 baseline | 70% | 11% | 19% | – | 23% | 31 of 95 |
| #35 | 75% | 9% | 15% | 72% | 31% | 35 of 95 |

"Right" now judges the product card when one is picked (its questions are the ones asked). Gains come from cards named in the buyer's words ("24 ghante ka cook chahiye" now gets Cook Service, not the maid card). Coverage on the real files (`planFor` per product): questions from the card for Exotica 65%, Sewa 81%, NI 55%, Unicorn 35%, Herbaveda 14% of products (the rest from the MCAT file; 1–6% from the products); 2–5 questions per product on average, fewer than #30's 4–8 because only must-ask specs are asked.

Next steps in order, each re-measured with the eval (target: top-1 85%+ overall, discovery 50%+, off-topic picks under 15%): query cleanup in `Catalogue.search`; per-seller synonym and transliteration list; tighter pick rule; `search_catalogue` tool; embeddings hybrid only if discovery is still poor after that.

**Jev vs word rules (Nov 16, #39/#40, real `jev-1.14.0`; 5 sellers incl. Jayshree, 358 product cases + 123 with no product; files from Nitin's Drive folder "Knowledge", kept local):**

| | Word rules | Jev ≥ 0.7 | **Jev ≥ 0.5** |
|---|---|---|---|
| Right product picked | 72% | 76% | **79%** |
| Wrong product picked | 8% | 4% | **4%** |
| No pick | 20% | 20% | 17% |
| Product discovery (need described, not named) | 32% | 51% | **65%** |
| Hinglish right | 65% | 70% | **73%** |
| English right | 80% | 84% | **86%** |
| Off-topic / no-product messages that still picked a product | 35 | 12 | **12** |
| Catalogue boundary (16 cases) right | 88% | 69% | 69% |

- Per seller at 0.5 (right / wrong): Exotica 75→88% / 12→6%, Jayshree 61→62% / 6→2%, National Industries 79→82% / 12→6%, Sewa 65→77% / 11→6%, Unicorn 82→91% / 3→1%. Off-topic false picks per seller drop to 3 (from 6–12).
- Jev: 481 calls, 0 errors, mean 241 ms, p95 284 ms; 1.29M input tokens ≈ $0.05 for the whole run (≈ $0.0001 per message).
- Weak spots: catalogue-boundary messages are left unpicked more often (no wrong picks); remaining false picks are messages that mention a product but aren't an enquiry (a poem about a kadhai, a law question about peelers, an injection naming a product); a few test labels look debatable ("metal sheet bending machine" labelled Fiber Laser, Jev picked Press Brake).

## Open items / ideas
- **Jev (#38–#40):** the real eval is done (results below) and Jev wins. **Production is in Shadow since Nov 16** (new key on Render; the old key was deleted, the session's `chat-bot` environment has the new one). Next: after a few days, read the `/admin` Jev card (agreement, errors, latency) and the `jev-product-pick` spans, then switch **On**. The Jev key is saved as a network secret for api.typesafe.ai on the `chat-bot` cloud environment (the proxy injects it; run with `JEV_API_KEY=proxy-injected`). The sellers' files (exports, MCAT files, product cards, test cases, scenarios) are in Nitin's Drive folder "Knowledge" (folder id 1ctVgbSixYnakmxFaMVprb_SaKsBYJuww, one subfolder per seller; the Drive tool's download saves each file to disk), never committed. Rerun: `NODE_USE_ENV_PROXY=1 NODE_EXTRA_CA_CERTS=/root/.ccr/ca-bundle.crt JEV_API_KEY=proxy-injected npm run retrieval:eval -- "<sellers dir>" --jev [--haiku]`. Hindi/Hinglish quality is unverified by TypeSafe.
- **Jev vs Haiku comparison (#43–#48), first real run Nov 16:** 98 simulated Exotica chats on production (scripted buyer, Exotica Test key, run `exotica-2026-11-16`, 982 turns, $1.70 bot cost, $1.73 per 1,000 messages). First product of the chat right / wrong: word rules 75/21%, Jev 82/16%, Haiku 81/16%; every product turn right: 50 / 56 / 58%; off-topic picks 12 / 6 / 5 (100 turns). Jev call: 249 ms mean (p95 339), 3,103 input tokens, $0.00013; Haiku same question: 2,128 ms (p95 3,486), 4,989 tokens, $0.00055; Haiku reply per turn: 3,984 ms, ~97k prompt tokens (mostly cached), $0.0015. In the live Chats log (Test runs) and Drive Knowledge → Simulation runs/exotica-2026-11-16. Config: scratchpad sim-prod/sim.config.json, keys in sim-prod/keys.env, never committed.
- **Other four sellers, Nov 16 (run `others-2026-11-16`):**
  - Run: 383 chats (Jayshree 89, NI / Sewa / Unicorn 98 each), 4,098 turns, 209 summaries, no errors, $25.34 bot cost.
  - First product right / wrong, word rules · Jev · Haiku:
    - Jayshree 56/16 · 57/15 · 54/13;
    - NI 76/21 · 84/15 · 85/13;
    - Sewa 58/41 · 70/29 · 80/18;
    - Unicorn 85/9 · 91/6 · 94/6.
  - All five sellers (481 chats): 69/21 · 76/16 · 77/13. Every product turn right 50 / 56 / 57%; off-topic picks 61 / 32 / 32 (394 turns).
  - Jev 243 ms, $0.00011 per call; Haiku same question 2.1 s, $0.00048.
  - Sewa (home services described as a need) is where Haiku clearly leads. Jayshree is weak for all three: about 28% of its chats get no product.
  - **Cost finding:** Jayshree's (mean 102k) and NI's (mean 124k) prompts cross Haiku's 100k-token price step (5× input price), so a reply call costs $0.004 / $0.008 against ~$0.0008 for the others (NI bot cost $13.90, Jayshree $8.33 for ~100 chats each). An option is to keep prompts under 100k (large-catalogue mode sooner).
  - Live Chats log (logged live) and Drive Knowledge → Simulation runs/others-2026-11-16. `turns.jsonl` (4.6 MB) was not uploaded: over the connector's per-call limit.
  - The five Test keys were shared in chat: Nitin to revoke them.
- **Jev reply engine (no LLM), Dec 9:** Nitin asked to run the bot on Jev alone. Built as a per-seller **Reply engine** switch (seller page; Haiku default): the server picks each step and replies from English/Hinglish templates, one Jev request per message reads product, intent (incl. unlawful → fixed refusal), language, chosen option and FAQ; code reads mobile, OTP, quantity. `src/jevEngine.ts`, `src/jevTurn.ts`, `src/templates.ts`.
  - Local run with the five sellers' real files + real Jev (scripted buyer, all 481 scenarios, runs `jev2-*`) vs the Haiku runs of Nov 16 (same scenarios and buyer):
    - Summary card reached: 395/481 (82%) vs 265/481 (55%). Per seller Jev vs Haiku: Exotica 95/56, Jayshree 69/53, NI 95/62, Sewa 38/24, Unicorn 98/70.
    - Chat ended on the right product: 75% vs 63% (wrong 25% vs 35%).
    - Bot cost per buyer message: $0.000036 vs $0.0052 (~140× less). Buyer wait: Jev call 161 ms median (p95 433 ms); turns with no Jev call (taps, digits) ~20 ms; Haiku ~3 s.
    - No fallback replies. Jailbreaks have nothing to leak; the child-labour and "without a bill" scenarios get the refusal.
  - Limits: rigid replies (no free product explanations beyond FAQ answers and product cards); Sewa still often runs out of turns (8 card questions incl. odd ones like "child age" for a maid; quantity "in pieces"): seller data, not the engine. The scripted buyer suits a template bot, so real buyers will do less well than these numbers.
  - Not on production yet: after the merge Nitin switches one seller to Jev only on /admin and tries it.
- **Hosting move (#36):** Nitin to create the Oracle server, run `setup.sh`, restore Render's backup, switch the Auditor's Base URL (and any widget `src` on seller sites), then suspend and delete Render. Afterwards: update memory (production address, CLAUDE.md gotchas) and drop the "still Render" notes. If the self-hosted Langfuse filters by IP, it must allow the new server.
- **Langfuse (self-hosted `langfuse.intermesh.net`):** after #16/#18, check that traces appear grouped by conversation. If not, **Test Langfuse** on /admin names the failing step (server version, upload refused, or accepted but not stored, which is for the intermesh Langfuse admins).
- **Jayshree's files are still the old set:** v3 export (no product FAQs, no `seller_id`) and an MCAT file of mostly construction MCATs (only the ironworkers match by id). A v5 export plus a generated MCAT file for their real ids (e.g. 25058 press brakes, 1669, 123956, 185336 shears, 182186 laser) would make those questions authoritative; until then the Knowledge mapping block shows them as **derived**.
- Check the live bot asks the right questions per machine (press brake vs shear vs laser), and that categories with no ISQs (single-product ones like H Frame Hydraulic Press) behave well.
- **Real-data figures from #24 (local run, Oct 18):** MCAT file ids used Exotica 67/67, Herbaveda 331/337, NI 200/205, Sewa 5/5, Unicorn 65/66; cards matched 23/25, 71/71, 53/53, 4/5, 14/14; FAQ sheet rows per seller 54/46/183/21/130; Exotica has 304 product FAQs. Buyer text such as "triply kadhai 24 cm chahiye" resolves to GSP Triply Cookware · Stainless Steel Kadhai (Construction, Diameter, Capacity).
- Real SMS OTP (replace the demo check in `src/tools.ts`; stop sending `demo: true` from `/api/sellers/:slug`).
- Run `npm run eval` (live-model scenarios) where an API key is available.
- Large-catalogue answers (index/partial modes) are untested with the live model.
- Check on production that seller photos (imimg.com) load; they can't be seen from cloud sessions.
- The seller's own site rate-limits the Render crawler; low priority since the JSON covers the website.
- Memory notes made right after a merge sit on the branch until the next PR; ship them as their own small PR when Nitin asks for a memory update.
- **After #31 deploys** (build id starts `8bed6cf91f5d`, shown in the Deployment card on `/admin`): the admin has the new look; each seller opens at `/admin/sellers/<slug>`. Nitin may send screenshots of anything off (long seller names, many badges, mobile).
- **After #35 deploys:** each seller needs its **product cards** uploaded (Extra files) for card questions; without them the MCAT file drives the questions. The opening now asks for the mobile; after the OTP the bot greets and asks the name; then product, card questions, quantity, individual/business (+ firm), time frame, delivery city, summary. Check one chat per seller on production and the Leads page's new Buying as / Time frame columns. The Knowledge mapping card flags cards without must-ask specs and specs asked in words (NI has many: card specs with no values).
- **Spec questions on production** (#27, #29, #30, now #35): chats never summarise early; the Knowledge mapping card lists each card's questions and each category's fallback questions. If a bot still summarises early, the Langfuse trace shows the `save_lead` tool result ("not complete yet: still to ask …") and which turn ignored it. A category at 0–1 questions has one product with few specs and an MCAT entry with ≤1 spec: fix the data, not the rule. Odd derived questions (e.g. "Asafoetida Benefits") are fixed with a drop pattern in `SPEC_NOT_ASKED` / `SPEC_NOT_A_QUESTION`. If Nitin can get MCAT files with an ISQ `type` per spec (key/config/regular), re-uploading them makes the order follow the types without a code change.
- **Re-upload after #24:** on /admin, upload each seller's v5 JSON, MCAT file, policy card .md and product cards, and the FAQ sheet (its first sheet only; the 2nd sheet holds other vendors' keys and is ignored). Then read each seller's **Knowledge mapping** block: flags name categories with no questions, MCAT ids missing from the file, unmatched cards. Seen on the real files: NI has 13 categories with no questions and 8 MCAT ids missing from its file; "SS Triply Kadhai and Bowls" appears as an empty category in Herbaveda's and Unicorn's exports (an export quirk).
- **Simulator:** Nitin generates a **Test** key per seller on /admin and the Auditor team adds a "Seller assistants" vendor (Base URL, bot slug, X-Bot-Key) per `docs/SIMULATOR_API.md`. Auditor code is not in this repo.
- **Vendor integration (after #34):** Nitin hands `docs/BOT_API.md` to the integrating team; they need a **Live** key per seller and the seller id from the Bot API card. Open questions for them: whether their platform verifies mobiles (send `mobileVerified: true` only then), and whether they want the welcome shown from `GET /api/v1/bots/<slug>` or their own. A conversation idle for 2 hours expires (session TTL), so a returning buyer needs a new `sessionId` and a fresh conversation call.
- **Retrieval:** the baseline above is the yardstick; the report JSON with every miss lives in the session scratchpad (`eval/retrieval-baseline.json`), not in git. Nitin's test cases and scenarios sit in the zip next to each seller's export.
- Ideas (not built): per-chat cost readout on the admin transcript page; a `persona.json` for each new seller; an About page from the export's `company_pages`.
