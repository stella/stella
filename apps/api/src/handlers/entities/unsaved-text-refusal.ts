import { panic } from "better-result";

import type { SafeId } from "@/api/lib/branded-types";
import { entityInUseRefusal } from "@/api/lib/entities/entity-removal-state";
import type { UnsavedText } from "@/api/lib/entities/unsaved-text";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { logger } from "@/api/lib/observability/logger";

/** A move that must wait for something the caller can do nothing about here. */
export const transferUnavailable = () =>
  new HandlerError({
    status: 409,
    code: "entity_transfer_unavailable",
    retryable: false,
    message: "This document cannot be moved now. Nothing was moved.",
    hint: "Leave it where it is, or copy it instead. A copy keeps the original.",
  });

/**
 * The document keeps a draft for recovery, and the target matter has no file
 * column to hold it. Only someone who may recover drafts learns that it exists.
 * A column that is gone from this matter too cannot be named or added.
 */
export const recoveryDraftWithoutColumn = ({
  entityId,
  documentName,
  columnName,
  mayRecoverDrafts,
}: {
  entityId: SafeId<"entity">;
  documentName: string;
  columnName: string | null;
  mayRecoverDrafts: boolean;
}) =>
  mayRecoverDrafts && columnName !== null
    ? new HandlerError({
        status: 409,
        code: "entity_transfer_unsaved_text",
        retryable: false,
        message:
          "A document keeps a draft for recovery that the target matter has no column for. Nothing was moved.",
        hint: `Add a file column named "${columnName}" to the target matter, then move document ${entityId} again.`,
        unsavedText: {
          kind: "recovery-draft",
          entityId,
          documentName,
          columnName,
        },
      })
    : transferUnavailable();

const unsavedTextRefusal = (
  text: Exclude<UnsavedText, { type: "shared-edit" }>,
) => {
  switch (text.type) {
    case "own-draft":
      return new HandlerError({
        status: 409,
        code: "entity_transfer_unsaved_text",
        retryable: false,
        message:
          "You have edits that are not saved as a version. Nothing was moved.",
        hint: `Open document ${text.entityId}, save your edits as a version or discard them, then move it again.`,
        unsavedText: {
          kind: "own-draft",
          entityId: text.entityId,
          documentName: text.documentName,
        },
      });
    case "own-desktop-edit":
      return new HandlerError({
        status: 409,
        code: "entity_transfer_unsaved_text",
        retryable: false,
        message:
          "You have edits from the desktop app that are not saved as a version. Nothing was moved.",
        hint: `Finish editing document ${text.entityId} in the stella desktop app. If that is no longer possible, upload the copy from the computer as a new version and move the document later.`,
        unsavedText: {
          kind: "own-desktop-edit",
          entityId: text.entityId,
          documentName: text.documentName,
        },
      });
    case "colleague-draft":
      return new HandlerError({
        status: 409,
        code: "entity_transfer_unsaved_text",
        retryable: false,
        message:
          "A colleague has edits that are not saved as a version. Nothing was moved.",
        hint: `Ask them to save or discard their edits in document ${text.entityId}, then move it again.`,
        unsavedText: {
          kind: "colleague-draft",
          entityId: text.entityId,
          documentName: text.documentName,
          editorName: text.editorName,
        },
      });
    default:
      text satisfies never;
      return panic("Unhandled unsaved text");
  }
};

/** Why text that is in no version keeps a document from moving. */
export const refuseUnsavedText = (
  text: UnsavedText,
  workspaceId: SafeId<"workspace">,
): HandlerError => {
  if (text.type !== "shared-edit") {
    return unsavedTextRefusal(text);
  }
  const { documentName, entityId, roomId, type: holdType } = text.hold;
  switch (holdType) {
    case "editing":
      return entityInUseRefusal();
    case "unsaved":
      return new HandlerError({
        status: 409,
        code: "entity_transfer_unsaved_text",
        retryable: false,
        message: "Shared edits are not saved as a version. Nothing was moved.",
        hint: `Open document ${entityId}, save the shared edits as a version, then move it again.`,
        unsavedText: { kind: "shared-edit", entityId, documentName },
      });
    case "stranded":
      logger.warn("entity_transfer.stranded_shared_edit", {
        workspaceId,
        entityId,
        roomId,
      });
      return transferUnavailable();
    default:
      holdType satisfies never;
      return panic("Unhandled shared edit hold");
  }
};
