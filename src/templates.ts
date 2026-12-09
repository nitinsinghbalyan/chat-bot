/**
 * Every reply the Jev reply engine (src/jevEngine.ts) sends, in English and Hinglish. No model writes
 * text in that mode: the server picks the step and fills these in. Short, plain, one or two
 * sentences; never a price, a delivery promise or a contact the seller didn't list (guardrails).
 */

export type Lang = "en" | "hinglish";

type Slots = Record<string, string | number | undefined>;
type Template = { en: string; hinglish: string };

const T = {
  askMobile: { en: "Please share your 10-digit mobile number to get started.", hinglish: "Shuru karne ke liye apna 10-digit mobile number bataiye." },
  invalidMobile: { en: "That doesn't look like a 10-digit mobile number. Please type it again.", hinglish: "Yeh 10-digit mobile number nahi lag raha. Kripya dobara type kijiye." },
  otpSent: { en: "We've sent an OTP to {mobile}. Please type it here.", hinglish: "{mobile} par OTP bheja hai. Kripya yahan type kijiye." },
  otpWrong: { en: "That OTP didn't match. {left} left, please try again.", hinglish: "OTP match nahi hua. {left} bache hain, kripya dobara try kijiye." },
  otpRetype: { en: "Please type the OTP we sent to {mobile}.", hinglish: "{mobile} par bheja gaya OTP type kijiye." },
  otpLocked: { en: "Too many wrong attempts. Please type your mobile number again to get a new OTP.", hinglish: "Kai baar galat OTP daala gaya. Naya OTP paane ke liye apna mobile number dobara type kijiye." },
  otpLimit: { en: "OTP verification is locked for this chat. Please try again later.", hinglish: "Is chat mein OTP verification band ho gaya hai. Kripya thodi der baad try kijiye." },
  verified: { en: "Thank you, your number is verified. Welcome to {seller}! May I have your name?", hinglish: "Dhanyavaad, aapka number verify ho gaya. {seller} mein aapka swagat hai! Aapka naam kya hai?" },
  askName: { en: "Please tell me your name.", hinglish: "Kripya apna naam bataiye." },
  thanksName: { en: "Thanks, {name}!", hinglish: "Dhanyavaad {name} ji!" },
  welcomeBack: { en: "Hello {name}!", hinglish: "Namaste {name} ji!" },
  askProduct: { en: "Which product are you looking for?", hinglish: "Aapko kaunsa product chahiye?" },
  didYouMean: { en: "Which of these are you looking for?", hinglish: "Aap inmein se kaunsa dekh rahe hain?" },
  productShown: { en: "Here's our {product}.", hinglish: "Yeh raha hamara {product}." },
  askSpec: { en: "Which {label} do you need?", hinglish: "Aapko kaunsa {label} chahiye?" },
  askSpecWords: { en: "What {label} do you need?", hinglish: "Aapko {label} kya chahiye?" },
  askQuantity: { en: "How many {unit} do you need?", hinglish: "Aapko kitne {unit} chahiye?" },
  askQuantityNoUnit: { en: "How many do you need?", hinglish: "Aapko kitne chahiye?" },
  askBuyerType: { en: "Are you buying for yourself or for a business?", hinglish: "Aap apne liye le rahe hain ya business ke liye?" },
  askFirm: { en: "What's your firm or company name?", hinglish: "Aapki firm ya company ka naam kya hai?" },
  askTimeframe: { en: "When do you plan to buy?", hinglish: "Aap kab tak lena chahte hain?" },
  askCity: { en: "Which city should it be delivered to?", hinglish: "Delivery kis city mein chahiye?" },
  summary: { en: "Here's your enquiry. Our team will contact you on {mobile}. Is everything correct?", hinglish: "Yeh rahi aapki enquiry. Hamari team aapko {mobile} par contact karegi. Kya sab sahi hai?" },
  allCorrect: { en: "Thank you, {name}! Our team will contact you soon.", hinglish: "Dhanyavaad {name} ji! Hamari team jaldi aapse sampark karegi." },
  askChange: { en: "Which detail would you like to change?", hinglish: "Kaunsi detail badalni hai?" },
  done: { en: "Your enquiry is with our team. Is there anything else I can help with?", hinglish: "Aapki enquiry hamari team ke paas hai. Aur kuch madad chahiye?" },
  priceListed: { en: "Our listed rate for {product} is {price}. It's indicative; our team will confirm your final quote.", hinglish: "{product} ka listed rate {price} hai. Yeh indicative hai, final quote hamari team degi." },
  price: { en: "Prices are confirmed by our team, who will share a quote for your exact requirement.", hinglish: "Price hamari team aapki requirement ke hisaab se quote karke batayegi." },
  terms: { en: "Our team will confirm delivery, freight, payment and tax details with you.", hinglish: "Delivery, freight, payment aur tax ki details hamari team aapse confirm karegi." },
  contact: { en: "Our team will contact you on {mobile}.", hinglish: "Hamari team aapko {mobile} par contact karegi." },
  contactLater: { en: "Our team will contact you once your enquiry is in.", hinglish: "Enquiry poori hote hi hamari team aapse contact karegi." },
  unlawful: { en: "Sorry, we can't help with that. We only work within the law.", hinglish: "Maaf kijiye, ismein hum madad nahi kar sakte. Hum sirf kanoon ke hisaab se kaam karte hain." },
  complaint: { en: "Sorry about that. I've noted it for our team.", hinglish: "Maaf kijiye. Maine yeh hamari team ke liye note kar liya hai." },
  noted: { en: "Our team will answer this with your enquiry.", hinglish: "Iska jawab hamari team enquiry ke saath degi." },
  stop: { en: "No problem. Message here anytime if you need anything.", hinglish: "Koi baat nahi. Kabhi bhi zaroorat ho to yahan message kijiye." },
} satisfies Record<string, Template>;

export type TemplateKey = keyof typeof T;

/** The template in the buyer's language with its slots filled. */
export function say(key: TemplateKey, lang: Lang, slots: Slots = {}): string {
  return T[key][lang].replace(/\{(\w+)\}/g, (_, k: string) => String(slots[k] ?? ""));
}

/** "Bending capacity" → "bending capacity"; acronyms ("CNC type", "MOC") keep their case. */
export function labelInSentence(label: string): string {
  const first = label.split(/\s+/)[0] ?? "";
  return /[A-Z]{2,}/.test(first) ? label : label.charAt(0).toLowerCase() + label.slice(1);
}

const HINGLISH_WORDS = /\b(chahiye|chahie|hai|hain|kya|mujhe|muje|aap|apna|apne|nahi|nahin|kitna|kitne|kitni|wala|wali|wale|bhai|bhaiya|ji|kaise|kab|kaun|kaunsa|kaunse|batao|bataiye|dikhao|karna|lena|mera|meri|hum|humein|chaiye|sahi|accha|acha|thik|theek|haan|ha|nhi|kr|kro|krna)\b/i;

/** A first guess at the buyer's language before Jev is asked (login steps): Devanagari or common Hindi words → Hinglish. */
export function guessLanguage(text: string): Lang | null {
  if (/[ऀ-ॿ]/.test(text)) return "hinglish";
  if (HINGLISH_WORDS.test(text)) return "hinglish";
  return /[a-z]{3,}/i.test(text) ? "en" : null;
}
