import { libraryIngestionJobs, libraryRevisions } from "@/api/db/schema";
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
  key: "revisionId",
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
});

/** No-op transition audit recorder for background library ingestion bookkeeping. */
export const NOOP_LIBRARY_TRANSITION_AUDIT = async (): Promise<void> => {
  await Promise.resolve();
};
