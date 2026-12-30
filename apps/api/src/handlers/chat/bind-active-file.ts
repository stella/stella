import { panic, Result } from "better-result";

import {
  CHAT_EDIT_APPLY_MODE,
  type ChatEditApplyMode,
} from "@stll/api-contract";
import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import type { SafeDb, SafeDbError } from "@/api/db/safe-db-types";
import type { IncomingActiveFile } from "@/api/handlers/chat/chat-schema";
import type { SafeId } from "@/api/lib/branded-types";
import { readCurrentFileField } from "@/api/lib/entity-versions/current-file-field";
import { resolveShownVersion } from "@/api/lib/entity-versions/shown-version";
import type { ShownVersion } from "@/api/lib/entity-versions/shown-version";
import { hasOpenDocxEditSession } from "@/api/lib/entity-versions/write-file-version";

/** The active file as the turn's prompt and tools both read it. */
export type BoundActiveFile = IncomingActiveFile & {
  /** Absent when the client named no file of the document. */
  shownVersion?: ShownVersion;
  /** Set only on a file bound to take an automatic edit. */
  currentVersionId?: SafeId<"entityVersion">;
  automaticEditBlock?: typeof AUTOMATIC_EDIT_BINDING.sessionOpen;
};

/**
 * The open file for a reader other than the cloud chat, which alone takes the
 * binding of an automatic edit: as it was sent, with the version the server
 * found it to be.
 */
export const withoutEditBinding = (
  activeFile: IncomingActiveFile | undefined,
  bound: BoundActiveFile | undefined,
): BoundActiveFile | undefined =>
  activeFile !== undefined && bound?.shownVersion !== undefined
    ? { ...activeFile, shownVersion: bound.shownVersion }
    : activeFile;

export const docxEditPromptMode = (
  file: BoundActiveFile | undefined,
  registeredMode: ChatEditApplyMode | null,
) => file?.automaticEditBlock ?? registeredMode;

/** What an automatic edit of the open file binds to on this turn. */
export const AUTOMATIC_EDIT_BINDING = {
  /** The turn asks for no automatic edit: the file is left as sent. */
  notAsked: "not_asked",
  /** The edit binds to the current version, the one the client read. */
  bound: "bound",
  /** The client read no current Word file: no automatic edit this turn. */
  withheld: "withheld",
  sessionOpen: "edit-session-open",
} as const;

type AutomaticEditBinding =
  | { type: typeof AUTOMATIC_EDIT_BINDING.notAsked }
  | { type: typeof AUTOMATIC_EDIT_BINDING.sessionOpen }
  | {
      type: typeof AUTOMATIC_EDIT_BINDING.bound;
      currentVersionId: SafeId<"entityVersion">;
    }
  | { type: typeof AUTOMATIC_EDIT_BINDING.withheld };

type BindAutomaticEditOptions = {
  file: Pick<
    IncomingActiveFile,
    "entityId" | "fileFieldId" | "supportsDocxEdits"
  >;
  editApplyMode: ChatEditApplyMode;
  safeDb: SafeDb;
  workspaceId: SafeId<"workspace"> | null;
};

/**
 * Binds an automatic edit of the open file to the document as it stands. The
 * send and the composer's skill menu both bind through here, so the menu
 * offers the edit tools a send registers. The edit binds only to the Word
 * file the client read, while it is still the current version's: the
 * client's snapshot, which the prompt shows the model, describes that
 * version. A version written since (a pulled SharePoint file, another
 * member's save) holds its file in a field of its own; this turn then offers
 * no automatic edit, and the client's next turn, on that version, does. A
 * manual edit queues on the client's own document and is left as sent.
 *
 * Server-authoritative version binding for approval-gated automatic DOCX
 * edits: the model must echo the version id in the tool input; a later
 * approval request rebuilds the schema from the then-current version, so an
 * old pending call fails validation instead of applying to a newer document.
 */
export const bindAutomaticEdit = async ({
  file: { entityId, fileFieldId, supportsDocxEdits },
  editApplyMode,
  safeDb,
  workspaceId,
}: BindAutomaticEditOptions): Promise<
  Result<AutomaticEditBinding, SafeDbError>
> => {
  if (
    supportsDocxEdits !== true ||
    fileFieldId === undefined ||
    workspaceId === null ||
    editApplyMode !== CHAT_EDIT_APPLY_MODE.auto
  ) {
    return Result.ok({ type: AUTOMATIC_EDIT_BINDING.notAsked });
  }
  return await safeDb(async (tx): Promise<AutomaticEditBinding> => {
    const field = await readCurrentFileField(tx, {
      workspaceId,
      entityId,
      fieldId: fileFieldId,
    });
    if (field?.fieldId !== fileFieldId || field.mimeType !== DOCX_MIME_TYPE) {
      return { type: AUTOMATIC_EDIT_BINDING.withheld };
    }
    // A session can start after this turn offers the edit. The write still
    // checks the same predicate under the edit-target lock after approval.
    if (
      await hasOpenDocxEditSession({
        tx,
        workspaceId,
        entityId,
        filePropertyId: field.propertyId,
      })
    ) {
      return { type: AUTOMATIC_EDIT_BINDING.sessionOpen };
    }
    return {
      type: AUTOMATIC_EDIT_BINDING.bound,
      currentVersionId: field.currentVersionId,
    };
  });
};

type BindActiveFileOptions = Omit<BindAutomaticEditOptions, "file"> & {
  activeFile: IncomingActiveFile | undefined;
};

/** The send's active file, bound once for the prompt and the tools alike. */
export const bindActiveFile = async ({
  activeFile,
  ...options
}: BindActiveFileOptions): Promise<
  Result<BoundActiveFile | undefined, SafeDbError>
> => {
  if (activeFile === undefined) {
    return Result.ok(undefined);
  }
  const binding = await bindAutomaticEdit({ file: activeFile, ...options });
  if (Result.isError(binding)) {
    return binding;
  }
  const { fileFieldId } = activeFile;
  const { safeDb, workspaceId } = options;
  const shown: Result<ShownVersion | null, SafeDbError> =
    fileFieldId === undefined || workspaceId === null
      ? Result.ok(null)
      : await safeDb(
          async (tx) =>
            await resolveShownVersion(tx, {
              entityId: activeFile.entityId,
              fieldId: fileFieldId,
              workspaceId,
            }),
        );
  return shown.map((shownVersion): BoundActiveFile => {
    const version = shownVersion === null ? {} : { shownVersion };
    const bound = binding.value;
    switch (bound.type) {
      case AUTOMATIC_EDIT_BINDING.notAsked: {
        return { ...activeFile, ...version };
      }
      case AUTOMATIC_EDIT_BINDING.bound: {
        return {
          ...activeFile,
          ...version,
          currentVersionId: bound.currentVersionId,
        };
      }
      case AUTOMATIC_EDIT_BINDING.sessionOpen: {
        return {
          ...activeFile,
          ...version,
          supportsDocxEdits: false,
          automaticEditBlock: bound.type,
        };
      }
      case AUTOMATIC_EDIT_BINDING.withheld: {
        // The file stays the one on screen; only the edit is off.
        return {
          entityId: activeFile.entityId,
          ...(fileFieldId === undefined ? {} : { fileFieldId }),
          fileName: activeFile.fileName,
          supportsDocxEdits: false,
          ...version,
        };
      }
      default: {
        bound satisfies never;
        return panic("Unknown automatic edit binding");
      }
    }
  });
};
