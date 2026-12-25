// An uploaded document must be findable. The upload refreshes the search
// documents right after its commit, but that refresh can be lost with the
// process, so the commit itself has to leave the document owed to the
// scheduled repair.

import { panic } from "better-result";
import { afterAll, afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { eq, notInArray } from "drizzle-orm";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { sha256Hex } from "@stll/sha256/node";
import { waitFor } from "@stll/test-kit";
import { createTestState } from "@stll/test-state";

import { rootDb } from "@/api/db/root";
import type { SafeDb } from "@/api/db/safe-db";
import {
  entities,
  pendingUploads,
  searchDocuments,
  searchProjectionRepairQueue,
} from "@/api/db/schema";
import { createSafeDb, createScopedDb } from "@/api/db/scoped";
import { env } from "@/api/env";
import presignUpload from "@/api/handlers/uploads/create";
import finalizeUpload from "@/api/handlers/uploads/update";
import { toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { docxWithMarkers } from "@/api/tests/helpers/docx-with-markers";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import type { FakeS3 } from "@/api/tests/helpers/fake-s3";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { executeRowsDatabase } from "@/api/tests/helpers/pglite-rows-scoped-db";
import { runScheduledSearchRepair } from "@/api/tests/helpers/run-scheduled-search-repair";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

const testState = createTestState({ file: import.meta.path, config: env });

let testDb: TestDatabase;
let ids: TestIds;
let store: FakeS3;
let fixtureEntities: SafeId<"entity">[];
let ownerConnection: { mockRestore: () => void }[] = [];

const OWNER_CALLS = [
  "delete",
  "execute",
  "insert",
  "select",
  "selectDistinct",
  "transaction",
  "update",
] as const;

type TableReads = Record<
  string,
  Record<"findFirst" | "findMany", (...args: unknown[]) => unknown>
>;

/**
 * The refresh after the commit runs on the owner connection, detached from the
 * upload. Aim that connection at the test database, or, with `null`, have it
 * refuse every call so the refresh ends at once.
 */
const connectOwner = (database: typeof rootDb | null) => {
  disconnectOwner();
  ownerConnection = OWNER_CALLS.map((call) =>
    spyOn(rootDb, call).mockImplementation(
      asTestRaw((...args: unknown[]): unknown => {
        if (database === null) {
          return panic("The owner connection is down");
        }
        const answer: unknown = Reflect.apply(database[call], database, args);
        return answer;
      }),
    ),
  );
  if (database === null) {
    return;
  }
  // Reads through the query builder go past the calls above.
  const reads = asTestRaw<TableReads>(rootDb.query);
  const answers = asTestRaw<TableReads>(database.query);
  for (const table of Object.keys(reads)) {
    const from = reads[table];
    const to = answers[table];
    if (from === undefined || to === undefined) {
      panic(`${table} is missing from a database`);
    }
    for (const read of ["findFirst", "findMany"] as const) {
      ownerConnection.push(
        spyOn(from, read).mockImplementation((...args) =>
          Reflect.apply(to[read], to, args),
        ),
      );
    }
  }
};

const disconnectOwner = () => {
  for (const call of ownerConnection.splice(0)) {
    call.mockRestore();
  }
};

// timeout: starting the test database initializes the PGlite schema
testState.beforeAll(async () => {
  ({ testDb, ids } = await getRlsFixture());
}, 120_000);

testState.beforeAll(async () => {
  store = startFakeS3();
  fixtureEntities = (
    await testDb.select({ id: entities.id }).from(entities)
  ).map(({ id }) => id);
});

beforeEach(() => {
  connectOwner(null);
});

afterEach(async () => {
  disconnectOwner();
  await testDb.delete(entities).where(notInArray(entities.id, fixtureEntities));
  await testDb.delete(pendingUploads);
  await testDb.delete(searchProjectionRepairQueue);
});

afterAll(async () => {
  store.stop();
  await releaseRlsFixture();
});

/** Uploads a new document as member A1, finalizing it through `safeDb`. */
const upload = async (safeDb: SafeDb) => {
  const bytes = await docxWithMarkers(["Smlouva o nájmu kanceláře"]);
  const member = {
    audit: async () => undefined,
    getAccessibleWorkspaces: async () => [
      { id: ids.wsA1, status: "active" as const },
    ],
    getActiveWorkspaceIds: async () => [ids.wsA1],
    getWorkspaceAccess: async () => ({
      id: ids.wsA1,
      status: "active" as const,
    }),
    scopedDb: createScopedDb(testDb, [ids.wsA1], ids.orgA, ids.userA1),
    session: { activeOrganizationId: ids.orgA },
    user: { id: ids.userA1 },
    workspaceId: ids.wsA1,
  };
  const grant = await presignUpload.handler(
    createTestHandlerContext<Parameters<typeof presignUpload.handler>[0]>({
      ...member,
      body: {
        purpose: "entity_create",
        propertyId: ids.filePropertyA1,
        name: "Nájem kanceláře.docx",
        mimeType: DOCX_MIME_TYPE,
        size: bytes.byteLength,
        sha256Hex: sha256Hex(bytes),
      },
      safeDb: createSafeDb(testDb, [ids.wsA1], ids.orgA, ids.userA1),
    }),
  );
  if (!("uploadId" in grant)) {
    return panic("The upload was refused", grant);
  }
  const put = await fetch(grant.url, {
    method: "PUT",
    body: bytes,
    headers: grant.headers,
  });
  expect(put.status).toBe(200);
  return await finalizeUpload.handler(
    createTestHandlerContext<Parameters<typeof finalizeUpload.handler>[0]>({
      ...member,
      params: {
        workspaceId: ids.wsA1,
        uploadId: toSafeId<"pendingUpload">(grant.uploadId),
      },
      safeDb,
    }),
  );
};

/** The uploaded documents, and whether each is owed to the search repair. */
const uploaded = async () => {
  const rows = await testDb
    .select({ id: entities.id, owed: searchProjectionRepairQueue.sourceId })
    .from(entities)
    .leftJoin(
      searchProjectionRepairQueue,
      eq(searchProjectionRepairQueue.sourceId, entities.id),
    )
    .where(notInArray(entities.id, fixtureEntities));
  return rows.map(({ id, owed }) => ({ id, owed: owed !== null }));
};

const memberDb = () =>
  asTestRaw<SafeDb>(createSafeDb(testDb, [ids.wsA1], ids.orgA, ids.userA1));

test("a new document is never committed without being owed to search, and the repair makes it findable", async () => {
  const requestDb = memberDb();
  const seenAtCommit: boolean[] = [];

  await upload(
    asTestRaw<SafeDb>(async (...args: Parameters<SafeDb>) => {
      const committed = await requestDb(...args);
      seenAtCommit.push(...(await uploaded()).map(({ owed }) => owed));
      return committed;
    }),
  );

  expect(seenAtCommit.at(0)).toBe(true);
  expect(seenAtCommit).not.toContain(false);
  const document = (await uploaded()).at(0) ?? panic("Nothing was uploaded");
  await runScheduledSearchRepair(executeRowsDatabase(testDb));
  expect(
    await testDb.$count(
      searchDocuments,
      eq(searchDocuments.entityId, document.id),
    ),
  ).toBe(1);
});

test("a new document is findable right after its upload, before any scheduled repair", async () => {
  connectOwner(executeRowsDatabase(testDb));

  await upload(memberDb());

  const document = (await uploaded()).at(0) ?? panic("Nothing was uploaded");
  // The refresh settles its mark last, so a cleared mark means it has ended.
  await waitFor(
    async () => ((await uploaded()).at(0)?.owed === false ? true : undefined),
    { description: "the refresh to finish" },
  );
  expect(
    await testDb.$count(
      searchDocuments,
      eq(searchDocuments.entityId, document.id),
    ),
  ).toBe(1);
});

test("an upload whose commit fails leaves neither the document nor its mark", async () => {
  const requestDb = memberDb();

  await upload(
    asTestRaw<SafeDb>(
      async (...[write, ...rest]: Parameters<SafeDb>) =>
        await requestDb(
          async (tx) => {
            const written = await write(tx);
            if (
              await tx.$count(
                entities,
                notInArray(entities.id, fixtureEntities),
              )
            ) {
              panic("The connection drops before the commit");
            }
            return written;
          },
          ...rest,
        ),
    ),
  );

  expect(await uploaded()).toEqual([]);
  expect(await testDb.$count(searchProjectionRepairQueue)).toBe(0);
});
