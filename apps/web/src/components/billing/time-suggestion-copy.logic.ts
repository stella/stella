import type { TimeEntrySuggestionEvidence } from "@stll/api-contract/time-entry-types";

export type SuggestionCopyLabels = {
  unnamedRecord: string;
};

const NARRATIVE_SEPARATOR = "; ";

/**
 * The narrative a suggestion is accepted with unless the timekeeper edits it:
 * every distinct conversation title and record name, joined. Counts and
 * actions stay out of it; a narrative names the work, not the telemetry.
 */
export const composeSuggestionNarrative = (
  evidence: readonly TimeEntrySuggestionEvidence[],
  labels: SuggestionCopyLabels,
): string => {
  const parts: string[] = [];
  for (const item of evidence) {
    const part =
      item.type === "chat_thread"
        ? item.title.trim()
        : (item.name?.trim() ?? "");
    const resolved = part.length > 0 ? part : labels.unnamedRecord;
    if (!parts.includes(resolved)) {
      parts.push(resolved);
    }
  }
  return parts.join(NARRATIVE_SEPARATOR);
};
