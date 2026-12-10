import { describe, expect, it } from "vitest";
import { SessionStore } from "../src/session.js";
import { callbackSlots, describeLeadStatus, estimatePieces, executeTool, normalizeMobile, type Lead } from "../src/tools.js";

function setup() {
  const session = new SessionStore().get("jayshree-machinetools", "test-session-1");
  const leads: Lead[] = [];
  const run = (name: string, input: unknown) => executeTool(session, name, input, { saveLead: (l) => leads.push(l), pageUrl: "https://x/p" });
  return { session, leads, run };
}

const leadInput = { name: "Ramesh Patel", product: "CNC Press Brake", requirements: "100 ton, 3 m, MS 4 mm", quantity: "1 piece", buyer_type: "business", firm: "Patel Fabricators", timeframe: "Within a month", city: "Ahmedabad" };

describe("normalizeMobile", () => {
  it.each([
    ["9876543210", "9876543210"],
    ["+91 98765 43210", "9876543210"],
    ["091-9876543210", null],
    ["09876543210", "9876543210"],
    ["5876543210", null],
    ["98765", null],
  ])("%s -> %s", (raw, expected) => expect(normalizeMobile(raw)).toBe(expected));
});

describe("lead capture flow", () => {
  it("runs mobile -> OTP -> name -> save", () => {
    const { session, leads, run } = setup();
    expect(run("send_otp", { mobile: "+91 98765 43210" }).isError).toBe(false);
    expect(session.lead.stage).toBe("otp_sent");
    expect(run("verify_otp", { otp: "12345" }).isError).toBe(false);
    expect(session.lead.stage).toBe("verified");
    const r = run("save_lead", leadInput);
    expect(r.isError).toBe(false);
    expect(session.lead.stage).toBe("captured");
    expect(leads).toHaveLength(1);
    expect(leads[0]).toMatchObject({ mobile: "9876543210", name: "Ramesh Patel", product: "CNC Press Brake", pageUrl: "https://x/p" });
  });

  it("rejects an invalid mobile", () => {
    const { session, run } = setup();
    expect(run("send_otp", { mobile: "12345" }).isError).toBe(true);
    expect(session.lead.stage).toBe("none");
  });

  it("never reveals the OTP to the model", () => {
    const { run } = setup();
    const r = run("send_otp", { mobile: "9876543210" });
    expect(r.content).not.toContain("12345");
  });

  it("counts wrong OTPs and locks after three", () => {
    const { session, run } = setup();
    run("send_otp", { mobile: "9876543210" });
    expect(run("verify_otp", { otp: "11111" }).content).toMatch(/2 attempts left/);
    expect(run("verify_otp", { otp: "22222" }).content).toMatch(/1 attempt left/);
    run("verify_otp", { otp: "33333" });
    expect(session.lead.stage).toBe("locked");
    expect(run("verify_otp", { otp: "12345" }).isError).toBe(true);
    // A fresh OTP can be requested after a lockout...
    expect(run("send_otp", { mobile: "9876543210" }).isError).toBe(false);
    expect(run("verify_otp", { otp: "12345" }).isError).toBe(false);
  });

  it("limits OTP sends per chat", () => {
    const { session, run } = setup();
    for (let i = 0; i < 3; i++) {
      run("send_otp", { mobile: "9876543210" });
      for (let j = 0; j < 3; j++) run("verify_otp", { otp: "00000" });
    }
    expect(run("send_otp", { mobile: "9876543210" }).isError).toBe(true);
    expect(describeLeadStatus(session.lead)).toMatch(/locked for this chat/);
    // Mobile first: before any contact details, the bot is told to ask for the number now.
    expect(describeLeadStatus({ stage: "none", otpAttempts: 0, otpSends: 0 })).toMatch(/reply only with a short request for their 10-digit mobile number/);
  });

  it("refuses save_lead before OTP verification", () => {
    const { leads, run } = setup();
    expect(run("save_lead", leadInput).isError).toBe(true);
    run("send_otp", { mobile: "9876543210" });
    expect(run("save_lead", leadInput).isError).toBe(true);
    expect(leads).toHaveLength(0);
  });

  it("refuses verify_otp before send_otp", () => {
    const { run } = setup();
    expect(run("verify_otp", { otp: "12345" }).isError).toBe(true);
  });

  it("requires a name, and a second save_lead updates the same enquiry", () => {
    const { leads, run } = setup();
    run("send_otp", { mobile: "9876543210" });
    run("verify_otp", { otp: "12345" });
    expect(run("save_lead", { ...leadInput, name: " " }).isError).toBe(true);
    run("save_lead", { ...leadInput, requirements: "" });
    expect(leads[0]).toMatchObject({ requirements: "" });
    expect(leads[0].update).toBeUndefined();
    // After the ISQs: same buyer, more details; the name can't be changed this way.
    const second = run("save_lead", { ...leadInput, name: "Someone Else", requirements: "CNC, 3 m, 6 mm" });
    expect(second.isError).toBe(false);
    expect(leads).toHaveLength(2);
    expect(leads[1]).toMatchObject({ update: true, name: leads[0].name, mobile: "9876543210", requirements: "CNC, 3 m, 6 mm" });
  });

  it("validates tool inputs", () => {
    const { run } = setup();
    expect(run("send_otp", { phone: "9876543210" }).isError).toBe(true);
    expect(run("save_lead", { name: "A" }).isError).toBe(true);
    expect(run("delete_everything", {}).isError).toBe(true);
  });
});

describe("enquiry summary", () => {
  const specs = [
    { label: "Material", value: "Mild steel" },
    { label: "Sheet thickness", value: "6 mm" },
    { label: "Bending length", value: "" },
  ];
  const captured = () => {
    const t = setup();
    t.run("send_otp", { mobile: "9876543210" });
    t.run("verify_otp", { otp: "12345" });
    expect(t.run("save_lead", { ...leadInput, specs: [], requirements: "", complete: false }).ui).toBeUndefined();
    return t;
  };

  it("shows the summary card once requirement gathering is complete", () => {
    const { session, leads, run } = captured();
    expect(session.lead.summarized).toBeUndefined();
    // The city was saved earlier: a later call that leaves it empty keeps it.
    const r = run("save_lead", { ...leadInput, specs, requirements: "Needs back gauge", city: "", complete: true });
    expect(r.isError).toBe(false);
    expect(r.ui?.summary).toEqual({
      rows: [
        { label: "Product", value: "CNC Press Brake" },
        { label: "Material", value: "Mild steel" },
        { label: "Sheet thickness", value: "6 mm" },
        { label: "Other details", value: "Needs back gauge" },
        { label: "Quantity", value: "1 piece" },
        { label: "Buying as", value: "Business" },
        { label: "Firm", value: "Patel Fabricators" },
        { label: "Time frame", value: "Within a month" },
        { label: "Delivery city", value: "Ahmedabad" },
        { label: "Name", value: "Ramesh Patel" },
        { label: "Mobile", value: "xxxxxx3210" },
      ],
      note: "Our team will contact you on xxxxxx3210.",
    });
    expect(r.content).toMatch(/summary card/);
    expect(JSON.stringify(r.ui)).not.toContain("9876543210");
    // The lead keeps a plain requirements string for the leads table and CSV.
    expect(leads[1]).toMatchObject({ update: true, requirements: "Material: Mild steel; Sheet thickness: 6 mm; Needs back gauge", buyerType: "business", firm: "Patel Fabricators", timeframe: "Within a month", city: "Ahmedabad" });
    expect(session.lead.summarized).toBe(true);
    expect(describeLeadStatus(session.lead)).toMatch(/seen the summary card/);
  });

  it("does not show it for an update before the last ISQ", () => {
    const { session, run } = captured();
    const r = run("save_lead", { ...leadInput, specs: specs.slice(0, 1), complete: false });
    expect(r.ui).toBeUndefined();
    expect(session.lead.summarized).toBeUndefined();
  });

  it("updates the same enquiry and shows a new summary after a correction", () => {
    const { leads, run } = captured();
    run("save_lead", { ...leadInput, specs, complete: true });
    const fixed = run("save_lead", { ...leadInput, specs: [{ label: "Material", value: "Stainless steel" }, specs[1]], complete: true });
    expect(fixed.ui?.summary?.rows).toContainEqual({ label: "Material", value: "Stainless steel" });
    expect(leads.slice(1).every((l) => l.update)).toBe(true);
    expect(leads.at(-1)!.requirements).toBe("Material: Stainless steel; Sheet thickness: 6 mm; 100 ton, 3 m, MS 4 mm");
  });

  it("shows it on the first save when there are no ISQs to ask", () => {
    const { run } = setup();
    run("send_otp", { mobile: "9876543210" });
    run("verify_otp", { otp: "12345" });
    const r = run("save_lead", { ...leadInput, specs: [], complete: true });
    expect(r.ui?.summary?.rows.map((x) => x.label)).toEqual(["Product", "Other details", "Quantity", "Buying as", "Firm", "Time frame", "Delivery city", "Name", "Mobile"]);
  });

  it("rejects malformed specs", () => {
    const { run } = captured();
    expect(run("save_lead", { ...leadInput, specs: [{ label: "Material" }], complete: true }).isError).toBe(true);
    expect(run("save_lead", { ...leadInput, specs: "Mild steel", complete: true }).isError).toBe(true);
  });
});

describe("closing steps (after the spec questions)", () => {
  const steps = () => {
    const t = setup();
    t.run("send_otp", { mobile: "9876543210" });
    t.run("verify_otp", { otp: "12345" });
    return t;
  };
  const empty = { ...leadInput, specs: [], requirements: "", quantity: "", buyer_type: "", firm: "", timeframe: "", city: "" };

  it("asks quantity, individual or business, firm (business only), time frame and delivery city, in that order", () => {
    const { session, leads, run } = steps();
    const said: string[] = [];
    const save = (extra: object) => {
      const r = run("save_lead", { ...empty, ...extra, complete: true });
      said.push(r.content);
      return r;
    };
    expect(save({}).ui).toBeUndefined();
    expect(said.at(-1)).toContain("still to ask: the quantity");
    expect(save({ quantity: "50 pieces" }).ui).toBeUndefined();
    expect(said.at(-1)).toContain('individual or for a business: ask it with show_options "Individual" and "Business"');
    expect(save({ buyer_type: "For my shop" }).ui).toBeUndefined();
    expect(said.at(-1)).toContain("firm or company name");
    expect(save({ firm: "Shah Traders" }).ui).toBeUndefined();
    expect(said.at(-1)).toContain('when they plan to buy: ask it with show_options "Immediately", "Within 15 days", "Within a month", "1–3 months", "Just exploring"');
    expect(save({ timeframe: "Not sure" }).ui).toBeUndefined();
    expect(said.at(-1)).toContain("the delivery city");
    const done = save({ city: "Surat" });
    expect(done.ui?.summary?.rows).toEqual(expect.arrayContaining([{ label: "Buying as", value: "Business" }, { label: "Firm", value: "Shah Traders" }, { label: "Time frame", value: "Not sure" }, { label: "Delivery city", value: "Surat" }]));
    expect(session.lead.details).toEqual({ product: "CNC Press Brake", quantity: "50 pieces", buyerType: "business", firm: "Shah Traders", timeframe: "Not sure", city: "Surat" });
    expect(leads.at(-1)).toMatchObject({ quantity: "50 pieces", buyerType: "business", firm: "Shah Traders", timeframe: "Not sure", city: "Surat" });
  });

  it("skips the firm name for an individual buyer and greets after login", () => {
    const { session, run } = steps();
    expect(describeLeadStatus(session.lead)).toContain("welcome them to our company (say its name) and ask for their name");
    run("save_lead", { ...empty, complete: false });
    expect(describeLeadStatus(session.lead)).toContain("Next, ask the quantity");
    const r = run("save_lead", { ...empty, quantity: "1", buyer_type: "Individual", timeframe: "Immediately", city: "Pune", complete: true });
    expect(r.ui?.summary?.rows.map((x) => x.label)).not.toContain("Firm");
    expect(r.ui?.summary?.rows).toContainEqual({ label: "Buying as", value: "Individual" });
  });
});

describe("completion guard (the server decides when the enquiry is complete)", () => {
  const plan = {
    category: "Hing",
    label: "Hing · Hing",
    mcatId: "21046",
    source: "mcat" as const,
    isqs: [
      { question: "Physical Form", options: ["Granules / Lumps", "Powder", "Resin"] },
      { question: "Country of Origin", options: ["Afghanistan", "Uzbekistan"] },
    ],
    presentOn: 7,
  };
  const isqs = { plan: () => plan as never, locate: () => null, locateText: (t: string) => (/hing/i.test(t) ? { category: "Hing", mcatId: "21046" } : null) };
  const verified = () => {
    const session = new SessionStore().get("herbaveda", "guard-1");
    const leads: Lead[] = [];
    const run = (name: string, input: unknown) => executeTool(session, name, input, { saveLead: (l) => leads.push(l), isqs });
    run("send_otp", { mobile: "9876543210" });
    run("verify_otp", { otp: "12345" });
    return { session, leads, run };
  };
  const hing = { ...leadInput, product: "Pure Hing", requirements: "" };

  it("refuses to show the summary while spec questions are unasked, and names the next one", () => {
    const { session, leads, run } = verified();
    const r = run("save_lead", { ...hing, specs: [], complete: true });
    expect(r.isError).toBe(false);
    expect(r.ui).toBeUndefined();
    expect(r.content).toMatch(/not complete yet/);
    expect(r.content).toContain("still to ask: Physical Form (options: Granules / Lumps / Powder / Resin; ask it with show_options) and then Country of Origin, then the quantity");
    // The lead itself is saved, with the product's place worked out from its name.
    expect(leads).toHaveLength(1);
    expect(session.lead).toMatchObject({ stage: "captured", category: "Hing", mcatId: "21046" });
    expect(session.lead.summarized).toBeUndefined();

    // A spec label counts as an answer ("Form" matches "Physical Form"); the next question is then named.
    const r2 = run("save_lead", { ...hing, specs: [{ label: "Form", value: "Powder" }], complete: true });
    expect(r2.ui).toBeUndefined();
    expect(r2.content).toContain("still to ask: Country of Origin (options: Afghanistan / Uzbekistan; ask it with show_options)");
    expect(session.lead.askedIsqs).toEqual(["Physical Form"]);

    // Once the last question's buttons were shown (markAsked) the summary can go out.
    session.lead.askedIsqs = ["Physical Form", "Country of Origin"];
    const r3 = run("save_lead", { ...hing, specs: [{ label: "Form", value: "Powder" }, { label: "Country of Origin", value: "Afghanistan" }], complete: true });
    expect(r3.ui?.summary?.rows.map((x) => x.label)).toEqual(["Product", "Form", "Country of Origin", "Quantity", "Buying as", "Firm", "Time frame", "Delivery city", "Name", "Mobile"]);
    expect(session.lead.summarized).toBe(true);
  });

  it("needs the product before the summary, and completes at once when the product has no questions", () => {
    const { run } = verified();
    const r = run("save_lead", { ...hing, product: "", specs: [], complete: true });
    expect(r.ui).toBeUndefined();
    expect(r.content).toMatch(/Ask what they are looking for/);
    const noQuestions = { plan: () => ({ ...plan, isqs: [] }) as never, locate: () => null, locateText: () => ({ category: "Tea", mcatId: null }) };
    const session = new SessionStore().get("herbaveda", "guard-2");
    const run2 = (name: string, input: unknown) => executeTool(session, name, input, { saveLead: () => {}, isqs: noQuestions });
    run2("send_otp", { mobile: "9876543210" });
    run2("verify_otp", { otp: "12345" });
    expect(run2("save_lead", { ...hing, product: "Green tea", specs: [], complete: true }).ui?.summary).toBeTruthy();
  });
});

describe("voice call flow: mobile first, then discovery, without an OTP", () => {
  function voiceSetup() {
    const s = setup();
    s.session.lead.channel = "voice";
    return s;
  }
  const empty = { name: "", product: "", specs: [], requirements: "", quantity: "", buyer_type: "", firm: "", timeframe: "", city: "", complete: false };

  it("asks the mobile first, with no login or OTP", () => {
    const { session } = voiceSetup();
    const status = describeLeadStatus(session.lead);
    expect(status).toContain("no login or OTP");
    expect(status).toContain("Next, ask their 10-digit mobile number");
    expect(status).toContain("call save_mobile");
    expect(status).not.toMatch(/reply only with a short request for their 10-digit mobile/);
  });

  it("goes mobile, name, product, quantity, time frame, city, then the summary; never buyer type, firm or use", () => {
    const { session, leads, run } = voiceSetup();
    // The buyer opens with the need: it is kept, and the mobile is still asked first.
    let r = run("save_lead", { ...empty, product: "CNC Press Brake" });
    expect(r.content).toContain("Noted for this call");
    expect(r.content).toContain("their 10-digit mobile number");
    // No OTP on a call.
    expect(run("send_otp", { mobile: "9876543210" }).isError).toBe(true);
    expect(run("save_mobile", { mobile: "12345" }).isError).toBe(true);
    r = run("save_mobile", { mobile: "98765 43210" });
    expect(r.isError).toBe(false);
    expect(r.content).toContain("98765 43210");
    expect(r.content).toContain("ask their name");
    expect(leads).toHaveLength(0);
    // The name saves the lead (unverified), then the closing steps follow: no buyer type, firm or use.
    r = run("save_lead", { ...empty, name: "Ramesh" });
    expect(session.lead.stage).toBe("captured");
    expect(leads).toHaveLength(1);
    expect(r.content).toContain("the quantity");
    r = run("save_lead", { ...empty, name: "Ramesh", quantity: "2 pieces" });
    expect(r.content).toContain("when they need the delivery");
    expect(r.content).not.toMatch(/individual or for a business|what they will use it for/);
    // A summary is refused until the delivery city is in.
    r = run("save_lead", { ...empty, name: "Ramesh", timeframe: "Within a month", complete: true });
    expect(r.ui).toBeUndefined();
    expect(r.content).toContain("not complete yet");
    expect(r.content).toContain("the delivery location (city)");
    r = run("save_lead", { ...empty, name: "Ramesh", city: "Pune", complete: true });
    // On a call it is also read back in one sentence.
    expect(r.content).toContain("read back the product");
    expect(r.ui?.summary?.rows.map((x) => x.label)).toEqual(["Product", "Quantity", "Time frame", "Delivery city", "Name", "Mobile"]);
    expect(r.ui?.summary?.rows).toContainEqual({ label: "Mobile", value: "xxxxxx3210" });
    expect(leads.at(-1)).toMatchObject({ mobile: "9876543210", name: "Ramesh", product: "CNC Press Brake", quantity: "2 pieces", city: "Pune", mobileVerified: false });
    // A corrected number is saved again.
    run("save_mobile", { mobile: "9876500000" });
    expect(leads.at(-1)).toMatchObject({ mobile: "9876500000", mobileVerified: false });
  });

  it("keeps a buyer type or firm the buyer volunteers", () => {
    const { leads, run } = voiceSetup();
    run("save_mobile", { mobile: "9876543210" });
    run("save_lead", { ...empty, name: "Sita", product: "CNC Press Brake", quantity: "1", buyer_type: "for my factory", firm: "Sita Works", timeframe: "Immediately", city: "Surat" });
    expect(leads[0]).toMatchObject({ name: "Sita", mobile: "9876543210", mobileVerified: false });
    const r = run("save_lead", { ...empty, name: "Sita", complete: true });
    expect(r.ui?.summary?.rows).toEqual(expect.arrayContaining([{ label: "Buying as", value: "Business" }, { label: "Firm", value: "Sita Works" }]));
  });

  it("is chat-only for save_mobile", () => {
    const { run } = setup();
    expect(run("save_mobile", { mobile: "9876543210" }).isError).toBe(true);
  });
});

describe("what the bot notes for the team", () => {
  const empty = { name: "Ramesh Patel", product: "CNC Press Brake", specs: [], requirements: "", quantity: "", buyer_type: "", firm: "", timeframe: "", city: "", complete: false };
  function loggedIn(previous?: Parameters<typeof executeTool>[3]["previousLead"]) {
    const session = new SessionStore().get("jayshree-machinetools", "notes-session");
    const leads: Lead[] = [];
    const run = (name: string, input: unknown) => executeTool(session, name, input, { saveLead: (l) => leads.push(l), previousLead: previous });
    run("send_otp", { mobile: "9876543210" });
    run("verify_otp", { otp: "12345" });
    return { session, leads, run };
  }

  it("keeps use, asks, flags and unanswered questions, adding lists up across saves", () => {
    const { leads, run } = loggedIn();
    run("save_lead", { ...empty, application: "Acid plant flooring", buyer_asked: ["discount"], notes: ["Do you export to Nepal?"], language: "hinglish" });
    run("save_lead", { ...empty, buyer_asked: ["freight", "discount"], notes: [], related_product: "Acid proof mortar" });
    expect(leads.at(-1)).toMatchObject({ application: "Acid plant flooring", buyerAsked: ["discount", "freight"], notes: ["Do you export to Nepal?"], language: "hinglish", relatedProduct: "Acid proof mortar", flag: "", channel: "" });
  });

  it("works out pieces for an area, rounded up, with wastage", () => {
    const { run } = loggedIn();
    // 100 sq m of 230 x 115 mm bricks: 0.02645 sq m each → 3780.7 → +5% → 3970.
    const r = run("estimate_quantity", { area: 100, unit: "sqm", piece_length_mm: 230, piece_width_mm: 115, wastage_percent: 5 });
    expect(r.isError).toBe(false);
    expect(r.content).toMatch(/^About 3970 pieces \(about 4000\)/);
    expect(estimatePieces({ area: 1000, unit: "sqft", piece_length_mm: 300, piece_width_mm: 300, wastage_percent: 0 }).pieces).toBe(1033);
    expect(run("estimate_quantity", { area: 0, unit: "sqm", piece_length_mm: 1, piece_width_mm: 1, wastage_percent: 5 }).isError).toBe(true);
  });

  it("offers call-back slots after the summary and closes once one is chosen", () => {
    const { session, leads, run } = loggedIn();
    run("save_lead", { ...empty, quantity: "2", buyer_type: "Individual", timeframe: "Immediately", city: "Pune", complete: true });
    expect(session.lead.summarized).toBe(true);
    expect(describeLeadStatus(session.lead)).toContain("ask when our team should call them");
    const r = run("save_lead", { ...empty, callback: "Tomorrow 11 AM" });
    expect(r.content).toContain("Tomorrow 11 AM");
    expect(r.content).not.toContain("complete set to true");
    expect(leads.at(-1)).toMatchObject({ callback: "Tomorrow 11 AM" });
    expect(run("save_lead", { ...empty, quantity: "2", buyer_type: "Individual", timeframe: "Immediately", city: "Pune", complete: true }).ui?.summary?.rows).toContainEqual({ label: "Call back", value: "Tomorrow 11 AM" });
  });

  it("builds IST slots from now: the next two of 11 AM and 4 PM an hour away, no Sundays", () => {
    // Wed 10 Dec 2026, 09:00 IST.
    expect(callbackSlots(new Date("2026-12-10T03:30:00Z"))).toEqual(["Today 11 AM", "Today 4 PM", "Other time"]);
    // Wed 15:30 IST: 4 PM is under an hour away.
    expect(callbackSlots(new Date("2026-12-10T10:00:00Z"))).toEqual(["Tomorrow 11 AM", "Tomorrow 4 PM", "Other time"]);
    // Sat 18:00 IST: Sunday is skipped.
    expect(callbackSlots(new Date("2026-12-12T12:30:00Z"))).toEqual(["Mon 11 AM", "Mon 4 PM", "Other time"]);
  });

  it("recognises a returning buyer after the OTP", () => {
    const { session } = loggedIn((m) => (m === "9876543210" ? { createdAt: "2026-11-02T10:00:00Z", name: "Ramesh", product: "Acid proof bricks", quantity: "5000 pieces" } : null));
    expect(describeLeadStatus(session.lead)).toContain("Returning buyer: their last enquiry (2026-11-02, as Ramesh) was for Acid proof bricks, 5000 pieces");
  });

  it("shows use, related product and call-back on the summary card", () => {
    const { run } = loggedIn();
    run("save_lead", { ...empty, application: "Dairy", related_product: "Mortar", callback: "Today 4 PM" });
    const r = run("save_lead", { ...empty, quantity: "1", buyer_type: "Individual", timeframe: "Immediately", city: "Pune", complete: true });
    const labels = r.ui!.summary!.rows.map((x) => x.label);
    expect(labels).toEqual(expect.arrayContaining(["Use", "Also interested in", "Call back"]));
  });
});
