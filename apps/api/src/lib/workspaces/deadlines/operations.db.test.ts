import type { Result } from "better-result";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq, inArray } from "drizzle-orm";

import {
  MATTER_DEADLINE_REFUSAL_CODE,
  type MatterDeadline,
} from "@stll/api-contract/matter-deadlines";
import type { DocumentAst } from "@stll/legal-ast/document-ast";

import type { SafeDb, SafeDbError } from "@/api/db/safe-db";
import {
  entities,
  entityVersions,
  fields,
  legislationDocuments,
  legislationSources,
  matterDeadlines,
  workObligations,
} from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import type { AuditEvent } from "@/api/lib/audit-log";
import { createSafeId, type SafeId, toSafeId } from "@/api/lib/branded-types";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import type {
  LegislationReadDb,
  LegislationReadTransaction,
} from "@/api/lib/legislation-public-read-db";
import { auditRecorderDouble } from "@/api/tests/helpers/audit-recorder-double";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

import {
  confirmMatterDeadline,
  dismissMatterDeadline,
  listMatterDeadlines,
  proposeMatterDeadline,
} from "./operations";
import type { ProposeMatterDeadlineInput } from "./schemas";

// The fixture's document entityA1 in matter wsA1 (org A) has the extracted
// text "extracted text a1" on version entityVersionA1; userB1 belongs only
// to matter wsB1 in org B.
let testDb: TestDatabase;
let ids: TestIds;
const audited: AuditEvent[] = [];
const recordAuditEvent = auditRecorderDouble((events) => {
  audited.push(...events);
});
const legislationDb: LegislationReadDb = async (fn) =>
  await fn(asTestRaw<LegislationReadTransaction>(testDb));
const legislationSourceId = createSafeId<"legislationSource">();

beforeAll(async () => {
  ({ testDb, ids } = await getRlsFixture());
});

afterAll(async () => {
  const rows = await testDb
    .select({ taskEntityId: matterDeadlines.taskEntityId })
    .from(matterDeadlines)
    .where(inArray(matterDeadlines.workspaceId, [ids.wsA1, ids.wsB1]));
  await testDb
    .delete(matterDeadlines)
    .where(inArray(matterDeadlines.workspaceId, [ids.wsA1, ids.wsB1]));
  const tasks = rows.flatMap(({ taskEntityId }) =>
    taskEntityId === null ? [] : [taskEntityId],
  );
  if (tasks.length > 0) {
    await testDb.delete(entities).where(inArray(entities.id, tasks));
  }
  await testDb
    .delete(legislationDocuments)
    .where(eq(legislationDocuments.sourceId, legislationSourceId));
  await testDb
    .delete(legislationSources)
    .where(eq(legislationSources.id, legislationSourceId));
  await releaseRlsFixture();
});

const scopeA = () => ({
  safeDb: asTestRaw<SafeDb>(
    createSafeDb(testDb, [ids.wsA1], ids.orgA, ids.userA1),
  ),
  workspaceId: ids.wsA1,
  organizationId: ids.orgA,
  userId: ids.userA1,
});

const scopeB = () => ({
  safeDb: asTestRaw<SafeDb>(
    createSafeDb(testDb, [ids.wsB1], ids.orgB, ids.userB1),
  ),
  workspaceId: ids.wsB1,
  organizationId: ids.orgB,
  userId: ids.userB1,
});

const appeal = (
  source: ProposeMatterDeadlineInput["source"],
): ProposeMatterDeadlineInput => ({
  label: "Odvolání",
  jurisdiction: "CZ",
  triggerDate: "2026-12-09",
  period: { amount: 15, unit: "day" },
  source,
});

const propose = async (
  scope: ReturnType<typeof scopeA>,
  input: ProposeMatterDeadlineInput,
) =>
  await proposeMatterDeadline({
    ...scope,
    recordAuditEvent,
    legislationDb,
    input,
  });

const deadlineId = (deadline: MatterDeadline) =>
  toSafeId<"matterDeadline">(deadline.id);

const refusal = (result: Result<unknown, HandlerError | SafeDbError>) =>
  result.isErr() && HandlerError.is(result.error)
    ? { status: result.error.status, code: result.error.code }
    : undefined;

const refusalCode = (result: Result<unknown, HandlerError | SafeDbError>) =>
  refusal(result)?.code;

describe("matter deadlines", () => {
  test("a document-sourced proposal records the quote at its span in the version read, and reads back unchanged", async () => {
    const proposed = (
      await propose(
        scopeA(),
        appeal({
          type: "document_excerpt",
          documentId: ids.entityA1,
          quote: "text   a1",
        }),
      )
    ).unwrap();

    expect(proposed.status).toBe("proposed");
    expect(proposed.computation.computedDate).toBe("2026-12-28");
    expect(proposed.computation.shifts.map(({ date }) => date)).toEqual([
      "2026-12-24",
      "2026-12-25",
      "2026-12-26",
      "2026-12-27",
    ]);
    // The quote is stored as the document has it, not as it was typed.
    expect(proposed.source).toEqual({
      type: "document_excerpt",
      document: { type: "available", id: ids.entityA1 },
      version: { type: "available", id: ids.entityVersionA1 },
      quote: "text a1",
      span: { start: 10, end: 17 },
    });
    expect(proposed.provision).toBeNull();
    expect(proposed.proposedByUserId).toBe(ids.userA1);
    expect(proposed.decidedAt).toBeNull();
    expect(proposed.taskId).toBeNull();

    const reloaded = (await listMatterDeadlines(scopeA())).unwrap();
    expect(reloaded.find(({ id }) => id === proposed.id)).toEqual(proposed);
    expect(
      audited.some(
        (event) =>
          event.resourceId === ids.wsA1 &&
          JSON.stringify(event.changes).includes(proposed.id),
      ),
    ).toBe(true);
  });

  test("a quote the document does not hold is refused with the next step", async () => {
    const result = await propose(
      scopeA(),
      appeal({
        type: "document_excerpt",
        documentId: ids.entityA1,
        quote: "lhůta 30 dnů",
      }),
    );
    expect(refusalCode(result)).toBe(
      MATTER_DEADLINE_REFUSAL_CODE.quoteNotFound,
    );
  });

  test("a provision the stored version could not be checked for is refused as unchecked, not missing", async () => {
    await testDb.insert(legislationSources).values({
      id: legislationSourceId,
      adapterKey: "deadline-provisions",
      name: "Deadline provisions",
    });
    const cases = [
      {
        // Read, and the cited provision is not in it.
        documentAst: {
          version: 1,
          source: { system: "test", documentId: "t", webUrl: "", printUrl: "" },
          metadata: {
            caseNumber: null,
            ecli: null,
            court: null,
            decisionDate: null,
            decisionType: null,
            keywords: [],
            statutes: [],
          },
          blocks: [
            {
              id: "p1",
              anchorId: "par_1",
              type: "paragraph",
              inlines: [{ type: "text", text: "§ 1" }],
              plainText: "§ 1",
            },
          ],
        } as const satisfies DocumentAst,
        code: MATTER_DEADLINE_REFUSAL_CODE.provisionNotFound,
      },
      {
        documentAst: asTestRaw<DocumentAst>({
          version: 1,
          blocks: [{ id: "p1", type: "paragraph" }],
        }),
        code: MATTER_DEADLINE_REFUSAL_CODE.provisionUnchecked,
      },
      {
        documentAst: null,
        code: MATTER_DEADLINE_REFUSAL_CODE.provisionUnchecked,
      },
    ];
    for (const [index, { documentAst, code }] of cases.entries()) {
      const eli = `https://example.test/deadline/${index}`;
      await testDb.insert(legislationDocuments).values({
        id: createSafeId<"legislationDocument">(),
        sourceId: legislationSourceId,
        eli,
        title: `Act ${index}`,
        country: "CZE",
        language: "cs",
        versionValidFrom: "2024-01-01",
        documentAst,
      });
      const result = await propose(scopeA(), {
        ...appeal({
          type: "document_excerpt",
          documentId: ids.entityA1,
          quote: "extracted text a1",
        }),
        provision: {
          statuteId: eli,
          provisionId: "par_2",
          version: "2024-01-01",
          jurisdiction: "CZE",
        },
      });
      expect(refusal(result)).toEqual({ status: 422, code });
    }
  });

  test("a matter document whose text is not extracted yet is refused as unavailable, not missing", async () => {
    const entityId = createSafeId<"entity">();
    const versionId = createSafeId<"entityVersion">();
    await testDb.insert(entities).values({
      id: entityId,
      workspaceId: ids.wsA1,
      kind: "document",
      name: "awaiting extraction",
    });
    try {
      await testDb.insert(entityVersions).values({
        id: versionId,
        workspaceId: ids.wsA1,
        entityId,
      });
      await testDb.insert(fields).values({
        id: createSafeId<"field">(),
        workspaceId: ids.wsA1,
        propertyId: ids.filePropertyA1,
        entityVersionId: versionId,
        content: {
          version: 1,
          type: "file",
          id: Bun.randomUUIDv7(),
          fileName: "awaiting-extraction.docx",
          mimeType:
            "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
          sizeBytes: 1024,
          encrypted: false,
          sha256Hex: "c".repeat(64),
          pdfFileId: null,
        },
      });
      await testDb
        .update(entities)
        .set({ currentVersionId: versionId })
        .where(eq(entities.id, entityId));

      const result = await propose(
        scopeA(),
        appeal({
          type: "document_excerpt",
          documentId: entityId,
          quote: "lhůta 15 dnů",
        }),
      );
      expect(refusalCode(result)).toBe(
        MATTER_DEADLINE_REFUSAL_CODE.documentTextUnavailable,
      );
    } finally {
      await testDb
        .update(entities)
        .set({ currentVersionId: null })
        .where(eq(entities.id, entityId));
      await testDb.delete(fields).where(eq(fields.entityVersionId, versionId));
      await testDb
        .delete(entityVersions)
        .where(eq(entityVersions.id, versionId));
      await testDb.delete(entities).where(eq(entities.id, entityId));
    }
  });

  test("a document of another organization's matter cannot be quoted", async () => {
    const result = await propose(
      scopeA(),
      appeal({
        type: "document_excerpt",
        documentId: ids.entityB1,
        quote: "text b1",
      }),
    );
    expect(refusalCode(result)).toBe(
      MATTER_DEADLINE_REFUSAL_CODE.documentNotFound,
    );
  });

  test("a matter's deadlines are invisible and undecidable from another organization", async () => {
    const proposed = (
      await propose(
        scopeA(),
        appeal({
          type: "lawyer_instruction",
          instruction: "Odvolání do 15 dnů od doručení rozsudku.",
        }),
      )
    ).unwrap();

    const seenByB = (await listMatterDeadlines(scopeB())).unwrap();
    expect(seenByB.map(({ id }) => id)).not.toContain(proposed.id);
    // Naming matter A does not help: RLS hides the row inside the query.
    const rows = await scopeB().safeDb(
      async (tx) =>
        await tx
          .select({ id: matterDeadlines.id })
          .from(matterDeadlines)
          .where(eq(matterDeadlines.id, deadlineId(proposed))),
    );
    expect(rows.unwrap()).toEqual([]);
    const dismissed = await dismissMatterDeadline({
      ...scopeB(),
      workspaceId: ids.wsA1,
      recordAuditEvent,
      deadlineId: deadlineId(proposed),
    });
    expect(refusal(dismissed)?.status).toBe(404);

    const stillProposed = (await listMatterDeadlines(scopeA())).unwrap();
    expect(stillProposed.find(({ id }) => id === proposed.id)?.status).toBe(
      "proposed",
    );
  });

  test("confirming files the deadline task with its source, and a decided deadline cannot be decided again", async () => {
    const proposed = (
      await propose(
        scopeA(),
        appeal({
          type: "document_excerpt",
          documentId: ids.entityA1,
          quote: "extracted text",
        }),
      )
    ).unwrap();

    const confirmed = await confirmMatterDeadline({
      ...scopeA(),
      recordAuditEvent,
      deadlineId: deadlineId(proposed),
      taskFeatures: { governedWorkflow: true, legalLists: false },
    });
    const { deadline, taskEntityId } = confirmed.unwrap();
    expect(deadline.status).toBe("confirmed");
    expect(deadline.decidedByUserId).toBe(ids.userA1);
    expect(deadline.decidedAt).not.toBeNull();
    expect(deadline.taskId).toBe(taskEntityId);

    const [task] = await testDb
      .select({
        kind: entities.kind,
        name: entities.name,
        workspaceId: entities.workspaceId,
      })
      .from(entities)
      .where(eq(entities.id, taskEntityId));
    expect(task).toEqual({
      kind: "task",
      name: "Odvolání",
      workspaceId: ids.wsA1,
    });
    const [obligation] = await testDb
      .select({
        hardDeadlineDate: workObligations.hardDeadlineDate,
        sourceType: workObligations.sourceType,
        sourceEntityId: workObligations.sourceEntityId,
      })
      .from(workObligations)
      .where(eq(workObligations.entityId, taskEntityId));
    expect(obligation?.sourceType).toBe("document");
    expect(obligation?.sourceEntityId).toBe(ids.entityA1);
    expect(String(obligation?.hardDeadlineDate)).toContain("2026-12-28");

    const reloaded = (await listMatterDeadlines(scopeA())).unwrap();
    expect(reloaded.find(({ id }) => id === proposed.id)).toEqual(deadline);

    for (const again of [
      await confirmMatterDeadline({
        ...scopeA(),
        recordAuditEvent,
        deadlineId: deadlineId(proposed),
        taskFeatures: { governedWorkflow: true, legalLists: false },
      }),
      await dismissMatterDeadline({
        ...scopeA(),
        recordAuditEvent,
        deadlineId: deadlineId(proposed),
      }),
    ]) {
      expect(refusalCode(again)).toBe(MATTER_DEADLINE_REFUSAL_CODE.notProposed);
    }
    const taskCount = await testDb
      .select({ id: matterDeadlines.id })
      .from(matterDeadlines)
      .where(eq(matterDeadlines.taskEntityId, taskEntityId));
    expect(taskCount).toHaveLength(1);
  });

  test("dismissing keeps the proposal on record and files nothing", async () => {
    const proposed = (
      await propose(
        scopeA(),
        appeal({
          type: "lawyer_instruction",
          instruction: "Lhůta k vyjádření je 15 dnů.",
        }),
      )
    ).unwrap();
    const dismissed = (
      await dismissMatterDeadline({
        ...scopeA(),
        recordAuditEvent,
        deadlineId: deadlineId(proposed),
      })
    ).unwrap();
    expect(dismissed.status).toBe("dismissed");
    expect(dismissed.taskId).toBeNull();
    expect(dismissed.source).toEqual({
      type: "lawyer_instruction",
      instruction: "Lhůta k vyjádření je 15 dnů.",
    });
    const reloaded = (await listMatterDeadlines(scopeA())).unwrap();
    expect(reloaded.find(({ id }) => id === proposed.id)).toEqual(dismissed);
  });

  test("a deadline id from another matter of the same organization is not found", async () => {
    const proposed = (
      await propose(
        scopeA(),
        appeal({ type: "lawyer_instruction", instruction: "15 dnů." }),
      )
    ).unwrap();
    const other: SafeId<"workspace"> = ids.wsA2;
    const result = await dismissMatterDeadline({
      ...scopeA(),
      safeDb: asTestRaw<SafeDb>(
        createSafeDb(testDb, [ids.wsA1, ids.wsA2], ids.orgA, ids.userA1),
      ),
      workspaceId: other,
      recordAuditEvent,
      deadlineId: deadlineId(proposed),
    });
    expect(refusal(result)?.status).toBe(404);
  });
});
