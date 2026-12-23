import type { UiLocale } from "@stll/locales";

/**
 * What stella promises, in the one sentence every surface says it with.
 *
 * It says two things at once: in every legal case, and always, whatever
 * happens. A language where the word for a case also carries the everyday
 * phrase keeps both readings; the others say it plainly rather than force a
 * pun.
 */
export const BRAND_CLAIM = {
  ar: "وضوح في كل قضية.",
  cs: "Jasno v každém případě.",
  de: "Klarheit in jedem Fall.",
  en: "Clarity in every case.",
  es: "Claridad en cada caso.",
  et: "Selgus igas asjas.",
  fr: "La clarté dans chaque affaire.",
  hu: "Tisztánlátás minden ügyben.",
  it: "Chiarezza in ogni caso.",
  lt: "Aiškumas kiekvienoje byloje.",
  lv: "Skaidrība ikvienā lietā.",
  pl: "Jasność w każdej sprawie.",
  "pt-BR": "Clareza em qualquer caso.",
  sk: "Jasno v každom prípade.",
} as const satisfies Record<UiLocale, string>;
