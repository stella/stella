/**
 * The table a stored review is downloaded as: the wording of a document from
 * another matter reaches only someone who may open that matter, every download
 * is recorded, and any stored text makes a file a spreadsheet can open.
 */

import { panic } from "better-result";
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import { ZipArchive } from "@stll/docx-core/zip";

import type { SafeDb } from "@/api/db/safe-db";
import {
  auditLogs,
  documentReviewFindings,
  documentReviewReferencePassages,
  documentReviewRuns,
} from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  createAuditRecorder,
} from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { DOCUMENT_REVIEW_RUN_EXECUTOR } from "@/api/lib/document-review/run-contract";
import { SPREADSHEET_EXPORT_LIMITS } from "@/api/lib/views/table-export";
import { changedRows } from "@/api/tests/helpers/changed-rows";
import {
  createTestHandlerContext,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

import exportDocumentReviewRun from "./export-run";

const POSITION_ID = "11111111-1111-4111-8111-1111111111aa";
const DRAFT = "Liability is unlimited.";
/** What the review took from the other matter's document. */
const PRECEDENT = {
  passage: "Liability is capped at the annual fee.",
  comparison: "The precedent caps it at the annual fee.",
  recommendation: "Cap it at the annual fee.",
  proposal: "Liability is capped at the fee of one year.",
};

let database: TestDatabase;
let ids: TestIds;
let runId: SafeId<"documentReviewRun">;

/** A finished review that compared the draft with a document of matter two. */
const seedReview = async (draft: string) => {
  runId = createSafeId<"documentReviewRun">();
  const passage = {
    id: createSafeId<"documentReviewReferencePassage">(),
    workspaceId: ids.wsA2,
    entityId: ids.entityA2,
    fileFieldId: createSafeId<"field">(),
    entityVersionId: ids.entityVersionA2,
    blockId: "reference-1",
  };
  await database.insert(documentReviewReferencePassages).values({
    ...passage,
    organizationId: ids.orgA,
    text: PRECEDENT.passage,
  });
  const reviewed = {
    organizationId: ids.orgA,
    workspaceId: ids.wsA1,
    entityId: ids.entityA1,
    fileFieldId: ids.fileFieldA1,
    entityVersionId: ids.entityVersionA1,
  };
  await database.insert(documentReviewRuns).values({
    ...reviewed,
    id: runId,
    contentSha256: "a".repeat(64),
    basis: {
      playbook: {
        definitionId: null,
        versionId: null,
        provenance: "ephemeral",
        definitionSnapshot: {
          name: "Positions confirmed for this review",
          positions: {
            version: 3,
            items: [
              {
                mode: "graded",
                sourceId: POSITION_ID,
                issue: "Liability cap",
                severity: "medium",
                standard: {
                  source: "reference",
                  termKind: "language",
                  passages: [passage],
                },
                ask: { mode: "auto" },
                enabled: true,
              },
            ],
          },
          scope: null,
        },
      },
      references: [
        {
          workspaceId: ids.wsA2,
          workspaceName: "Precedent matter",
          entityId: ids.entityA2,
          fileFieldId: passage.fileFieldId,
          entityVersionId: ids.entityVersionA2,
          contentSha256: "b".repeat(64),
          name: "Precedent agreement",
        },
      ],
      perspective: { type: "neutral" },
    },
    status: "completed",
    executor: DOCUMENT_REVIEW_RUN_EXECUTOR.WORKER,
    total: 1,
    completed: 1,
    requestedBy: ids.userA1,
    startedAt: new Date("2026-03-02T09:00:00Z"),
    finishedAt: new Date("2026-03-02T09:01:00Z"),
  });
  await database.insert(documentReviewFindings).values({
    ...reviewed,
    id: createSafeId<"documentReviewFinding">(),
    runId,
    positionId: POSITION_ID,
    positionTitle: "Liability cap",
    outcome: "deviation",
    payload: {
      finding: {
        positionId: POSITION_ID,
        issue: "Liability cap",
        severity: "medium",
        standardSource: "reference",
        verdict: "deviation",
        delta: { kind: "language" },
        extracted: null,
        consensus: "single",
        rationale: PRECEDENT.comparison,
        explanation: { type: "comparison", text: PRECEDENT.comparison },
        recommendation: PRECEDENT.recommendation,
        impact: "unknown",
        citations: [{ blockId: "target-1", text: draft }],
        referenceCitations: [
          {
            fileFieldId: passage.fileFieldId,
            passages: [{ id: passage.id, blockId: passage.blockId }],
          },
        ],
        fix: {
          kind: "replaceBlock",
          blockId: "target-1",
          text: PRECEDENT.proposal,
        },
      },
    },
  });
};

// timeout: migrates and seeds the shared test database on a first run.
beforeAll(async () => {
  database = await getTestDb();
}, 120_000);

beforeEach(async () => {
  ids = createTestIds();
  await setupRlsTestData(database, ids);
});

afterAll(async () => {
  await releaseTestDb();
});

type DownloadOptions = {
  format: "csv" | "xlsx";
  /** The matters the reader may open. */
  mayOpen: SafeId<"workspace">[];
  /** The matter the review is asked for in. */
  workspaceId?: SafeId<"workspace">;
};

const download = async ({
  format,
  mayOpen,
  workspaceId = ids.wsA1,
}: DownloadOptions) => {
  const answer: unknown = await exportDocumentReviewRun.handler(
    createTestHandlerContext<
      Parameters<typeof exportDocumentReviewRun.handler>[0]
    >({
      audit: createAuditRecorder({
        organizationId: ids.orgA,
        workspaceId,
        userId: ids.userA1,
        request: new Request("https://api.example.test/v1/document-reviews"),
        server: null,
      }),
      params: { workspaceId, runId },
      query: { format },
      safeDb: asTestRaw<SafeDb>(
        createSafeDb(database, mayOpen, ids.orgA, ids.userA1),
      ),
      scopedDb: NO_DB,
      session: { activeOrganizationId: ids.orgA },
      user: { id: ids.userA1 },
      workspaceId,
    }),
  );
  return answer;
};

const fileOf = (answer: unknown) =>
  answer instanceof Response
    ? answer
    : panic("The review is downloaded", { cause: answer });

test.each([
  { reader: "may open the other matter gets its wording", both: true },
  { reader: "may not open it gets the draft's side only", both: false },
])("a reader who $reader", async ({ both }) => {
  await seedReview(DRAFT);
  const csv = await fileOf(
    await download({
      format: "csv",
      mayOpen: both ? [ids.wsA1, ids.wsA2] : [ids.wsA1],
    }),
  ).text();

  expect(csv).toContain("Liability cap");
  expect(csv).toContain(DRAFT);
  expect(csv).toContain("Deviation");
  expect(
    Object.entries(PRECEDENT)
      .filter(([, words]) => csv.includes(words))
      .map(([part]) => part),
  ).toEqual(both ? Object.keys(PRECEDENT) : []);
  expect(
    await database
      .select({
        action: auditLogs.action,
        resourceType: auditLogs.resourceType,
        userId: auditLogs.userId,
        workspaceId: auditLogs.workspaceId,
        metadata: auditLogs.metadata,
      })
      .from(auditLogs)
      .where(eq(auditLogs.resourceId, runId)),
  ).toMatchObject([
    {
      action: AUDIT_ACTION.DOWNLOAD,
      resourceType: AUDIT_RESOURCE_TYPE.DOCUMENT_REVIEW_RUN,
      userId: ids.userA1,
      workspaceId: ids.wsA1,
      metadata: { format: "csv", rowCount: 1 },
    },
  ]);
});

test("a review is not found in another matter, and nothing is recorded", async () => {
  await seedReview(DRAFT);
  const { changes, result } = await changedRows(database, {
    act: async () =>
      await download({
        format: "csv",
        mayOpen: [ids.wsA1, ids.wsA2],
        workspaceId: ids.wsA2,
      }),
  });
  expect(result).toEqual({
    code: 404,
    response: { message: "Review run not found" },
  });
  expect(changes).toEqual({});
});

test("a wording longer than a cell, with characters no sheet may hold, still makes a sheet", async () => {
  // Characters the database stores and XML forbids.
  const forbidden = ["\u0001", "\u0008", "\u000b", "\u000c", "\u001f"];
  await seedReview(
    forbidden.join("") +
      "x".repeat(SPREADSHEET_EXPORT_LIMITS.cellTextChars + 1),
  );
  const file = fileOf(
    await download({ format: "xlsx", mayOpen: [ids.wsA1, ids.wsA2] }),
  );
  const zip = await ZipArchive.read(await file.arrayBuffer());
  const sheet =
    (await zip.entry("xl/worksheets/sheet1.xml")?.text()) ??
    panic("The workbook has a sheet");

  expect(forbidden.filter((control) => sheet.includes(control))).toEqual([]);
  const cell =
    /<c r="D2"[^>]*><is><t[^>]*>(?<text>[\s\S]*?)<\/t>/u.exec(sheet)?.groups?.[
      "text"
    ] ?? panic("The draft's wording has a cell");
  expect(cell).toHaveLength(SPREADSHEET_EXPORT_LIMITS.cellTextChars);
  expect(cell).toEndWith("x\n[truncated]");
});
