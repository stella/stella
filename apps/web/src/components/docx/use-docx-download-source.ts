import type { RefObject } from "react";

import { Result, TaggedError } from "better-result";

import { useLatestCallback } from "@stll/ui/effects";

import { holdsUnwrittenChanges, writeDocumentCopy } from "./editor-snapshot";
import type { CopyWriter } from "./editor-snapshot";
import type { EditSession } from "./use-edit-session";

class DocumentCopyUnavailableError extends TaggedError(
  "DocumentCopyUnavailableError",
)<{ message: string }> {}

export const copyUnavailable = (message: string) =>
  Result.err(new DocumentCopyUnavailableError({ message }));

/** What Download hands over while a document is open in an editor. */
export type DocxDownloadSource = Result<
  | { type: "version"; fieldId: string }
  | { type: "screen"; buffer: ArrayBuffer },
  unknown
>;

export type ShownDocument = {
  /** Another writer's text is on the screen too, and no draft is stored. */
  isShared: boolean;
  copySource: {
    buffer: ArrayBuffer | undefined;
    shapesAllowed: boolean | undefined;
  };
  editSession: Pick<EditSession, "isDirty">;
  editorRef: RefObject<CopyWriter | null>;
  hasSessionChangesRef: RefObject<boolean>;
};

const isChanged = (shown: ShownDocument) =>
  shown.isShared ||
  shown.editSession.isDirty ||
  shown.hasSessionChangesRef.current ||
  holdsUnwrittenChanges(shown.editorRef.current);

/** The document on the screen as a file, written without the server. */
export const writeShownDocument = async (shown: ShownDocument) => {
  const written = await Result.tryPromise({
    try: async () =>
      await writeDocumentCopy(shown.editorRef.current, {
        ...shown.copySource,
        changed: isChanged(shown),
      }),
    catch: (error) => error,
  });
  return written.andThen((buffer) =>
    buffer ? Result.ok(buffer) : copyUnavailable("The editor wrote no copy."),
  );
};

export type UseDocxDownloadSourceOptions = {
  editSession: EditSession;
  fieldId: string;
  isLoadingDraft: boolean;
  shown: ShownDocument;
};

/**
 * Answers a Download of the open document: an edit is handed over as it stands
 * on the screen, a closing one included; anything else is the stored version.
 */
export const useDocxDownloadSource = ({
  editSession: { finishedVersion, hasStoredDraft, state },
  fieldId,
  isLoadingDraft,
  shown,
}: UseDocxDownloadSourceOptions) =>
  useLatestCallback(async (): Promise<DocxDownloadSource> => {
    // A draft on its way in may differ from the version the screen still shows.
    if (isLoadingDraft || state.status === "opening") {
      return copyUnavailable("The edit is still opening.");
    }
    const finished = finishedVersion();
    if (finished !== null) {
      return Result.ok({ type: "version", fieldId: finished });
    }
    const hasEdit =
      state.status !== "idle" && state.status !== "error" && hasStoredDraft();
    if (!hasEdit && !isChanged(shown)) {
      return Result.ok({ type: "version", fieldId });
    }
    const written = await writeShownDocument(shown);
    return written.map((buffer) => ({ type: "screen", buffer }));
  });
