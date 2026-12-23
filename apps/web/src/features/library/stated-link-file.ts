import type { LibraryCitationResolutionReason } from "@stll/api-contract/library";

type UnconfirmedLink = {
  line: number;
  text: string;
  address: string | null;
  reason: LibraryCitationResolutionReason;
};

type FrontMatterProblem = { field: string; line: number };

export type StatedLinkFile = {
  /** The file's place among the files of the import. */
  fileIndex: number;
  filename: string;
  problems: readonly FrontMatterProblem[];
  report:
    | {
        type: "checked";
        stated: number;
        found: number;
        notChecked: number;
        notFound: number;
        unconfirmed: UnconfirmedLink[];
        truncated: boolean;
      }
    | { type: "unreadable"; message: string }
    | { type: "unavailable" };
};

/**
 * What is known of a file whose links could not be checked again. Whether the
 * file can be read does not depend on the edition it goes into, so a file that
 * could not be read still cannot be imported.
 */
export const reportAfterFailedCheck = (
  inspected: StatedLinkFile["report"],
): StatedLinkFile["report"] =>
  inspected.type === "unreadable" ? inspected : { type: "unavailable" };
