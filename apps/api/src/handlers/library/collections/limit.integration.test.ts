import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { and, count, eq, isNotNull, sql } from "drizzle-orm";
import * as v from "valibot";

import {
  LIBRARY_COLLECTION_CYCLE_CODE,
  LIBRARY_COLLECTION_LIMIT_REACHED_CODE,
} from "@stll/api-contract/library";

import { libraryCollections } from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import { createAuditRecorder } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { LIMITS } from "@/api/lib/limits";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import {
  createTestHandlerContext,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

import createCollection from "./create";
import listCollections from "./list";
import updateCollection from "./update";

const LIMIT = LIMITS.libraryCollectionsPerOrganization;
const LIMIT_REFUSAL = {
  code: 409,
  response: { code: LIBRARY_COLLECTION_LIMIT_REACHED_CODE },
};

let db: TestDatabase;
let ids: TestIds;

const cleanup = async () => {
  await db
    .delete(libraryCollections)
    .where(
      and(
        eq(libraryCollections.organizationId, ids.orgA),
        isNotNull(libraryCollections.parentId),
      ),
    );
  await db
    .delete(libraryCollections)
    .where(eq(libraryCollections.organizationId, ids.orgA));
};

beforeAll(async () => {
  ({ testDb: db, ids } = await getRlsFixture());
});
beforeEach(cleanup);
afterAll(async () => {
  try {
    await cleanup();
  } finally {
    await releaseRlsFixture();
  }
});

const seedCollections = async (total: number) => {
  await db.execute(sql`
    INSERT INTO library_collections (id, organization_id, name, created_by)
    SELECT gen_random_uuid(), ${ids.orgA}, 'Collection ' || n, ${ids.userA1}
    FROM generate_series(1, ${total}::int) n
  `);
};

const addCollection = async (
  name: string,
  parentId: SafeId<"libraryCollection"> | null,
) => {
  const id = createSafeId<"libraryCollection">();
  await db.insert(libraryCollections).values({
    id,
    organizationId: ids.orgA,
    name,
    parentId,
    createdBy: ids.userA1,
  });
  return id;
};

const heldCollections = async () =>
  (
    await db
      .select({ total: count() })
      .from(libraryCollections)
      .where(eq(libraryCollections.organizationId, ids.orgA))
  ).at(0)?.total;

const context = () => ({
  safeDb: createSafeDb(db, [], ids.orgA, ids.userA1),
  scopedDb: NO_DB,
  session: { activeOrganizationId: ids.orgA },
  user: { id: ids.userA1 },
  memberRole: sessionMemberRole("owner"),
  audit: createAuditRecorder({
    organizationId: ids.orgA,
    workspaceId: null,
    userId: ids.userA1,
    request: new Request("https://example.test/v1/library/collections"),
    server: null,
  }),
});

const create = async (parentId: SafeId<"libraryCollection"> | null) =>
  await createCollection.handler(
    createTestHandlerContext<Parameters<typeof createCollection.handler>[0]>({
      ...context(),
      body: v.parse(createCollection.config.body, { name: "New", parentId }),
    }),
  );

const update = async (
  collectionId: SafeId<"libraryCollection">,
  body: { name?: string; parentId?: SafeId<"libraryCollection"> | null },
) =>
  await updateCollection.handler(
    createTestHandlerContext<Parameters<typeof updateCollection.handler>[0]>({
      ...context(),
      params: { collectionId },
      body: v.parse(updateCollection.config.body, body),
    }),
  );

test("an organization fills its collection limit and no more", async () => {
  await seedCollections(LIMIT - 1);
  expect(await create(null)).toMatchObject({ name: "New" });
  expect(await create(null)).toMatchObject(LIMIT_REFUSAL);
  expect(await heldCollections()).toBe(LIMIT);
});

test("a move at the limit still sees the whole tree", async () => {
  await seedCollections(LIMIT - 2);
  const parent = await addCollection("Parent", null);
  const child = await addCollection("Child", parent);
  expect(await update(parent, { parentId: child })).toMatchObject({
    code: 400,
    response: { code: LIBRARY_COLLECTION_CYCLE_CODE },
  });
  expect(await update(child, { parentId: null })).toMatchObject({
    parentId: null,
  });
});

test("above the limit a move is refused and a rename still works", async () => {
  await seedCollections(LIMIT);
  const last = await addCollection("Last", null);
  const parent = await addCollection("Parent", null);
  expect(await update(last, { parentId: parent })).toMatchObject(LIMIT_REFUSAL);
  expect(await update(last, { name: "Renamed" })).toMatchObject({
    name: "Renamed",
    parentId: null,
  });
  const listed = await listCollections.handler(
    createTestHandlerContext<Parameters<typeof listCollections.handler>[0]>(
      context(),
    ),
  );
  expect(listed).toMatchObject({ truncated: true });
});
