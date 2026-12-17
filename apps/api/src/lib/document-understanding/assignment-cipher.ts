import { panic } from "better-result";

import type { documentProcessingRuns } from "@/api/db/schema";
import { envDocumentProcessingWorker } from "@/api/env-document-processing-worker";
import { assignmentCipher } from "@/api/lib/content-encryption";

export const assignedCipher = (
  run: Pick<
    typeof documentProcessingRuns.$inferSelect,
    "organizationId" | "id"
  >,
  generation: string,
  direction: "source" | "reading",
) => {
  const hex = envDocumentProcessingWorker.DOCUMENT_PROCESSING_ASSIGNMENT_KEY;
  if (!hex) {
    return panic("Document assignment key required");
  }
  return assignmentCipher(Buffer.from(hex, "hex"), {
    organizationId: run.organizationId,
    runId: run.id,
    generation,
    direction,
  });
};
