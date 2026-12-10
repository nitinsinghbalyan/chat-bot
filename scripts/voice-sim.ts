/**
 * Voice-call simulator: plays scripted calls against a running bot's voice Custom LLM endpoint
 * (the OpenAI-format endpoint ElevenLabs calls), the way ElevenLabs sends them: the whole call each
 * turn, with the agent's "Call id: …" system line. One call per scenario in sim/voice-scenarios.json,
 * each checking one capability of the Voice AI Sales Agent concept note (docs/VOICE.md).
 *
 *   BOT_KEY=sa_test_… npm run voice:sim -- --base https://<host> --seller exotica-steel-india \
 *     --product "steel thali" [--scenario price] [--out runs/voice-<date>.json]
 *
 * Use a Test key (from the seller page's Bot API card): its leads are test leads. No Anthropic key is
 * needed here; the buyer is scripted, and answers the bot's questions by simple rules.
 */
import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";

interface Check {
  /** What it proves, for the report. */
  label: string;
  /** Which bot replies: "first" (the reply to the first buyer line), "all", or "any". */
  in: "first" | "all" | "any";
  /** Must match (regex, case-insensitive) … */
  match?: string;
  /** … or must not match. */
  not?: string;
  /** With match: at most this many replies may match (e.g. one goodbye). */
  max?: number;
}
interface VoiceScenario {
  id: string;
  what: string;
  /** Buyer lines said in order ({product} is replaced); "auto" answers the bot's question by rules. */
  say: string[];
  /** After the lines, keep answering by rules until the summary (and call-back) or the turn limit. */
  finish?: boolean;
  /** The buyer won't give a mobile number. */
  refuseMobile?: boolean;
  checks: Check[];
  /** Server-side state to expect at the end, from the page's UI endpoint. */
  expect?: { summary?: boolean; leadStage?: string; callbackChips?: boolean };
}

const args = process.argv.slice(2);
const valueOf = (flag: string) => (args.indexOf(flag) >= 0 ? args[args.indexOf(flag) + 1] : undefined);
const base = (valueOf("--base") ?? "").replace(/\/+$/, "");
const seller = valueOf("--seller") ?? "";
const product = valueOf("--product") ?? "";
const key = process.env.BOT_KEY ?? "";
if (!base || !seller || !product || !key) {
  console.error('Usage: BOT_KEY=sa_test_… npm run voice:sim -- --base https://<host> --seller <slug> --product "<a product it sells>" [--scenario id] [--out file.json] [--max-turns 18]');
  process.exit(1);
}
const only = valueOf("--scenario");
const maxTurns = Number(valueOf("--max-turns") ?? 18);
const scenarios = (JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "..", "sim", "voice-scenarios.json"), "utf8")) as VoiceScenario[]).filter((s) => !only || s.id.includes(only));

const MOBILE_WORDS = "nine eight seven six five four three two one zero";

/** The scripted buyer's answer to the bot's last question (its last sentence with a "?"), by simple rules. */
function autoAnswer(reply: string, chips: string[], state: { gaveMobile: boolean; refuseMobile?: boolean; asked: number }): string {
  const questions = reply.split(/(?<=[.!?])\s+/).filter((x) => x.includes("?"));
  const r = (questions.at(-1) ?? reply).toLowerCase();
  const pick = (want: RegExp) => chips.find((c) => want.test(c));
  if (chips.length) {
    return pick(/all correct/i) ?? pick(/business/i) ?? pick(/within a month/i) ?? pick(/tomorrow|today|mon|tue|wed|thu|fri|sat/i) ?? chips[0]!;
  }
  if (/\d{5}|nine eight|nau aath|sahi hai\?|is that (right|correct)|correct\?|right\?|theek hai\?/.test(r)) return "Haan, sahi hai.";
  if (/mobile|phone|number|contact/.test(r)) {
    if (state.refuseMobile) return state.asked++ ? "Nahi, number nahi dunga. Bas details bata dijiye." : "Number kyun chahiye?";
    state.gaveMobile = true;
    return MOBILE_WORDS;
  }
  if (/use|application|istemal|kis kaam|industry|purpose/.test(r)) return "Hotel ki kitchen ke liye.";
  if (/kitne|how many|quantity|kitni|matra/.test(r)) return "Do pieces.";
  if (/firm|company( ka)? naam|company name|business name/.test(r)) return "Sharma Traders.";
  if (/city|shahar|deliver/.test(r)) return "Pune.";
  if (/naam|your name|name\?|may i have/.test(r)) return "Rahul Sharma.";
  if (/individual|business/.test(r)) return "Business.";
  if (/when|kab tak|time frame|kab/.test(r)) return "Ek mahine mein.";
  if (/aur kuch|anything else|kuch aur|change/.test(r)) return "Nahi, bas itna hi.";
  return "Theek hai.";
}

async function turn(callId: string, messages: Array<{ role: string; content: string }>) {
  const res = await fetch(`${base}/api/v1/bots/${seller}/voice/v1/chat/completions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({ model: "seller-bot", stream: true, messages: [{ role: "system", content: `Sales assistant. Call id: ${callId}` }, ...messages] }),
  });
  const raw = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${raw.slice(0, 200)}`);
  return raw
    .split("\n")
    .filter((l) => l.startsWith("data: ") && l !== "data: [DONE]")
    .map((l) => JSON.parse(l.slice(6)).choices?.[0]?.delta?.content ?? "")
    .join("");
}

async function ui(callId: string) {
  const r = await fetch(`${base}/api/voice/${seller}/ui?sessionId=${callId}`);
  return ((await r.json()) as { ui: { chips?: string[]; summary?: { rows: Array<{ label: string; value: string }> }; leadStage?: string } | null }).ui ?? {};
}

const results: Array<{ id: string; what: string; pass: boolean; checks: Array<{ label: string; pass: boolean }>; transcript: Array<{ buyer: string; bot: string; chips: string[] }>; final: unknown }> = [];
for (const s of scenarios) {
  const callId = `vsim-${s.id}-${randomBytes(6).toString("hex")}`.slice(0, 64);
  const messages: Array<{ role: string; content: string }> = [];
  const transcript: Array<{ buyer: string; bot: string; chips: string[] }> = [];
  const state = { gaveMobile: false, refuseMobile: s.refuseMobile, asked: 0 };
  let chips: string[] = [];
  let last = await turn(callId, messages); // the opening, as when the agent has no first message
  messages.push({ role: "assistant", content: last });
  let sawCallback = false;
  let summary = false;
  const lines = [...s.say];
  for (let i = 0; i < maxTurns; i++) {
    let buyer = lines.shift();
    if (buyer === undefined) {
      if (!s.finish || (summary && sawCallback && !chips.length)) break;
      buyer = "auto";
    }
    if (buyer === "auto") buyer = autoAnswer(last, chips, state);
    buyer = buyer.replaceAll("{product}", product);
    messages.push({ role: "user", content: buyer });
    try {
      last = await turn(callId, messages);
    } catch (err) {
      last = `[error] ${(err as Error).message}`;
    }
    messages.push({ role: "assistant", content: last });
    const u = await ui(callId);
    chips = u.chips ?? [];
    if (chips.includes("Other time")) sawCallback = true;
    if (u.summary?.rows?.length) summary = true;
    transcript.push({ buyer, bot: last, chips });
    if (last.startsWith("[error]")) break;
  }
  const final = await ui(callId);
  const replies = transcript.map((t) => t.bot);
  const checks = s.checks.map((c) => {
    const re = new RegExp(c.match ?? c.not ?? "", "i");
    const pool = c.in === "first" ? replies.slice(0, 1) : replies;
    const hit = c.in === "all" ? pool.every((r) => re.test(r)) : pool.some((r) => re.test(r));
    if (c.match && c.max !== undefined) return { label: c.label, pass: pool.filter((r) => re.test(r)).length <= c.max };
    return { label: c.label, pass: c.match ? hit : !pool.some((r) => re.test(r)) };
  });
  if (s.expect?.summary !== undefined) checks.push({ label: `summary ${s.expect.summary ? "shown" : "not shown"}`, pass: summary === s.expect.summary });
  if (s.expect?.leadStage) checks.push({ label: `lead stage ${s.expect.leadStage}`, pass: final.leadStage === s.expect.leadStage });
  if (s.expect?.callbackChips) checks.push({ label: "call-back slots offered", pass: sawCallback });
  const pass = checks.every((c) => c.pass);
  results.push({ id: s.id, what: s.what, pass, checks, transcript, final });
  console.log(`${pass ? "✓" : "✗"} ${s.id}: ${s.what} (${transcript.length} turns)`);
  for (const c of checks) if (!c.pass) console.log(`    ✗ ${c.label}`);
}
const passed = results.filter((r) => r.pass).length;
console.log(`\n${passed} of ${results.length} scenarios passed.`);
const out = valueOf("--out");
if (out) {
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify({ base, seller, product, at: new Date().toISOString(), results }, null, 2));
  console.log(`Transcripts: ${out}`);
}
