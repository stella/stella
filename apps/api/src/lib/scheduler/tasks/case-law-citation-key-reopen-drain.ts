import {
  claimNextKeyReopen,
  drainKeyReopenPage,
  keyReopenIndexHeld,
  recordKeyReopenFailure,
  releaseKeyReopenClaim,
} from "@/api/lib/case-law/citation-key-reopen-drain";
import { SCHEDULER_BACKFILL_IDS } from "@/api/lib/scheduler/backfill-config";
import { recordSystemAudit } from "@/api/lib/system-audit/record";

import {
  type CitationReopenDrainOptions,
  createCitationReopenDrainTask,
} from "./case-law-citation-host-reopen-drain";

export const DRAIN_CASE_LAW_CITATION_KEY_REOPENS_TASK =
  "caseLaw.drainCitationKeyReopens" as const;

export const createCaseLawCitationKeyReopenDrainTask = (
  options?: CitationReopenDrainOptions,
) =>
  createCitationReopenDrainTask(
    {
      name: SCHEDULER_BACKFILL_IDS.citationKeyReopens,
      kind: "key",
      claim: claimNextKeyReopen,
      indexHeld: keyReopenIndexHeld,
      release: releaseKeyReopenClaim,
      recordFailure: recordKeyReopenFailure,
      prepareDrain: () => drainKeyReopenPage,
      audit: async (tx, runId, page) =>
        await recordSystemAudit(
          tx,
          "system:case-law-citation-key-reopen-drain",
          {
            subject: runId,
            counts: {
              reopenedCitations: page?.reopened ?? 0,
              settledCitations: page?.settled ?? 0,
              drainedKeys: page?.drained ? 1 : 0,
              failedKeys: page === null ? 1 : 0,
            },
          },
        ),
      claimFields: (claim) => ({ "caseLawCitationKeyReopen.id": claim.id }),
    },
    options,
  );

export const drainCaseLawCitationKeyReopensTask =
  createCaseLawCitationKeyReopenDrainTask();
