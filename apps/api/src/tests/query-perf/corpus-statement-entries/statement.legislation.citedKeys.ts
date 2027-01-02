import type { TransactionOf } from "@/api/db/scoped";
import {
  CITED_KEY_LIMIT,
  citedKeysQuery,
} from "@/api/lib/legal-search/legislation-work-names";
import type { LegislationReadTransaction } from "@/api/lib/legislation-public-read-db";
import type { GatedTestDb } from "@/api/tests/gated-test-database";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

import { LEGISLATION_COMMON_NAME } from "../corpus-seed";
import type { CorpusStatementMeasurement } from "../measurement-definition";
import { QUERY_PERF_OWNER_DEADLINES } from "../owner-deadlines";

const measureLegislationCitedKeys = () =>
  ({
    budgetId: "statement.legislation.citedKeys",
    build: (tx: TransactionOf<GatedTestDb>) =>
      // The fixture's transaction supplies the select surface the reader uses.
      citedKeysQuery(asTestRaw<LegislationReadTransaction>(tx), {
        matchKeys: [LEGISLATION_COMMON_NAME],
      }),
    expectedRows: CITED_KEY_LIMIT,
    ownerDeadlineMs:
      QUERY_PERF_OWNER_DEADLINES["statement.legislation.citedKeys"],
  }) as const satisfies CorpusStatementMeasurement;

export default measureLegislationCitedKeys;
