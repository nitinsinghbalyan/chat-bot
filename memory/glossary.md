# Glossary

Shorthand and internal language for the Seller assistants project.

## Product terms
| Term | Meaning | Where |
|------|---------|-------|
| seller | One business with its own bot, website `/s/<slug>/` and leads | `SellerContext` in `src/sellers.ts` |
| slug | Seller id in URLs, lowercase letters, digits and dashes (`SLUG_RE`) | `seller.json` |
| sellers list | `/admin`: a table with one row per seller (avatar, name → seller page, badges, leads, products, categories, updated, View site / API key / Manage), a search box and status chips (All, Crawl failed, Crawl partial, No persona); Langfuse status card above, info cards (what the bot reads, Deployment with the build id) below. Old `?added=`/`?kb=`/`?crawl=<slug>` links redirect to the seller page | `sellerListRow()`, `LIST_SCRIPT` in `src/admin.ts` |
| seller page | `/admin/sellers/<slug>`: summary card (badges, View site, Re-crawl now, **Manage ▾** menu: Download KB JSON, Edit persona, Re-crawl, Delete seller; stat strip) then cards: Knowledge base (dropzone), Extra files (Download / Replace / Remove per file), Knowledge mapping, Website catalogue; aside: Bot API (`#keys`, Live/Test keys, seller id), Brand persona, Remove this seller. Flashes from `?added=1`, `?kb=1`, `?crawl=1`, `?file=<kind>`, `?key=revoked` | `sellerPage()`, `MENU_SCRIPT` in `src/admin.ts` |
| mockups / .dc.html | Nitin's design exports (`Main.dc.html` = sellers list, `SellerDetail.dc.html` = seller page), uploaded in chat; the source of the admin design tokens | uploads folder of the session |
| admin design tokens | Teal design system from Nitin's mockups (Main.dc.html, SellerDetail.dc.html): `--primary #1d8480`, neutrals 100–900, success/error/warning/info, radii 8/12, Segoe UI stack, dark-mode override; classes only, no inline styles | `public/admin.css` |
| bot key / bot API | Per-seller `sa_live_…` key (header `X-Bot-Key`) for integrations and chat simulators. Three calls: `GET /api/v1/bots/<slug>`, `POST …/conversations`, `POST …/chat` (one JSON reply per message). Key kind **Live** = real leads, traces tagged `api`; **Test** = test leads, traces tagged `eval` + `simulator` (keys made before Oct 26 are Test) | `docs/BOT_API.md`, `src/botKeys.ts`, `bot_keys.kind` |
| conversation start / buyer context | `POST /api/v1/bots/<slug>/conversations` with `name`, `mobile`, `mobileVerified`, `buyerId`, `sellerId`: the lead is prefilled and the bot skips those steps (verified mobile → no OTP; unverified → straight to the OTP; name alone → kept). `buyerId` lands on the lead (`leads.buyer_id`, Leads page, CSV) and in trace metadata | `src/app.ts`, `describeLeadStatus` in `src/tools.ts` |
| Botpress curls | The other vendor's four calls Nitin shared as the shape to match (create user → create conversation → webhook with name/seller_id/buyer_id → send message); mapped to ours at the top of `docs/BOT_API.md` | Shalu Verma(n), Oct 16 |
| AI Assistant Auditor | Nitin's scenario simulator (IndiaMART) that runs saved buyer scenarios against vendor bots (NIVA, Maxi, now Seller assistants) | Not in this repo |
| directory | Public home `/`: list of sellers, **Visit site** only (plus **Edit prompts** for admins) | `directoryPage` |
| seller site / mini-site | Generated website: Home, About Us, Products, category, product, Contact, search | `src/site/pages.ts` |
| widget | Embeddable chat bubble, bottom-right; `SellerChat.open/close/reset` | `public/widget.js` |
| New chat | Refresh button in the chat header; starts a new session id | widget |
| KB | Knowledge base. Bot sources: BUSINESS CARD, PRODUCT CARDS, SELLER CATALOGUE | `src/kb.ts`, `src/sellerKb.ts` |
| KB folder | `kb/sellers/<slug>/`: `seller.json`, `business_card.json`, `product_cards.json`, `sitemap.xml`, optional `persona.json`, `guardrails.md`, `catalogue.json`, `seller_kb.json` | repo |
| KB JSON / export / master JSON / BotPress export | Seller export `_version` 5.0 (3.0 still loads) with `seller` (`seller_id` = glid), `company_pages`, `photo_gallery`, `categories`, `products` (`taxonomy.glmcat_ids` = the product's MCAT; `faqs`). Uploaded on `/admin`; becomes the main source | `src/sellerKb.ts` |
| uploaded KB | The KB JSON stored at `DATA_DIR/sellers/<slug>/seller_kb.json` | data disk |
| repo seller | Seller defined by a KB folder in git | `source: "repo"` |
| admin seller | Seller added via **+ Add seller**; `seller.json` + `seller_kb.json` live on the data disk; deletable | `source: "admin"` |
| catalogue | Website and retrieval pages: KB JSON entries first, crawled pages fill gaps (`mergeCatalogue`) | `src/sellers.ts` |
| crawl | Fetches the sitemap (or the JSON's page URLs) into `catalogue.json`; on start and every 24 hours | `src/crawler.ts` |
| partial crawl | A crawl that got under 80% of the existing pages; the old catalogue is kept | `MIN_CRAWL_SHARE` |
| RAG / SELLER CATALOGUE | Top catalogue matches put into each turn's user prompt | `src/claude.ts` `retrieve` |
| prompt budget / large catalogue | `PROMPT_BUDGET` (300k chars). KB text up to it goes in the system prompt in full; above it `promptPlan()` uses "index" (all product names) or "partial" (some per category) and details come from the catalogue search | `src/sellerKb.ts` |
| ISQ | Item Specification Question. Per MCAT within a category, up to 8: the seller's own specs first (attributes whose values differ across the category's products; "on products" when the name matches an MCAT spec, whose other options follow the seller's; else "derived"), then the MCAT's specs the seller doesn't carry ("MCAT standard"). Ordered by ISQ type (key, config, regular) when the file marks it, else MCAT-listed specs before seller-only ones by product coverage, then the MCAT's uncarried specs in file order; no repeats. Each question carries `from` and maybe `type` | `KbView.isqPlan`, `orderedSpecs`, `specStats` |
| ISQ type | IndiaMART's key / config / regular classes of a spec question. Not in today's generated MCAT files; honoured from a `type` (or `isq_type`, `spec_type`) field when a file carries it | `parseMcatSpecs` |
| chips | Tap-to-reply buttons; the `show_options` tool (2–8 options) | `src/tools.ts`, widget |
| cards / carousel | `share_media` tool: product, image, video and document cards plus related products; built server-side only | `src/shareMedia.ts` |
| lightbox | In-chat viewer for photos and videos (YouTube nocookie, Vimeo, MP4) | widget |
| persona / brand persona | Per seller: **system** part (in the system prompt as `<brand_persona>`) and **user** part (each turn as `<seller_instructions>`). Default from `persona.json`; edit at `/admin/sellers/<slug>/prompts` | `seller_prompts` table |
| common prompts | Shared system prompt template + chat guardrails for all sellers; edit at `/admin/prompts` | `platform_prompts` table |
| operator note | `<operator_note>`: tells the model a sentence of its last reply was replaced by a guardrail | `src/claude.ts` |
| current page | `<current_page>`: the product or category page the buyer has open | `src/prompts.ts` |
| lead | Verified enquiry: mobile (asked on the first message) → OTP → name → `save_lead` (saved) → product if unclear → ISQs → `save_lead` again (updates the same row, summary card) | `leads` table, `ChatDb.updateLead` |
| completion guard | `save_lead` with `complete: true` shows the summary only when the product is known and all its plan's questions were asked (chips shown) or answered (spec label); else the tool result names the next question | `notComplete` in `src/tools.ts`, `pendingQuestions` in `src/isqTracker.ts` |
| prompt version | A snapshot of the common prompts (system + guardrails) or a seller's persona (system + user). Sources: saved, reset, restored, built-in (shipped default recorded at startup when a deploy changed it). View = diff vs in use; Restore. Newer built-in banner on `/admin/prompts` when an edit hides a new default | `prompt_versions` table, `src/promptVersions.ts`, `src/diff.ts` |
| trace / observation / score | Langfuse: a trace per buyer message (`chat-turn`) with observations (catalogue-search retriever, `claude round N` generations, tool calls, output-guardrails) and scores (lead_captured, lead_updated, guardrail_fired, fallback_reply, buyer_feedback). Sessions = whole chats | `src/tracing.ts` |
| canned / fallback reply | `FALLBACK_REPLY` (API error or empty answer) and `REFUSAL_REPLY` (model declined); scored `fallback_reply` in Langfuse | `src/claude.ts` |
| buyer feedback | 👍/👎 under each widget reply when tracing is on → `buyer_feedback` score (+1/−1, a changed vote replaces it); only for replies in the buyer's own chat | `/api/feedback` in `src/app.ts` |
| enquiry summary / summary card | "Your enquiry" card shown once ISQs are done (`save_lead` with `complete: true`, honoured only when the completion guard passes): product, specs, quantity, city, name, masked mobile; scored `summary_shown` | `src/tools.ts` `enquirySummary`, `public/widget.js` `addSummary` |
| chat cost | `chat_cost_usd` Langfuse **session** score: running USD total of a chat's Claude calls, same score id so it's replaced each message; totals kept in `sessions.usage` | `src/app.ts` |
| extra files | Per-seller optional uploads on the seller page (Extra files card): business card .md, MCAT specs JSON, product cards JSON (DATA_DIR/sellers/<slug>/files/) | `src/sellerFiles.ts`, `SellerRegistry.compose` |
| MCAT | IndiaMART micro-category. Each product has one (`glmcat_ids`); a site category pools several; the per-seller MCAT specs file is the ISQ source | `KbView.mcatsOf`, `findMcat` |
| built-in auto-apply | On deploy, a changed `prompts/*.md` or `persona.json` replaces an older admin edit of that part (kept in Versions) | `applyNewerBuiltIn`, `applyNewerBuiltInPersonas` |
| main MCAT | The MCAT most of a category's products belong to; asked when only the category is known | `KbView.mainMcatOf` |
| policy card | The business card .md: sections of handling rules (Dispatch, GST, Packaging, Must escalate…) kept whole with amounts/terms stripped | `parseBusinessCardMd` |
| Knowledge mapping | Admin report per seller: categories → MCATs → questions, MCAT file use, cards, FAQs, policy card, flags | `src/mapping.ts` |
| spec_questions | Per-turn block with only the chat's product's ISQs ("Product: <category> · <MCAT>"), asked/next marked | `src/isqTracker.ts` |
| chat id | Unique id per conversation; Langfuse session = `<seller>:<chatId>`; in transcript/leads `chat_id` | `Session.chatId` |
| common FAQ / FAQ sheet | One Excel/CSV for all sellers on /admin/prompts (`Seller Name`, `gl_faq_question`, `gl_faq_answer`, optional Category); rows scoped by Seller (name, slug or glid) and Category; only the **first** sheet is read (the second tab of Nitin's sheet holds other vendors' keys: never paste or commit it); searched per message into `<faq>` | `src/faq.ts` |
| product FAQs | `products[].faqs` in a v5 export; merged into the seller's FAQ index, hits shown as "(about <product>)"; price answers dropped | `KbView.faqs`, `FaqStore.forSeller` |
| derived ISQs | Questions built from the products' own spec values (attributes whose values differ across the category's products, ≥15% of them) that match no MCAT spec; badge **derived** per question in Knowledge mapping | `specStats` in `src/sellerKb.ts` |
| MCAT standard | An MCAT file spec that no product of the category carries, asked after the seller's own specs with the file's options; badge **MCAT standard** | `orderedSpecs` in `src/sellerKb.ts` |
| mapping.json | `GET /admin/sellers/<slug>/mapping.json`: the Knowledge mapping as JSON for audits (same data as the Knowledge mapping card) | `src/admin.ts` |
| test lead / test chat | A lead or transcript made through a **Test** key of the bot API (`leads.test = 1`); hidden on Leads unless "Show test chats" is ticked | `src/db.ts`, `src/admin.ts` |
| sensitive fields | v5 export fields the bot never sees: `price`, `delivery_time`, `payment_terms`, `production_capacity`, `packaging_details`, `port_of_dispatch`, `year_established`, `employees`, `member_since`, `gst_verified`, `trustseal_url`, `ratings` (the website still shows prices) | `src/sellerKb.ts` |
| build id | The deployed commit (`buildCommit()`: `GIT_COMMIT`, else Render's `RENDER_GIT_COMMIT`, else the Oracle deploy script's `.build-commit`; "local" elsewhere) in the Deployment card on `/admin` and `/health` `build.commit`, with the process start time; the way to confirm a deploy is live | `src/admin.ts` `shell`, `/health` |
| API key button | On each seller row; opens the seller page at its **Bot API** card (`/admin/sellers/<slug>#keys`, label input focused) where keys are generated (Test/Live radio) and revoked; rows with keys show an "N API keys" badge | `sellerListRow`, `keysCard`, `MENU_SCRIPT` |
| Test Langfuse | /admin button: server version → keys → upload a test trace → is it stored; the failing step names the cause | `runConnectionTest` in `src/tracing.ts` |
| langfuse.intermesh.net | The self-hosted Langfuse production traces go to | `LANGFUSE_BASE_URL` on Render |
| tracing status | `off` / `ok` / `auth_failed` / `unreachable` from the startup key check; on `/health` and `/admin` | `src/tracing.ts` `resolveLangfuse` |
| served model | `final.model` of a Claude response: the model that actually answered (shows server-side fallbacks) | `src/claude.ts` |
| inline chips | ISQ buttons drawn in the chat log under the asking message; after the reply they stay greyed with the pick highlighted | `addChips`/`retireChips` in `public/widget.js` |
| demo OTP | `12345` (`DEMO_OTP`); no SMS is sent yet | `src/tools.ts` |

## Guardrails (G1–G9, `prompts/guardrails.md`)
| Id | Rule | Code enforcement (`src/guardrails.ts`) |
|----|------|-------------------|
| G1 | Price: never state, confirm or estimate a price; the team confirms prices | Every ₹, lakh or crore amount is replaced; prices are never shown to the model |
| G2 | Freight: no freight amounts or terms | replaced |
| G3 | Contact: only the business card's contacts; links only to the seller's domains | phone, email and link check |
| G4 | Brand/stock: no stock or authenticity promises | replaced |
| G5 | Payment/ID: never ask for or accept payment or ID details | redacted from the input |
| G6 | Delivery: no dispatch dates or lead times | replaced |
| G7 | Business disclosure: no earnings, tenure, customer or enquiry counts | profile pages not crawled; KB JSON fields and sentences filtered |
| G8 | GST/tax: no rates or inclusive/exclusive claims | replaced |
| G9 | Products outside the product cards: only the catalogue's facts; collect the requirement | prompt |

## Acronyms
| Term | Meaning |
|------|---------|
| ISQ | Item Specification Question (IndiaMART term) |
| MOQ | Minimum order quantity |
| KB | Knowledge base |
| RAG | Retrieval-augmented generation (the per-turn catalogue matches) |
| SSE | Server-sent events; how `/api/chat` streams replies |
| CNC / NC | Computer / numerical control (machine types in Jayshree's range) |

## People
| Name | Who |
|------|-----|
| Nitin | Project owner (`nitinsinghbalyan`) |
| Nalinbhai Harsora | Jayshree Machinetools CEO (business card fact) |
| Kishan Harsora | Jayshree contact person / owner (export); "Mr. Kishan Bhai" on their About page |

## Project names
| Name | Meaning |
|------|---------|
| Seller assistants | The whole platform (this repo, `nitinsinghbalyan/chat-bot`) |
| Jayshree | Jayshree Machinetools Private Limited, slug `jayshree-machinetools` (first seller, repo seller, v3 export) |
| KISHAN | Jayshree's machine brand |
| Exotica / Exotica Steel | Exotica Steel (India): stainless-steel cookware and kitchenware (triply kadhai, army mugs…). v5 files received Oct 18; 304 product FAQs |
| Herbaveda | Herbaveda Overseas: v5 files received Oct 18 (biggest MCAT file, 337 entries) |
| NI / National Industries | National Industries: v5 files received Oct 18; 13 categories without questions and 8 MCAT ids missing from its file |
| Sewa | Sewa Enterprises: v5 files received Oct 18 (small: 5 MCATs) |
| Unicorn | Unicorn Equipment: v5 files received Oct 18 |
| must-ask spec | A product card attribute with role `ASK` (`required_for_lead: true`, `ask_order`); the bot's first source of spec questions since #35. RARE (answer if raised), DEFER and ON_REQUEST are not asked | `mustAskAttributes` in `src/cardQuestions.ts` |
| card plan | The spec questions taken from the buyer's product card (`IsqPlan.source: "card"`); falls back to the MCAT file's plan, then the products' derived one | `planFor` in `src/cardQuestions.ts` |
| open question | A must-ask spec with fewer than two options in any file: asked in words, no chips ("No buttons: ask in words" in `<spec_questions>`) | `cardQuestions` |
| closing steps | Quantity (card's selling unit) → individual or business (chips) → firm name (business only) → time frame (chips Immediately / Within 15 days / Within a month / 1–3 months / Just exploring) → delivery city | `closingStep` in `src/tools.ts`; lead columns `buyer_type`, `firm_name`, `timeframe` |
| file viewer / View | Seller page button that opens the KB JSON or an extra file as stored, in an overlay | `viewSource`, `VIEWER_SCRIPT` in `src/admin.ts` |
| test cases / scenarios | Per seller in Nitin's zip: `*_Bot_Test_Cases.csv` (98 buyer inputs, English/Hinglish, by suite) and `*_Scenarios.json` (same cases with `focus_product`, `suite`, `must_not_happen`); written for the AI Assistant Auditor, reused as the retrieval eval's labels |
| Chats page / chats log | `/admin/chats` (nav: Sellers · Leads · Chats · Common prompts): every chat per seller with tags; test runs get the comparison tables; one chat shows calls and picks per turn. Tables `chats`, `chat_turns`; `src/adminChats.ts`, `src/runReport.ts`, `src/chatImport.ts` |
| simulator | `npm run simulate`: plays every scenario as a full Bot API chat on a Test key, Haiku as the buyer; output `runs/<id>/turns.jsonl` (+ conversations, run.json); `npm run sim:report` makes the comparison tables. docs/SIMULATE.md |
| debug block | Test-key Bot API replies only: `debug.calls` (every model call of the turn: kind reply / jev-pick / haiku-pick, tokens, latency, cost) and `debug.product` (current, wordRules, jev, haiku, used) |
| Haiku comparison pick | On test chats only, Haiku (`PICK_COMPARE_MODEL`) gets Jev's exact product question (same options, same order) in parallel; logged as `haiku-product-pick`, never used. `src/productPick.ts` |
| retrieval eval | `npm run retrieval:eval`: scores the catalogue search and the server's product pick on those test cases; baseline Oct 23 top-1 77%, product discovery 33% (memory/projects/seller-assistants.md) |
| product discovery | Scenario suite where the buyer describes a need without naming the product; the retrieval's weak spot |
| NIVA, Maxi | Other vendors' bots in the AI Assistant Auditor; not ours. Their keys sit in the FAQ sheet's second tab: never use or copy them |
| jayshree-chatbot | The Render service name (`jayshree-chatbot.onrender.com`); paid, being replaced by the Oracle server (#36) |
| Oracle server | The free production host (Oracle Cloud Always Free, Ubuntu ARM): app in `/opt/seller-assistants/current`, data in `/var/data`, settings in `/etc/seller-assistants.env`, address `<ip-with-dashes>.sslip.io`; set up with `deploy/oracle/setup.sh` | `docs/DEPLOY_ORACLE.md` |
| Jev | TypeSafe AI's System One decision model (answers typed questions with probabilities, writes no text); here it picks the buyer's product. Docs: docs.typesafe.ai. Nitin's learning sheet: "Jev (TypeSafe AI) – Learning Resources" on Drive | `src/jev.ts` |
| shadow mode | Jev product pick mode: Jev is asked and logged (Langfuse `jev-product-pick`, agreement rate on the `/admin` card) but the word rules decide | `JevService` |
| Choice / Noul | Jev question types: pick one option (with confidence) / probability of yes. A "companion Noul" checks that any option fits at all | `productRequest` |
| backup / restore | `/admin` Backup card: **Download backup** (zip of everything on the data disk) and **Restore from a backup** (replaces it all, restarts; old data in `DATA_DIR/.before-restore-*`); nightly copies in `/var/data/backups` on the Oracle server | `src/backup.ts` |
| pull deploy | The Oracle server's timer: every 2 min checks `main`, builds the new commit in `releases/<commit>`, switches `current`, checks `/health`, rolls back on failure | `deploy/oracle/deploy.sh` |

## Detailed terms (moved from CLAUDE.md on 2026-12-13)
The full definitions that used to sit in CLAUDE.md. CLAUDE.md keeps a one-line version of each; update both when a term changes.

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
| **voice / Talk to us** | Live voice calls **inside the chat widget** (the mic button; Dec 10): the call runs in the chat's own session (same history, KB, lead), its words, buttons, cards and summary appear in the chat thread live. ElevenLabs Agents listens and speaks, this bot writes every reply (its **Custom LLM**: `POST /api/v1/bots/<slug>/voice/v1/chat/completions`, SSE, Bearer = a Live bot key). Seller page **Voice calls** card holds the agent id; server needs `ELEVENLABS_API_KEY`. Mobile first without OTP (`save_mobile`), then discovery, specs, quantity, time frame, city (rules in `prompts/voice.md`); listed price, starting price, price-range carousel and PDF quotation on calls only (`find_products`, `share_quotation`, `src/quotation.ts`); buttons read out and shown in the chat. A **voice screen** (Dec 10) covers the chat panel (full screen on phone) during a call: warm orb that follows the voices, status word, live captions, button pills, Mute / End / Chat; the thread keeps filling behind, **Voice** on the call bar returns. The Voice card's **Agent check** reads the ElevenLabs agent (Custom LLM on this server, call id prompt line, backup LLM off, our first message, **Speed** settings) and flags **Not this bot**; **Set up the agent for me** fixes it in one click (new Live key saved only as an ElevenLabs secret, speculative turn off). **Speed** (Dec 10): Jev never waited for on calls (Shadow in background, On ≤ 0.8 s), a spec asked like a shopkeeper (its name + options in one question, "Kaun sa material grade chahiye, 202 ya SS 202?", never "you can say"; the server asks it itself when the model only showed buttons; no buttons with a name/number question; Dec 11), buttons sent to the page (long-poll `/ui?after=`) as soon as show_options runs, one buyer bubble per call turn before the reply (`ui.heard`), dropped requests skipped, captions = the spoken words only; Render logs `[voice] timing …` per turn and `[voice] call metrics …` (ElevenLabs' per-turn timings) per call. Dec 11: the prompt cache is **warmed when a call starts** (`warmCache`, `max_tokens: 0`; a cold first turn took 6 s), the filler is a real sentence ("Ji, ek second."), and Set up gives ElevenLabs a **10 s LLM wait** (`cascade_timeout_seconds`; its 4 s default dropped a slow first turn). `src/voiceAgent.ts`. `src/voice.ts`, `public/widget.js`, docs/VOICE.md |
| **lead notes** | What the bot notes on a lead for the team (chat and calls, Dec 10): use/application, related product, callback slot, language, `buyer_asked` (discount, freight, …), junk `flag`, unanswered `notes` (seller page card → FAQ), `call_summary`, channel. Plus `estimate_quantity` (area → pieces) and returning-buyer recognition. docs/VOICE.md |
| **Lead Manager preview** | `/s/<slug>/lead-manager`, behind the admin password (Dec 10; old `/admin/sellers/<slug>/lead-manager` redirects): how a seller would see the agent's work, in the design's app frame (top bar, icon rail, conversation list, phone tab bar). A **Website · Lead Manager** switch shows bottom-left on the seller site only in a browser that has opened the admin (`sa_admin` flag cookie, no secret). Real data: inbox + actionable leads, **every call** (also calls that ended before a lead was saved: "No lead yet", a call screen `/calls/<chatId>` with its transcript; home box "Calls to your AI agent"), one lead after the chat/call (with the **whole transcript, typed and spoken**, `#transcript`) (summary, captured requirement, "needs your decision"), Agent settings (listed price on calls is live; PNS/BuyLead/hours "Coming soon"). Design controls not built yet (Send quotation, Listen in / Join call, Reply, recording player, Unread / Fresh, PNS / BuyLead selects) show greyed, "Coming soon". Live call, BuyLead call and Buyer chat are sample-data previews. `src/adminLeadManager.ts` |
| **bot API / bot key** | Per-seller `X-Bot-Key` from the seller page's Bot API card (`#keys`), kind **Live** (real leads, traces tagged `api`) or **Test** (the Auditor: test leads, `eval`). `GET /api/v1/bots/<slug>`, `POST …/conversations` (buyer context: name, mobile, `mobileVerified`, `buyerId`; the bot skips what it is given), `POST …/chat` (JSON). docs/BOT_API.md |
