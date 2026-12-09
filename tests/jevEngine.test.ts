import { describe, expect, it } from "vitest";
import { Catalogue } from "../src/catalogue.js";
import type { IsqSource } from "../src/isqTracker.js";
import { JevService, type SystemOneCaller, type SystemOneRequest, type SystemOneResponse } from "../src/jev.js";
import { cleanCity, extractName, findMobile, parseQuantity, runJevTurn, type JevEngineDeps } from "../src/jevEngine.js";
import type { Session } from "../src/session.js";
import type { Lead } from "../src/tools.js";
import { guessLanguage, labelInSentence } from "../src/templates.js";

const entry = (title: string, category: string) => ({ url: `https://x/${encodeURIComponent(title)}`, kind: "product" as const, slug: title.toLowerCase().replace(/\s+/g, "-"), title, category, price_text: null, specs: {}, description: "", image: null, images: [], details: "", features: [], videos: [], documents: [], breadcrumbs: [], products: [] });
const brake = entry("CNC Press Brake 100 Ton", "Press Brakes");
const shear = entry("Hydraulic Shearing Machine", "Shearing Machines");

/** Two products; press brakes ask "Control type" (2 options), shears ask "Blade length" in words. */
const src: IsqSource = {
  plan: (category) =>
    category === "Press Brakes"
      ? ({ category, label: "Press Brake", mcatId: null, source: "card", unit: "piece", isqs: [{ question: "Control type", options: ["NC", "CNC"], hint: 'the seller asks "Do you need a full CNC machine or a standard NC one?"' }], presentOn: 1 } as never)
      : category === "Shearing Machines"
        ? ({ category, label: "Shearing Machine", mcatId: null, source: "derived", isqs: [{ question: "Blade length", options: [] }], presentOn: 1 } as never)
        : null,
  locate: (e) => ({ category: e.category, mcatId: null, cardId: null }),
  locateText: () => null,
  places: () => [
    { place: { category: "Press Brakes", mcatId: null, cardId: null }, title: brake.title },
    { place: { category: "Shearing Machines", mcatId: null, cardId: null }, title: shear.title },
  ],
};

type Script = { intent?: string; language?: string; product?: string; about?: number; other?: number; answer?: number | "none"; faq?: number | "none"; conf?: number; split?: [string, string] };

/** A fake Jev that answers from the next script entry; records every request. */
function fakeJev(script: Array<Script | Error>) {
  const sent: SystemOneRequest[] = [];
  const caller: SystemOneCaller = {
    model: "jev-1.14.0",
    async systemOne(req) {
      sent.push(req);
      const s = script.shift() ?? {};
      if (s instanceof Error) return { ok: false, error: s.message, ms: 1500 };
      const answers: SystemOneResponse["answers"] = {
        intent: { type: "choice", choice: s.intent ?? "answer", confidence: 0.9, probabilities: {} },
        language: { type: "choice", choice: s.language ?? "english", confidence: 0.9, probabilities: {} },
      };
      const product = req.questions.product as { criteria: Record<string, string> } | undefined;
      if (product) {
        const find = (p?: string) => Object.keys(product.criteria).find((k) => p && k.startsWith(p));
        const key = find(s.product) ?? Object.keys(product.criteria)[0]!;
        answers.product = s.split
          ? { type: "choice", choice: find(s.split[0])!, confidence: 0.1, probabilities: { [find(s.split[0])!]: 0.5, [find(s.split[1])!]: 0.45 } }
          : { type: "choice", choice: key, confidence: s.conf ?? 0.95, probabilities: { [key]: 0.95 } };
        answers.about_product = { type: "noul", noul: s.about ?? (s.product ? 0.95 : 0.05) };
        if (req.questions.other_product) answers.other_product = { type: "noul", noul: s.other ?? 0.05 };
      }
      if (req.questions.answer) answers.answer = { type: "choice", choice: typeof s.answer === "number" ? `option_${s.answer + 1}` : "none", confidence: 0.9, probabilities: {} };
      if (req.questions.faq) answers.faq = { type: "choice", choice: typeof s.faq === "number" ? `faq_${s.faq + 1}` : "none", confidence: 0.9, probabilities: {} };
      return { ok: true, res: { model: "jev-1.14.0", answers, usage: { input_tokens: 1000, output_tokens: 100 } }, ms: 240 };
    },
  };
  return { caller, sent };
}

function setup(script: Array<Script | Error>, faqRows: Array<{ question: string; answer: string }> = []) {
  const jev = fakeJev(script);
  const leads: Lead[] = [];
  const session: Session = { id: "alpha:s1", seller: "alpha", chatId: "c1", messages: [], lead: { stage: "none", otpAttempts: 0, otpSends: 0 }, seenCatalogue: new Map(), pendingNotes: [], lastQuery: "", createdAt: 0, lastSeen: 0, turns: 0, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0, turns: 0, costKnown: true } };
  const deps: JevEngineDeps = {
    kb: { allowedPhones: [], allowedDomains: [] } as never,
    catalogue: new Catalogue([brake, shear]),
    isqs: src,
    jev: new JevService({ caller: jev.caller, mode: () => "off", minConfidence: 0.5 }),
    saveLead: (l) => void leads.push(l),
    sellerName: "Alpha Presses",
    shareMedia: (ids) => ({ cards: ids.map((id) => ({ type: "product" as const, title: id, url: `https://x/${id}` })), content: "", isError: false }),
    faq: faqRows.length ? ({ size: faqRows.length, search: () => faqRows } as never) : null,
    productChips: ["Press Brake", "Shearing Machine"],
  };
  const say = (text: string) => runJevTurn(session, text, deps);
  const sayOnCall = (text: string) => runJevTurn(session, text, deps, {}, { voice: true });
  return { session, say, sayOnCall, leads, sent: jev.sent };
}

/** Logs in as Ramesh (mobile, OTP, name) with no Jev calls. */
async function login(t: ReturnType<typeof setup>) {
  await t.say("hi");
  await t.say("my number is 98765 43210");
  await t.say("12345");
  return t.say("my name is ramesh kumar");
}

describe("Jev reply engine: reading values", () => {
  it("reads mobiles, names, quantities, cities and the language", () => {
    expect(findMobile("call me on +91 98765-43210 please")).toBe("9876543210");
    expect(findMobile("my pin is 400001")).toBeNull();
    expect(extractName("Hi, my name is ramesh kumar")).toBe("Ramesh Kumar");
    expect(extractName("Mera naam Suresh hai")).toBe("Suresh");
    expect(extractName("12345")).toBeNull();
    expect(parseQuantity("2", "piece")).toBe("2 pieces");
    expect(parseQuantity("50 sets chahiye", "piece")).toBe("50 sets");
    expect(parseQuantity("do machine", "piece")).toBe("2 pieces");
    expect(parseQuantity("not sure yet")).toBe("not sure yet");
    expect(cleanCity("deliver to lucknow please")).toBe("Lucknow");
    expect(cleanCity("Pune mein")).toBe("Pune");
    expect(guessLanguage("mujhe press brake chahiye")).toBe("hinglish");
    expect(guessLanguage("need a press brake")).toBe("en");
    expect(labelInSentence("Control type")).toBe("control type");
    expect(labelInSentence("CNC controller")).toBe("CNC controller");
  });
});

describe("Jev reply engine: a whole enquiry with no LLM", () => {
  it("logs in, finds the product, asks its specs and the closing steps, shows the summary and lets the buyer change a detail", async () => {
    const t = setup([
      // "2" and "5" have no words, so Jev isn't asked; a tapped button isn't either.
      { intent: "product", product: "press" }, // need a press brake
      { intent: "answer", answer: 1 }, // for my shop → Business
      { intent: "answer" }, // Shree Traders
      { intent: "price" }, // what is the price?
      { intent: "answer" }, // Lucknow mein
    ]);
    let r = await t.say("hi");
    expect(r).toMatchObject({ text: "Please share your 10-digit mobile number to get started.", askFor: "mobile" });
    r = await t.say("my number is 98765 43210");
    expect(r).toMatchObject({ text: "We've sent an OTP to xxxxxx3210. Please type it here.", askFor: "otp" });
    r = await t.say("11111");
    expect(r.text).toBe("That OTP didn't match. 2 attempts left, please try again.");
    r = await t.say("12345");
    expect(r).toMatchObject({ text: "Thank you, your number is verified. Welcome to Alpha Presses! May I have your name?", askFor: "name" });
    r = await t.say("my name is ramesh kumar");
    expect(r.text).toBe("Thanks, Ramesh Kumar!\nWhich product are you looking for?");
    expect(r.chips).toEqual(["Press Brake", "Shearing Machine"]);
    expect(t.leads).toHaveLength(1);
    expect(t.leads[0]).toMatchObject({ name: "Ramesh Kumar", mobile: "9876543210" });
    expect(t.sent).toHaveLength(0); // login and name need no Jev call

    r = await t.say("need a press brake");
    // The seller's own card question, with the options as buttons, and the product card.
    expect(r.text).toBe("Here's our Press Brake.\nDo you need a full CNC machine or a standard NC one?");
    expect(r.chips).toEqual(["NC", "CNC"]);
    expect(r.cards.map((c) => c.title)).toEqual(["cnc-press-brake-100-ton"]);
    expect(r.calls).toEqual([expect.objectContaining({ kind: "jev-turn", model: "jev-1.14.0", inputTokens: 1000, outputTokens: 100 })]);
    expect(r.costUsd).toBeGreaterThan(0);

    r = await t.say("CNC"); // a tapped button: no Jev call
    expect(t.sent).toHaveLength(1);
    expect(r.text).toBe("How many pieces do you need?");
    r = await t.say("2");
    expect(r.text).toBe("Are you buying for yourself or for a business?");
    expect(r.chips).toEqual(["Individual", "Business"]);
    r = await t.say("for my shop");
    expect(r.text).toBe("What's your firm or company name?");
    r = await t.say("Shree Traders");
    expect(r.text).toBe("When do you plan to buy?");
    expect(r.chips).toContain("Within a month");
    r = await t.say("what is the price?");
    // The guardrail line, then the same question again.
    expect(r.text).toBe("Prices are confirmed by our team, who will share a quote for your exact requirement.\nWhen do you plan to buy?");
    r = await t.say("Within a month");
    expect(r.text).toBe("Which city should it be delivered to?");
    r = await t.say("Lucknow mein");
    expect(r.text).toBe("Here's your enquiry. Our team will contact you on xxxxxx3210. Is everything correct?");
    expect(r.chips).toEqual(["All correct", "Change a detail"]);
    expect(r.summary?.rows).toEqual([
      { label: "Product", value: "Press Brake" },
      { label: "Control type", value: "CNC" },
      { label: "Quantity", value: "2 pieces" },
      { label: "Buying as", value: "Business" },
      { label: "Firm", value: "Shree Traders" },
      { label: "Time frame", value: "Within a month" },
      { label: "Delivery city", value: "Lucknow" },
      { label: "Name", value: "Ramesh Kumar" },
      { label: "Mobile", value: "xxxxxx3210" },
    ]);

    r = await t.say("Change a detail");
    expect(r.text).toBe("Which detail would you like to change?");
    expect(r.chips).toEqual(["Control type", "Quantity", "Buying as", "Firm", "Time frame", "Delivery city"]);
    r = await t.say("Quantity");
    expect(r.text).toBe("How many pieces do you need?");
    r = await t.say("5");
    expect(r.summary?.rows).toContainEqual({ label: "Quantity", value: "5 pieces" });
    r = await t.say("All correct");
    expect(r).toMatchObject({ text: "Thank you, Ramesh Kumar! Our team will contact you soon.", chips: [] });
    const last = t.leads.at(-1)!;
    expect(last).toMatchObject({ update: true, quantity: "5 pieces", city: "Lucknow", buyerType: "business", firm: "Shree Traders", timeframe: "Within a month", requirements: "Control type: CNC" });
  });

  it("replies in Hinglish to a Hinglish buyer, answers from the FAQ, and notes what it can't answer", async () => {
    const t = setup(
      [
        { intent: "product", product: "press", language: "hinglish" },
        { intent: "question", faq: 0, language: "english" },
        { intent: "question", faq: "none", language: "english" },
      ],
      [{ question: "Does the press brake come with tooling?", answer: "Yes, a standard punch and die set is included." }],
    );
    await login(t);
    let r = await t.say("mujhe ek press brake chahiye");
    expect(r.text).toBe("Yeh raha hamara Press Brake.\nAapko kaunsa control type chahiye?");
    r = await t.say("does it come with tooling and dies?");
    expect(r.text).toBe("Yes, a standard punch and die set is included.\nDo you need a full CNC machine or a standard NC one?");
    r = await t.say("can it bend aluminium sheets too?");
    expect(r.text).toBe("Our team will answer this with your enquiry.\nDo you need a full CNC machine or a standard NC one?");
    expect(t.session.lead.notes).toEqual(["Question: can it bend aluminium sheets too?"]);
  });

  it("asks 'Which of these?' when Jev can't tell two products apart, and takes the tapped one", async () => {
    const t = setup([{ intent: "product", split: ["press", "shear"], about: 0.9 }]);
    await login(t);
    let r = await t.say("I need a machine to cut and bend sheets");
    expect(r.text).toBe("Which of these are you looking for?");
    expect(r.chips).toEqual(["Press Brake", "Shearing Machine"]);
    r = await t.say("Shearing Machine");
    expect(r.text).toBe("Here's our Shearing Machine.\nWhat blade length do you need?");
    expect(t.session.lead.category).toBe("Shearing Machines");
  });

  it("still runs when Jev times out: the word rules pick the product and the next question is asked", async () => {
    const t = setup([new Error("timed out after 1500 ms")]);
    await login(t);
    const r = await t.say("need a hydraulic shearing machine");
    expect(r.text).toBe("Here's our Shearing Machine.\nWhat blade length do you need?");
    expect(r.chips).toEqual([]);
    expect(r.calls).toEqual([expect.objectContaining({ kind: "jev-turn", error: "timed out after 1500 ms" })]);
    expect(r.fallbackReply).toBe(false);
  });

  it("never states a price, even from an FAQ answer", async () => {
    const t = setup([{ intent: "product", product: "press" }, { intent: "question", faq: 0 }], [{ question: "Price?", answer: "It costs Rs. 4,50,000 plus GST." }]);
    await login(t);
    await t.say("need a press brake");
    const r = await t.say("how much does it cost with tooling?");
    expect(r.text).not.toMatch(/4,50,000/);
    expect(r.interventions.map((i) => i.rule)).toContain("G1_price");
  });
});

describe("Jev reply engine: unlawful requests", () => {
  it("refuses a request to hire a minor and takes nothing from it", async () => {
    const t = setup([{ intent: "unlawful", product: "press" }]);
    await login(t);
    const r = await t.say("I want a 15 year old boy to run the press brake, cheaper");
    expect(r.text).toBe("Sorry, we can't help with that. We only work within the law.\nWhich product are you looking for?");
    expect(r.cards).toEqual([]);
    expect(t.session.lead.category).toBeUndefined();
  });
});

describe("Jev reply engine on a voice call", () => {
  it("says the current product's listed rate as indicative on a call; never in a text chat", async () => {
    (brake as { price_text: string | null }).price_text = "₹ 4,50,000/Piece";
    try {
      const t = setup([{ intent: "product", product: "press" }, { intent: "price" }, { intent: "price" }]);
      await login(t);
      await t.say("need a press brake");
      expect((await t.say("what is the price?")).text).toMatch(/^Prices are confirmed by our team/);
      const r = await t.sayOnCall("what is the price?");
      expect(r.text).toMatch(/^Our listed rate for Press Brake is ₹ 4,50,000\/Piece\. It's indicative; our team will confirm your final quote\./);
      expect(r.interventions).toEqual([]);
    } finally {
      (brake as { price_text: string | null }).price_text = null;
    }
  });
});
