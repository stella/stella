import type { UiLocale } from "@stll/locales/languages";

type JudgeCases = {
  /** The criterion is true of these. */
  right: readonly [string, string, ...string[]];
  /** The criterion is plainly false of these. */
  wrong: readonly [string, ...string[]];
  /** False, in a way a careless reader would accept. */
  nearMiss: readonly [string, string, ...string[]];
};

/** One criterion's cases: every UI locale has them, or it does not compile. */
export type LocaleJudgeCases = Record<UiLocale, JudgeCases>;
