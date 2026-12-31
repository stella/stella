/**
 * What a files-table review run owes the data, exercised against a real
 * PostgreSQL schema because the schema is what enforces it:
 *
 *  - a run per document, pinned to that document's own version and content
 *    hash, and never a second one for a document already under review,
 *  - opening runs writes no columns at all, which is the whole point of the
 *    unprojected run,
 *  - completion runs through the shared finalizer, so a table run inherits the
 *    decisions of the document's previous review exactly as a queued one does,
 *  - deleting a playbook, or the columns it materialized, leaves the recorded
 *    judgment standing.
 */

import { panic } from "better-result";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { and, count, eq, inArray } from "drizzle-orm";

import type { PlaybookRunProjection } from "@stll/api-contract";
import { DOCX_MIME_TYPE, PDF_MIME_TYPE } from "@stll/api-contract/mime-types";

import type { Transaction } from "@/api/db/root";
import type { ScopedDb } from "@/api/db/safe-db";
import {
  documentReviewFindings,
  documentReviewRuns,
  fields,
  playbookDefinitions,
  properties,
  propertyDependencies,
} from "@/api/db/schema";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { openPlaybookRun } from "@/api/lib/document-review/open-playbook-run";
import { DOCUMENT_REVIEW_RUN_EXECUTOR } from "@/api/lib/document-review/run-contract";
import type {
  DocumentReviewFindingPayload,
  PinnedPlaybook,
} from "@/api/lib/document-review/run-contract";
import { finalizeReviewRun } from "@/api/lib/document-review/run-finalize";
import {
  createPlaybookTableRuns,
  PLAYBOOK_RUN_DOCUMENTS_MAX,
} from "@/api/lib/document-review/table-run-create";
import { recordTableRunDocumentRead } from "@/api/lib/document-review/table-run-findings";
import {
  deletePlaybookColumns,
  deletePlaybookPositionColumns,
} from "@/api/lib/properties/delete-playbook-columns";
import type { Position } from "@/api/lib/workflow/playbook-positions";
import { PLAYBOOK_RUN_PROJECTION } from "@/api/lib/workflow/playbook-run-projection";
import { memberScopedDb } from "@/api/tests/helpers/application-role-db";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

setDefaultTimeout(120_000);

let testDb: TestDatabase;
let ids: TestIds;

const seededRunIds: SafeId<"documentReviewRun">[] = [];

/** Runs the code under test as the member, on the application role. */
const asMember = async <T>(fn: (tx: Transaction) => Promise<T>): Promise<T> =>
  await memberScopedDb(testDb, {
    organizationId: ids.orgA,
    workspaceIds: [ids.wsA1],
    userId: ids.userA1,
  })(fn);

// Tracked by kind, because that is what taking them down again requires: a
// verdict column's dependency edge restricts deleting the ASK column it reads.
const seededAskIds: SafeId<"property">[] = [];
const seededVerdictIds: SafeId<"property">[] = [];
const seededPlaybookIds: SafeId<"playbookDefinition">[] = [];

const POSITION_ID = "11111111-1111-4111-8111-111111111111";
/** The fixture's only DOCX document lives in wsA1 and hashes to this. */
const FIXTURE_CONTENT_SHA256 = "a".repeat(64);

/** The generated name of the ON DELETE RESTRICT edge from a dependency row to
 *  the column it reads. Named exactly as the migration created it: a rename
 *  fails this assertion rather than quietly leaving the rule untested. */
const DEPENDS_ON_RESTRICT_FK = "property_dependencies_zmwulDNP36AP_fkey";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const VIOLATION_FIELDS = ["message", "constraint", "detail"] as const;

/** Everything a failure says about which rule it broke, walked through
 *  `cause`, so "some error was thrown" cannot pass as proof. */
const violationText = (error: unknown): string => {
  const parts: string[] = [];
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (isRecord(current) && !seen.has(current)) {
    seen.add(current);
    for (const field of VIOLATION_FIELDS) {
      const value = current[field];
      if (typeof value === "string") {
        parts.push(value);
      }
    }
    current = current["cause"];
  }
  return parts.join(" | ");
};

const rejectionOf = async (operation: Promise<unknown>): Promise<unknown> =>
  await Promise.allSettled([operation]).then(([settlement]): unknown =>
    settlement.status === "fulfilled" ? null : settlement.reason,
  );

const gradedPosition: Position = {
  mode: "graded",
  sourceId: POSITION_ID,
  issue: "Termination notice",
  severity: "high",
  standard: {
    source: "tiers",
    tiers: {
      acceptable: {
        rules: [],
        ideal: { source: "inline", text: "Thirty days' written notice." },
      },
      fallback: { entries: [] },
      notAcceptable: { rules: [] },
    },
  },
  ask: {
    mode: "manual",
    question: "What is the notice period?",
    content: { version: 1, type: "text" },
  },
  enabled: true,
};

const pinnedPlaybook = (
  definitionId: SafeId<"playbookDefinition">,
): PinnedPlaybook => ({
  definitionId,
  versionId: null,
  provenance: "draft",
  definitionSnapshot: {
    name: "Termination review",
    positions: { version: 3, items: [gradedPosition] },
    scope: null,
  },
});

const playbookPayload: DocumentReviewFindingPayload = {
  finding: {
    positionId: POSITION_ID,
    issue: "Termination notice",
    severity: "high",
    standardSource: "tiers",
    verdict: "deviation",
    delta: { kind: "language" },
    extracted: { value: "14 days", text: "14 days" },
    rationale: "The period is shorter than the preferred position.",
    citations: [],
    fix: null,
  },
};

const seedPlaybookDefinition = async (): Promise<
  SafeId<"playbookDefinition">
> => {
  const definitionId = toSafeId<"playbookDefinition">(Bun.randomUUIDv7());
  seededPlaybookIds.push(definitionId);
  await testDb.insert(playbookDefinitions).values({
    id: definitionId,
    organizationId: ids.orgA,
    name: "Termination review",
    positions: { version: 3, items: [gradedPosition] },
  });
  return definitionId;
};

/** The ASK + verdict pair a projected run materializes, wired by the same
 *  dependency edge `materializePlaybookRun` writes. */
const seedMaterializedColumns = async (
  definitionId: SafeId<"playbookDefinition">,
): Promise<{ askId: SafeId<"property">; verdictId: SafeId<"property"> }> => {
  const askId = toSafeId<"property">(Bun.randomUUIDv7());
  const verdictId = toSafeId<"property">(Bun.randomUUIDv7());
  seededAskIds.push(askId);
  seededVerdictIds.push(verdictId);
  await testDb.insert(properties).values([
    {
      id: askId,
      workspaceId: ids.wsA1,
      name: "Termination notice",
      status: "stale",
      content: { version: 1, type: "text" },
      tool: {
        version: 1,
        type: "ai-model",
        prompt: "What is the notice period?",
      },
      playbookSourceId: POSITION_ID,
      playbookDefinitionId: definitionId,
    },
    {
      id: verdictId,
      workspaceId: ids.wsA1,
      name: "Termination notice (verdict)",
      status: "stale",
      content: {
        version: 1,
        type: "single-select",
        options: [{ value: "deviation", color: "red" }],
        fallback: null,
      },
      tool: {
        version: 1,
        type: "playbook-verdict",
        askPropertyId: askId,
        rule: { kind: "positionMatch" },
        severity: "high",
        tiers: { fallbacks: [], acceptableRules: [], notAcceptableRules: [] },
      },
      playbookSourceId: POSITION_ID,
      playbookDefinitionId: definitionId,
    },
  ]);
  await testDb.insert(propertyDependencies).values({
    workspaceId: ids.wsA1,
    propertyId: verdictId,
    dependsOnPropertyId: askId,
    condition: null,
  });
  return { askId, verdictId };
};

const openTableRuns = async (definitionId: SafeId<"playbookDefinition">) => {
  const result = await asMember(
    async (tx) =>
      await createPlaybookTableRuns({
        tx,
        workspaceId: ids.wsA1,
        organizationId: ids.orgA,
        userId: ids.userA1,
        playbook: pinnedPlaybook(definitionId),
        docTypeGate: null,
        projection: "none",
      }),
  );
  for (const run of result.runs) {
    seededRunIds.push(run.runId);
  }
  return result;
};

const seedFinding = async (
  runId: SafeId<"documentReviewRun">,
): Promise<SafeId<"documentReviewFinding">> => {
  const findingId = toSafeId<"documentReviewFinding">(Bun.randomUUIDv7());
  await testDb.insert(documentReviewFindings).values({
    id: findingId,
    organizationId: ids.orgA,
    workspaceId: ids.wsA1,
    runId,
    entityId: ids.entityA1,
    fileFieldId: ids.fileFieldA1,
    entityVersionId: ids.entityVersionA1,
    positionId: POSITION_ID,
    positionTitle: "Termination notice",
    outcome: "deviation",
    payload: playbookPayload,
  });
  return findingId;
};

const propertyCount = async (): Promise<number> => {
  const rows = await testDb
    .select({ value: count() })
    .from(properties)
    .where(eq(properties.workspaceId, ids.wsA1));
  return rows.at(0)?.value ?? 0;
};

/**
 * Take materialized columns down the way the product does, through the helper
 * `materializePlaybookRun` uses. A single statement over both kinds violates
 * the dependency edge's RESTRICT, which is a fact about the schema the fixture
 * has to respect rather than work around.
 */
const removeColumns = async (
  verdictIds: readonly SafeId<"property">[],
  askIds: readonly SafeId<"property">[],
): Promise<void> => {
  await asMember(
    async (tx) =>
      await deletePlaybookColumns({
        tx,
        workspaceId: ids.wsA1,
        verdictIds,
        askIds,
      }),
  );
};

const clearRuns = async (): Promise<void> => {
  if (seededRunIds.length === 0) {
    return;
  }
  await testDb
    .delete(documentReviewRuns)
    .where(inArray(documentReviewRuns.id, seededRunIds));
  seededRunIds.length = 0;
};

beforeAll(async () => {
  const fixture = await getRlsFixture();
  testDb = fixture.testDb;
  ids = fixture.ids;
});

afterAll(async () => {
  try {
    await clearRuns();
    await removeColumns(seededVerdictIds, seededAskIds);
    if (seededPlaybookIds.length > 0) {
      await testDb
        .delete(playbookDefinitions)
        .where(inArray(playbookDefinitions.id, seededPlaybookIds));
    }
  } finally {
    await releaseRlsFixture();
  }
});

describe("opening runs for a files table", () => {
  describe("a document with a second DOCX in a custom file column", () => {
    const customPropertyId = createSafeId<"property">();
    const customFieldId = createSafeId<"field">();

    beforeAll(async () => {
      await testDb
        .update(properties)
        .set({ system: true })
        .where(eq(properties.id, ids.filePropertyA1));
      await testDb.insert(properties).values({
        id: customPropertyId,
        workspaceId: ids.wsA1,
        name: "Signed copy",
        content: { version: 1, type: "file" },
        tool: { version: 1, type: "manual-input" },
        status: "fresh",
      });
      await testDb.insert(fields).values({
        id: customFieldId,
        workspaceId: ids.wsA1,
        propertyId: customPropertyId,
        entityVersionId: ids.entityVersionA1,
        content: {
          version: 1,
          type: "file",
          id: Bun.randomUUIDv7(),
          fileName: "signed.docx",
          mimeType: DOCX_MIME_TYPE,
          sizeBytes: 1024,
          encrypted: false,
          sha256Hex: "c".repeat(64),
          pdfFileId: null,
        },
      });
    });

    afterAll(async () => {
      await testDb.delete(fields).where(eq(fields.id, customFieldId));
      await testDb
        .delete(properties)
        .where(eq(properties.id, customPropertyId));
      await testDb
        .update(properties)
        .set({ system: false })
        .where(eq(properties.id, ids.filePropertyA1));
    });

    const openedFileFieldIds = async (projection: PlaybookRunProjection) => {
      const playbook = pinnedPlaybook(await seedPlaybookDefinition());
      const { runs } = await asMember(
        async (tx) =>
          await createPlaybookTableRuns({
            tx,
            workspaceId: ids.wsA1,
            organizationId: ids.orgA,
            userId: ids.userA1,
            playbook,
            docTypeGate: null,
            projection,
          }),
      );
      seededRunIds.push(...runs.map(({ runId }) => runId));
      const rows = await testDb
        .select({ fileFieldId: documentReviewRuns.fileFieldId })
        .from(documentReviewRuns)
        .where(
          inArray(
            documentReviewRuns.id,
            runs.map(({ runId }) => runId),
          ),
        );
      await clearRuns();
      return rows.map(({ fileFieldId }) => fileFieldId).toSorted();
    };

    afterEach(clearRuns);

    test("an oversized worker review persists no runs and records no execution", async () => {
      const definitionId = await seedPlaybookDefinition();
      const propertyIds = Array.from(
        { length: PLAYBOOK_RUN_DOCUMENTS_MAX },
        () => createSafeId<"property">(),
      );
      const effects: string[] = [];
      try {
        await testDb.insert(properties).values(
          propertyIds.map(
            (id, i) =>
              ({
                id,
                workspaceId: ids.wsA1,
                name: `Attachment ${String(i)}`,
                content: { version: 1, type: "file" },
                tool: { version: 1, type: "manual-input" },
                status: "fresh",
              }) as const,
          ),
        );
        await testDb.insert(fields).values(
          propertyIds.map(
            (propertyId) =>
              ({
                id: createSafeId<"field">(),
                workspaceId: ids.wsA1,
                propertyId,
                entityVersionId: ids.entityVersionA1,
                content: {
                  version: 1,
                  type: "file",
                  id: Bun.randomUUIDv7(),
                  fileName: "attachment.docx",
                  mimeType: DOCX_MIME_TYPE,
                  sizeBytes: 1024,
                  encrypted: false,
                  sha256Hex: "c".repeat(64),
                  pdfFileId: null,
                },
              }) as const,
          ),
        );
        const result = await asMember(
          async (tx) =>
            await openPlaybookRun({
              tx,
              workspaceId: ids.wsA1,
              organizationId: ids.orgA,
              userId: ids.userA1,
              definition: {
                id: definitionId,
                ...pinnedPlaybook(definitionId).definitionSnapshot,
              },
              latestApprovedVersion: null,
              projection: PLAYBOOK_RUN_PROJECTION.NONE,
              recordAuditEvent: async (_tx, event) => {
                for (const row of Array.isArray(event) ? event : [event]) {
                  effects.push(row.action);
                }
              },
            }),
        );
        const persisted = await testDb
          .select({ id: documentReviewRuns.id })
          .from(documentReviewRuns)
          .where(eq(documentReviewRuns.playbookDefinitionId, definitionId));
        seededRunIds.push(...persisted.map(({ id }) => id));
        expect({ runs: persisted.length, effects }).toEqual({
          runs: 0,
          effects: [],
        });
        expect(result).toMatchObject({
          ok: true,
          tableRuns: { runs: [], uncoveredCount: 2 },
        });
      } finally {
        await testDb
          .delete(fields)
          .where(inArray(fields.propertyId, propertyIds));
        await testDb
          .delete(properties)
          .where(inArray(properties.id, propertyIds));
      }
    });

    test("reports the scope of the system file column even when nothing matched", async () => {
      const definitionId = await seedPlaybookDefinition();
      const playbook = pinnedPlaybook(definitionId);
      const run = async (propertyId: SafeId<"property">, label: string) => {
        const result = await asMember(
          async (tx) =>
            await createPlaybookTableRuns({
              tx,
              workspaceId: ids.wsA1,
              organizationId: ids.orgA,
              userId: ids.userA1,
              playbook,
              docTypeGate: {
                propertyId,
                label,
                columnLabels: new Map(),
                types: [],
              },
              projection: PLAYBOOK_RUN_PROJECTION.COLUMNS,
            }),
        );
        seededRunIds.push(...result.runs.map(({ runId }) => runId));
        return result;
      };
      const noRuns = {
        runs: [],
        skippedUnclassifiedCount: 0,
        skippedTypeMismatchCount: 0,
        skippedNotDocxCount: 0,
        skippedActiveCount: 0,
        uncoveredCount: 0,
      };
      expect(await run(ids.propertyA1, "other")).toMatchObject({
        ...noRuns,
        skippedTypeMismatchCount: 1,
      });
      expect(await run(createSafeId<"property">(), "a1")).toMatchObject({
        ...noRuns,
        skippedUnclassifiedCount: 1,
      });
      const matched = await run(ids.propertyA1, "a1");
      expect(matched.runs).toHaveLength(1);
      expect(await run(ids.propertyA1, "a1")).toMatchObject({
        ...noRuns,
        skippedActiveCount: 1,
      });
      const stored = await testDb
        .select({ file: documentReviewRuns.fileFieldId })
        .from(documentReviewRuns)
        .where(eq(documentReviewRuns.playbookDefinitionId, definitionId));
      expect(stored).toEqual([{ file: ids.fileFieldA1 }]);
      const [original] = await testDb
        .select({ content: fields.content })
        .from(fields)
        .where(eq(fields.id, ids.fileFieldA1));
      if (original?.content.type !== "file") {
        panic("Expected the system column to contain the fixture document");
      }
      try {
        await testDb
          .update(fields)
          .set({
            content: {
              ...original.content,
              mimeType: PDF_MIME_TYPE,
              fileName: "agreement-a.pdf",
            },
          })
          .where(eq(fields.id, ids.fileFieldA1));
        expect(await run(ids.propertyA1, "other")).toMatchObject({
          ...noRuns,
          skippedNotDocxCount: 1,
        });
      } finally {
        await testDb
          .update(fields)
          .set(original)
          .where(eq(fields.id, ids.fileFieldA1));
      }
    });

    test("a document classified while the run opens is not yet classified for it", async () => {
      const definitionId = await seedPlaybookDefinition();
      const result = await asMember(async (tx) => {
        // The names are read before the document gets its own.
        const readsNamesEarly = new Proxy(tx, {
          get: (target, key): unknown =>
            key === "selectDistinct"
              ? () => ({
                  from: () => ({ where: () => ({ limit: async () => [] }) }),
                })
              : Reflect.get(target, key, target),
        });
        return await createPlaybookTableRuns({
          tx: readsNamesEarly,
          workspaceId: ids.wsA1,
          organizationId: ids.orgA,
          userId: ids.userA1,
          playbook: pinnedPlaybook(definitionId),
          docTypeGate: {
            propertyId: ids.propertyA1,
            label: "a1",
            columnLabels: new Map(),
            types: [],
          },
          projection: PLAYBOOK_RUN_PROJECTION.COLUMNS,
        });
      });
      expect(result).toMatchObject({
        runs: [],
        skippedUnclassifiedCount: 1,
        skippedTypeMismatchCount: 0,
      });
    });

    test("a column run opens only for the file the columns read", async () => {
      expect(await openedFileFieldIds(PLAYBOOK_RUN_PROJECTION.COLUMNS)).toEqual(
        [ids.fileFieldA1],
      );
    });

    test("a worker run still opens for each file", async () => {
      expect(await openedFileFieldIds(PLAYBOOK_RUN_PROJECTION.NONE)).toEqual(
        [ids.fileFieldA1, customFieldId].toSorted(),
      );
    });
  });

  test("pins one run per document and materializes no columns", async () => {
    const definitionId = await seedPlaybookDefinition();
    const before = await propertyCount();

    const opened = await openTableRuns(definitionId);

    expect(opened.runs).toHaveLength(1);
    expect(opened.expectedFindingCount).toBe(1);
    expect(opened.uncoveredCount).toBe(0);

    const rows = await testDb
      .select({
        entityId: documentReviewRuns.entityId,
        entityVersionId: documentReviewRuns.entityVersionId,
        fileFieldId: documentReviewRuns.fileFieldId,
        contentSha256: documentReviewRuns.contentSha256,
        playbookDefinitionId: documentReviewRuns.playbookDefinitionId,
        status: documentReviewRuns.status,
        executor: documentReviewRuns.executor,
        total: documentReviewRuns.total,
      })
      .from(documentReviewRuns)
      .where(inArray(documentReviewRuns.id, seededRunIds));

    expect(rows).toEqual([
      {
        entityId: ids.entityA1,
        entityVersionId: ids.entityVersionA1,
        fileFieldId: ids.fileFieldA1,
        contentSha256: FIXTURE_CONTENT_SHA256,
        playbookDefinitionId: definitionId,
        // Unprojected: the review queue owns it, so it waits to be claimed.
        status: "queued",
        executor: "worker",
        total: 1,
      },
    ]);
    // The point of an unprojected run: not one column against the workspace's
    // column budget.
    expect(await propertyCount()).toBe(before);

    // A document already under review is left alone rather than reviewed twice.
    const second = await asMember(
      async (tx) =>
        await createPlaybookTableRuns({
          tx,
          workspaceId: ids.wsA1,
          organizationId: ids.orgA,
          userId: ids.userA1,
          playbook: pinnedPlaybook(definitionId),
          docTypeGate: null,
          projection: "none",
        }),
    );
    expect(second.runs).toEqual([]);
    expect(second.skippedActiveCount).toBe(1);

    await clearRuns();
  });

  test("a completed run hands its decisions to the next one", async () => {
    const definitionId = await seedPlaybookDefinition();

    const first = await openTableRuns(definitionId);
    const firstRunId = first.runs.at(0)?.runId;
    expect(firstRunId).toBeDefined();
    if (firstRunId === undefined) {
      return;
    }
    await testDb
      .update(documentReviewRuns)
      .set({
        status: "running",
        startedAt: new Date("2026-04-30T09:00:00.000Z"),
      })
      .where(eq(documentReviewRuns.id, firstRunId));
    await seedFinding(firstRunId);

    const finalized = await asMember(
      async (tx) =>
        await finalizeReviewRun({
          tx,
          workspaceId: ids.wsA1,
          runId: firstRunId,
          entityId: ids.entityA1,
          fileFieldId: ids.fileFieldA1,
          executor: DOCUMENT_REVIEW_RUN_EXECUTOR.TABLE,
          expectedFindingCount: 1,
        }),
    );
    expect(finalized).toEqual({
      type: "completed",
      committed: 1,
      carried: 0,
      staged: 0,
      skippedForPendingLimit: 0,
      skippedForUnreadableReference: 0,
      refused: [],
    });

    const decidedAt = new Date("2026-04-30T09:05:00.000Z");
    await testDb
      .update(documentReviewFindings)
      .set({ decision: "accepted", decidedBy: ids.userA1, decidedAt })
      .where(eq(documentReviewFindings.runId, firstRunId));

    // The re-run repeats the same judgment about the same evidence, so the
    // reading a lawyer already did moves onto it — through the one finalizer
    // both producers call.
    const second = await openTableRuns(definitionId);
    const secondRunId = second.runs.at(0)?.runId;
    expect(secondRunId).toBeDefined();
    if (secondRunId === undefined) {
      return;
    }
    await testDb
      .update(documentReviewRuns)
      .set({
        status: "running",
        startedAt: new Date("2026-04-30T09:10:00.000Z"),
      })
      .where(eq(documentReviewRuns.id, secondRunId));
    await seedFinding(secondRunId);

    const refinalized = await asMember(
      async (tx) =>
        await finalizeReviewRun({
          tx,
          workspaceId: ids.wsA1,
          runId: secondRunId,
          entityId: ids.entityA1,
          fileFieldId: ids.fileFieldA1,
          executor: DOCUMENT_REVIEW_RUN_EXECUTOR.TABLE,
          expectedFindingCount: 1,
        }),
    );
    expect(refinalized).toEqual({
      type: "completed",
      committed: 1,
      carried: 1,
      staged: 0,
      skippedForPendingLimit: 0,
      skippedForUnreadableReference: 0,
      refused: [],
    });

    const carried = await testDb
      .select({
        decision: documentReviewFindings.decision,
        decidedBy: documentReviewFindings.decidedBy,
      })
      .from(documentReviewFindings)
      .where(eq(documentReviewFindings.runId, secondRunId));
    expect(carried).toEqual([{ decision: "accepted", decidedBy: ids.userA1 }]);

    await clearRuns();
  });
});

describe("telling a table run how its document was read", () => {
  const scopedDb: ScopedDb = asMember;
  const source = (charactersWithheld: number) => ({
    fileFieldId: ids.fileFieldA1,
    passagesCut: 1,
    charactersWithheld,
    charactersTotal: 1000,
  });
  const openRun = async () => {
    const definitionId = await seedPlaybookDefinition();
    const { askId } = await seedMaterializedColumns(definitionId);
    const opened = await openTableRuns(definitionId);
    const runId = opened.runs.at(0)?.runId ?? panic("No run was opened");
    await testDb
      .update(documentReviewRuns)
      .set({
        executor: DOCUMENT_REVIEW_RUN_EXECUTOR.TABLE,
        status: "running",
      })
      .where(eq(documentReviewRuns.id, runId));
    const read = async () =>
      (
        await testDb
          .select({
            status: documentReviewRuns.status,
            errorCode: documentReviewRuns.errorCode,
            withheldSources: documentReviewRuns.withheldSources,
          })
          .from(documentReviewRuns)
          .where(eq(documentReviewRuns.id, runId))
      ).at(0);
    const [pinned] = await testDb
      .select({ entityVersionId: documentReviewRuns.entityVersionId })
      .from(documentReviewRuns)
      .where(eq(documentReviewRuns.id, runId));
    const batch: BatchRead = {
      entityVersionId: pinned?.entityVersionId ?? panic("No pinned version"),
      propertyIds: [askId],
    };
    return { read, batch };
  };
  type BatchRead = Pick<
    Parameters<typeof recordTableRunDocumentRead>[0],
    "entityVersionId" | "propertyIds"
  >;
  const report = async (
    batch: BatchRead,
    read: Parameters<typeof recordTableRunDocumentRead>[0]["read"],
  ) =>
    await recordTableRunDocumentRead({
      scopedDb,
      workspaceId: ids.wsA1,
      entityId: ids.entityA1,
      ...batch,
      read,
    });

  afterEach(clearRuns);

  test("a later batch repeats a file's record instead of adding to it", async () => {
    const { read, batch } = await openRun();

    await report(batch, { type: "cut", withheld: [source(100)] });
    await report(batch, { type: "cut", withheld: [source(200)] });

    expect(await read()).toMatchObject({
      withheldSources: [source(200)],
    });
  });

  test("a document too large fails the run with its own code", async () => {
    const { read, batch } = await openRun();

    await report(batch, { type: "tooLarge" });

    expect(await read()).toMatchObject({
      status: "failed",
      errorCode: "document_too_large",
    });
  });

  test("a batch for a column outside the run leaves the run alone", async () => {
    const { read, batch } = await openRun();

    await report(
      { ...batch, propertyIds: [toSafeId<"property">(Bun.randomUUIDv7())] },
      { type: "tooLarge" },
    );

    expect(await read()).toMatchObject({ status: "running", errorCode: null });
  });

  test("a batch that read another version leaves the run alone", async () => {
    const { read, batch } = await openRun();

    await report(
      {
        ...batch,
        entityVersionId: toSafeId<"entityVersion">(Bun.randomUUIDv7()),
      },
      { type: "tooLarge" },
    );

    expect(await read()).toMatchObject({ status: "running", errorCode: null });
  });

  test("a cut records only the file the run reviews", async () => {
    const { read, batch } = await openRun();
    const otherFile = {
      ...source(900),
      fileFieldId: Bun.randomUUIDv7(),
    };

    await report(batch, { type: "cut", withheld: [otherFile, source(100)] });
    expect(await read()).toMatchObject({ withheldSources: [source(100)] });

    await report(batch, { type: "cut", withheld: [otherFile] });
    expect(await read()).toMatchObject({ withheldSources: [source(100)] });
  });
});

describe("deleting what a review was measured against", () => {
  test("deleting one visible playbook result removes its ASK and verdict rows", async () => {
    const definitionId = await seedPlaybookDefinition();
    const { askId, verdictId } = await seedMaterializedColumns(definitionId);

    await asMember(
      async (tx) =>
        await deletePlaybookPositionColumns({
          tx,
          workspaceId: ids.wsA1,
          playbookSourceId: POSITION_ID,
        }),
    );

    const remaining = await testDb
      .select({ id: properties.id })
      .from(properties)
      .where(inArray(properties.id, [askId, verdictId]));
    expect(remaining).toEqual([]);
  });

  test("deleting the playbook orphans its columns and keeps the findings", async () => {
    const definitionId = await seedPlaybookDefinition();
    const { askId, verdictId } = await seedMaterializedColumns(definitionId);
    const opened = await openTableRuns(definitionId);
    const runId = opened.runs.at(0)?.runId;
    expect(runId).toBeDefined();
    if (runId === undefined) {
      return;
    }
    const findingId = await seedFinding(runId);

    await testDb
      .delete(playbookDefinitions)
      .where(eq(playbookDefinitions.id, definitionId));

    const columns = await testDb
      .select({
        id: properties.id,
        playbookDefinitionId: properties.playbookDefinitionId,
        playbookSourceId: properties.playbookSourceId,
      })
      .from(properties)
      .where(inArray(properties.id, [askId, verdictId]));
    expect(columns).toHaveLength(2);
    // Orphaned, not dropped: the reference nulls, and the sourceId that lets a
    // recreated playbook re-adopt the column survives.
    expect(
      columns.every((column) => column.playbookDefinitionId === null),
    ).toBe(true);
    expect(
      columns.every((column) => column.playbookSourceId === POSITION_ID),
    ).toBe(true);

    const findings = await testDb
      .select({ id: documentReviewFindings.id })
      .from(documentReviewFindings)
      .where(eq(documentReviewFindings.id, findingId));
    expect(findings).toEqual([{ id: findingId }]);

    await clearRuns();
  });

  test("deleting the columns keeps the findings, and honors the dependency edge", async () => {
    const definitionId = await seedPlaybookDefinition();
    const { askId, verdictId } = await seedMaterializedColumns(definitionId);
    const opened = await openTableRuns(definitionId);
    const runId = opened.runs.at(0)?.runId;
    expect(runId).toBeDefined();
    if (runId === undefined) {
      return;
    }
    const findingId = await seedFinding(runId);

    // The verdict column reads the ASK column, so the ASK cannot go first.
    // This is the rule `handlers/properties/delete.ts` answers 400 for when a
    // reviewer tries to delete one column on its own.
    expect(
      violationText(await rejectionOf(removeColumns([], [askId]))),
    ).toContain(DEPENDS_ON_RESTRICT_FK);

    // Taken down through the same helper `materializePlaybookRun` uses, so the
    // fixture cannot drift from the order the product deletes in.
    await removeColumns([verdictId], [askId]);

    const remaining = await testDb
      .select({ id: properties.id })
      .from(properties)
      .where(inArray(properties.id, [askId, verdictId]));
    expect(remaining).toEqual([]);

    // The judgment never referenced a column, so losing both leaves it whole.
    const findings = await testDb
      .select({
        id: documentReviewFindings.id,
        outcome: documentReviewFindings.outcome,
        payload: documentReviewFindings.payload,
      })
      .from(documentReviewFindings)
      .where(
        and(
          eq(documentReviewFindings.id, findingId),
          eq(documentReviewFindings.workspaceId, ids.wsA1),
        ),
      );
    expect(findings).toEqual([
      { id: findingId, outcome: "deviation", payload: playbookPayload },
    ]);

    await clearRuns();
  });
});
