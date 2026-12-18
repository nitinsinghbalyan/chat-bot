/**
 * The seller's ElevenLabs agent, checked and set up from the seller page (docs/VOICE.md).
 *
 * A call is only this bot when the agent uses it as its **Custom LLM**. An agent left on its own LLM
 * (or one whose Custom LLM points elsewhere, or whose backup LLM takes over when this server fails)
 * answers with whatever prompt it was created with, e.g. a lead-qualification template that asks
 * "are you the decision maker?". The check reads the agent (`GET /v1/convai/agents/{id}`); the setup
 * stores a new Live bot key as a workspace secret (`POST /v1/convai/secrets`) and PATCHes the agent.
 * Field names follow the ElevenLabs API (the @elevenlabs/elevenlabs-js types).
 */
import { config } from "./config.js";

export interface AgentCheckItem {
  ok: boolean;
  /** What was found, in plain words. */
  text: string;
  /** True when the call won't be this bot at all (not merely a setting to tidy). */
  blocking?: boolean;
  /** A setting that makes calls slower (a warning, never blocking). */
  speed?: boolean;
}
export interface AgentCheck {
  /** Every item ok. */
  ok: boolean;
  /** The calls are answered by this bot (no blocking item). */
  usesBot: boolean;
  items: AgentCheckItem[];
  at: number;
  /** The agent couldn't be read (HTTP error, network): items is empty. */
  error?: string;
}

/** What the agent should carry for this seller on this server. */
export interface AgentExpect {
  slug: string;
  /** `https://host` of this server, as the admin reached it. */
  origin: string;
  sellerName: string;
  /** The system prompt line ("Sales assistant for X. Call id: {{session_id}}"). */
  prompt: string;
  firstMessage: string;
  modelId: string;
}

interface AgentPrompt {
  prompt?: string | null;
  llm?: string | null;
  custom_llm?: { url?: string | null; model_id?: string | null; api_key?: { secret_id?: string; env_var_label?: string } | null } | null;
  backup_llm_config?: { preference?: string | null } | null;
  /** How long ElevenLabs waits on the LLM before it counts the turn failed (2–15 s, default 4). */
  cascade_timeout_seconds?: number | null;
}
interface AgentBody {
  conversation_config?: {
    agent?: { first_message?: string | null; prompt?: AgentPrompt | null } | null;
    turn?: { speculative_turn?: boolean | null; turn_eagerness?: string | null; soft_timeout_config?: { timeout_seconds?: number | null } | null } | null;
    tts?: { model_id?: string | null } | null;
  } | null;
}

/** ElevenLabs voice models that start speaking fastest (the others take noticeably longer per reply). */
/** Voice models that start speaking quickly (v3 conversational measured 0.12 s to first audio on a call). */
const FAST_TTS = /^eleven_(flash|turbo)_|^eleven_v3_conversational/;

/** The Custom LLM path for a seller (ElevenLabs appends /chat/completions; the form without /v1 works too). */
export const voiceLlmPath = (slug: string) => `/api/v1/bots/${slug}/voice/v1`;

const CACHE_MS = 5 * 60 * 1000;

/** What to do when ElevenLabs refuses ELEVENLABS_API_KEY (deleted, regenerated or without Agents access). */
export const KEY_REJECTED = "ElevenLabs rejected the server's API key: create a new key in ElevenLabs (with Agents access) and replace ELEVENLABS_API_KEY on Render";

/** What to do when the key works but lacks a permission (a restricted key without Agents: Write). */
export const keyLacks = (permission: string) =>
  `ElevenLabs says the server's API key is missing the permission ${permission}: in ElevenLabs edit that key and set ElevenLabs Agents to Write (or turn off Restrict key); the value on Render stays the same`;

/** Why ElevenLabs refused the server's key. */
export type KeyProblem = { kind: "invalid" } | { kind: "permission"; permission: string };

/** Reads ElevenLabs' 401/403 body: a missing permission (with its name) or an invalid key. */
export function keyProblemOf(body: string | undefined): KeyProblem {
  let detail: { status?: unknown; message?: unknown } | undefined;
  try {
    detail = (JSON.parse(body ?? "") as { detail?: typeof detail }).detail;
  } catch {
    /* not JSON (or cut short): fall back to the text */
  }
  const status = typeof detail?.status === "string" ? detail.status : "";
  const message = typeof detail?.message === "string" ? detail.message : (body ?? "");
  if (status === "missing_permissions" || /missing the permission/i.test(message)) {
    const permission = /permission\s+([a-z0-9_]+)/i.exec(message)?.[1] ?? "convai_write";
    return { kind: "permission", permission };
  }
  return { kind: "invalid" };
}

/** The fix for a key problem, in one line. */
export const keyFix = (p: KeyProblem) => (p.kind === "permission" ? keyLacks(p.permission) : KEY_REJECTED);

/**
 * How long ElevenLabs should wait on this bot. Its default (4 s) is shorter than a slow first turn: on
 * Dec 11 it gave up at 5.3 s (agents_turn_llm_failure) while the reply came at 6.9 s, and the call stalled.
 */
export const LLM_WAIT_SECONDS = 10;
/** Below this the Agent check flags the wait. */
const LLM_WAIT_MIN = 8;

/** Reads an agent's settings into plain ✓/✗ items. Pure: tests call it with sample agents. */
export function judgeAgent(agent: AgentBody, e: AgentExpect): Omit<AgentCheck, "at"> {
  const a = agent.conversation_config?.agent ?? {};
  const p = a.prompt ?? {};
  const items: AgentCheckItem[] = [];
  const custom = p.llm === "custom-llm";
  items.push(
    custom
      ? { ok: true, text: "LLM: Custom LLM (this bot writes every reply)" }
      : { ok: false, blocking: true, text: `LLM: ${p.llm || "not set"}, not Custom LLM. The agent answers with its own prompt, so this bot (its flow, knowledge base and prices) never runs` },
  );
  if (custom) {
    let url: URL | null = null;
    try {
      url = p.custom_llm?.url ? new URL(p.custom_llm.url) : null;
    } catch {
      url = null;
    }
    const want = voiceLlmPath(e.slug);
    const pathOk = !!url && [want, want.replace(/\/v1$/, "")].includes(url.pathname.replace(/\/+$/, "").replace(/\/chat\/completions$/, ""));
    const host = new URL(e.origin).host;
    if (!url || !pathOk) items.push({ ok: false, blocking: true, text: `Custom LLM URL: ${p.custom_llm?.url || "empty"}, should be ${e.origin}${want}` });
    else if (url.host !== host) items.push({ ok: false, blocking: true, text: `Custom LLM URL points at another server (${url.host}), not this one (${host})` });
    else items.push({ ok: true, text: "Custom LLM URL: this server" });
    items.push(p.custom_llm?.api_key ? { ok: true, text: "Custom LLM API key: set (a secret)" } : { ok: false, blocking: true, text: "Custom LLM API key: none, so this server refuses every turn" });
  }
  const prompt = p.prompt ?? "";
  if (!prompt.includes("{{session_id}}")) items.push({ ok: false, blocking: true, text: "System prompt has no \"Call id: {{session_id}}\" line, so turns can't find their call" });
  else if (prompt.length > 300) items.push({ ok: false, text: `System prompt is long (${prompt.length} characters, a template?). This bot ignores it, but ElevenLabs' backup LLM would answer with it` });
  else items.push({ ok: true, text: "System prompt: the call id line" });
  const backup = p.backup_llm_config?.preference ?? "default";
  items.push(backup === "disabled" ? { ok: true, text: "Backup LLM: off" } : { ok: false, text: "Backup LLM: on. If this server is slow or down, ElevenLabs' own LLM answers with the agent's prompt instead of this bot" });
  const first = (a.first_message ?? "").trim();
  items.push(
    !first
      ? { ok: true, text: "First message: empty (the bot greets on the first turn)" }
      : first === e.firstMessage
        ? { ok: true, text: "First message: ours" }
        : { ok: false, text: `First message: "${first.slice(0, 160)}", not ours ("${e.firstMessage}")` },
  );
  items.push(...speedItems(agent));
  return { ok: items.every((i) => i.ok), usesBot: !items.some((i) => i.blocking), items };
}

/** Agent settings that slow every turn of a call down, each with what to change in ElevenLabs. */
export function speedItems(agent: AgentBody): AgentCheckItem[] {
  const turn = agent.conversation_config?.turn ?? {};
  const wait = agent.conversation_config?.agent?.prompt?.cascade_timeout_seconds;
  const tts = agent.conversation_config?.tts?.model_id ?? "";
  const out: AgentCheckItem[] = [];
  out.push(
    turn.speculative_turn
      ? { ok: false, speed: true, text: "Speed: speculative turn is on. ElevenLabs asks this bot before the buyer has finished and throws the answer away when they go on talking, and the real turn waits behind it. Turn it off (Advanced, Turn taking) or click Set up the agent for me" }
      : { ok: true, speed: true, text: "Speed: speculative turn off" },
    typeof wait === "number" && wait >= LLM_WAIT_MIN
      ? { ok: true, speed: true, text: `Speed: ElevenLabs waits up to ${wait}s for this bot` }
      : { ok: false, speed: true, text: `Speed: ElevenLabs waits only ${typeof wait === "number" ? wait : 4}s for this bot's reply, then counts the turn failed and asks again, so a slow first answer stalls the call. Click Set up the agent for me (it sets ${LLM_WAIT_SECONDS}s; Agent, LLM, Cascade timeout)` },
  );
  if (turn.turn_eagerness === "patient") out.push({ ok: false, speed: true, text: "Speed: turn eagerness is Patient, so the agent waits longer after the buyer stops talking. Normal answers sooner (Advanced, Turn taking)" });
  if (tts && !FAST_TTS.test(tts)) out.push({ ok: false, speed: true, text: `Speed: the voice model is ${tts}, which starts speaking more slowly than Flash v2.5 (Voice, TTS model). Flash v2.5 speaks Hindi and English` });
  else if (tts) out.push({ ok: true, speed: true, text: `Speed: voice model ${tts}` });
  const soft = turn.soft_timeout_config?.timeout_seconds;
  if (typeof soft === "number" && soft > 0 && soft < 2) out.push({ ok: false, speed: true, text: `Speed: ElevenLabs' own filler plays after ${soft}s, over this bot's "Ji..." (Advanced, Soft timeout: off, or 2s or more)` });
  return out;
}

export interface VoiceAgentsDeps {
  fetch?: typeof fetch;
  apiKey?: string;
  baseUrl?: string;
}

/** Talks to ElevenLabs about agents; keeps each agent's last check for 5 minutes. */
export class VoiceAgents {
  private cache = new Map<string, AgentCheck>();
  /** Sellers whose agent, last checked, doesn't use this bot (shown on /health). */
  readonly notUsingBot = new Set<string>();
  /** When ElevenLabs last refused the server's key (401/403 on a call start or an agent read); null once it works again. */
  keyRejectedAt: number | null = null;
  /** Why it was refused (null while the key works). */
  keyProblem: KeyProblem | null = null;
  constructor(private d: VoiceAgentsDeps = {}) {}

  /**
   * Records what ElevenLabs said to the server's key: 401/403 marks it rejected (an invalid key, or a
   * missing permission when `body` says so), a success clears that.
   */
  noteKey(status: number, body?: string): void {
    if (status === 401 || status === 403) {
      const p = keyProblemOf(body);
      const changed = this.keyProblem === null || this.keyProblem.kind !== p.kind || (p.kind === "permission" && this.keyProblem.kind === "permission" && this.keyProblem.permission !== p.permission);
      if (changed) console.error(`[voice] ${keyFix(p)} (HTTP ${status})`);
      this.keyProblem = p;
      this.keyRejectedAt = Date.now();
    } else if (status >= 200 && status < 300) {
      this.keyRejectedAt = null;
      this.keyProblem = null;
    }
  }

  private key = () => this.d.apiKey ?? config.ELEVENLABS_API_KEY;
  private base = () => (this.d.baseUrl ?? config.ELEVENLABS_BASE_URL).replace(/\/+$/, "");
  private doFetch: typeof fetch = (...a) => (this.d.fetch ?? fetch)(...a);
  get enabled(): boolean {
    return !!this.key();
  }

  /** The last check of this agent, if fresh. */
  cached(agentId: string): AgentCheck | null {
    const c = this.cache.get(agentId);
    return c && Date.now() - c.at < CACHE_MS ? c : null;
  }

  async check(agentId: string, e: AgentExpect, opts: { fresh?: boolean } = {}): Promise<AgentCheck> {
    const hit = opts.fresh ? null : this.cached(agentId);
    if (hit) return hit;
    let out: AgentCheck;
    try {
      const r = await this.doFetch(`${this.base()}/v1/convai/agents/${encodeURIComponent(agentId)}`, { headers: { "xi-api-key": this.key() ?? "" }, signal: AbortSignal.timeout(6000) });
      const refused = r.status === 401 || r.status === 403;
      this.noteKey(r.status, refused ? await r.text().catch(() => "") : undefined);
      if (!r.ok) {
        const why =
          r.status === 404 ? "no agent with this id in the ElevenLabs account of the server's key" : refused ? keyFix(this.keyProblem ?? { kind: "invalid" }) : `ElevenLabs answered HTTP ${r.status}`;
        out = { ok: false, usesBot: true, items: [], at: Date.now(), error: why };
      } else {
        out = { ...judgeAgent((await r.json()) as AgentBody, e), at: Date.now() };
      }
    } catch (err) {
      out = { ok: false, usesBot: true, items: [], at: Date.now(), error: `couldn't reach ElevenLabs (${(err as Error).name})` };
    }
    this.cache.set(agentId, out);
    if (out.error) return out;
    if (out.usesBot) this.notUsingBot.delete(e.slug);
    else this.notUsingBot.add(e.slug);
    return out;
  }

  /**
   * Points the agent at this bot: stores `botKey` (a new Live key) as a workspace secret, then sets
   * Custom LLM (URL, model id, that secret), the call id prompt line, our First message, no backup LLM,
   * a 10 s LLM wait and no speculative turn. The voice and its model are never changed.
   */
  async setup(agentId: string, e: AgentExpect, botKey: string): Promise<{ ok: true } | { ok: false; error: string }> {
    const headers = { "xi-api-key": this.key() ?? "", "Content-Type": "application/json" };
    try {
      const s = await this.doFetch(`${this.base()}/v1/convai/secrets`, {
        method: "POST",
        headers,
        body: JSON.stringify({ type: "new", name: `seller-bot ${e.slug} ${new Date().toISOString().slice(0, 16)}`, value: botKey }),
        signal: AbortSignal.timeout(10000),
      });
      if (!s.ok) return { ok: false, error: `Saving the key as an ElevenLabs secret failed: HTTP ${s.status} ${(await s.text().catch(() => "")).slice(0, 200)}` };
      const secretId = ((await s.json()) as { secret_id?: string }).secret_id;
      if (!secretId) return { ok: false, error: "ElevenLabs saved the secret but returned no secret_id" };
      const body = {
        conversation_config: {
          agent: {
            first_message: e.firstMessage,
            prompt: {
              prompt: e.prompt,
              llm: "custom-llm",
              custom_llm: { url: `${e.origin}${voiceLlmPath(e.slug)}`, model_id: e.modelId, api_key: { secret_id: secretId } },
              backup_llm_config: { preference: "disabled" },
              // ElevenLabs' 4 s default is shorter than a slow first answer; it then retries and the call stalls.
              cascade_timeout_seconds: LLM_WAIT_SECONDS,
            },
          },
          // A speculative turn runs this bot for words the buyer hasn't finished; the real turn then waits.
          turn: { speculative_turn: false },
        },
      };
      const r = await this.doFetch(`${this.base()}/v1/convai/agents/${encodeURIComponent(agentId)}`, { method: "PATCH", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(10000) });
      if (!r.ok) return { ok: false, error: `Updating the agent failed: HTTP ${r.status} ${(await r.text().catch(() => "")).slice(0, 200)}` };
      this.cache.delete(agentId);
      this.notUsingBot.delete(e.slug);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: `Couldn't reach ElevenLabs (${(err as Error).name})` };
    }
  }
}
