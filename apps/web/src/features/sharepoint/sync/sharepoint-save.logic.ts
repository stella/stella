import type { Microsoft365Capability } from "@stll/api-contract/microsoft365";
import {
  SHAREPOINT_REFUSAL_CODE,
  SHAREPOINT_SYNC_AVAILABILITY,
  type SharepointSyncAvailability,
} from "@stll/api-contract/sharepoint";
import {
  SHAREPOINT_FILE_NAME_PROBLEM,
  type SharepointFileNameProblem,
} from "@stll/api-contract/sharepoint-file-name";

import { sharepointWriteAllowed } from "@/features/sharepoint/sharepoint-access.logic";
import type { TranslationKey } from "@/i18n/types";

/** The field message for each name SharePoint refuses. */
export const SHAREPOINT_FILE_NAME_PROBLEM_KEY = {
  [SHAREPOINT_FILE_NAME_PROBLEM.empty]: "sharepoint.save.nameProblem.empty",
  [SHAREPOINT_FILE_NAME_PROBLEM.tooLong]: "errors.apiCodes.validationTooLong",
  [SHAREPOINT_FILE_NAME_PROBLEM.forbiddenCharacter]:
    "sharepoint.save.nameProblem.forbiddenCharacter",
  [SHAREPOINT_FILE_NAME_PROBLEM.edgeSpace]:
    "sharepoint.save.nameProblem.edgeSpace",
  [SHAREPOINT_FILE_NAME_PROBLEM.trailingDot]:
    "sharepoint.save.nameProblem.trailingDot",
  [SHAREPOINT_FILE_NAME_PROBLEM.reservedName]:
    "sharepoint.save.nameProblem.reservedName",
} as const satisfies Record<SharepointFileNameProblem, TranslationKey>;

/**
 * The name field's message for a refused save, or null when the refusal is
 * not about the name and is reported as a failure instead.
 */
export const sharepointNameRefusalKey = (
  code: string | undefined,
): TranslationKey | null => {
  if (code === SHAREPOINT_REFUSAL_CODE.nameTaken) {
    return "errors.apiCodes.sharepointNameTaken";
  }
  if (code === SHAREPOINT_REFUSAL_CODE.invalidFileName) {
    return "errors.apiCodes.sharepointInvalidFileName";
  }
  return null;
};

export const SHAREPOINT_SAVE_OFFER = {
  offered: "offered",
  hidden: "hidden",
} as const;

export type SharepointSaveOffer =
  | { type: typeof SHAREPOINT_SAVE_OFFER.offered; fileName: string }
  | { type: typeof SHAREPOINT_SAVE_OFFER.hidden };

/**
 * Whether a document without a link offers to save it as a new SharePoint
 * file: only where files are kept up to date and the organization allows
 * saving them, for a member who may change the document, once a version
 * holds a file. The dialog asks for a connection or a write grant itself.
 */
export const sharepointSaveOffer = ({
  sync,
  enabledCapabilities,
  canUpdate,
  currentFileName,
}: {
  sync: SharepointSyncAvailability;
  /** What the organization lets members grant. */
  enabledCapabilities: readonly Microsoft365Capability[];
  canUpdate: boolean;
  /** The current version's file name; null before the first publish. */
  currentFileName: string | null;
}): SharepointSaveOffer =>
  sync === SHAREPOINT_SYNC_AVAILABILITY.available &&
  sharepointWriteAllowed(enabledCapabilities) &&
  canUpdate &&
  currentFileName !== null
    ? { type: SHAREPOINT_SAVE_OFFER.offered, fileName: currentFileName }
    : { type: SHAREPOINT_SAVE_OFFER.hidden };

/**
 * A copy's name beside the file it copies, the way Windows and SharePoint
 * name one: `Brief.docx` becomes `Brief (2).docx`. A leading dot starts a
 * name, not an extension.
 */
export const sharepointCopyName = (fileName: string): string => {
  const dot = fileName.lastIndexOf(".");
  return dot <= 0
    ? `${fileName} (2)`
    : `${fileName.slice(0, dot)} (2)${fileName.slice(dot)}`;
};
