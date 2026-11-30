import { panic } from "better-result";

import {
  DRAFT_FINDING_FIXABILITY,
  type DraftVerification,
} from "@stll/api-contract/chat-draft-verification";

/**
 * What a draft's card says about the server's check of the draft against
 * the turn's sources, as the web's draft card says it: a failed check is a
 * warning, a check that found points a quiet line, a passed check a subtle
 * mark. A draft stored before the check, or one the check did not apply to,
 * says nothing.
 */
export type DraftCheckNote =
  | { tone: "warning"; message: "failed" }
  | { tone: "quiet"; message: "revised" }
  | { tone: "quiet"; message: "needsUser"; count: number }
  | { tone: "mark"; message: "passed" };

export const draftCheckNoteOf = (
  verification: DraftVerification | null,
): DraftCheckNote | null => {
  if (verification === null) {
    return null;
  }
  switch (verification.status) {
    case "not_applicable":
      return null;
    case "passed":
      return { tone: "mark", message: "passed" };
    case "revised":
      return { tone: "quiet", message: "revised" };
    case "needs_user":
      return {
        tone: "quiet",
        message: "needsUser",
        count: verification.findings.filter(
          ({ fixability }) => fixability === DRAFT_FINDING_FIXABILITY.needsUser,
        ).length,
      };
    case "failed":
      return { tone: "warning", message: "failed" };
    default:
      verification satisfies never;
      return panic(`Unhandled draft verification: ${String(verification)}`);
  }
};
