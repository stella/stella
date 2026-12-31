import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import type { SafeDb } from "@/api/db/safe-db";
import {
  entities,
  entityVersions,
  fields,
  properties,
  workspaces,
} from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import listFiles from "@/api/handlers/entities/files/list";
import listFolders from "@/api/handlers/entities/folders/list";
import readEntities from "@/api/handlers/entities/list";
import readEntitiesWindow from "@/api/handlers/entities/window/list";
import { createSafeId } from "@/api/lib/branded-types";
import {
  createTestHandlerContext,
  NO_AUDIT,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

const ids = createTestIds();
const matterId = createSafeId<"workspace">();
const filePropertyId = createSafeId<"property">();
const CREATED_AT = "2026-01-01T00:00:00.000Z";
const UPLOADED_AT = "2026-03-01T09:00:00.000Z";

// The rows share one moment, so only their ids, minted in order, tell the
// pages apart.
const pleadings = createSafeId<"entity">();
const evidence = createSafeId<"entity">();
const drafts = createSafeId<"entity">();
const contract = createSafeId<"entity">();
const notes = createSafeId<"entity">();
const task = createSafeId<"entity">();
const contractField = createSafeId<"field">();
const notesField = createSafeId<"field">();

let database: TestDatabase;

const fileContent = (fileName: string) => ({
  version: 1 as const,
  type: "file" as const,
  id: Bun.randomUUIDv7(),
  fileName,
  mimeType: "application/pdf",
  sizeBytes: 42,
  encrypted: false,
  sha256Hex: "a".repeat(64),
  pdfFileId: null,
});

// timeout: migrates and seeds the shared test database on a first run.
beforeAll(async () => {
  database = await getTestDb();
  await setupRlsTestData(database, ids);
  await database.insert(workspaces).values({
    id: matterId,
    organizationId: ids.orgA,
    name: "Organized matter",
    reference: matterId,
  });
  await database.insert(properties).values({
    id: filePropertyId,
    workspaceId: matterId,
    name: "File",
    status: "fresh",
    content: { version: 1, type: "file" },
    tool: { version: 1, type: "manual-input" },
  });
  const rows = [
    { id: pleadings, kind: "folder", name: "Pleadings" },
    { id: evidence, kind: "folder", name: "Evidence", parentId: pleadings },
    { id: drafts, kind: "folder", name: "Drafts" },
    { id: contract, kind: "document", name: "Contract", parentId: drafts },
    { id: notes, kind: "document", name: "Notes" },
    { id: task, kind: "task", name: "Call the client" },
  ] as const;
  await database.insert(entities).values(
    rows.map((row) => ({
      ...row,
      workspaceId: matterId,
      createdAt: new Date(CREATED_AT),
    })),
  );
  for (const { id } of rows) {
    const versionId = createSafeId<"entityVersion">();
    await database.insert(entityVersions).values({
      id: versionId,
      workspaceId: matterId,
      entityId: id,
      createdAt: new Date(UPLOADED_AT),
    });
    await database
      .update(entities)
      .set({ currentVersionId: versionId, updatedAt: new Date(CREATED_AT) })
      .where(eq(entities.id, id));
    if (id === contract || id === notes) {
      await database.insert(fields).values({
        id: id === contract ? contractField : notesField,
        workspaceId: matterId,
        entityVersionId: versionId,
        propertyId: filePropertyId,
        content: fileContent(id === contract ? "Contract.pdf" : "Notes.pdf"),
      });
    }
  }
}, 120_000);

afterAll(async () => {
  await releaseTestDb();
});

const caller = () => ({
  audit: NO_AUDIT,
  safeDb: asTestRaw<SafeDb>(
    createSafeDb(database, [matterId, ids.wsA1], ids.orgA, ids.userA1),
  ),
  scopedDb: NO_DB,
  session: { activeOrganizationId: ids.orgA },
  user: { id: ids.userA1 },
  workspaceId: matterId,
});

/** Every page of a list, one after the other; a refusal ends as it came. */
const pagesOf = async (
  limit: number,
  read: (page: {
    cursor: string | undefined;
    limit: number;
  }) => Promise<unknown>,
): Promise<unknown[]> => {
  const pages: unknown[] = [];
  let cursor: string | undefined;
  do {
    const page = await read({ cursor, limit });
    if (
      typeof page !== "object" ||
      page === null ||
      !("items" in page) ||
      !("nextCursor" in page)
    ) {
      return [...pages, page];
    }
    expect(page).toMatchObject({ limit });
    pages.push(page.items);
    cursor = typeof page.nextCursor === "string" ? page.nextCursor : undefined;
  } while (cursor !== undefined);
  return pages;
};

test("folders are listed page by page with their parents", async () => {
  expect(
    await pagesOf(
      2,
      async (page) =>
        await listFolders.handler(
          createTestHandlerContext<Parameters<typeof listFolders.handler>[0]>({
            ...caller(),
            query: page,
          }),
        ),
    ),
  ).toEqual([
    [
      { id: pleadings, name: "Pleadings", parentId: null },
      { id: evidence, name: "Evidence", parentId: pleadings },
    ],
    [{ id: drafts, name: "Drafts", parentId: null }],
  ]);
});

test("files are listed page by page with what was uploaded, and when", async () => {
  const uploaded = {
    mimeType: "application/pdf",
    sizeBytes: 42,
    uploadedAt: UPLOADED_AT,
  };
  expect(
    await pagesOf(
      1,
      async (page) =>
        await listFiles.handler(
          createTestHandlerContext<Parameters<typeof listFiles.handler>[0]>({
            ...caller(),
            query: page,
          }),
        ),
    ),
  ).toEqual([
    [
      {
        ...uploaded,
        entityId: contract,
        fieldId: contractField,
        name: "Contract",
        parentId: drafts,
        fileName: "Contract.pdf",
      },
    ],
    [
      {
        ...uploaded,
        entityId: notes,
        fieldId: notesField,
        name: "Notes",
        parentId: null,
        fileName: "Notes.pdf",
      },
    ],
  ]);
});

const row = (entityId: string, fileName?: string): unknown =>
  expect.objectContaining({
    entityId,
    fields:
      fileName === undefined
        ? []
        : [
            expect.objectContaining({
              propertyId: filePropertyId,
              content: expect.objectContaining({ type: "file", fileName }),
            }),
          ],
  });

test("the table and the list show every row once, with its file, across pages", async () => {
  const body = { filters: [], sorts: [], fieldMode: "visible", fieldIds: [] };
  expect(
    await pagesOf(
      1,
      async (page) =>
        await readEntitiesWindow.handler(
          createTestHandlerContext<
            Parameters<typeof readEntitiesWindow.handler>[0]
          >({
            ...caller(),
            body: { ...body, ...page, excludedKinds: ["folder", "task"] },
          }),
        ),
    ),
  ).toEqual([[row(contract, "Contract.pdf")], [row(notes, "Notes.pdf")]]);

  expect(
    await pagesOf(
      4,
      async (page) =>
        await readEntities.handler(
          createTestHandlerContext<Parameters<typeof readEntities.handler>[0]>({
            ...caller(),
            body: { ...body, ...page },
          }),
        ),
    ),
  ).toEqual([
    [row(pleadings), row(evidence), row(drafts), row(contract, "Contract.pdf")],
    [row(notes, "Notes.pdf"), row(task)],
  ]);
});

test("the picker pages only requested items by most recent activity", async () => {
  await database
    .update(entities)
    .set({ updatedAt: new Date(UPLOADED_AT) })
    .where(eq(entities.id, notes));
  expect(
    await pagesOf(
      1,
      async (page) =>
        await readEntitiesWindow.handler(
          createTestHandlerContext<
            Parameters<typeof readEntitiesWindow.handler>[0]
          >({
            ...caller(),
            body: {
              ...page,
              filters: [],
              sorts: [{ propertyId: "_activity-at", desc: true }],
              fieldMode: "visible",
              fieldIds: [],
              entityIds: [contract, notes],
            },
          }),
        ),
    ),
  ).toEqual([[row(notes, "Notes.pdf")], [row(contract, "Contract.pdf")]]);
});
