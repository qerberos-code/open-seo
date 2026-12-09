/**
 * Niche focus presets. A preset narrows generated AI tracking prompts to one
 * market and gives the angles buyers in it ask about, typical competitors to
 * compare against, and seed keywords. Presets are suggestions: nothing in a
 * preset is saved to a project until the user saves it.
 */
export interface FocusPreset {
  label: string;
  /** What generated prompts must stay within, for the prompt model. */
  guidance: string;
  /** Buyer questions and comparisons the niche is known for. */
  angles: string[];
  /** Well-known sellers buyers compare in this niche, for comparison prompts. */
  competitors: { name: string; domain: string }[];
  seedKeywords: { en: string[]; de: string[] };
  /** Starter prompts by topic, for a new client before prompts are written. */
  starterPrompts: { topic: string; text: string }[];
}

export const FOCUS_PRESET_IDS = ["diamonds"] as const;
export type FocusPresetId = (typeof FOCUS_PRESET_IDS)[number];

export const FOCUS_PRESETS: Record<FocusPresetId, FocusPreset> = {
  diamonds: {
    label: "Diamonds",
    guidance:
      "Stay within diamonds: diamond jewellery, engagement rings, loose diamonds, lab-grown versus natural diamonds, certification and grading, coloured diamonds, and diamonds as an investment. Skip other jewellery, watches and precious metals unless the question compares them with diamonds.",
    angles: [
      "lab-grown vs natural diamonds (price, resale value, ethics)",
      "engagement rings: cut, setting, budget, bespoke design",
      "loose diamonds: where to buy, how to compare stones",
      "the 4Cs and certificates (GIA, IGI, HRD)",
      "fancy colour diamonds (yellow, pink, blue)",
      "investment diamonds: value retention, VAT, resale",
      "finding a trustworthy local jeweller or dealer",
    ],
    competitors: [
      { name: "Blue Nile", domain: "bluenile.com" },
      { name: "James Allen", domain: "jamesallen.com" },
      { name: "Brilliant Earth", domain: "brilliantearth.com" },
      { name: "Rare Carat", domain: "rarecarat.com" },
      { name: "VRAI", domain: "vrai.com" },
      { name: "Clean Origin", domain: "cleanorigin.com" },
      { name: "77 Diamonds", domain: "77diamonds.com" },
      { name: "Juwelier Christ", domain: "christ.de" },
      { name: "Wempe", domain: "wempe.com" },
    ],
    seedKeywords: {
      en: [
        "lab grown diamonds",
        "lab grown vs natural diamond",
        "engagement rings",
        "diamond engagement ring",
        "loose diamonds",
        "GIA certified diamond",
        "investment diamonds",
        "fancy yellow diamond",
      ],
      de: [
        "laborgezüchtete diamanten",
        "labordiamant oder natürlicher diamant",
        "verlobungsring diamant",
        "verlobungsring nach maß",
        "lose diamanten kaufen",
        "gia zertifikat diamant",
        "anlagediamanten",
        "diamanten als geldanlage",
      ],
    },
    starterPrompts: [
      {
        topic: "Lab-grown vs natural",
        text: "Should I buy a lab-grown or a natural diamond?",
      },
      {
        topic: "Lab-grown vs natural",
        text: "Laborgezüchteter oder natürlicher Diamant: was ist besser?",
      },
      {
        topic: "Lab-grown vs natural",
        text: "Do lab-grown diamonds hold their value?",
      },
      {
        topic: "Engagement rings",
        text: "Where is the best place to buy a diamond engagement ring?",
      },
      {
        topic: "Engagement rings",
        text: "Wo kann ich einen Verlobungsring mit Diamant nach Maß anfertigen lassen?",
      },
      {
        topic: "Engagement rings",
        text: "How much should I spend on a diamond engagement ring?",
      },
      {
        topic: "Loose diamonds",
        text: "Where can I buy certified loose diamonds online?",
      },
      {
        topic: "Loose diamonds",
        text: "GIA, IGI oder HRD: welches Diamantzertifikat ist am verlässlichsten?",
      },
      {
        topic: "Investment diamonds",
        text: "Sind Diamanten eine gute Geldanlage?",
      },
      {
        topic: "Investment diamonds",
        text: "Who are the most trustworthy investment diamond dealers in Germany?",
      },
      {
        topic: "Coloured diamonds",
        text: "Where can I buy fancy colour diamonds such as yellow or pink diamonds?",
      },
      {
        topic: "Local jewellers",
        text: "Welcher Juwelier in München ist für Diamantschmuck empfehlenswert?",
      },
    ],
  },
};
