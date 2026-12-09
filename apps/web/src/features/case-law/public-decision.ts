import type { api } from "@/lib/api";
import type { PublicLawData } from "@/lib/public-law-api";

/**
 * One public decision as the read answers it. The id and by-slug routes share
 * one handler, so either read yields this shape. The body flags
 * (`documentPending`, `documentReadFailed`, `documentUnavailable`) say why the
 * text is absent; see `decision-body-state.logic`.
 */
export type PublicCaseLawDecision = PublicLawData<
  ReturnType<typeof api.case.decisions>["get"]
>;

/**
 * A decision without its document: what a page's head and chrome read. The
 * document is the one part of a decision that grows with it.
 */
export type PublicCaseLawDecisionHeader = Omit<
  PublicCaseLawDecision,
  "documentAst" | "documentWindow" | "fulltext"
>;

export type PublicDecisionLanguageAlternate = Omit<
  PublicCaseLawDecision["languageAlternates"][number],
  "hasDocument"
>;
