import { panic, Result } from "better-result";
import { afterAll, expect, test } from "bun:test";
import { and, eq, inArray } from "drizzle-orm";

import { createTestState } from "@stll/test-state";

import { user } from "@/api/db/auth-schema";
import { safeDbFromScoped } from "@/api/db/safe-db";
import { entities, entityVersions, fields, properties } from "@/api/db/schema";
import { createScopedDb } from "@/api/db/scoped";
import { env } from "@/api/env";
import type { ApiRoutePath } from "@/api/http/api-route-types";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { LEGAL_LISTS_FEATURE_ID } from "@/api/lib/feature-access/registry";
import {
  lockCopyPublicationIntentsInTransaction,
  retirePublishedCopyIntentsInTransaction,
} from "@/api/lib/files/copy-organization-files";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { driverScopedDb } from "@/api/tests/helpers/test-transaction";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

import { createCopyToWorkspace } from "./copy";
import { createDuplicateEntity } from "./duplicate";

const testState = createTestState({ file: import.meta.path, config: env });
const ids = createTestIds();
/** Works with lists; the colleague below shares the matters but not those. */
const MEMBER = ids.userA1;
const COLLEAGUE = ids.userA2;
const FACT = "The rent was not paid";
let testDb: TestDatabase;

testState.beforeAll(async () => {
  testDb = await getTestDb();
  await setupRlsTestData(testDb, ids);
  // Features are granted only to a verified address.
  const people = await testDb
    .update(user)
    .set({ emailVerified: true })
    .returning({ id: user.id, email: user.email });
  const member =
    people.find(({ id }) => id === MEMBER) ?? panic("The member is not seeded");
  await testDb
    .update(properties)
    .set({ system: true, kinds: ["document"] })
    .where(eq(properties.id, ids.filePropertyA1));
  await testDb.insert(properties).values({
    id: createSafeId<"property">(),
    workspaceId: ids.wsA2,
    name: "Documents",
    content: { type: "file", version: 1 },
    tool: { type: "manual-input", version: 1 },
    status: "fresh",
    system: true,
    kinds: ["document"],
  });
  // Both matters have the column of the notes, so a move asks nothing.
  await testDb
    .update(properties)
    .set({ name: "Note" })
    .where(inArray(properties.id, [ids.propertyA1, ids.propertyA2]));
  testState.setConfig("FEATURE_LEGAL_LISTS", true);
  testState.setConfig("API_FEATURE_ACCESS_GRANTS", {
    [LEGAL_LISTS_FEATURE_ID]: [
      {
        type: "member",
        organizationId: ids.orgA,
        email: member.email,
      },
    ],
  });
});
afterAll(async () => {
  await releaseTestDb();
});

const scopedDbOf = (userId: SafeId<"user">) =>
  driverScopedDb(
    createScopedDb(testDb, [ids.wsA1, ids.wsA2], ids.orgA, userId),
  );

/** A folder holding a list's fact and an ordinary link, in the first matter. */
const seedFolder = async () => {
  const folderId = createSafeId<"entity">();
  const factId = createSafeId<"entity">();
  const linkId = createSafeId<"entity">();
  const entry = { workspaceId: ids.wsA1, createdBy: MEMBER };
  await testDb.insert(entities).values([
    { ...entry, id: folderId, kind: "folder", name: "Evidence" },
    {
      ...entry,
      id: factId,
      kind: "task",
      name: FACT,
      listItemType: "fact",
      parentId: folderId,
    },
    {
      ...entry,
      id: linkId,
      kind: "link",
      name: "Land register",
      parentId: folderId,
    },
  ]);
  for (const entityId of [folderId, factId, linkId]) {
    const id = createSafeId<"entityVersion">();
    await testDb
      .insert(entityVersions)
      .values({ id, workspaceId: ids.wsA1, entityId });
    await testDb
      .update(entities)
      .set({ currentVersionId: id })
      .where(eq(entities.id, entityId));
    await testDb.insert(fields).values({
      workspaceId: ids.wsA1,
      propertyId: ids.propertyA1,
      entityVersionId: id,
      content: { version: 1, type: "text", value: "A note" },
    });
  }
  return { factId, folderId, linkId };
};

type Transfer = {
  action: "duplicate" | "copy" | "move";
  entityId: SafeId<"entity">;
  userId?: SafeId<"user">;
};

const recordAuditEvent: AuditRecorder = async () => undefined;
const transfer = async ({
  action,
  entityId,
  userId = MEMBER,
}: Transfer): Promise<unknown> => {
  const context = {
    workspaceId: ids.wsA1,
    user: { id: userId },
    session: { activeOrganizationId: ids.orgA },
    memberRole: sessionMemberRole("owner"),
    request: new Request("https://example.test/v1/entities"),
    safeDb: safeDbFromScoped(scopedDbOf(userId)),
    recordAuditEvent,
    createAuditRecorder: () => recordAuditEvent,
  };
  const dependencies = {
    enqueueDocumentProcessingRun: async () => undefined,
    enqueueEntitySearchRepairs: async () => undefined,
    flushEntitySearchRepairs: async () => ({ failed: 0, repaired: 0 }),
    enqueueWorkspaceSearchRepairs: async () => undefined,
    flushWorkspaceSearchRepairs: async () => ({ failed: 0, repaired: 0 }),
    requestNativeExtractionRuns: async () => [],
  };
  if (action === "duplicate") {
    const endpoint = createDuplicateEntity({
      ...dependencies,
      lockCopyPublicationIntentsInTransaction,
      retirePublishedCopyIntentsInTransaction,
    });
    return await endpoint.handler(
      asTestRaw<Parameters<typeof endpoint.handler>[0]>({
        ...context,
        route: "/v1/entities/:workspaceId/duplicate" satisfies ApiRoutePath,
        body: { entityId },
      }),
    );
  }
  const endpoint = createCopyToWorkspace({
    ...dependencies,
    copyFileObjects: async () => Result.ok([]),
    enqueueImageThumbnailOrMarkFailed: async () => undefined,
    enqueuePdfDerivativeOrMarkFailed: async () => undefined,
  });
  return await endpoint.handler(
    asTestRaw<Parameters<typeof endpoint.handler>[0]>({
      ...context,
      route:
        "/v1/entities/:workspaceId/copy-to-workspace" satisfies ApiRoutePath,
      body: {
        entityId,
        targetWorkspaceId: ids.wsA2,
        targetParentId: null,
        deleteSource: action === "move",
      },
      getWorkspaceAccess: async () => ({ id: ids.wsA2, status: "active" }),
    }),
  );
};

const MATTERS = [ids.wsA1, ids.wsA2];
const entriesNow = async () =>
  await testDb
    .select({
      gate: entities.entityFeatureGate,
      id: entities.id,
      listItemType: entities.listItemType,
      name: entities.name,
      parentId: entities.parentId,
      workspaceId: entities.workspaceId,
    })
    .from(entities)
    .where(inArray(entities.workspaceId, MATTERS))
    .orderBy(entities.id);

/** The facts the colleague, who has no lists, can read. */
const factsOfColleague = async () =>
  await scopedDbOf(COLLEAGUE)(
    async (tx) =>
      await tx
        .select({ id: entities.id })
        .from(entities)
        .where(
          and(
            eq(entities.kind, "task"),
            inArray(entities.workspaceId, MATTERS),
          ),
        )
        .limit(10),
  );

const LIST_ITEM_REFUSED = {
  code: 409,
  response: {
    code: "entity_transfer_list_item",
    message:
      "This item belongs to a list and cannot be copied or moved. Create it in the list where you need it.",
  },
};
const FOLDER_REFUSED = {
  code: 409,
  response: {
    code: "entity_transfer_folder_holds_list_items",
    message:
      "This folder contains items that belong to a list. Take them out of the folder, then move it again.",
  },
};

test.each([
  { action: "duplicate", root: "factId", refusal: LIST_ITEM_REFUSED },
  { action: "copy", root: "factId", refusal: LIST_ITEM_REFUSED },
  { action: "move", root: "factId", refusal: LIST_ITEM_REFUSED },
  { action: "move", root: "folderId", refusal: FOLDER_REFUSED },
] as const)(
  "to $action a list's fact by its $root is refused with a reason, and nothing changes",
  async ({ action, root, refusal }) => {
    const seeded = await seedFolder();
    const before = await entriesNow();

    const response = await transfer({ action, entityId: seeded[root] });

    expect(response).toMatchObject(refusal);
    expect(await entriesNow()).toEqual(before);
    expect(await factsOfColleague()).toEqual([]);
  },
);

/** The entries a transfer added, each with the folder it is in. */
const addedTo = (
  workspaceId: SafeId<"workspace">,
  before: Awaited<ReturnType<typeof entriesNow>>,
  after: Awaited<ReturnType<typeof entriesNow>>,
) => {
  const added = after.filter(
    ({ id }) => !before.some((entry) => entry.id === id),
  );
  expect(added.every((entry) => entry.workspaceId === workspaceId)).toBe(true);
  return added
    .map(({ gate, name, parentId }) => ({
      gate,
      inFolder: added.some(({ id }) => id === parentId),
      name: name.replace(/_\d+$/u, ""),
    }))
    .toSorted((a, b) => Number(a.inFolder) - Number(b.inFolder));
};

const FOLDER_WITHOUT_FACT = [
  { gate: "open", inFolder: false, name: "Evidence" },
  { gate: "open", inFolder: true, name: "Land register" },
] satisfies ReturnType<typeof addedTo>;

test.each([
  { action: "duplicate", matter: ids.wsA1 },
  { action: "copy", matter: ids.wsA2 },
] as const)(
  "to $action a folder leaves its fact out and keeps the original whole",
  async ({ action, matter }) => {
    const { folderId } = await seedFolder();
    const before = await entriesNow();

    await transfer({ action, entityId: folderId });

    const after = await entriesNow();
    expect(addedTo(matter, before, after)).toEqual(FOLDER_WITHOUT_FACT);
    expect(after).toEqual(expect.arrayContaining(before));
    expect(await factsOfColleague()).toEqual([]);
  },
);

test("a colleague without lists moves a folder; the fact they cannot see stays closed in its matter", async () => {
  const { factId, folderId } = await seedFolder();
  const before = await entriesNow();

  await transfer({ action: "move", entityId: folderId, userId: COLLEAGUE });

  const after = await entriesNow();
  expect(addedTo(ids.wsA2, before, after)).toEqual(FOLDER_WITHOUT_FACT);
  expect(after.find(({ id }) => id === factId)).toMatchObject({
    gate: "legal-lists",
    listItemType: "fact",
    // Its folder is gone, so it moves up to the matter itself.
    parentId: null,
    workspaceId: ids.wsA1,
  });
  expect(await factsOfColleague()).toEqual([]);
});
