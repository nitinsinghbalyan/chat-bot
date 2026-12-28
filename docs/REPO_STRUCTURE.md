# Repository structure

Each file and folder with its job. Line counts are approximate (October 2026). How the parts fit together is in [ARCHITECTURE.md](ARCHITECTURE.md).

```
chat-bot/
├── CLAUDE.md                  Hot-cache memory for Claude sessions: people, terms, hard rules, how we work
├── README.md                  Setup, run, deploy, admin guide and seller onboarding
├── package.json               Scripts (dev, start, build, test, kb:check, retrieval:eval, crawl, eval) and dependencies
├── package-lock.json          Locked dependency versions
├── tsconfig.json              TypeScript settings (Node 22 ESM, strict)
├── vitest.config.ts           Test runner settings
├── deploy/oracle/             Production server kit (Oracle Always Free): setup.sh, deploy.sh, backup.sh, systemd units, Caddyfile, env.example
├── render.yaml                Render blueprint (paid alternative): web service, persistent disk at DATA_DIR, env vars
├── .env.example               Every environment variable, with a comment (copy to .env locally)
├── .node-version              Node 22
├── .gitignore                 node_modules, dist, data, .env, logs
│
├── docs/
│   ├── ARCHITECTURE.md        System design: context, buyer journey, chat turn, knowledge, prompts, guardrails, data, routes
│   ├── BOT_API.md             Bot API reference for integrators: keys (Live/Test), bot details, conversation start with buyer context, chat, errors, leads
│   ├── SIMULATOR_API.md       Auditor setup notes (Test key, the two calls a simulator makes); points to BOT_API.md
│   ├── SIMULATE.md            Conversation simulator + comparison report: setup, run, output files, how to read the tables
│   ├── JEV.md                 How Jev picks the product: the request, the answer, the decision rules, weak spots, where to see it
│   └── REPO_STRUCTURE.md      This file
│
├── memory/                    Long-term project memory (CLAUDE.md is the short version)
│   ├── glossary.md            Every term, person and shorthand
│   ├── context/stack.md       Stack, environment gotchas, how to test locally
│   ├── people/nitin.md        Project owner: how he works and decides
│   └── projects/
│       ├── seller-assistants.md     The platform: what it does, decisions, history of PRs, open items
│       └── jayshree-machinetools.md The first seller: facts, KB notes, contacts
│
├── prompts/                   Shipped defaults for the common prompts (admin edits override; newer defaults auto-apply on deploy)
│   ├── system.md              Common system prompt template: role, journey (mobile → OTP → name → ISQs → summary), sources incl. policy card, tools, trusted tags
│   ├── guardrails.md          The 9 guardrails G1–G9 (price, grounding, phones, OTP, …)
│   ├── user.md                Per-turn wrapper text added to each buyer message
│   └── voice.md               Voice call rules (mobile first without OTP, then discovery; spoken style; listed price, price range, quotation), sent with each call turn
│
├── kb/sellers/<slug>/         Repo sellers (admin sellers live on the data disk instead)
│   └── jayshree-machinetools/
│       ├── seller.json        Name, slug, allowed origins, sitemap URL, theme
│       ├── persona.json       Brand persona: system part + per-turn user part
│       ├── business_card.json Company facts the bot may use (evidence fields stripped before the prompt)
│       ├── product_cards.json Product cards with their qualification questions
│       └── sitemap.xml        Pages to crawl into the catalogue
│
├── public/                    Static files served as-is
│   ├── sarvam-call.js   ~280  The Call sheet on seller pages and /call: Talk now (Sarvam Web SDK, bundled to vendor/sarvam-sdk.js at build), Call me back, Dial
│   ├── widget.js        ~950  Chat widget (bottom-right): SSE stream, chips, cards, OTP, summary card, one feedback vote; voice calls inside the chat (mic button, call bar, the call's turns in the thread)
│   ├── site.css         ~220  Styles for the generated seller websites and directory
│   ├── admin.css        ~400  Styles for /admin (teal design tokens, cards, sellers table, seller page, dark mode)
│   └── demo.html              Local page to try the widget
│
├── scripts/
│   ├── crawl.ts               CLI: crawl sellers' sitemaps into their catalogues
│   ├── kb-check.ts            CLI (`npm run kb:check`): validate every kb/sellers folder without starting the server
│   ├── eval.ts          ~240  Live-model scenario checks per guardrail and journey step (needs ANTHROPIC_API_KEY)
│   ├── retrieval-eval.ts ~330 CLI (`npm run retrieval:eval -- <dir> [--jev] [--haiku]`): catalogue search + product pick scored on the sellers' test cases
│   ├── simulate.ts      ~120  CLI (`npm run simulate`): one Bot API conversation per test scenario, Haiku playing the buyer (docs/SIMULATE.md)
│   ├── sim-report.ts     ~30  CLI (`npm run sim:report -- runs/<id>`): per-call tokens/latency/cost + Jev vs Haiku vs word rules accuracy
│   ├── sim.config.example.json  The simulator's config shape (copy to sim.config.json, git-ignored)
│   └── lib/             csv.ts (CSV reader, test-message turns), productMatch.ts (re-exports src/), sim.ts (conversation loop, Bot API client, buyer), simReport.ts (report maths)
│
├── src/
│   ├── server.ts         ~85  Entry point: applies a staged restore, then config, DB, registry, tracing, crawl schedule, graceful shutdown (flushes traces)
│   ├── backup.ts        ~210  Backup zip of DATA_DIR (consistent DB copy + files), restore checks and staging, swap on start
│   ├── config.ts         ~95  Reads environment variables (DATA_DIR, ADMIN_PASSWORD, model, LANGFUSE_*, TRUST_PROXY, …); buildCommit()
│   ├── app.ts           ~660  Express app: chat turn (shared), widget API (SSE), bot API (/api/v1: bot details, conversations, chat), feedback, sites, /health
│   ├── jev.ts           ~350  Jev (TypeSafe AI) product pick: HTTP client, the Choice + companion Nouls, JevService (off / shadow / on, stats)
│   ├── productPick.ts   ~140  Test chats only: Claude asked Jev's product question for comparison; per-call records (debug block)
│   ├── jevEngine.ts     ~630  Jev reply engine (no LLM): login, product, spec questions, closing steps and summary from templates
│   ├── jevTurn.ts       ~150  The engine's one Jev request per message: product, intent, language, chosen option, FAQ
│   ├── templates.ts     ~70   The engine's replies in English and Hinglish
│   ├── voice.ts         ~290  Voice calls: ElevenLabs Custom LLM endpoint (SSE), signed call URLs, the panel's side channel
│   ├── whatsapp.ts      ~430  WhatsApp during a Sarvam call: the agent's API tool, product pick, brochure PDF (photos, links), AiSensy API campaign send
│   ├── sarvam.ts        ~600  Sarvam agents from our pages: signed URLs for the Web SDK, call me back (outbound), webhooks + analytics sync into chats and leads (docs/SARVAM_WEB_CALLS.md)
│   ├── botKeys.ts        ~20  Bot API keys: generate, hash, shape check
│   ├── claude.ts        ~370  The chat turn loop: builds per-turn blocks, streams Claude, runs tools, ends on show_options
│   ├── tools.ts         ~370  Tool definitions and handlers: save_lead (with the completion guard `notComplete`), show_options, share_media, and on calls save_mobile, find_products, share_quotation; lead status text; summary card
│   ├── guardrails.ts    ~260  Code guardrails that back the prompt: price scrub, phone allow-list, OTP/save rules, logging
│   ├── session.ts       ~160  In-memory chat state: chat id, lead stage, category, asked ISQs, usage and cost
│   ├── db.ts            ~480  SQLite (better-sqlite3): sessions, transcript, leads (+ test flag), guardrail events, prompts, versions, bot keys; migrations
│   ├── isqTracker.ts    ~120  Server-side product (category + MCAT) per turn, never from a greeting; asked/answered/pending ISQs; builds <spec_questions>
│   ├── faq.ts           ~290  FAQs: parse the common Excel/CSV (Seller and Category columns), merge the seller's product FAQs, search per message
│   │
│   ├── sellers.ts       ~575  Seller registry: loads repo + admin sellers, merges KB JSON + extra files, builds cached system prompts
│   ├── kb.ts            ~130  KB folder loader: business card, product cards, allowed phones
│   ├── sellerKb.ts     ~1020  KB JSON (export v5.0 / 3.0): sanitised view, MCATs per category, ISQ plans per MCAT, product FAQs, large-catalogue index
│   ├── mapping.ts       ~165  Knowledge mapping report: categories → MCATs → questions, MCAT file use, cards with their must-ask questions, FAQs, policy card
│   ├── cardQuestions.ts ~225  Spec questions from the product cards' must-ask (ASK) specs with grounded options; CardIndex finds the buyer's card; planFor: card → MCAT file → products
│   ├── sellerFiles.ts   ~330  Extra files: policy card .md (handling rules, amounts stripped), MCAT specs JSON, product cards JSON; name matching
│   ├── prompts.ts       ~100  Loads common prompt defaults and checks required placeholders
│   ├── promptVersions.ts~115  Version history for common prompts and personas; auto-applies newer shipped defaults
│   ├── diff.ts           ~25  Line diff for the Versions "View" screen
│   │
│   ├── crawler.ts       ~480  Crawls a seller's sitemap pages into catalogue entries (the RAG source and website data)
│   ├── catalogue.ts     ~160  Catalogue store and search (minisearch; no prefix/fuzzy on very short words); loads crawled or bundled files
│   ├── media.ts          ~65  Media card types (product, photo, video, PDF), built only from seller data
│   ├── shareMedia.ts    ~175  Resolves share_media ids to cards from the KB JSON and catalogue
│   ├── quotation.ts     ~200  Voice calls: listed products by price (find_products) and the one-page PDF quotation (share_quotation), served at /s/<slug>/quotation/<token>.pdf
│   │
│   ├── tracing.ts       ~580  Langfuse (OTLP): one trace per buyer message, session <seller>:<chatId>, cost score, test button
│   ├── admin.ts        ~1540  /admin pages: sellers list, seller page (KB, extra files, mapping, catalogue, keys, persona), add seller, crawls, common prompts, FAQ, leads, versions
│   ├── adminChats.ts   ~260  /admin/chats: every chat (tags website / embedded / Bot API / test run), a run's comparison tables + CSV, one chat with its calls and picks, run import
│   ├── adminLeadManager.ts ~630  /s/<slug>/lead-manager (admin password): Lead Manager preview in the app frame (inbox + actionable leads, every call with its transcript incl. calls without a lead, one lead after the call, agent settings, sample-data journey screens)
│   ├── chatImport.ts    ~110  Imports a simulator run folder (turns.jsonl + conversations.jsonl) into the chats log
│   ├── runReport.ts     ~250  Per-call tokens/latency/cost and word rules vs Jev vs Haiku accuracy (admin Chats page + sim:report)
│   ├── productMatch.ts   ~35  Does a product label name the expected (focus) product?
│   └── site/
│       ├── html.ts       ~60  Escaping helpers and safe URL checks
│       └── pages.ts     ~635  Server-rendered directory (/) and seller websites (/s/<slug>/…)
│
└── tests/                     Vitest (`npm test`); no network, scripted fake Claude client
    ├── app.test.ts            API, OTP, lead save rules, intro, sites, health
    ├── claude.test.ts         Turn loop, tool rounds, per-turn blocks
    ├── tools.test.ts          Tool handlers, lead status text, closing steps (quantity, buyer type, firm, time frame, city), summary card
    ├── guardrails.test.ts     Price scrub, phone allow-list, logging
    ├── isq.test.ts            ISQ plans per category and MCAT (MCAT file order, seller's values first), machine switching
    ├── cardQuestions.test.ts  Must-ask specs from product cards, grounded options, card lookup, card → MCAT → products, closing-step answers
    ├── kbV5.test.ts           Master JSON v5: sensitive fields, product FAQs, FAQ seller column, mapping report
    ├── sellerKb.test.ts       KB JSON view, sanitising, large-catalogue mode
    ├── sellerFiles.test.ts    Policy card parser, MCAT and card parsers, name matching
    ├── extraFiles.test.ts     Extra files in the registry and admin, common FAQ end to end
    ├── faq.test.ts            FAQ parsing and search
    ├── sellers.test.ts        Registry loading and prompt building
    ├── prompts.test.ts        Common prompt defaults and placeholders
    ├── promptVersions.test.ts Versions, restore, auto-apply of newer defaults
    ├── db.test.ts             Schema, migrations, queries
    ├── feedback.test.ts       Feedback vote and Langfuse scores
    ├── simulatorApi.test.ts   Bot API: key checks, JSON journey, Live/Test keys, conversation start with buyer context, admin keys
    ├── tracing.test.ts        Spans, session ids, masking, export errors
    ├── crawler.test.ts        Sitemap parsing and page extraction
    ├── catalogue.test.ts      Catalogue search
    └── fixtures/              Two fake sellers (alpha-presses, beta-pumps), small KB JSONs (v3 and v5), a FAQ .xlsx, HTML pages
```

## Not in git

| Path | What |
|------|------|
| `data/` (`DATA_DIR`) | SQLite DB, crawled catalogues, admin sellers, uploaded KB JSON and extra files, common FAQ. `/var/data` on the production server; Download backup / Restore on `/admin`. |
| `.env` | Local secrets (API keys, admin password, Langfuse keys) |
| Seller raw exports | Hold GST, bank and turnover data: upload on `/admin`, never commit |
