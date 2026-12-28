# Sarvam agents from our app: browser calls, call me back, and every call in the admin

For engineers who will run, extend or debug this. It covers what was built, how it works end to end, how to set it up for a seller, and how to test it. Code: `src/sarvam.ts` (server), `public/sarvam-call.js` (pages), `tests/sarvam.test.ts`.

## 1. What changed, and what didn't

Six sellers have a **Sarvam Voice Agent** (Samvaad) on their own landline number: Maheshwari Caps, Tulsi Agro, Chemi Protect, Mahabir Stores, Chamunda Engineering, Imprint Solution. Before this change, the website's **Call** buttons and `/call` only dialled those numbers (`tel:` links).

Now a tap on **Call** (header, hero, bottom bar, contact band, product and category pages, `/call`) opens a sheet with three choices:

| Choice | What happens | Sarvam API |
|---|---|---|
| **Talk now** | A voice call in the browser: mic, live captions, Mute, End. No phone needed. | Web SDK + signed WebSocket URL |
| **Call me back** | The buyer leaves a mobile; the agent rings it within a minute. | Instant Outbound API |
| **Dial +91 …** | The landline, exactly as before. | (none) |

**Unchanged:** the landline numbers, the inbound deployments and the agents themselves (prompt, voice, knowledge) live in Sarvam and are edited there. Our chat bot, its price rules and the ElevenLabs voice flow are untouched. Sarvam's agent prompt is Sarvam's; this server never writes its replies.

**New in the admin:** every Sarvam call (browser, call back **and landline**) appears in **/admin/chats** under the **Sarvam call** tag, with the transcript and the details the agent collected. It also becomes a **lead** when a mobile is known.

If anything fails (no mic permission, an old browser, the page on plain http, Sarvam down), the sheet offers **Dial**. With no Sarvam set-up for a seller, the Call button stays a plain `tel:` link.

## 2. How it works

```mermaid
sequenceDiagram
  participant B as Buyer's browser
  participant S as Our server
  participant V as Sarvam
  Note over B: Talk now
  B->>S: GET /api/sarvam/<slug>  (what the seller offers + agent ids)
  B->>S: GET /api/sarvam/<slug>/rt/orgs/…/apps/…/url  (the SDK, baseUrl = our server)
  S->>V: GET /app-runtime/orgs/{org}/workspaces/{ws}/apps/{app}/url  (X-API-Key: workspace key)
  V-->>S: { url: wss://… (single use), reference_id }
  S-->>B: { url, reference_id }
  B->>V: WebSocket: audio both ways, captions, events
  B->>S: POST /api/sarvam/<slug>/calls/<reference_id>/ended
  S->>V: GET /analytics/v1/{org}/{ws}/{app}/interactions (~75 s later)
  V-->>S: transcript + final agent variables
  Note over S: chat + lead written once per interaction id
  Note over B: Call me back
  B->>S: POST /api/sarvam/<slug>/callback {mobile, consent}
  S->>V: POST /outbounds/v1/orgs/{org}/workspaces/{ws}/outbounds (webhook_config.url = one-time URL)
  V-->>S: { attempt_id }
  V->>S: POST /api/sarvam/hook/<token>  (after the call: transcript, variables, status)
  Note over V,S: Landline calls
  V->>S: POST /api/sarvam/webhook  (signed: Sarvam-Signature, Sarvam-Timestamp)
```

Key points:
- **The Sarvam API key never reaches the browser.** The Web SDK runs with `apiKey: ""` and `baseUrl: "/api/sarvam/<slug>/rt/"`. It asks our server for the signed URL, and our server asks Sarvam with the key. The ids in the SDK's path are the page's and are **ignored**: the server uses the seller's saved config.
- **Audio goes browser ↔ Sarvam directly** over the signed WebSocket, which is single-use. Our server carries no audio.
- **What gets stored comes from Sarvam, not from the page.** The page's live captions are only shown, never saved. After a browser call, the server reads the call from Sarvam's analytics API. Call backs and landline calls arrive by webhook. A sync every 10 minutes (`SARVAM_SYNC_MINUTES`) catches anything a webhook missed.
- **Import is idempotent.** One interaction id = one chat (`sarvam-<interaction id>`), whichever source sees it first. Seeing it again does nothing.

## 3. Setting it up

### Server (Render), once
| Variable | Where it comes from | Needed for |
|---|---|---|
| `SARVAM_API_KEY` | Sarvam dashboard → Settings → API keys (workspace key). **Secret.** | everything |
| `SARVAM_ORG_ID` | The org id: in the dashboard URL / Deploy with code recipes | everything |
| `SARVAM_WORKSPACE_ID` | The workspace id, same place | everything |
| `SARVAM_WEBHOOK_SECRET` | The signing secret returned **once** when the stored webhook config is created (see below). **Secret.** | landline calls in the admin |
| `SARVAM_SYNC_MINUTES` | Optional, default `10`; `0` turns the sync off | the analytics sync |
| `SARVAM_CALLBACKS_PER_DAY` | Optional, default `100` per seller | abuse guard |
| `SARVAM_BASE_URL` | Optional, default `https://apps.sarvam.ai/api` | tests / a proxy |

`/health` shows `sarvam: { key, sellers, keyRejected?, syncError? }` (never the key).

### Each seller: admin → seller page → **Sarvam agent** card
| Field | Where in Sarvam |
|---|---|
| **Agent ID** | The agent's **···** menu → **Copy agent ID** |
| **Version** | A **committed** version number. Blank = the latest committed one. An agent with no committed version can't be reached. |
| **Talk now** / **Call me back** | Switches |
| **Connection ID** | The telephony connection the agent's number is on (Settings → Telephony). Call me back needs it. |
| **Agent number it calls from** | Blank = the **Phone agent** number on the same page |
| Org / workspace | Only if this agent lives elsewhere than the server's |

Call me back also needs a **version**: Sarvam's outbound API requires `app_version`. **Check** asks Sarvam for a signed URL and reports one of these:
- OK
- Key rejected
- Agent not found / no committed version
- Rate limited

**Import calls now** runs the sync for that seller (the first sync goes back 7 days).

### Landline calls into the admin (once per workspace)
1. Create a stored webhook config with `POST /v1/orgs/{org}/workspaces/{ws}/webhooks`, `{ "name": "seller-assistants", "url": "https://<our host>/api/sarvam/webhook" }` (`X-API-Key`, server `https://apps.sarvam.ai/api/scheduling`). Save the returned **signing secret** as `SARVAM_WEBHOOK_SECRET`. It is shown only once.
2. On each seller's **inbound deployment**, set `webhook_config` to `{ "webhook_id": "<that id>" }` (Update deployment). Deliveries made with a stored config are signed. Our endpoint rejects unsigned deliveries, bad signatures and timestamps older than 5 minutes.

### The agent's prompt: variables (in Sarvam)
We pass these **input variables** when a call starts. The agent can use them in its first line ("Namaste, {{seller_name}} …"):

| Variable | Value |
|---|---|
| `seller_name` | The seller's name |
| `source` | `website` (Talk now) or `callback` |
| `page` | The page path the buyer was on |
| `product_name` | The product, when the call starts from a product page (or the one the buyer typed for a call back) |
| `buyer_name`, `buyer_mobile` | Call back only: what the buyer typed |

Ask the agent to **set these output variables**. We read them from the final variables and they fill the lead; other names are shown in the chat but not mapped:

| Variable (any of these names) | Lead field |
|---|---|
| `buyer_name`, `customer_name`, `caller_name`, `name` | name |
| `buyer_mobile`, `mobile`, `mobile_number`, `phone`, `phone_number` | mobile (Indian 10-digit) |
| `product`, `product_name` | product |
| `quantity`, `qty` | quantity |
| `city`, `delivery_city`, `location` | city |
| `timeframe`, `time_frame`, `timeline` | time frame |
| `requirement`, `requirements`, `specs` | requirements |
| `call_summary`, `summary` | call summary |
| `firm`, `firm_name`, `company` | firm |

A lead is created when a mobile is known (a variable, the caller's number on a landline or call back) **and** the buyer said something, or always for a call back (the request itself is the lead). Its mobile is marked **not OTP-verified**, and its channel is `sarvam-web` / `sarvam-callback` / `sarvam-phone`. Our chat bot's rule still holds: it never quotes prices. What Sarvam's agent says is set in Sarvam.

## 4. Our endpoints

| Route | Who calls it | Notes |
|---|---|---|
| `GET /api/sarvam/:seller` | `sarvam-call.js` | `{web, callback, number, name, org_id, workspace_id, app_id}`; ids only when Talk now is on. No key. |
| `GET /api/sarvam/:seller/rt/orgs/:org/workspaces/:ws/apps/:app/url` | Sarvam Web SDK (`baseUrl`) | Returns `{url, reference_id}`. 6 a minute per IP. 404 when Talk now is off. A 401/403 from Sarvam sets the key-rejected flag (admin card, `/health`). |
| `POST /api/sarvam/:seller/calls/:ref/ended` | `sarvam-call.js` | 204. Only for a `reference_id` this server issued (kept 6 h). Reads the call from analytics ~75 s later. |
| `POST /api/sarvam/:seller/callback` | `sarvam-call.js` | `{mobile, name?, product?, page?, consent: true}`. 400 bad mobile / no consent. 429: 1 per mobile per 10 min, 3 per mobile per day, 5 per IP per hour, `SARVAM_CALLBACKS_PER_DAY` per seller. Writes a lead at once. |
| `POST /api/sarvam/hook/:token` | Sarvam (call back result) | The token is random and single-purpose (kept 3 days). The URL is inline, so it is unsigned; the token is the proof. A call that didn't connect updates the lead's summary ("Call back not answered (busy)"). |
| `POST /api/sarvam/webhook` | Sarvam (landline calls) | HMAC-SHA256 of `"<Sarvam-Timestamp>.<raw body>"` with `SARVAM_WEBHOOK_SECRET`, `Sarvam-Signature: sha256=<hex>`, ≤ 5 min old. The seller is found by `app_id`. |
| `POST /admin/sellers/:seller/sarvam` (+ `/check`, `/sync`) | Admin | Save the card, test the agent, import calls now. |

Sarvam APIs used (all with `X-API-Key`):
- `GET {base}/app-runtime/orgs/{org}/workspaces/{ws}/apps/{app}/url?interaction_type=call[&version=N]` returns `{url, reference_id}`.
- `POST {base}/outbounds/v1/orgs/{org}/workspaces/{ws}/outbounds` takes this body and returns `{attempt_id}`:

  ```json
  {
    "app_config": { "app_id": "…", "app_version": 4, "connection_config": { "connection_id": "…", "agent_phone_number": "+91…" }, "agent_variables": { … } },
    "user_config": { "user_phone_number": "+91…" },
    "webhook_config": { "url": "…", "metadata": { … } }
  }
  ```

- `GET {base}/analytics/v1/{org}/{ws}/{app}/interactions?start_datetime&end_datetime&include_transcript=true&limit=100&offset` returns `items[]` with `interaction_id`, `user_identifier`, `user_contact`, `channel_*`, `duration_in_seconds`, `agent_variables`, `original_transcript[{role: agent|user, text}]`, `is_debug_call`. The list is cached 60 s and includes **unmasked** phone numbers: personal data.
- Webhook payloads (landline: inbound deployment; call back: outbound) carry `interaction_id`, `user_phone_number`, `duration`, `final_agent_variables`, `output_agent_variables` and `interaction_transcript[{role, en_text, indic_text}]`. We store `indic_text` when present, else `en_text`.

Sarvam references: Web SDK https://docs.sarvam.ai/voice-agents/deploy/sdks/web.md · OpenAPI https://docs.sarvam.ai/openapi/voice-agents.json · inbound webhook payload https://docs.sarvam.ai/api-reference/deployments/webhooks/webhook-payload.md · outbound/campaign payload https://docs.sarvam.ai/api-reference/campaigns/webhook-payload.md.

## 5. The page side (`public/sarvam-call.js`)

- It loads on seller pages that have a Call number **and** a Sarvam agent with Talk now or Call me back on (`<script src="/sarvam-call.js" data-seller="<slug>" data-product="…">`), and on `/call` when any seller does. On `/call`, each card's button carries `data-seller`.
- It catches clicks on every `a[data-call]`. If the seller offers nothing usable, it follows the `tel:` link.
- **Talk now** first asks for the mic (a refusal gives a clear line and Dial). It then loads `/vendor/sarvam-sdk.js` on demand and runs:

  ```js
  new SarvamVA.ConversationAgent({
    apiKey: "", platform: "browser", baseUrl: "/api/sarvam/<slug>/rt/",
    config: { user_identifier_type: "custom", user_identifier: "web-<random>", org_id, workspace_id, app_id,
              interaction_type: "call", input_sample_rate: 16000, output_sample_rate: 16000, agent_variables },
    audioInterface: new SarvamVA.BrowserAudioInterface(), textCallback, transcriptCallback, stateCallback, endCallback })
  ```

  After that come `start()` and `waitForConnect(12)`. `mute()`/`unmute()` drive the Mute button. On end it posts `/ended` with `agent.reference_id`.
- **The SDK bundle**: `@sarvam/voice-agents-sdk` (pinned to `0.0.42`, MIT) is ESM only. `npm run build` runs `build:vendor` (esbuild) into `public/vendor/sarvam-sdk.js`, which is git-ignored and served as a static file, so seller pages load no third-party script host. Render and the Oracle deploy already run `npm ci --include=dev && npm run build`.
- Styles are in `public/site.css` (`.sv-*`): a bottom sheet on phones and a centred dialog on desktop. The call screen is full screen on phones, with an orb that breathes while the agent speaks.
- Requirements: https (localhost counts), `getUserMedia`, WebAudio and WebSocket.

## 6. Testing

- `npm test` runs `tests/sarvam.test.ts` against a **fake Sarvam** (an injected `fetch`):
  - the signed-URL proxy (server ids and key, never the page's), key-rejected handling and the rate limit;
  - a browser call imported once from analytics, with its turns, summary and lead;
  - call back validation, limits and the outbound body, and its one-time webhook updating the same lead;
  - signed landline webhooks (bad signature, unsigned and replay);
  - the admin card (save, validation, Check, Import).
- **Locally in a browser**: run the server with dummy `SARVAM_*` values, save an agent on a seller page, and open its site. In Playwright, route `**/api/sarvam/*/rt/**` to a fake `{url: "wss://sarvam.fake/…", reference_id}` and use `page.routeWebSocket(/sarvam\.fake/)` to answer `client.action.interaction_start` with `server.action.interaction_connected`, then `server.media.text`. Launch Chromium with `--use-fake-ui-for-media-stream --use-fake-device-for-media-stream`.
- **On production** (needs the real key):
  1. On a seller page, click **Check**; it should report "the agent is reachable".
  2. Open the seller's site on a phone, tap **Call**, then **Talk now**, and speak.
  3. About 2 minutes later, the call should be in /admin/chats under **Sarvam call**.
  4. Try **Call me back** with your own mobile: the phone should ring, and the chat and lead should appear after the call.
  5. Call the landline: with the webhook set up, it should appear too.

## 7. Failure modes

| Symptom | Likely cause | Where to look |
|---|---|---|
| Sheet shows only **Dial** | Talk now off, or the browser has no mic support / page not https | Admin card; browser |
| "The call couldn't start." | Sarvam refused the signed URL (key, ids, no committed version) | Render logs `[sarvam] signed URL for <slug>: …`; **Check** |
| Card badge **Key rejected** | `SARVAM_API_KEY` invalid or for another org/workspace | Replace the key on Render |
| Calls missing in Chats | Sync off/failing, or the webhook not set up | `/health` `sarvam.syncError`; logs `[sarvam] sync …`; **Import calls now** |
| Call back "could not be placed" | Missing connection ID / version / agent number, or Sarvam 422 | Logs `[sarvam] call back for <slug>: …` |
| Landline webhook 401 | Wrong `SARVAM_WEBHOOK_SECRET`, clock skew > 5 min, or the deployment uses an inline URL (unsigned) instead of `webhook_id` | Sarvam's webhook delivery list (retry from there) |

Logs carry the seller, channel, counts and HTTP status. They **never** carry the buyer's words or mobile.

## 8. Rollout checklist

1. Merge, so Render deploys.
2. Nitin adds `SARVAM_API_KEY`, `SARVAM_ORG_ID` and `SARVAM_WORKSPACE_ID` on Render.
3. For each of the six sellers, fill the **Sarvam agent** card: Agent ID, Version, Talk now on. Click **Check**.
4. Have whoever edits the Sarvam agents add the output variables in §3 and use `seller_name` in the first line.
5. Optional: call me back. Add the Connection ID, keep a Version, and switch **Call me back** on.
6. Optional: landline calls in the admin. Create the stored webhook config, set `SARVAM_WEBHOOK_SECRET`, and point each inbound deployment at its `webhook_id`.
7. Test as in §6 on a phone.

## 9. Open points to watch

- **Call me back can ring a number the visitor doesn't own.** Today it is limited to 3 calls per number per day, 5 per visitor per hour and `SARVAM_CALLBACKS_PER_DAY` per seller, behind a consent tick. Once an SMS gateway exists, put an OTP in front of it, as the chat does. Sarvam's org-wide Do Not Disturb list also applies to outbound calls.
- Talk now costs Sarvam minutes for anyone who opens the page (6 signed URLs a minute per visitor). Watch usage in Sarvam's Agent Analytics.
- `@sarvam/voice-agents-sdk` is pre-1.0. Check the Web SDK page before bumping the pinned version.
- The analytics list is cached for 60 s, so a browser call reaches the admin about 75 s after it ends, or at the next sync.
- How Sarvam marks a browser session in analytics (`channel_protocol: websocket`, no agent number) is inferred from the API fields. We also send `user_identifier: web-…` to make it certain. If Sarvam changes these fields, browser calls would be labelled "phone call", but they would still be logged.

## 10. WhatsApp during the call (AiSensy)

When the buyer says "details / PDF WhatsApp pe bhej do", the Sarvam agent sends it **while the call goes on**. The PDF holds the product the buyer means and up to three related ones, each with a photo, key specs, a short description and a link to our product page. The WhatsApp message carries the PDF and a link. Code: `src/whatsapp.ts`; tests: `tests/whatsapp.test.ts`.

```mermaid
sequenceDiagram
  participant A as Sarvam agent (on the call)
  participant S as Our server
  participant W as AiSensy
  participant B as Buyer's WhatsApp
  A->>S: POST /api/sarvam/tools/whatsapp (Bearer SARVAM_TOOL_SECRET; agent id, caller number, interaction id, transcript, product)
  Note over S: pick products from the seller's catalogue, keep the brochure
  S->>W: POST /campaign/t1/api/v2 (template: 4 values + PDF link)
  W-->>S: { success: "true", submitted_message_id }
  S-->>A: { ok, say: "Maine aapke WhatsApp … par … bhej di hai." }
  W->>S: GET /s/<slug>/brochure/<token>.pdf
  W->>B: template message with the PDF
```

### What the server does
- **Seller**: found by `app_id` (the agent ID saved on the seller's Sarvam agent card).
- **Mobile**: `buyer_mobile` (an agent variable, when the buyer gave one), else **User Identifier**, i.e. the caller's number on landline and call-back calls. A browser call (Talk now) has no number, so the tool answers `{ok:false, need:"mobile", say:"Aapka WhatsApp number bata dijiye…"}`. The agent then asks, sets `buyer_mobile` and calls again.
- **Products**: `product` (an agent variable), else the buyer's last lines in **Call Transcript**. Both are searched in the seller's catalogue; the result is the best product plus up to 3 from its category. If nothing matches, it uses the seller's first products.
- **Price**: the listed rate shows as "(indicative)" **only if** the seller's "Listed price on calls" setting (AI sales agent card) is on. The PDF never shows a total, discount, GST or freight.
- **The PDF** is served at `/s/<slug>/brochure/<token>.pdf`. The token is long and random, and the link is public because AiSensy must fetch it. Photos are the seller's JPEGs, fetched at build time and skipped if slow or not JPEG.
- **Limits**: at most 3 sends per call and 5 per mobile per day. The answer comes back in a few seconds.
- **No key**: without `AISENSY_API_KEY` (or with no campaign), it does a **dry run**. The PDF is made and listed on the card, nothing is sent, and the agent says the team will send it.
- **The send is shown** in the seller page's Sarvam agent card (last 10 sends, with a PDF link and any AiSensy error). Once the call is imported, it is also on the call's chat in /admin/chats ("WhatsApp: Sent 3:21 pm: … (PDF)").
- Logs carry the seller, counts and status, never the mobile or the buyer's words.

### Set-up (once)
1. **AiSensy template** (Manage → Templates; category *Utility*; language Hindi or English):
   - Header: **Document**.
   - Body with exactly **4 values**. For example: `Namaste {{1}}, {{2}} ki taraf se aapke liye {{3}} ki details is PDF mein hain. Product dekhein: {{4}}`
   - The values are filled as: `{{1}}` the buyer's name (or "ji"), `{{2}}` the seller's name, `{{3}}` the product names, `{{4}}` the link to the first product on our site.
   - One template works for all sellers. Wait for Meta's approval.
2. **AiSensy API campaign**: Campaigns → +Launch → API Campaign. Pick the template and set it **Live**. Its name goes into `AISENSY_CAMPAIGN`, or into a seller's own card (*WhatsApp during the call → AiSensy API campaign*).
3. **Render**:
   - `AISENSY_API_KEY` (AiSensy → Developer → API Campaign key);
   - `AISENSY_CAMPAIGN`;
   - `SARVAM_TOOL_SECRET`: any long random text, which you also save as a secret in Sarvam.
4. **Sarvam, on each agent**: Tools → API tool. The seller page's card shows these values ready to copy:
   - Name `send_on_whatsapp`, running *during conversation*, max wait 15 s.
   - `POST https://<our host>/api/sarvam/tools/whatsapp`, with auth **Bearer** set to the secret.
   - Body (JSON), with the @ values inserted from the variable picker:

     ```json
     {"app_id":"<agent id>","user_identifier":"@User Identifier","interaction_id":"@Interaction ID","transcript":"@Call Transcript","product":"@product","buyer_mobile":"@buyer_mobile","buyer_name":"@buyer_name"}
     ```

   - Response template: `{{say}}`.
   - Add agent variables `product`, `buyer_mobile` and `buyer_name` if the agent doesn't have them yet.
   - Instruction line: *"When the buyer asks for details, a PDF or products on WhatsApp, say 'Ji, abhi bhejta hoon', set product to the product being discussed, then call tool:send_on_whatsapp and say its reply. If it asks for the WhatsApp number, ask the buyer, set buyer_mobile and call it again. Keep talking with the buyer after it."*
5. On the seller page, click **Check WhatsApp**. It reads the campaign from AiSensy and expects 4 values and a document header. Then use **Send a test** to your own mobile.

### Tool reply

```json
{ "ok": true, "status": "sent", "say": "Maine aapke WhatsApp number, jo 3210 par khatam hota hai, par Epoxy Flooring aur Epoxy Mortar ki details aur PDF bhej di hai.", "products": ["…"] }
```

`status` is one of `sent`, `failed`, `dry_run` or `need: "mobile"`. The HTTP status is always 200 (401 without the right secret), so the agent can always speak `say`.

### AiSensy notes
- A 200 from AiSensy means **queued**, not delivered. Delivery failures (number not on WhatsApp, opted out, Meta limits) show in AiSensy's campaign report.
- Errors we show on the card include: 401 Unauthorized (wrong key), 406 "Campaign is Not Live", 400 "Template params does not match the campaign", 400 "Your template status is PENDING", and 402 "Insufficient WhatsApp Conversation Credits". The full list is at https://wiki.aisensy.com/en/articles/11501889-api-reference-docs.
- The message is sent from your AiSensy WhatsApp number, so it costs one utility conversation per buyer.

### Testing
- `npm test` runs `tests/whatsapp.test.ts` against a fake AiSensy. It covers:
  - the secret, asking for the number, and picking the product from the transcript;
  - the exact AiSensy body;
  - the PDF (photo, links, rate only when allowed);
  - per-call limits, an AiSensy refusal, the dry run;
  - the send shown on the imported chat, and the card's Check and Send a test.
- Locally: run a tiny stub on a port that answers `{success:"true"}` and set `AISENSY_BASE_URL=http://127.0.0.1:<port>`. Then `curl` the tool route with the bearer secret, as Sarvam would.
- On production:
  1. **Send a test** to your own number.
  2. Call the landline, ask about a product, then say "WhatsApp pe bhej do". The message with the PDF should arrive while you are still on the call.
