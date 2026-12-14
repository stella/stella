import { and, eq } from "drizzle-orm";

import { libraryIngestionJobs, libraryRevisions } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { defineLifecycle } from "@/api/lib/db/transitions";

export const LIBRARY_REVISION_PARSE_LIFECYCLE = defineLifecycle({
  table: libraryRevisions,
  key: "id",
  graphs: {
    parseStatus: {
      edges: {
        queued: ["processing", "ready", "incomplete", "failed"],
        processing: ["ready", "incomplete", "failed"],
        incomplete: ["processing", "ready", "failed"],
        failed: ["processing", "ready"],
        ready: ["ready"],
      },
      terminal: [],
    },
  },
});

export const LIBRARY_REVISION_CITATION_LIFECYCLE = defineLifecycle({
  table: libraryRevisions,
  key: "id",
  graphs: {
    citationStatus: {
      edges: {
        pending: ["processing", "ready", "failed"],
        processing: ["ready", "failed"],
        failed: ["processing", "ready"],
        ready: ["processing", "ready"],
      },
      terminal: [],
    },
  },
});

export const LIBRARY_INGESTION_JOB_LIFECYCLE = defineLifecycle({
  table: libraryIngestionJobs,
  key: "id",
  graphs: {
    status: {
      edges: {
        queued: ["processing", "completed", "failed"],
        processing: ["completed", "failed", "queued"],
        failed: ["queued", "processing", "completed"],
        completed: ["completed"],
      },
      terminal: [],
    },
  },
  options: {
    stateIndependentColumns: [
      "leaseToken",
      "leaseExpiresAt",
      "nextAttemptAt",
      "lastErrorCode",
      "lastErrorMessage",
    ],
  },
});

export const findLibraryParseJobId = async ({
  tx,
  organizationId,
  revisionId,
}: {
  tx: Transaction;
  organizationId: SafeId<"organization">;
  revisionId: SafeId<"libraryRevision">;
}): Promise<SafeId<"libraryIngestionJob"> | null> => {
  const [row] = await tx
    .select({ id: libraryIngestionJobs.id })
    .from(libraryIngestionJobs)
    .where(
      and(
        eq(libraryIngestionJobs.revisionId, revisionId),
        eq(libraryIngestionJobs.stage, "parse"),
        eq(libraryIngestionJobs.organizationId, organizationId),
      ),
    )
    .limit(1);
  return row?.id ?? null;
};

/** No-op transition audit recorder for background library ingestion bookkeeping. */
export const NOOP_LIBRARY_TRANSITION_AUDIT = async (): Promise<void> => {
  await Promise.resolve();
};
