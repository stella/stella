import { Result } from "better-result";

import { CHAT_SEND_MODE } from "@stll/anonymize-chat";
import type { ChatSendMode } from "@stll/anonymize-chat";
import type { ChatLocalRunDocument } from "@stll/api-contract/chat-local-run-document-call";

import type { SafeDb, SafeDbError } from "@/api/db/safe-db-types";
import type { IncomingActiveFile } from "@/api/handlers/chat/chat-schema";
import type { SafeId } from "@/api/lib/branded-types";
import { readRunDocumentAccess } from "@/api/lib/desktop-runner/run-document-access";

type OpenDocumentForLocalRunOptions = {
  activeFile: IncomingActiveFile | undefined;
  matterStatus: (workspaceId: SafeId<"workspace">) => string | undefined;
  /** The matters the run's tools reach. */
  runWorkspaceIds: readonly SafeId<"workspace">[];
  safeDb: SafeDb;
  sendMode: ChatSendMode;
  workspaceId: SafeId<"workspace"> | null;
};

/**
 * The document a turn's run on the computer may suggest changes to: the saved
 * Word document whose editor sent its text with the message, in its current
 * version. An anonymized turn gets none, since its run reads placeholders the
 * document does not contain, and so does one whose chat is pinned to other
 * matters than the document's, since its tools reach only those.
 */
export const openDocumentForLocalRun = async ({
  activeFile,
  matterStatus,
  runWorkspaceIds,
  safeDb,
  sendMode,
  workspaceId,
}: OpenDocumentForLocalRunOptions): Promise<
  Result<ChatLocalRunDocument | null, SafeDbError>
> => {
  if (
    sendMode === CHAT_SEND_MODE.anonymized ||
    workspaceId === null ||
    !runWorkspaceIds.includes(workspaceId) ||
    activeFile?.supportsDocxEdits !== true ||
    activeFile.docxEditSnapshot === undefined ||
    activeFile.fileFieldId === undefined
  ) {
    return Result.ok(null);
  }
  const document = {
    workspaceId,
    entityId: activeFile.entityId,
    fileFieldId: activeFile.fileFieldId,
  };
  const access = await readRunDocumentAccess({
    document,
    matterStatus,
    safeDb,
  });
  return access.map((state) => (state === "changeable" ? document : null));
};
