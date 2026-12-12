import { loadCitationCourtWeightEntries } from "@/api/lib/case-law/citation-authority";
import {
  claimNextHostReopen,
  drainHostReopenPage,
  recordHostReopenFailure,
  releaseHostReopenClaim,
} from "@/api/lib/case-law/citation-host-reopen-drain";
import { SCHEDULER_BACKFILL_IDS } from "@/api/lib/scheduler/backfill-config";
import { recordSystemAudit } from "@/api/lib/system-audit/record";

import {
  type CitationReopenDrainOptions,
  createCitationReopenDrainTask,
} from "./case-law-citation-reopen-drain";

export const DRAIN_CASE_LAW_CITATION_HOST_REOPENS_TASK =
  "caseLaw.drainCitationHostReopens" as const;

export const createCaseLawCitationHostReopenDrainTask = (
  options?: CitationReopenDrainOptions,
) =>
  createCitationReopenDrainTask(
    {
      name: SCHEDULER_BACKFILL_IDS.citationHostReopens,
      kind: "host",
      claim: claimNextHostReopen,
      release: releaseHostReopenClaim,
      recordFailure: recordHostReopenFailure,
      prepareDrain: async () => {
        const courtWeightEntries = await loadCitationCourtWeightEntries();
        return async (tx, claim, { size }) =>
          await drainHostReopenPage(tx, claim, { size, courtWeightEntries });
      },
      audit: async (tx, runId, page) =>
        await recordSystemAudit(
          tx,
          "system:case-law-citation-host-reopen-drain",
          {
            subject: runId,
            counts: {
              reopenedCitations: page?.reopened ?? 0,
              settledCitations: page?.settled ?? 0,
              drainedHosts: page?.drained ? 1 : 0,
              failedHosts: page === null ? 1 : 0,
            },
          },
        ),
      claimFields: (claim) => ({
        "caseLawCitationHostReopen.host": claim.host,
      }),
    },
    options,
  );

export const drainCaseLawCitationHostReopensTask =
  createCaseLawCitationHostReopenDrainTask();
