import { describe, expect, it } from "vitest";
import { isqForOptions } from "../src/isqTracker.js";
import type { IsqPlan } from "../src/sellerKb.js";
import { asksContact, lastQuestion, optionsPhrase, specQuestion } from "../src/voiceWords.js";

describe("questions with options on a call", () => {
  it("names the spec and its options in one question, never 'you can say'", () => {
    expect(specQuestion("Material Grade", ["202", "SS 202"], true)).toBe("Aapko kaun sa material grade chahiye: 202 ya SS 202?");
    expect(specQuestion("Shape", ["Round", "Square", "Rectangular"], false)).toBe("Which shape do you need: Round, Square or Rectangular?");
    expect(specQuestion(null, ["Yes", "No"], true)).toBe("Aapko kaun sa chahiye: Yes ya No?");
  });
  it("says three options and 'koi aur' when there are more than four", () => {
    expect(optionsPhrase(["A", "B", "C", "D", "E"], true)).toBe("A, B, C ya koi aur?");
    expect(optionsPhrase(["A", "B", "C", "D"], false)).toBe("A, B, C or D?");
  });
  it("keeps a question and its options together, and spots a name or number question", () => {
    expect(lastQuestion("Theek hai. Kaun sa grade chahiye? 202 ya SS 202?")).toBe("Kaun sa grade chahiye? 202 ya SS 202?");
    expect(lastQuestion("Kya naam hai? Okay. Kaun sa grade chahiye?")).toBe("Kaun sa grade chahiye?");
    expect(asksContact("Shukriya. Aapka naam kya hai?")).toBe(true);
    expect(asksContact("Could you share your mobile number?")).toBe(true);
    expect(asksContact("Kaun sa material grade chahiye?")).toBe(false);
  });
  it("finds the spec a set of buttons belongs to", () => {
    const plan = { isqs: [{ question: "Material Grade", options: ["202", "SS 202", "304"] }, { question: "Shape", options: ["Round", "Square"] }] } as unknown as IsqPlan;
    expect(isqForOptions(plan, ["202", "SS 202"])?.question).toBe("Material Grade");
    expect(isqForOptions(plan, ["square", "Round"])?.question).toBe("Shape");
    expect(isqForOptions(plan, ["Within a week"])).toBeNull();
    expect(isqForOptions(null, ["202"])).toBeNull();
  });
});
