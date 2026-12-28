import "dotenv/config";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..").replace(/[\\/]dist$/, "");

const bool = z
  .string()
  .optional()
  .transform((v) => v === "true" || v === "1");

/** Treat `KEY=` (empty) in .env the same as an unset variable. */
const optional = <T extends z.ZodTypeAny>(t: T) => z.preprocess((v) => (v === "" ? undefined : v), t.optional());

const schema = z.object({
  BOT_MODEL: z.string().default("claude-haiku-5-5"),
  BOT_EFFORT: z.enum(["low", "medium", "high"]).default("low"),
  /** Test chats (Bot API Test keys) also ask this model Jev's product question, to compare them. Empty turns it off. */
  PICK_COMPARE_MODEL: z.string().default("claude-haiku-5-5"),
  PICK_COMPARE_TIMEOUT_MS: z.coerce.number().int().positive().default(8000),
  BOT_FALLBACKS: z
    .string()
    .optional()
    .transform((v) => v !== "false"),
  PORT: z.coerce.number().int().positive().default(3000),
  ALLOWED_ORIGINS: z
    .string()
    .default("http://localhost:3000")
    .transform((v) =>
      v
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  CRAWL_ON_START: bool,
  CRAWL_INTERVAL_HOURS: z.coerce.number().min(0).default(24),
  DEMO_OTP: z.string().regex(/^\d{4,8}$/).default("12345"),
  /** Where the SQLite database and the refreshed catalogue live (a persistent disk in production). */
  DATA_DIR: optional(z.string()),
  /** Enables /admin/leads with HTTP Basic auth (any username). Unset = admin pages disabled. */
  ADMIN_PASSWORD: optional(z.string().min(8, "ADMIN_PASSWORD must be at least 8 characters")),
  /** Folder holding one sub-folder per seller. Default: kb/sellers in the repo. */
  SELLERS_DIR: optional(z.string()),
  /** Langfuse tracing: on when both keys are set. */
  LANGFUSE_PUBLIC_KEY: optional(z.string()),
  LANGFUSE_SECRET_KEY: optional(z.string()),
  /** EU: https://cloud.langfuse.com, US: https://us.cloud.langfuse.com, or a self-hosted URL. Unset: EU, else US if the keys are from there. Also read from LANGFUSE_HOST. */
  LANGFUSE_BASE_URL: optional(z.string().url()),
  /** Shown as the trace environment in Langfuse. Default: NODE_ENV, else "development". */
  /**
   * Express "trust proxy": true (default; Render's proxy), "loopback" (behind Caddy on the same server,
   * so a buyer can't fake their IP for the rate limits), a hop count, or false.
   */
  TRUST_PROXY: optional(z.string())
    .default("true")
    .transform((v): boolean | number | string => (v === "true" ? true : v === "false" ? false : /^\d+$/.test(v) ? Number(v) : v)),
  /**
   * Jev (TypeSafe AI) for the product pick: off until a key is set and the mode is switched on in
   * /admin. TYPESAFE_API_KEY (the name TypeSafe's docs use) is read too.
   */
  JEV_API_KEY: optional(z.string()),
  /** A pinned model version (see https://docs.typesafe.ai/models), so a new release can't change answers unseen. */
  JEV_MODEL: z.string().default("jev-1.14.0"),
  JEV_BASE_URL: z.string().url().default("https://api.typesafe.ai"),
  /** A chat turn waits at most this long for Jev; then the word rules decide. */
  JEV_TIMEOUT_MS: z.coerce.number().int().min(100).max(10_000).default(1500),
  /** Jev's choice is used only at this confidence or above. */
  // 0.5 won the threshold sweep on the sellers' test cases (Nov 16): more right picks, no more wrong ones.
  JEV_MIN_CONFIDENCE: z.coerce.number().min(0).max(1).default(0.5),
  LANGFUSE_ENVIRONMENT: optional(z.string().regex(/^[a-z0-9_-]{1,40}$/, "use lowercase letters, digits, - or _")),
  /**
   * ElevenLabs Agents for the voice channel (docs/VOICE.md): the server asks ElevenLabs for a signed
   * call URL with this key, so the agent can stay private. Voice is off without it.
   */
  ELEVENLABS_API_KEY: optional(z.string()),
  ELEVENLABS_BASE_URL: z.string().url().default("https://api.elevenlabs.io"),
  /**
   * Sarvam Voice Agents (docs/SARVAM_WEB_CALLS.md): the workspace API key (Sarvam → Settings → API keys), and the
   * org and workspace the sellers' agents live in. Browser calls, call me back and the call import need all three.
   */
  SARVAM_API_KEY: optional(z.string()),
  SARVAM_ORG_ID: optional(z.string()),
  SARVAM_WORKSPACE_ID: optional(z.string()),
  /** The signing secret of the stored webhook config the landline (inbound) deployments post to /api/sarvam/webhook. */
  SARVAM_WEBHOOK_SECRET: optional(z.string()),
  SARVAM_BASE_URL: z.string().url().default("https://apps.sarvam.ai/api"),
  /** How often each Sarvam seller's calls are read from Sarvam's analytics (minutes; 0 = never). */
  SARVAM_SYNC_MINUTES: z.coerce.number().min(0).default(10),
  /** Call backs one seller may place in a day (a guard against someone ringing numbers through us). */
  SARVAM_CALLBACKS_PER_DAY: z.coerce.number().int().min(0).default(100),
  /** The bearer secret the Sarvam agents' API tool `send_on_whatsapp` sends (also saved in Sarvam → Secrets). */
  SARVAM_TOOL_SECRET: optional(z.string()),
  /** AiSensy (WhatsApp): the API campaign key (AiSensy → Developer → API Campaign key) and the default Live API campaign name. */
  AISENSY_API_KEY: optional(z.string()),
  AISENSY_CAMPAIGN: optional(z.string()),
  AISENSY_BASE_URL: z.string().url().default("https://backend.aisensy.com"),
});

/** Keys pasted with a stray space or newline are rejected by Langfuse, so trim them. */
const trimmed = (v: string | undefined) => v?.trim() || undefined;

export const config = schema.parse({
  ...process.env,
  LANGFUSE_PUBLIC_KEY: trimmed(process.env.LANGFUSE_PUBLIC_KEY),
  JEV_API_KEY: trimmed(process.env.JEV_API_KEY) ?? trimmed(process.env.TYPESAFE_API_KEY),
  ELEVENLABS_API_KEY: trimmed(process.env.ELEVENLABS_API_KEY),
  SARVAM_API_KEY: trimmed(process.env.SARVAM_API_KEY),
  SARVAM_ORG_ID: trimmed(process.env.SARVAM_ORG_ID),
  SARVAM_WORKSPACE_ID: trimmed(process.env.SARVAM_WORKSPACE_ID),
  SARVAM_WEBHOOK_SECRET: trimmed(process.env.SARVAM_WEBHOOK_SECRET),
  SARVAM_TOOL_SECRET: trimmed(process.env.SARVAM_TOOL_SECRET),
  AISENSY_API_KEY: trimmed(process.env.AISENSY_API_KEY),
  AISENSY_CAMPAIGN: trimmed(process.env.AISENSY_CAMPAIGN),
  LANGFUSE_SECRET_KEY: trimmed(process.env.LANGFUSE_SECRET_KEY),
  // Langfuse's own docs also use LANGFUSE_HOST and LANGFUSE_BASEURL for this.
  LANGFUSE_BASE_URL: trimmed(process.env.LANGFUSE_BASE_URL) ?? trimmed(process.env.LANGFUSE_HOST) ?? trimmed(process.env.LANGFUSE_BASEURL),
});

const dataDir = config.DATA_DIR ? path.resolve(config.DATA_DIR) : path.join(ROOT, "data");

export const paths = {
  prompts: path.join(ROOT, "prompts"),
  public: path.join(ROOT, "public"),
  /** One folder per seller with the KB you supply: seller.json, business_card.json, product_cards.json, sitemap.xml. */
  sellers: config.SELLERS_DIR ? path.resolve(config.SELLERS_DIR) : path.join(ROOT, "kb", "sellers"),
  data: dataDir,
  db: path.join(dataDir, "chatbot.db"),
  /** Runtime data per seller (the refreshed catalogue), kept on the persistent disk. */
  sellerData: path.join(dataDir, "sellers"),
};

/**
 * The deployed commit, shown on /admin and /health and sent to Langfuse as the release: GIT_COMMIT,
 * else Render's RENDER_GIT_COMMIT, else the .build-commit file deploy/oracle/deploy.sh writes. Null locally.
 */
export function buildCommit(env: NodeJS.ProcessEnv = process.env, root = ROOT): string | null {
  const fromEnv = env.GIT_COMMIT?.trim() || env.RENDER_GIT_COMMIT?.trim();
  if (fromEnv) return fromEnv.slice(0, 12);
  try {
    const file = fs.readFileSync(path.join(root, ".build-commit"), "utf8").trim();
    return /^[0-9a-f]{7,40}$/i.test(file) ? file.slice(0, 12) : null;
  } catch {
    return null;
  }
}
