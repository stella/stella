import { INLINE_SCRIPT_VERSION } from "@/api/lib/legal-search/legislation-ingestion-types";

export type InlineScriptReading = {
  inlineScriptVersion?: typeof INLINE_SCRIPT_VERSION | null | undefined;
};

export const inlineScriptWarning = ({
  inlineScriptVersion,
}: InlineScriptReading) =>
  inlineScriptVersion === INLINE_SCRIPT_VERSION
    ? {}
    : {
        inlineScriptWarning:
          "powers and indices may be missing in this text; check the official text",
      };
