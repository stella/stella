import { Result } from "better-result";

import type { Transaction } from "@/api/db/root";
import type { SafeId } from "@/api/lib/branded-types";
import { maybeStartUploadTriggeredFlows } from "@/api/lib/flows/maybe-start-upload-triggered-flows";
import {
  defineOwedWork,
  type OwedWorkPayload,
  oweWork,
} from "@/api/lib/idempotency/owed-work";

type UploadedDocument = OwedWorkPayload<"upload_flows"> & {
  organizationId: SafeId<"organization">;
};

/** Records the flows a user's upload starts, with the document it stores. */
export const oweUploadFlows = async (
  tx: Pick<Transaction, "insert">,
  document: UploadedDocument,
): Promise<void> => {
  const { entityId, workspaceId, fileName } = document;
  await oweWork(tx, {
    kind: "upload_flows",
    sourceId: entityId,
    organizationId: document.organizationId,
    payload: { entityId, workspaceId, fileName },
  });
};

/** The flows a user's upload starts, one run per flow and document. */
export const uploadFlowsWork = defineOwedWork(
  "upload_flows",
  async (owed, db) => {
    const { entityId, workspaceId, fileName } = owed.payload;
    const document = await db.query.entities.findFirst({
      where: { id: { eq: entityId }, workspaceId: { eq: workspaceId } },
      columns: { id: true },
    });
    // Deleted or moved since the upload: no flow of this matter reads it.
    return document === undefined
      ? Result.ok()
      : await maybeStartUploadTriggeredFlows(
          {
            entityId,
            workspaceId,
            fileName,
            organizationId: owed.organizationId,
          },
          db,
        );
  },
);
