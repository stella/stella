import { isNonNullObject } from "@stll/template-conditions/path";

import { sanitizeFilename } from "@/api/lib/sanitize-filename";

export type SavedGeneratedDocumentDraft = {
  entityId: string;
  entityRef: string;
  fieldId: string;
  fileName: string;
  href: string;
  matterRef: string;
  mention: string;
  success: true;
  workspaceId: string;
};

export type GeneratedDocumentDraftLocator = {
  partIndex: number;
  persistenceVersion: 2 | 3;
};

export type GeneratedDocumentDraftState =
  | { status: "invalid" }
  | { output: SavedGeneratedDocumentDraft; status: "saved" }
  | { locator: GeneratedDocumentDraftLocator; status: "ready" };

const toSavedGeneratedDocumentDraft = (
  value: unknown,
): SavedGeneratedDocumentDraft | null => {
  if (
    !isNonNullObject(value) ||
    value["success"] !== true ||
    typeof value["entityId"] !== "string" ||
    typeof value["entityRef"] !== "string" ||
    typeof value["fieldId"] !== "string" ||
    typeof value["fileName"] !== "string" ||
    typeof value["href"] !== "string" ||
    typeof value["matterRef"] !== "string" ||
    typeof value["mention"] !== "string" ||
    typeof value["workspaceId"] !== "string"
  ) {
    return null;
  }
  return {
    entityId: value["entityId"],
    entityRef: value["entityRef"],
    fieldId: value["fieldId"],
    fileName: value["fileName"],
    href: value["href"],
    matterRef: value["matterRef"],
    mention: value["mention"],
    success: true,
    workspaceId: value["workspaceId"],
  };
};

type CreatedDocument =
  | { status: "none" }
  | { fileName: string; status: "draft" }
  | { output: SavedGeneratedDocumentDraft; status: "saved" };

/** What a finished `create-document` call left: a draft, or a saved document. */
export const createdDocumentOf = (
  part: unknown,
  persistenceVersion: 2 | 3 = 3,
): CreatedDocument => {
  if (
    !isNonNullObject(part) ||
    part["type"] !== "tool-call" ||
    part["name"] !== "create-document" ||
    part["state"] !== "complete"
  ) {
    return { status: "none" };
  }
  const storedOutput = part["output"];
  const output =
    persistenceVersion === 3 && isNonNullObject(storedOutput)
      ? storedOutput["value"]
      : storedOutput;
  const saved = toSavedGeneratedDocumentDraft(output);
  if (saved !== null) {
    return { output: saved, status: "saved" };
  }
  return isNonNullObject(output) &&
    output["success"] === true &&
    output["destination"] === "draft" &&
    typeof output["fileName"] === "string"
    ? { fileName: output["fileName"], status: "draft" }
    : { status: "none" };
};

export const getGeneratedDocumentDraftState = ({
  persistedContent,
  fileName,
  toolCallId,
}: {
  persistedContent: unknown;
  fileName: string;
  toolCallId: string;
}): GeneratedDocumentDraftState => {
  if (
    !isNonNullObject(persistedContent) ||
    (persistedContent["version"] !== 2 && persistedContent["version"] !== 3) ||
    !Array.isArray(persistedContent["data"])
  ) {
    return { status: "invalid" };
  }
  const persistenceVersion = persistedContent["version"];
  for (const [partIndex, part] of persistedContent["data"].entries()) {
    if (!isNonNullObject(part) || part["id"] !== toolCallId) {
      continue;
    }
    const created = createdDocumentOf(part, persistenceVersion);
    if (created.status === "saved") {
      return created;
    }
    if (
      created.status === "draft" &&
      // The client names the draft; the upload arrives with the name cleaned.
      sanitizeFilename(created.fileName) === sanitizeFilename(fileName)
    ) {
      return {
        locator: { partIndex, persistenceVersion },
        status: "ready",
      };
    }
  }
  return { status: "invalid" };
};

export const isReadyGeneratedDocumentDraft = ({
  persistedContent,
  fileName,
  toolCallId,
}: {
  persistedContent: unknown;
  fileName: string;
  toolCallId: string;
}): boolean =>
  getGeneratedDocumentDraftState({
    persistedContent,
    fileName,
    toolCallId,
  }).status === "ready";
