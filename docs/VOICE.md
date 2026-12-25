# Voice calls (ElevenLabs Agents)

A buyer taps the **mic button** in the chat widget (beside the message box, when the box is empty) and talks to the seller's bot in a live voice call, **inside the same chat**: they speak freely and can interrupt, and the conversation appears in the chat thread as it happens, with the same reply buttons, product, photo, video and brochure cards, and the summary card. The call runs in the chat's own session, so the bot carries on from anything typed before the call, and the buyer can keep typing or tapping buttons during it (sent through the call). ElevenLabs Agents does the listening, speaking and turn-taking. **This bot writes every reply**, through the same chat turn as the widget: same knowledge, prompts, guardrails, spec questions, closing steps and lead saving. Voice is a channel, not a second bot; the seller's Reply engine (Haiku or Jev only) applies to calls too.

Code: `src/voice.ts` (endpoints), `public/widget.js` (the mic button, call bar and the call's turns in the thread). Tests: `tests/voice.test.ts`.

## How a call works

1. The widget asks this server for a call (`POST /api/voice/<slug>/session` with `{ chatSessionId }`). The server gets a **signed URL** from ElevenLabs with `ELEVENLABS_API_KEY`, so the agent can stay private, and makes a fresh **call id** that points at that chat's session (kept for 3 hours, in memory and in the database, so a call that outlives a server restart or a deploy carries on in its chat). The call id is issued by the server, so a page can only join the chat it already holds.
2. The widget starts the call with the ElevenLabs browser SDK (`Conversation.startSession({ signedUrl, dynamicVariables: { session_id: <call id> } })`). The SDK's browser build is served from this server at `/vendor/elevenlabs-client.js`.
3. On each turn, ElevenLabs calls the agent's **Custom LLM**: `POST <this server>/api/v1/bots/<slug>/voice/v1/chat/completions`, OpenAI format, streamed.
   - It sends the whole conversation, starting with the agent's system prompt. That prompt carries the line `Call id: {{session_id}}`, which ElevenLabs fills with the page's session id, so the server knows which call each turn belongs to. (The server also reads `elevenlabs_extra_body.sessionId`, but the page doesn't send it: ElevenLabs closes the call at once when the agent doesn't allow that override.) If a call ends without the buyer ending it, the page shows why and reports it to the server log as `[voice] call ended for <slug>: …`.
   - The buyer's newest words become one bot turn in the chat's session, with the call rules on (`prompts/voice.md`). The channel is set per turn: typed messages after the call follow the chat's rules again. A mobile typed in the chat but not yet verified with the OTP is dropped on the call (there's no OTP on a call): the call asks for it again, first.
   - The reply streams back as SSE `data: {...}` chunks, ending with `data: [DONE]`.
   - If the first words take more than 0.9 s, a short filler sentence is spoken first ("Ji, ek second." / "Sure, one moment.", varied per turn: `fillerFor`). A real sentence, so the voice says it at once and ElevenLabs counts it as the reply starting (a bare "Ji." didn't, Dec 11).
   - A question with options is asked the way a shopkeeper would (Dec 11). The question names the spec, and its options are part of the same question: "Aapko kaun sa material grade chahiye, 202 ya SS 202?". Over four options, it names three and adds "ya koi aur". It never says "you can say". If the model's question leaves out the options, they are added at its end ("… chahiye? 202 ya SS 202?"). If the model showed buttons but wrote no question, the server asks it from the spec's name (`specQuestion`, `src/voiceWords.ts`) and the turn ends without another model call. Options are never said on their own. The question with its buttons ends the turn even when `save_lead` or `share_media` ran beside it.
   - Buttons go only with a question about them. They are never shown while the bot asks for the name or number, and no spec buttons appear before the name is known. Buttons that weren't shown don't count the spec as asked, so the next turn still asks it.
   - If ElevenLabs asks again for words already answered, the same reply is replayed and nothing runs twice.
   - A silent turn written as "..." (no letters or digits) is no answer: the server treats it as a silence, and the widget keeps the buttons.
   - Buttons stay until the buyer answers: they go when the buyer speaks, taps or types; a silence, the bot's nudge or a transcript echo of a tapped button never removes them. When the bot answers a side question and asks the same question again without buttons, the last buttons are kept (`carriedChips`). A turn's buttons that arrive after the buyer has already spoken again aren't shown (the turn says which words it answered, `ui.heard`).
   - If ElevenLabs asks with no new words from the buyer (they went quiet, a timeout, an interruption), the server never greets again mid-call: it says "I'm still here." / "Ji, boliye." and repeats the last open question. Only a request with no words from anyone yet is the opening (when the agent has no First message).
4. **In the chat thread**, the widget adds the buyer's words (tagged **Voice**) and the bot's reply as they are spoken (from the SDK's transcript), then, from `GET /api/voice/<slug>/ui`, swaps in the reply as written and adds that turn's reply buttons, product, photo, video and brochure cards and the summary card. The page asks with `after=<seq>` and the server answers the moment there is something newer (a long-poll, up to 15 s): first when the buttons are spoken (`partial`, the reply so far and the buttons), then the complete turn (cards, summary). Each update has a growing `seq` (turn × 2, + 1 when complete); the complete one never repeats buttons already shown or brings back buttons the buyer has answered since. The buttons are also part of the spoken question ("… NC ya CNC?"). A tapped button or a typed message is sent through the call as the buyer's answer. While the call is on, a green call bar (Mute, End call) replaces the notice under the header, and the round button beside the message box ends the call.
   - Media: when the buyer asks to see photos, a video or a brochure, the bot calls `share_media` as in chat and says it has shared them in the chat; it never reads out a link.
5. **The voice screen** (Dec 10) opens over the chat when the call starts: on desktop it fills the chat panel, on a phone the whole screen. It holds:
   - the seller's name, a call timer and a chevron that shows the chat;
   - a warm orb, the same for every seller, that grows with the buyer's voice while listening and with the agent's voice while speaking (`getInputVolume` / `getOutputVolume`); it is dim while connecting, shimmers while thinking and goes grey when muted;
   - one status word (Connecting…, Listening, Thinking…, Speaking, Muted) and a live caption: the buyer's last words in grey, then the agent's words as they are spoken (`onAudioAlignmentPlayback`, else a paced reveal of the transcript);
   - that turn's reply buttons as tappable pills (a tap is the buyer's answer, as in the chat), and one pill for cards or the summary ("2 items shared · View") that opens the chat at them;
   - Mute, End and Chat buttons; Chat gets a dot when something new landed in the thread.
   Captions show exactly what is being said, as it is said: audio chunks are queued one after another (never overlapping), what has played is counted in whole words, and those words come from the agent's own message (the filler, a number read as words and the options included), else from the audio's characters. The reply as written (digits, no options) goes to the chat thread only, never into the caption: putting it there made the caption run ahead, lag or cut words (Dec 10).
   The chat thread keeps filling behind the screen all the time. Chat, the chevron or `Esc` show it; the **Voice** button on the green call bar goes back. Ending the call closes the screen and the thread says "Call ended". With reduced motion the orb doesn't move.

Every call is in `/admin/chats` under **Voice call**, and in Langfuse with the tag `voice`.

## Speed (Dec 10)

Once the agent really used this bot (before that, ElevenLabs' own LLM had been answering), each turn goes ElevenLabs → this server → Haiku → back, so every delay the server adds is heard. What the server does about it:
- **Jev never holds up a call**: in Shadow it is asked in the background (traced and counted, not waited for); in On it gets at most 0.8 s, then the word rules decide. Chats are unchanged.
- **Buttons are read out and sent to the page as soon as `show_options` runs** (above).
- **A request ElevenLabs dropped while it waited** for the turn before it (the buyer kept talking, a speculative turn) is skipped (`[voice] <slug>: skipped a request ElevenLabs dropped…`); its words come again in the next request.
- **Every turn logs where its time went** (no buyer words): `[voice] timing <slug> turn 6: queued 0.0s · jev not waited for · haiku r1 first token 0.8s of 1.3s (cache 43k read, 0 written) · first words 0.9s · options 1.3s · screen 1.3s · done 1.3s`.
- **Every call logs ElevenLabs' own timings**: when a call ends the page sends its conversation id to `POST /api/voice/<slug>/ended`; about 20 s later the server reads `GET /v1/convai/conversations/{id}` and logs each per-turn metric's median and max (`[voice] call metrics <slug>: convai_llm_service_ttfb median … · …`): speech-to-text, this server's first byte, the voice's first byte.
- **The Agent check flags settings that slow every turn** ("Speed" lines): speculative turn on, turn eagerness Patient, a voice model other than Flash/Turbo or v3 conversational (v3 conversational measured 0.12 s to first audio on a real call), and ElevenLabs' own soft-timeout filler under 2 s (it talks over the bot's "Ji..."). It also flags how long ElevenLabs waits for this bot (`cascade_timeout_seconds`, under 8 s). **Set up the agent for me** also turns speculative turn off and sets that wait to 10 s; it never changes the voice or its model.

**The buyer's words in the thread** (Dec 11): one buyer bubble per call turn, always just before that turn's reply.
- The words come from the call's transcript. When the turn's details arrive, the server's `heard` places them. A transcript that arrives after the reply has started, or comes in two pieces because the buyer paused, is merged and moved there.
- The same words transcribed again late are dropped, so they never clear the turn's buttons.
- A lone filler ("Ji, ek second.") from a reply the buyer talked over isn't shown.
- A reload keeps this order.

**First real call (Dec 11, before these fixes)**, from the timings ElevenLabs reports per turn:
- What the caller waited after speaking: median 4.0 s.
- Speech-to-text: 0.03 s. Turn taking: 0.2 s. Voice start: 0.12 s.
- First sentence from this server: 3.8 s. That was two Haiku rounds when the first round had only tools, plus a first token of 1.2–2.6 s.

The fixes above remove the second round and make the filler count. The cache figures in the timing line show whether the first token is a cache miss.

**Second call (Dec 11, 07:11 UTC)** ended after one turn:
- `haiku r1 first token 6.0s (cache 0 read, 48k written)`: the call's first turn wrote the whole prompt cache (the voice tools + the system prompt, about 48k tokens). A turn that reads it starts in 1–2 s.
- `agents_turn_llm_failure 5.28s`: ElevenLabs waits on a Custom LLM only `cascade_timeout_seconds` (default 4 s, range 2–15), then counts the turn failed and asks again; the "Ji." at 0.9 s didn't count. The call stalled.

Fixed (Dec 11):
- **Cache warm-up at call start.** `POST /api/voice/<slug>/session` starts `warmCache` (`src/claude.ts`): a `max_tokens: 0` request with exactly the turn's model, voice tools, system prompt and effort, so nothing is generated. It runs while the agent says its first message, at most once per seller per 4 minutes (the cache lives 5). Render logs `[voice] cache warmed for <slug> in 4.1s (0k read, 48k written)`. Jev-engine sellers skip it.
- **The filler is a real sentence** (above).
- **ElevenLabs waits 10 s** after **Set up the agent for me** (Agent check flags less than 8 s).

Measured locally with a fake model timed like Haiku on a call (first token 0.8 s, Jev 0.6 s in Shadow): first real words 1.5 s → 0.8 s, buttons read out 2.6 s → 1.35 s, buttons on screen 3.1 s → 1.35 s, a turn after a dropped request 4.0 s → 1.6 s.

## Rules on a call (decided Dec 9; call order Dec 10)

The call rules are in `prompts/voice.md` (sent with every turn of a call). They follow the *Voice AI Sales Agent* concept note (Journey 1).

- **Opening:** "Namaste! I'm the AI assistant for <seller>. How can I help you today?" (the agent's first message; the server says the same when the agent has none). It doesn't ask for the product, since the call takes the mobile first.
- **Mobile first, then discovery, no OTP** (Nitin, Dec 10): **mobile** → **name** (if unknown) → the product → **all** its spec questions (`<spec_questions>`: the product card's must-ask specs, else its MCAT file's, else the products'; the same plan as the chat, no cap) → quantity → time frame (buttons) → delivery city → summary in the chat, read back in one sentence. The server's `<lead_status>` names each next step (`nextAsk`, `closingStep`, `contactStep` in `src/tools.ts`).
  - The bot saves the mobile with `save_mobile` (no OTP) and reads it back in two groups of digits. If the chat already has a verified mobile, it isn't asked again. The lead is saved as soon as the mobile and name are in, marked **Call, no OTP** in Leads (`mobileVerified` = no in the CSV).
  - Never asked on a call: individual or business, the firm name, or the use/application. Saved if the buyer says them.
  - A buyer who declines the number isn't asked again: `<lead_status>` names the next discovery step too. The server refuses the summary until the city and the mobile are in.
  - Numbers said as words ("nine eight seven…", "ek do teen…", "double five") are read as digits, also in Hindi script ("नौ आठ सात…", "डबल पांच", "९८७६…") for an agent set to Hindi.
- **Spoken style:** 1–2 short sentences, Hinglish in Roman script for Hindi speakers, read-backs of quantity and key sizes ("Paanch hazaar pieces, 75 mm. Sahi hai?"), the summary read in one sentence, one clarifying question for a vague ask.
- **Price:** on a call only, the bot may say a product's **listed rate as indicative** ("listed at ₹ 4,50,000 per piece; it's indicative, our team confirms the final quote").
  - The rate comes from the seller's export (`price_text`), and the output guardrail lets through only those listed amounts (and the buyer's own range when they asked for one).
  - **Starting price** ("kitne se shuru hota hai"): the `find_products` tool (calls only) lists the matching products with a listed price, cheapest first; the bot says the lowest as "starting from", indicative.
  - **Price range** ("5,000 se 6,000 ke beech"): `find_products` with `min_price` / `max_price` shows up to 6 matching products as a **carousel** in the chat (a listed range counts when it overlaps). Code: `src/quotation.ts`.
  - **Quotation** ("quotation bhejiye"): `share_quotation` (calls only) makes a one-page **PDF** and shows it in the chat as a document card: seller, quote no. (`Q-<date>-<4>`), date, buyer name, product, the chosen specs, quantity, the **listed rate per unit (indicative)** and "Final price, GST and freight confirmed by our team". **No total, no discount.** Stored in the `quotations` table, served at `/s/<slug>/quotation/<token>.pdf` (unguessable link, not indexed); Lead Manager shows it on the lead as **Quotation sent**. With the seller's price switch off, the quotation has no rate.
  - Never a discount, a competitor match, a rate lock, a GST rate, freight, a rate times the quantity or a total. A discount said in a reply ("10% off", "₹5,000 ka discount", "discount de denge", "we'll match the price") is replaced by the price guardrail, on calls and in chat.
  - In the widget and the Bot API, the bot still never states a price, and these tools aren't offered.
- **Recommendations:** asked what to buy, the bot shares the chosen product with its related products (`share_media`, `include_related`) and names the one or two that fit what the buyer said.
- **Logistics:** answered from the FAQ or the seller's policy when they cover it, otherwise "our team arranges delivery and confirms freight and timing"; noted in `buyer_asked`.
- **Buttons and cards:** read out, and shown in the chat.
- **Seller switch:** the Voice calls card's **Listed price on calls** (Say it / Don't). With "Don't", the call gets no listed rates and says our team shares the price (setting `voice_price:<slug>`).

## What the bot handles (chat and calls, Dec 10)

From the concept note's smart capabilities, in `prompts/system.md` ("Handling the enquiry well") and the server:

| Capability | How |
|---|---|
| Use / application | chat: asked once if no spec question covered it; calls: never asked, kept if said; `application` on the lead, "Use" on the summary |
| Quantity from an area | `estimate_quantity` tool: area (sq ft / sq m) and piece size → pieces rounded up, +5% wastage; said as approximate |
| Related product | one suggestion from the seller's own sources, once; `related_product` if the buyer wants it ("Also interested in") |
| Discount, freight, delivery date, samples, site visit, payment terms | "our team will discuss it"; noted in `buyer_asked` (the list adds up across saves); a promised discount is replaced by guardrail G1 |
| Questions it can't answer | said plainly, noted in `notes`; the seller page lists them under **Questions the bot couldn't answer** to add to the FAQ |
| Junk | job seekers, sales pitches and spam get one polite line; `flag` = job_seeker / spam / cannot_supply (a badge in Leads) |
| Call-back time | after "All correct": slot buttons in IST (the next two of 11 AM / 4 PM at least an hour away, no Sundays, plus "Other time"); `callback` on the lead and the summary |
| Returning buyer | after the OTP (chat) or `save_mobile` (call), the server finds this seller's last real lead from that mobile and the bot welcomes them back |
| Notes for the team | `language` and a one- or two-sentence `call_summary` with the summary |

Leads shows these under each lead's requirements (Use, Also, Asked for, Call back, Couldn't answer, Summary, a Call badge), and the CSV has a column for each.

## Test calls without a phone (voice simulator)

`npm run voice:sim` plays scripted calls against a running bot's voice endpoint, the way ElevenLabs sends them (the whole call each turn, the `Call id` line), one per scenario in `sim/voice-scenarios.json`. Each scenario checks one capability: the Hinglish and English journeys (mobile first, no OTP, mobile read back, no buyer-type question, summary, call-back slots), price, starting price, a price range, a quotation, a recommendation, discount, freight and delivery asks, a vague ask, a job seeker, a sales pitch, a product not listed, a question the sources can't answer, a buyer who won't give a mobile, and "are you a person?".

```
BOT_KEY=<a Test key of the seller> npm run voice:sim -- --base https://<host> --seller <slug> --product "<a product it sells>" [--scenario price] [--out runs/voice.json]
```

The buyer is scripted (no Anthropic key needed) and answers the bot's last question by simple rules. Use a **Test** key: its leads are test leads. `--out` saves every transcript.

## Set up a seller (first: Chemi Protect Engineers)

1. Upload the seller's export on `/admin` (**+ Add seller**), as for any seller. Seller files are never committed to the repo.
2. On the seller's page, in the **Bot API** card, generate a **Live** key. It is shown once; copy it straight into ElevenLabs in step 3, and never paste it into a chat.
3. In ElevenLabs (elevenlabs.io → Agents), create an agent (or open one). Then either:
   - **the quick way** (Dec 10): save its id on the seller's page (step 4) and click **Set up the agent for me** in the Voice card's **Agent check**. The server makes a new Live key, saves it in ElevenLabs as a workspace secret (it never shows on screen), and sets the agent to Custom LLM on this server with the system prompt line, the First message and no backup LLM. Voice, language and voice mode stay as you set them. Or
   - set it by hand, on the agent page:

   | Setting | Value |
   |---|---|
   | System prompt | **required, exactly:** `Sales assistant for <seller>. Call id: {{session_id}}` (the **Voice calls** card shows it to copy). Replace any template persona. The bot's own prompts write the replies; this line only tells the server which call each turn belongs to. Without it every turn is refused with HTTP 400 |
   | First message | "Namaste! I'm the AI assistant for <seller>. How can I help you today?" (the **Voice calls** card shows it to copy; changed Dec 10, since calls now take the mobile first). No tags like `[warmly]`. If left empty, the server says this itself on the first turn |
   | Voice mode | **Custom**. Realtime is speech-to-speech and skips this bot |
   | Voices | any voice the seller likes |
   | Language | English, or **Hindi with Hinglish Mode** for Indian buyers (the bot replies in the buyer's language; Hindi-script numbers are read at login) |
   | LLM | click the LLM box (it shows the current model) and pick **Custom LLM** from the list. Then: |
   | → Server URL | `https://<your host>/api/v1/bots/<slug>/voice/v1`: the **Voice calls** card on the seller's page shows the exact URL. ElevenLabs adds `/chat/completions`; the server also accepts the URL without `/v1` |
   | → Model ID | `seller-bot` (any value works; the server echoes it) |
   | → API key | a new **secret** holding the Live key from step 2. ElevenLabs sends it as `Authorization: Bearer …` |
   | Security (Agent settings, bottom of the left menu) | **Enable authentication** on if you find it, so calls start only from a signed URL issued by this server. Calls work without it |

   Then click **Publish** (top right); changes aren't live until published. The labels above are from the agent page as seen on 9 Dec 2026; ElevenLabs may move them.
4. Copy the agent's id (`agent_…`, in the browser's address bar on the agent page) into the **Voice calls** card on the seller's page and save. The chat's mic button appears for that seller once the server has `ELEVENLABS_API_KEY`.

**Agent check** (Voice card, Dec 10). With an agent id saved, the seller's page reads the agent from ElevenLabs (cached 5 minutes, **Check again** to refresh) and lists each setting ✓/✗:
- **Not this bot** (calls don't run this bot at all): the LLM isn't Custom LLM; its URL points at another seller or another server (e.g. the old Render host after a move); it has no API key; the system prompt has no `Call id: {{session_id}}` line. An agent left like this answers with its own template prompt (e.g. "are you the owner or the decision maker?"), and none of the flow, knowledge base or price rules apply.
- **Tidy up** (the bot answers, but): the backup LLM is on (if this server is slow or down, ElevenLabs' own LLM answers with the agent's prompt), the system prompt is a long template, the First message isn't ours, or a **Speed** setting slows every turn (see Speed above).

Each call start also checks the agent (without delaying the call) and logs `[voice] agent … is not using this bot's Custom LLM`; `/health` lists such sellers under `voice.notUsingBot`.

To turn calls off for a seller, clear the agent id and save.

## Server settings (env vars)

| Variable | Needed | What |
|---|---|---|
| `ELEVENLABS_API_KEY` | yes | The ElevenLabs API key, for signed call URLs. Add it as a secret on the server (Render → Environment). Voice is off without it. |
| `ELEVENLABS_BASE_URL` | no | Default `https://api.elevenlabs.io`. Change only for an ElevenLabs data-residency region. |

The Custom LLM endpoint is authenticated with the seller's own bot key, as the Bot API is. It allows 120 requests a minute per key; a call uses one request per buyer turn.

**Calls don't start: "Key rejected"** (Dec 18). When ElevenLabs answers 401/403 to the server's key (it was deleted, regenerated, or has no Agents access), no call can start. Render logs `[voice] ElevenLabs rejected the server's API key …` once, the seller page's Voice card shows **Key rejected** with what to do, and `/health` has `voice.keyRejected: true`. To fix it, create a new key in ElevenLabs (Settings → API keys, with Agents / Conversational AI access) and replace `ELEVENLABS_API_KEY` on Render. The warning clears on the next successful call start or Agent check. The agent's own Custom LLM key (an ElevenLabs secret) is separate and not affected.

**Calls don't start: "Key lacks permission"** (Dec 18). A new key made with **Restrict key** on but without **ElevenLabs Agents: Write** is valid, yet ElevenLabs refuses the call link with `401 missing_permissions … convai_write`. The Voice card shows **Key lacks permission** with the permission's name, `/health` has `voice.keyProblem: "permission"` (`"invalid"` for a bad key), and Render logs the fix once. To fix it, edit that key in ElevenLabs and set ElevenLabs Agents to **Write** (or turn off Restrict key). The key's value doesn't change, so Render needs no update. Set up the agent for me needs the same permission.

**Calls stop after the greeting: Anthropic rejects the key** (Dec 18). The call connects and the agent says its first message, but this bot can't write a reply because Anthropic answers `401 invalid x-api-key` to `ANTHROPIC_API_KEY`. Typed chat breaks the same way: buyers get the fallback message. Render logs `[llm] Anthropic rejected ANTHROPIC_API_KEY …` once (and `[voice] cache warm … failed: 401` at each call start), every admin page shows a red line at the top, and `/health` has `llm.keyRejected: true`. To fix it, create a new key in the Claude Console and replace `ANTHROPIC_API_KEY` on Render. The warning clears on the next successful reply.

**"The server is restarting"** in the chat or on a call start means the request reached Render while the service restarted after a deploy or an env change. This takes about 30 s, because a service with a disk has no zero-downtime deploys. Try again a minute later.

## Known limits

- Phone-line calls (Twilio, SIP) aren't wired; calls start from the seller's page in a browser.
- The microphone needs HTTPS and the buyer's permission. A buyer who refuses it sees a note in the chat.
- Speech recognition can mishear a mobile number, and there is no OTP on a call: the bot reads the number back for the caller to confirm, and the lead is marked **Call, no OTP**.
