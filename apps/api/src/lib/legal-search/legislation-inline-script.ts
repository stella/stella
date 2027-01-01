import { INLINE_SCRIPT_VERSION } from "@/api/lib/legal-search/legislation-ingestion-types";

export type InlineScriptReading = {
  inlineScriptVersion?: typeof INLINE_SCRIPT_VERSION | null | undefined;
  /** A provision shown holds a power printed on the line (`statute-figure-note.ts`). */
  powerOnLine?: boolean | undefined;
};

type InlineScriptWarningOptions = InlineScriptReading & {
  /** The publisher's page, for a figure the text itself cannot settle. */
  sourceUrl?: string | null | undefined;
};

/**
 * What a model is told beside a statute text. When it passes it on is the
 * chat's rule (`STATUTE_FIGURES_RULE`).
 */
export const inlineScriptWarning = ({
  inlineScriptVersion,
  powerOnLine = false,
  sourceUrl,
}: InlineScriptWarningOptions) => {
  if (inlineScriptVersion === INLINE_SCRIPT_VERSION) {
    return {};
  }
  if (!powerOnLine) {
    return {
      inlineScriptWarning:
        "powers and indices may be missing in this text; check the official text",
    };
  }
  const official =
    typeof sourceUrl === "string"
      ? `the official text: ${sourceUrl}`
      : "the official text";
  return {
    inlineScriptWarning: `a power may stand on the line in this text (1023 for 10^23); never state or calculate with such a number, point to ${official}`,
  };
};
