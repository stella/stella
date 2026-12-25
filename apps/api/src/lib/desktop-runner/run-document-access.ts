import type { Result } from "better-result";

import type { ChatLocalRunDocument } from "@stll/api-contract/chat-local-run-document-call";

import type { SafeDb, SafeDbError } from "@/api/db/safe-db-types";
import type { SafeId } from "@/api/lib/branded-types";
import { lockLiveVersionField } from "@/api/lib/files/live-version-field";
import {
  brandPersistedFieldId,
  brandPersistedWorkspaceId,
} from "@/api/lib/safe-id-boundaries";

/**
 * Whether the member can change the document a run is bound to now: its matter
 * is one they reach and is active, and the version the run was given is still
 * the current one. Read in the member's own scope, at the run's call and again
 * when a page claims it, since any of it may have changed in between.
 */
export type RunDocumentAccess = "changeable" | "unavailable" | "other_version";

type ReadRunDocumentAccessOptions = {
  document: ChatLocalRunDocument;
  /** The status of each matter the member reaches in this request. */
  matterStatus: (workspaceId: SafeId<"workspace">) => string | undefined;
  safeDb: SafeDb;
};

export const readRunDocumentAccess = async ({
  document,
  matterStatus,
  safeDb,
}: ReadRunDocumentAccessOptions): Promise<
  Result<RunDocumentAccess, SafeDbError>
> =>
  await safeDb(async (tx): Promise<RunDocumentAccess> => {
    const workspaceId = brandPersistedWorkspaceId(document.workspaceId);
    if (matterStatus(workspaceId) !== "active") {
      return "unavailable";
    }
    const live = await lockLiveVersionField(
      tx,
      brandPersistedFieldId(document.fileFieldId),
      workspaceId,
    );
    if (live === null || live.entityId !== document.entityId) {
      return "unavailable";
    }
    return live.currentVersionId === live.versionId
      ? "changeable"
      : "other_version";
  });
