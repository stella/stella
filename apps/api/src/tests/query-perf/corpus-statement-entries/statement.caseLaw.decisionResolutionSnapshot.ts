import { decisionResolutionSnapshotSql } from "@/api/lib/case-law/decision-resolution-write";

import type { CorpusReadBudgetSeed } from "../corpus-seed";
import type { CorpusStatementMeasurement } from "../measurement-definition";
import { QUERY_PERF_OWNER_DEADLINES } from "../owner-deadlines";

const measureDecisionResolutionSnapshot = (seed: CorpusReadBudgetSeed) =>
  ({
    budgetId: "statement.caseLaw.decisionResolutionSnapshot",
    build: () =>
      decisionResolutionSnapshotSql([seed.resolutionSnapshotDecisionId]),
    expectedRows: 1,
    ownerDeadlineMs:
      QUERY_PERF_OWNER_DEADLINES[
        "statement.caseLaw.decisionResolutionSnapshot"
      ],
  }) as const satisfies CorpusStatementMeasurement;

export default measureDecisionResolutionSnapshot;
