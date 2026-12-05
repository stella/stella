import { expect, test } from "bun:test";

import { DECISION_IDENTIFIER_STORED_MAX_COUNT } from "@stll/legal-ast/decision-identifier";

import { MAX_DECISION_IDENTIFIER_BACKFILL_BATCH_SIZE } from "./decision-identifier-backfill";

const POSTGRESQL_MAX_BIND_PARAMETERS = 65_535;
const RESERVED_BIND_PARAMETERS = 1024;
/** Decision id, type, value and normalized value. */
const BIND_PARAMETERS_PER_IDENTIFIER = 4;
const BIND_PARAMETERS_PER_DECISION = 1;

/** The bind parameters a page binds when every decision stores the cap. */
const bindParametersAtCap = (decisions: number) =>
  decisions *
    (DECISION_IDENTIFIER_STORED_MAX_COUNT * BIND_PARAMETERS_PER_IDENTIFIER +
      BIND_PARAMETERS_PER_DECISION) +
  RESERVED_BIND_PARAMETERS;

test("the largest backfill batch fits the bind-parameter limit with every decision at the stored cap", () => {
  expect(
    bindParametersAtCap(MAX_DECISION_IDENTIFIER_BACKFILL_BATCH_SIZE),
  ).toBeLessThanOrEqual(POSTGRESQL_MAX_BIND_PARAMETERS);
  expect(
    bindParametersAtCap(MAX_DECISION_IDENTIFIER_BACKFILL_BATCH_SIZE + 1),
  ).toBeGreaterThan(POSTGRESQL_MAX_BIND_PARAMETERS);
});
