/**
 * How a call asks a question with options, the way a shopkeeper would: the spec by name, its options
 * in the same question ("Aapko kaun sa material grade chahiye: 202 ya SS 202?"), never "You can say …".
 * Shared by the turn loop (claude.ts) and the call endpoint (voice.ts).
 */

const HINDI_WORDS = /\b(mujhe|muje|chahiye|chaiye|kya|hai|hain|nahi|nahin|haan|haa|ji|aap|aapka|aapki|kitna|kitne|kitni|kaise|kab|kahan|mera|meri|hamein|humko|namaste|namaskar|bhai|bhaiya|wala|wali|dijiye|batao|bataiye|chalega|theek|accha|acha)\b/gi;

/** True when the words look like Hindi: Devanagari, or two or more common Hinglish words. */
export function soundsHindi(text: string): boolean {
  if (/[ऀ-ॿ]/.test(text)) return true;
  return (text.match(HINDI_WORDS) ?? []).length >= 2;
}

/** The options as the end of a spoken question: "202 ya SS 202?"; over four, the first three "ya koi aur?". */
export function optionsPhrase(options: string[], hinglish: boolean): string {
  const or = hinglish ? "ya" : "or";
  const list = options.length > 4 ? [...options.slice(0, 3), hinglish ? "koi aur" : "another"] : options;
  if (!list.length) return "";
  const words = list.length === 1 ? list[0]! : `${list.slice(0, -1).join(", ")} ${or} ${list.at(-1)}`;
  return `${words}?`;
}

/** A spec question with its options, for a turn where the model showed the buttons but wrote no question. */
export function specQuestion(label: string | null, options: string[], hinglish: boolean): string {
  const opts = optionsPhrase(options, hinglish);
  if (!label) return hinglish ? `Aapko kaun sa chahiye: ${opts}` : `Which one would you like: ${opts}`;
  const name = label.trim().toLowerCase();
  return hinglish ? `Aapko kaun sa ${name} chahiye: ${opts}` : `Which ${name} do you need: ${opts}`;
}

/**
 * The last question in a reply ("Kaunsi length chahiye?"), or "". A question straight after another is
 * its options ("Kaunsi length chahiye? 2.5 m ya 3 m?"): both come back together.
 */
export function lastQuestion(reply: string): string {
  const qs = [...reply.matchAll(/[^.?!]+[?]/g)];
  const last = qs.at(-1);
  if (!last) return "";
  const prev = qs.at(-2);
  return (prev && prev.index + prev[0].length === last.index ? prev[0] + last[0] : last[0]).trim();
}

/** True when the reply's question asks for the buyer's name or number: no option buttons go with it. */
export function asksContact(reply: string): boolean {
  const q = lastQuestion(reply);
  return !!q && /\b(naam|name|mobile|number|phone|contact)\b|नाम|मोबाइल/i.test(q);
}
