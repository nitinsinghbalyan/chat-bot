/**
 * Whether Anthropic accepts ANTHROPIC_API_KEY. A 401 (deleted or revoked key) makes every chat reply the canned
 * fallback and every call stall after its greeting, so it is shown on /health and the admin pages, and logged once
 * (Dec 18: the cache warm-up's 401 was the only trace of it). A successful call clears it.
 */
export const LLM_KEY_REJECTED =
  "Anthropic rejected ANTHROPIC_API_KEY, so the bot can't reply (chat and calls): create a new key in the Claude Console and replace ANTHROPIC_API_KEY on Render";

let rejectedAt: number | null = null;

const statusOf = (err: unknown): number | undefined => {
  const s = (err as { status?: unknown } | null)?.status;
  return typeof s === "number" ? s : undefined;
};

export const llmKey = {
  /** When Anthropic last refused the key; null while it works. */
  get rejectedAt(): number | null {
    return rejectedAt;
  },
  /** A model call succeeded: the key works. */
  ok(): void {
    rejectedAt = null;
  },
  /** A model call failed: a 401 marks the key rejected (other errors say nothing about the key). */
  failed(err: unknown): void {
    if (statusOf(err) !== 401) return;
    if (rejectedAt === null)
      console.error(`[llm] ${LLM_KEY_REJECTED} (HTTP 401)`);
    rejectedAt = Date.now();
  },
};
