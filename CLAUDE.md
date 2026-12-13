# Memory

Project memory for **Seller assistants**: an AI chat assistant and generated website for each B2B seller. Detail lives in `memory/`.

## Me
**Nitin** (GitHub `nitinsinghbalyan`) owns this repo: adds sellers, uploads their knowledge base JSON and checks production (Render until he confirms the move to the free Oracle server: docs/DEPLOY_ORACLE.md).

## People
| Who | Role |
|-----|------|
| **Nitin** | Project owner; makes product calls (see memory/people/nitin.md) |
| **Nalinbhai Harsora** | CEO of Jayshree Machinetools (business card fact) |
| **Kishan Harsora** | Contact person / owner listed in Jayshree's export |
→ Full list: memory/glossary.md

## Terms
One line each; the full definitions (flows, dates, settings) are in memory/glossary.md → "Detailed terms".

| Term | Meaning |
|------|---------|
| **seller** | One business with its own bot + site at `/s/<slug>/` |
| **KB** | A seller's knowledge base: **uploaded JSON** (preferred) or the KB folder files |
| **KB JSON / export / master JSON** | Seller export v5.0 (3.0 still loads): seller, company pages, photos, categories, products with MCAT ids and FAQs |
| **ISQ** | Item Specification Question: one per message, options as chips, up to 8. Order: card must-ask → MCAT file → products (`planFor`, `src/cardQuestions.ts`) |
| **must-ask spec** | Product card attribute with role `ASK`; other roles are answered only if raised |
| **closing steps** | After specs: quantity → individual/business (+ firm) → time frame → delivery city (`closingStep`, `src/tools.ts`) |
| **file viewer** | **View** on a seller's KB and extra files: overlay with formatted/raw, Copy, Download |
| **completion guard** | `save_lead` with `complete: true` shows the summary only when product, all plan questions and closing steps are in (`notComplete`, `src/tools.ts`) |
| **chips** | Tap-to-reply buttons (`show_options` tool) |
| **cards / carousel** | Product, photo, video and PDF cards (`share_media` tool) |
| **persona** | A seller's brand persona: system part + per-turn user part |
| **common prompts** | Shared system prompt + guardrails for all sellers (`/admin/prompts`) |
| **G1–G9** | The 9 guardrails (G1 price … G9 other products), `prompts/guardrails.md` |
| **repo seller / admin seller** | Seller from `kb/sellers/<slug>/` vs one added via **+ Add seller** (data disk) |
| **large catalogue** | KB over ~300k chars: prompt keeps categories, ISQs, product index; details come per message from search |
| **prompt versions** | Every save/reset/restore of prompts and personas, with View (diff) and Restore |
| **traces** | Langfuse, one trace per buyer message, session = one conversation; off without `LANGFUSE_*` keys |
| **extra files** | Per seller: policy card .md, MCAT specs JSON (ISQ source), product cards JSON; merged with the KB JSON |
| **Knowledge mapping** | Seller page card + `mapping.json`: categories → MCATs → questions, with flags (`src/mapping.ts`) |
| **common FAQ** | One Excel for all sellers on `/admin/prompts`, merged with product FAQs, searched per message |
| **sellers list / seller page** | `/admin` table of sellers; the name opens `/admin/sellers/<slug>` with its cards and **Manage ▾** |
| **model** | `claude-haiku-5-5`, effort low; `BOT_MODEL` on the host switches it |
| **demo OTP** | `12345`; no SMS gateway yet |
| **retrieval eval** | `npm run retrieval:eval -- <dir>`: search + product pick on sellers' test cases. Re-run after search or product-pick changes |
| **backup / restore** | `/admin` Backup card: zip of the whole data disk; restore stages it and restarts (`src/backup.ts`) |
| **Oracle server** | Free production host prepared in `deploy/oracle/` (pulls `main` every 2 min). Until Nitin confirms the move, production is still Render |
| **Chats page / chats log** | `/admin/chats`: every conversation, tagged Website / Embedded / Bot API / Test run / voice (`src/adminChats.ts`) |
| **simulator / sim report** | `npm run simulate` / `npm run sim:report`: Bot API scenarios with Haiku as buyer; tokens, latency, cost, pick accuracy (docs/SIMULATE.md) |
| **Jev product pick** | TypeSafe AI model that picks the product the buyer means; Off / Shadow / On; needs `JEV_API_KEY` (`src/jev.ts`) |
| **Jev engine** | Per-seller reply engine option: Jev only, no LLM, template replies (`src/jevEngine.ts`, docs/JEV.md) |
| **voice / Talk to us** | Live voice calls inside the chat widget: ElevenLabs listens and speaks, this bot writes replies as its Custom LLM (`src/voiceAgent.ts`, `src/voice.ts`, docs/VOICE.md) |
| **lead notes** | What the bot notes on a lead for the team (use, callback slot, `buyer_asked`, junk flag, call summary; docs/VOICE.md) |
| **Lead Manager preview** | `/s/<slug>/lead-manager` behind the admin password: how a seller would see the agent's leads and calls (`src/adminLeadManager.ts`) |
| **bot API / bot key** | Per-seller `X-Bot-Key`, Live or Test; `GET /api/v1/bots/<slug>`, `POST …/conversations`, `POST …/chat` (docs/BOT_API.md) |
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
- Before a push: `npm test`, `npm run build`, `npm run kb:check` (a pre-push hook in `.claude/hooks/` runs these and blocks the push if one fails; CI runs them on every push and PR), plus a Chromium check for UI changes and the retrieval eval for search or product-pick changes.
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
