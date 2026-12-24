import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";

import { rejectionOf } from "@stll/property-testing/rejection";

import {
  documentCitations,
  entityVersions,
  extractedContent,
} from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import { isPgConstraintError, isPgError, PG_ERROR } from "@/api/lib/pg-error";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";

let fixture: Awaited<ReturnType<typeof getRlsFixture>>;
const version = createSafeId<"entityVersion">();
const rawText = "ECLI:EU:C:2014:317";
const occurrence = () =>
  ({
    organizationId: fixture.ids.orgA,
    workspaceId: fixture.ids.wsA1,
    entityId: fixture.ids.entityA1,
    entityVersionId: version,
    ordinal: 0,
    start: 0,
    end: rawText.length,
    rawText,
    extractedAt: new Date("2026-12-01T12:00:00Z"),
    kind: "decision",
    identifier: { type: "ecli", value: rawText },
    resolution: "unresolved",
  }) as const satisfies typeof documentCitations.$inferInsert;

beforeAll(async () => {
  fixture = await getRlsFixture();
  const { testDb, ids } = fixture;
  await testDb.insert(entityVersions).values({
    id: version,
    entityId: ids.entityA1,
    workspaceId: ids.wsA1,
    versionNumber: 2,
  });
});

afterAll(async () => {
  await fixture.testDb
    .delete(entityVersions)
    .where(eq(entityVersions.id, version));
  await releaseRlsFixture();
});

test("the request role can read a citation only in its matter and cannot forge an occurrence", async () => {
  const { testDb, scopedQuery, ids } = fixture;
  await testDb.insert(documentCitations).values(occurrence());
  const read = async (
    organizationId: typeof ids.orgA,
    workspaceId: typeof ids.wsA1,
  ) =>
    await scopedQuery(
      [workspaceId],
      organizationId,
      async (tx) =>
        await tx
          .select({ rawText: documentCitations.rawText })
          .from(documentCitations)
          .where(eq(documentCitations.entityVersionId, version)),
    );
  expect(await read(ids.orgA, ids.wsA1)).toEqual([{ rawText }]);
  expect(await read(ids.orgA, ids.wsA2)).toEqual([]);
  expect(await read(ids.orgB, ids.wsA1)).toEqual([]);
  const denied = await rejectionOf(
    scopedQuery(
      [ids.wsA1],
      ids.orgA,
      async (tx) =>
        await tx
          .insert(documentCitations)
          .values({ ...occurrence(), ordinal: 1 }),
    ),
  );
  expect(isPgError(denied, PG_ERROR.INSUFFICIENT_PRIVILEGE)).toBe(true);
});

test("each occurrence is bound to its version, matter and organization", async () => {
  const { testDb, ids } = fixture;
  for (const [change, name] of [
    [
      { entityVersionId: ids.entityVersionA2 },
      "document_citations_version_entity_workspace_fk",
    ],
    [
      { organizationId: ids.orgB },
      "document_citations_workspace_organization_fk",
    ],
  ] as const) {
    const error = await rejectionOf(
      testDb
        .insert(documentCitations)
        .values({ ...occurrence(), ordinal: 2, ...change })
        .execute(),
    );
    expect(
      isPgConstraintError(error, PG_ERROR.FOREIGN_KEY_VIOLATION, name),
    ).toBe(true);
  }
});

test("invalid locations and mismatched reference or resolution shapes are rejected", async () => {
  for (const [change, name] of [
    [{ end: 0 }, "location"],
    [{ page: 0 }, "location"],
    [{ rawText: "x".repeat(501) }, "location"],
    [{ kind: "provision" }, "reference"],
    [{ identifier: null }, "reference"],
    [{ resolution: "resolved" }, "resolution"],
    [
      {
        resolution: "not_checked",
        decisionId: createSafeId<"caseLawDecision">(),
      },
      "resolution",
    ],
    [
      {
        resolution: "resolved",
        legislationDocumentId: createSafeId<"legislationDocument">(),
      },
      "resolution",
    ],
  ] as const) {
    const error = await rejectionOf(
      fixture.testDb
        .insert(documentCitations)
        .values({ ...occurrence(), ordinal: 3, ...change })
        .execute(),
    );
    expect(
      isPgConstraintError(
        error,
        PG_ERROR.CHECK_VIOLATION,
        `document_citations_${name}_check`,
      ),
    ).toBe(true);
  }
});

test("a new extraction hides prior occurrences even one microsecond apart, and deleting the version removes both", async () => {
  const { ids, testDb, scopedQuery } = fixture;
  const entityVersionId = createSafeId<"entityVersion">();
  await testDb.insert(entityVersions).values({
    id: entityVersionId,
    entityId: ids.entityA1,
    workspaceId: ids.wsA1,
    versionNumber: 3,
  });
  const timestamp = sql`(SELECT ${extractedContent.extractedAt} FROM ${extractedContent} WHERE ${extractedContent.entityId} = ${ids.entityA1})`;
  const count = async () =>
    await testDb.$count(
      documentCitations,
      eq(documentCitations.entityVersionId, entityVersionId),
    );
  try {
    await testDb.insert(documentCitations).values([
      { ...occurrence(), entityVersionId, extractedAt: timestamp },
      {
        ...occurrence(),
        entityVersionId,
        ordinal: 1,
        extractedAt: sql`${timestamp} - interval '1 microsecond'`,
      },
    ]);
    expect(await count()).toBe(2);
    const current = await scopedQuery(
      [ids.wsA1],
      ids.orgA,
      async (tx) =>
        await tx.query.extractedContent.findFirst({
          where: { entityId: { eq: ids.entityA1 } },
          columns: { entityId: true },
          with: {
            citations: { columns: { entityVersionId: true, ordinal: true } },
          },
        }),
    );
    expect(current?.citations).toEqual([{ entityVersionId, ordinal: 0 }]);
  } finally {
    await testDb
      .delete(entityVersions)
      .where(eq(entityVersions.id, entityVersionId));
  }
  expect(await count()).toBe(0);
});
