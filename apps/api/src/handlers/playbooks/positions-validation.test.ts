/**
 * Which playbook positions may be saved: each has its own id and something to
 * grade against, and names only clauses, and versions of them, that the
 * organization stores.
 *
 * Which source documents a position may cite is in `position-sources`.
 */

import { Result } from "better-result";
import { afterAll, beforeAll, expect, test } from "bun:test";

import type { SafeDb } from "@/api/db/safe-db";
import { clauses, clauseVersions } from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import { createSafeId } from "@/api/lib/branded-types";
import type { Position } from "@/api/lib/workflow/playbook-positions";
import {
  assertPositionsValid,
  REFERENCED_CLAUSE_NOT_FOUND,
  REFERENCED_CLAUSE_VERSION_NOT_FOUND,
} from "@/api/lib/workflow/playbook-positions-validation";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

const ids = createTestIds();
/** A clause of the same organization that has a second version. */
const revisedClause = createSafeId<"clause">();

let database: TestDatabase;

// timeout: migrates and seeds the shared test database on a first run.
beforeAll(async () => {
  database = await getTestDb();
  await setupRlsTestData(database, ids);
  const body = [{ text: "The buyer pays within 30 days." }];
  await database.insert(clauses).values({
    id: revisedClause,
    organizationId: ids.orgA,
    title: "Payment",
    body,
    createdBy: ids.userA1,
  });
  await database.insert(clauseVersions).values({
    id: createSafeId<"clauseVersion">(),
    organizationId: ids.orgA,
    clauseId: revisedClause,
    version: 2,
    body,
  });
}, 120_000);

afterAll(async () => {
  await releaseTestDb();
});

type GradedPosition = Extract<Position, { mode: "graded" }>;
type Tiers = Extract<GradedPosition["standard"], { source: "tiers" }>["tiers"];

const RULE = {
  id: "aaaaaaaa-0000-4000-8000-000000000001",
  text: "Czech law governs.",
};

type PositionOptions = Partial<Omit<GradedPosition, "standard">> & {
  tiers?: Partial<Tiers>;
};

/** A position with nothing to grade against, but for what is given. */
const position = ({ tiers, ...rest }: PositionOptions = {}): Position => ({
  mode: "graded",
  sourceId: "11111111-1111-4111-8111-111111111111",
  issue: "Governing law",
  severity: "medium",
  ask: {
    mode: "manual",
    question: "Which law governs?",
    content: { version: 1, type: "text" },
  },
  standard: {
    source: "tiers",
    tiers: {
      acceptable: { rules: [] },
      fallback: { entries: [] },
      notAcceptable: { rules: [] },
      ...tiers,
    },
  },
  enabled: true,
  ...rest,
});

const withIdeal = (ideal: NonNullable<Tiers["acceptable"]["ideal"]>) =>
  position({ tiers: { acceptable: { rules: [], ideal } } });

const validate = async (items: readonly Position[]) =>
  await assertPositionsValid({
    safeDb: asTestRaw<SafeDb>(
      createSafeDb(database, [ids.wsA1], ids.orgA, ids.userA1),
    ),
    organizationId: ids.orgA,
    accessibleWorkspaceIds: [ids.wsA1],
    positions: { version: 3, items: [...items] },
    storedPositions: null,
  });

test.each([
  {
    what: "a rule",
    items: [position({ tiers: { acceptable: { rules: [RULE] } } })],
  },
  {
    what: "a check alone",
    items: [position({ check: { kind: "presence", expectation: "required" } })],
  },
  {
    what: "a preferred wording alone",
    items: [withIdeal({ source: "inline", text: RULE.text })],
  },
  {
    what: "a clause of the organization",
    items: [withIdeal({ source: "clause", clauseId: ids.clauseA })],
  },
  {
    what: "a version that clause has",
    items: [
      withIdeal({
        source: "clause",
        clauseId: revisedClause,
        clauseVersion: 2,
      }),
    ],
  },
])("a position that grades against $what is saved", async ({ items }) => {
  expect((await validate(items)).isOk()).toBe(true);
});

const EMPTY =
  "A graded position must have at least one tier rule, fallback entry, or ideal language";

test.each([
  { what: "with nothing to grade against", items: [position()], reason: EMPTY },
  {
    what: "that shares its id with another",
    items: [
      position({ tiers: { acceptable: { rules: [RULE] } } }),
      position({ tiers: { acceptable: { rules: [RULE] } } }),
    ],
    reason: "Positions must have unique sourceIds",
  },
  {
    what: "whose rule and fallback share an id",
    items: [
      position({
        tiers: {
          acceptable: { rules: [RULE] },
          fallback: { entries: [RULE] },
        },
      }),
    ],
    reason: "Tier rule and fallback entry ids must be unique",
  },
  {
    what: "that lists one source document twice",
    items: [
      position({
        tiers: { acceptable: { rules: [RULE] } },
        sources: [
          { workspaceId: ids.wsA1, entityId: ids.entityA1 },
          { workspaceId: ids.wsA1, entityId: ids.entityA1 },
        ],
      }),
    ],
    reason: "A position must list each source document once",
  },
  {
    what: "that names another organization's clause",
    items: [withIdeal({ source: "clause", clauseId: ids.clauseB })],
    reason: REFERENCED_CLAUSE_NOT_FOUND,
  },
  {
    what: "that names a version only another clause has",
    items: [
      withIdeal({
        source: "clause",
        clauseId: ids.clauseA,
        clauseVersion: 2,
      }),
    ],
    reason: REFERENCED_CLAUSE_VERSION_NOT_FOUND,
  },
])("a position $what is refused", async ({ items, reason }) => {
  const result = await validate(items);
  expect(Result.isError(result) ? result.error : null).toMatchObject({
    message: reason,
    status: 400,
  });
});
