import { Result } from "better-result";
import { describe, expect, test } from "bun:test";

import type { Transaction } from "@/api/db/root";
import { toSafeId } from "@/api/lib/branded-types";
import type {
  PlaybookPositions,
  Position,
} from "@/api/lib/workflow/playbook-positions";
import { assertPositionsValid } from "@/api/lib/workflow/playbook-positions-validation";
import { transactionDouble } from "@/api/tests/helpers/test-transaction";
import { createScopedDbMock } from "@/api/tests/scoped-db-mock";

const ORGANIZATION_ID = toSafeId<"organization">("org_1");

const textContent = { version: 1, type: "text" } as const;

// A tx whose clause existence query resolves to `rows` (select→from→where).
const clauseTx = (rows: { id: string }[]): Transaction =>
  transactionDouble({
    select: () => clauseTx(rows),
    from: () => clauseTx(rows),
    where: async () => rows,
  });

// A tx that fails if any DB call is made; the pure invariants must short-circuit
// before touching the database.
const noDbTx: Transaction = transactionDouble({
  select: () => {
    throw new Error("unexpected DB access");
  },
});

type GradedPosition = Extract<Position, { mode: "graded" }>;

const gradedPosition = (
  overrides: Partial<GradedPosition> = {},
): GradedPosition => ({
  mode: "graded",
  sourceId: "11111111-1111-4111-8111-111111111111",
  issue: "Governing law",
  severity: "medium",
  ask: { mode: "manual", question: "Q", content: textContent },
  standard: {
    source: "tiers",
    tiers: {
      acceptable: {
        rules: [{ id: "aaaaaaaa-0000-4000-8000-000000000001", text: "Rule" }],
      },
      fallback: { entries: [] },
      notAcceptable: { rules: [] },
    },
  },
  enabled: true,
  ...overrides,
});

const container = (items: Position[]): PlaybookPositions => ({
  version: 3,
  items,
});

const validate = async (tx: Transaction, positions: PlaybookPositions) =>
  await assertPositionsValid({
    safeDb: createScopedDbMock(tx).safeDb,
    organizationId: ORGANIZATION_ID,
    accessibleWorkspaceIds: [],
    positions,
    storedPositions: null,
  });

describe("assertPositionsValid", () => {
  test("rejects duplicate sourceIds", async () => {
    const result = await validate(
      noDbTx,
      container([gradedPosition(), gradedPosition()]),
    );
    expect(Result.isError(result)).toBe(true);
  });

  test("rejects a graded position with empty tiers, no ideal, and no check", async () => {
    const result = await validate(
      noDbTx,
      container([
        gradedPosition({
          standard: {
            source: "tiers",
            tiers: {
              acceptable: { rules: [] },
              fallback: { entries: [] },
              notAcceptable: { rules: [] },
            },
          },
        }),
      ]),
    );
    expect(Result.isError(result)).toBe(true);
  });

  test("accepts a check-only graded position with empty tiers", async () => {
    const result = await validate(
      noDbTx,
      container([
        gradedPosition({
          standard: {
            source: "tiers",
            tiers: {
              acceptable: { rules: [] },
              fallback: { entries: [] },
              notAcceptable: { rules: [] },
            },
          },
          check: { kind: "presence", expectation: "required" },
        }),
      ]),
    );
    expect(Result.isOk(result)).toBe(true);
  });

  test("accepts a graded position whose only signal is ideal language", async () => {
    const result = await validate(
      noDbTx,
      container([
        gradedPosition({
          standard: {
            source: "tiers",
            tiers: {
              acceptable: {
                rules: [],
                ideal: { source: "inline", text: "X" },
              },
              fallback: { entries: [] },
              notAcceptable: { rules: [] },
            },
          },
        }),
      ]),
    );
    expect(Result.isOk(result)).toBe(true);
  });

  test("rejects duplicate rule/entry ids within a position", async () => {
    const duplicateId = "aaaaaaaa-0000-4000-8000-000000000009";
    const result = await validate(
      noDbTx,
      container([
        gradedPosition({
          standard: {
            source: "tiers",
            tiers: {
              acceptable: { rules: [{ id: duplicateId, text: "A" }] },
              fallback: { entries: [{ id: duplicateId, text: "B" }] },
              notAcceptable: { rules: [] },
            },
          },
        }),
      ]),
    );
    expect(Result.isError(result)).toBe(true);
  });

  test("rejects a clause ideal that does not resolve in the organization", async () => {
    const result = await validate(
      clauseTx([]),
      container([
        gradedPosition({
          standard: {
            source: "tiers",
            tiers: {
              acceptable: {
                rules: [],
                ideal: {
                  source: "clause",
                  clauseId: "cccccccc-0000-4000-8000-000000000001",
                },
              },
              fallback: { entries: [] },
              notAcceptable: { rules: [] },
            },
          },
        }),
      ]),
    );
    expect(Result.isError(result)).toBe(true);
  });

  test("accepts a clause ideal that resolves in the organization", async () => {
    const clauseId = "cccccccc-0000-4000-8000-000000000001";
    const result = await validate(
      clauseTx([{ id: clauseId }]),
      container([
        gradedPosition({
          standard: {
            source: "tiers",
            tiers: {
              acceptable: {
                rules: [],
                ideal: { source: "clause", clauseId },
              },
              fallback: { entries: [] },
              notAcceptable: { rules: [] },
            },
          },
        }),
      ]),
    );
    expect(Result.isOk(result)).toBe(true);
  });

  test("rejects a position that lists the same source document twice", async () => {
    const source = {
      workspaceId: "dddddddd-0000-4000-8000-000000000001",
      entityId: "eeeeeeee-0000-4000-8000-000000000001",
    };
    const result = await validate(
      noDbTx,
      container([gradedPosition({ sources: [source, source] })]),
    );
    expect(Result.isError(result) ? result.error : null).toMatchObject({
      status: 400,
    });
  });

  test("carries a stored source without reading the database", async () => {
    const positions = container([
      gradedPosition({
        sources: [
          {
            workspaceId: "dddddddd-0000-4000-8000-000000000001",
            entityId: "eeeeeeee-0000-4000-8000-000000000001",
          },
        ],
      }),
    ]);
    const result = await assertPositionsValid({
      safeDb: createScopedDbMock(noDbTx).safeDb,
      organizationId: ORGANIZATION_ID,
      accessibleWorkspaceIds: [],
      positions,
      storedPositions: positions,
    });
    expect(Result.isOk(result)).toBe(true);
  });
});
