// parser-output-unchanged: host-registered citation storage bounds hook delegates to Drizzle schema widths; parsed output is unchanged.
import { panic } from "better-result";

export type CitationStorageField =
  | "key"
  | "text"
  | "courtHint"
  | "normalizedIdentifier"
  | "caseNumber"
  | "court";

export type CitationStorageBoundsChecker = (
  field: CitationStorageField,
  value: string,
) => boolean;

let activeCitationStorageBoundsChecker: CitationStorageBoundsChecker | null =
  null;

export const registerCitationStorageBoundsChecker = (
  checker: CitationStorageBoundsChecker,
): void => {
  activeCitationStorageBoundsChecker = checker;
};

export const checkCitationStorageField = (
  field: CitationStorageField,
  value: string,
): boolean => {
  if (activeCitationStorageBoundsChecker === null) {
    return panic(
      "Citation storage bounds checker has not been registered by the host",
    );
  }
  return activeCitationStorageBoundsChecker(field, value);
};
