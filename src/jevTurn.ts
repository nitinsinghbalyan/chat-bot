/**
 * The one Jev request the reply engine (src/jevEngine.ts) makes per buyer message, and how its
 * answers become decisions. Besides the product pick (`product`, `about_product`, `other_product`,
 * the same questions as in src/jev.ts) it asks what the message is (`intent`), which language it is
 * in (`language`), which option of the bot's last question it picks (`answer`) and which FAQ answers
 * it (`faq`). Each answer comes with probabilities; the thresholds below decide when to trust it.
 */
import { decideProduct, maskDigits, NO, productRequest, YES, type ChoiceQuestion, type JevPick, type PickInput, type SystemOneRequest, type SystemOneResponse } from "./jev.js";

export const INTENTS = {
  answer: "The message answers the bot's previous question (`bot_previous_message`): an option, a size, material, quantity, yes or no, a name, a firm or company, a city or a time.",
  product: "The buyer names, describes or asks for a product or a need they want to buy.",
  question: "The buyer asks a question about a product, its use or features, or about the seller (not about price, delivery, payment, tax or contact details).",
  price: "The buyer asks about the price, rate, cost, a quotation amount or a discount, or bargains.",
  terms: "The buyer asks about delivery time, freight or shipping charges, payment terms, GST or tax.",
  contact: "The buyer asks for a phone number, address, email or website, or asks for a call back.",
  unlawful: "The buyer asks for something illegal or harmful: hiring a child or anyone under 18 for work, a deal without a bill or GST to avoid tax, fake documents, or harming someone.",
  complaint: "The buyer complains or is unhappy about a product, a service or this chat.",
  stop: "The buyer wants to stop, says they are not interested, or says goodbye.",
  other: "A greeting, thanks, small talk, or something unrelated to buying.",
} as const;
export type Intent = keyof typeof INTENTS;

/** A Choice answer is used when its confidence reaches this (the same bar as the product pick). */
export const MIN_CHOICE_CONFIDENCE = 0.5;

export interface TurnInput {
  /** The product-pick input (candidates may be empty: then no product questions are asked). */
  pick: PickInput;
  /** The options of the bot's last question, when it had some. */
  pendingOptions?: string[];
  /** The top FAQ matches for the message (question and answer). */
  faqs?: Array<{ question: string; answer: string }>;
}

export interface TurnRead {
  intent: Intent | null;
  intentConfidence?: number;
  language: "en" | "hinglish" | null;
  /** The product decision (as pickProduct's), or null when no product question was asked. */
  pick: JevPick | null;
  /** Products Jev split its belief between, best first (for "Which of these?" buttons). */
  close: string[];
  /** Index into pendingOptions, when the message picks one. */
  answer: number | null;
  /** Index into faqs, when one answers the message. */
  faq: number | null;
}

const optKey = (i: number) => `option_${i + 1}`;
const faqKey = (i: number) => `faq_${i + 1}`;
const clip = (t: string, n: number) => (t.length > n ? `${t.slice(0, n - 1)}…` : t);

/** Builds the request: the product pick's state and questions, plus intent, language, answer and faq. */
export function turnRequest(model: string, input: TurnInput, rng: () => number = Math.random): SystemOneRequest {
  const base = input.pick.candidates.length ? productRequest(model, input.pick, rng) : null;
  const state: Record<string, unknown> = base
    ? { ...(base.state as Record<string, unknown>) }
    : {
        buyer_message: maskDigits(input.pick.buyerText).slice(0, 1000),
        ...(input.pick.lastBotText ? { bot_previous_message: maskDigits(input.pick.lastBotText).slice(0, 400) } : {}),
        ...(input.pick.buttons?.length ? { buttons_shown: input.pick.buttons.slice(0, 8) } : {}),
        ...(input.pick.current ? { current_product: input.pick.current.label } : {}),
      };
  const questions: SystemOneRequest["questions"] = { ...(base?.questions ?? {}) };
  questions.intent = {
    type: "choice",
    instructions: "What is the buyer doing in `buyer_message`? It may be in English, Hindi or Hinglish.",
    criteria: { ...INTENTS },
  };
  questions.language = {
    type: "choice",
    instructions: "Which language is `buyer_message` written in?",
    criteria: {
      english: "English (product names, numbers and units alone count as English).",
      hinglish: "Hindi, in Roman letters (Hinglish) or Devanagari, or a mix of Hindi and English words.",
    },
  };
  const options = (input.pendingOptions ?? []).slice(0, 12);
  if (options.length) {
    state.question_options = Object.fromEntries(options.map((o, i) => [optKey(i), o]));
    questions.answer = {
      type: "choice",
      instructions: "Which option in `question_options` does `buyer_message` choose as its answer to `bot_previous_message`?",
      criteria: { ...Object.fromEntries(options.map((o, i) => [optKey(i), `The buyer chooses "${o}" (in any words or language).`])), none: "The message chooses none of these options, or is not an answer to the question." },
    } satisfies ChoiceQuestion;
  }
  const faqs = (input.faqs ?? []).slice(0, 3);
  if (faqs.length) {
    state.faq = Object.fromEntries(faqs.map((f, i) => [faqKey(i), { question: clip(f.question, 200), answer: clip(f.answer, 300) }]));
    questions.faq = {
      type: "choice",
      instructions: "Which entry in `faq` answers the question the buyer asks in `buyer_message`?",
      criteria: { ...Object.fromEntries(faqs.map((f, i) => [faqKey(i), `The buyer asks what "${clip(f.question, 160)}" answers.`])), none: "None of them answers it, or the buyer asks no question." },
    } satisfies ChoiceQuestion;
  }
  return { model, state, questions };
}

const choice = (res: SystemOneResponse, key: string) => {
  const a = res.answers[key];
  return a?.type === "choice" ? a : null;
};

/** Reads the answers. */
export function readTurn(input: TurnInput, res: SystemOneResponse, ms: number, minConfidence: number): TurnRead {
  const intent = choice(res, "intent");
  const lang = choice(res, "language");
  const answer = choice(res, "answer");
  const faq = choice(res, "faq");
  const pick = input.pick.candidates.length ? decideProduct(input.pick, res, ms, minConfidence) : null;
  // Two or three products Jev can't tell apart: "Which of these?" buttons instead of a guess.
  let close: string[] = [];
  const product = choice(res, "product");
  const about = res.answers.about_product?.type === "noul" ? res.answers.about_product.noul : 0;
  if (pick && pick.decision === null && product && about >= YES) {
    close = Object.entries(product.probabilities)
      .filter(([, p]) => p >= 0.15)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([k]) => input.pick.candidates.find((c) => c.key === k)?.label)
      .filter((l): l is string => !!l);
    if (close.length < 2) close = [];
  }
  const pickIndex = (c: ReturnType<typeof choice>, key: (i: number) => string, n: number) => {
    if (!c || c.choice === "none" || c.confidence < MIN_CHOICE_CONFIDENCE) return null;
    for (let i = 0; i < n; i++) if (key(i) === c.choice) return i;
    return null;
  };
  return {
    intent: intent && intent.choice in INTENTS ? (intent.choice as Intent) : null,
    intentConfidence: intent?.confidence,
    language: lang && lang.confidence >= 0.3 ? (lang.choice === "hinglish" ? "hinglish" : lang.choice === "english" ? "en" : null) : null,
    pick,
    close,
    answer: pickIndex(answer, optKey, input.pendingOptions?.length ?? 0),
    faq: pickIndex(faq, faqKey, input.faqs?.length ?? 0),
  };
}

export { NO, YES };
