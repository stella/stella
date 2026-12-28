/**
 * What was done to one item of a stored list: every entry about it, newest
 * first. What a change to its verification was is shown only to someone who has
 * that feature; that it happened, when and by whom stays visible.
 */

import { panic } from "better-result";
import { afterAll, beforeEach, expect, test } from "bun:test";
import { and, desc, eq } from "drizzle-orm";
import * as v from "valibot";

import {
  AUDIT_CHANGES_STATUS,
  LEGAL_LIST_ITEM_OPERATION,
} from "@stll/api-contract/audit-log";
import { LIST_ITEM_TYPE } from "@stll/api-contract/entity-options";
import { createTestState } from "@stll/test-state";

import { user } from "@/api/db/auth-schema";
import type { SafeDb } from "@/api/db/safe-db";
import {
  auditLogs,
  entities,
  legalListItems,
  legalLists,
} from "@/api/db/schema";
import { createMembershipSafeDb } from "@/api/db/scoped";
import { env } from "@/api/env";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  createAuditRecorder,
} from "@/api/lib/audit-log";
import type { AuditEvent } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  LEGAL_LISTS_FEATURE_ID,
  LIST_VERIFICATION_FEATURE_ID,
} from "@/api/lib/feature-access/registry";
import type { FeatureId } from "@/api/lib/feature-access/registry";
import { buildFeatureAccessSnapshot } from "@/api/lib/feature-access/snapshot";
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
import type { TestIds } from "@/api/tests/security/rls-helpers";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

import readActivity from "./activity/list";

const testState = createTestState({ file: import.meta.path, config: env });
const CHANGES = { confidence: { old: "low", new: "medium" } };
const VERIFICATION_OPERATIONS = [
  LEGAL_LIST_ITEM_OPERATION.factDetailsSet,
  LEGAL_LIST_ITEM_OPERATION.sourceVerificationChanged,
] as const;
/** The change to the task behind the item, which names no operation. */
const TASK_CHANGE = null;

let database: TestDatabase;
let ids: TestIds;
let listId: SafeId<"legalList">;
let itemId: SafeId<"entity">;

// timeout: migrates and seeds the shared test database on a first run.
testState.beforeAll(async () => {
  database = await getTestDb();
}, 120_000);

const addItem = async (position: string) => {
  const id = createSafeId<"entity">();
  await database.insert(entities).values({
    id,
    workspaceId: ids.wsA1,
    kind: "task",
    // A fact is itself out of sight without the feature.
    listItemType: LIST_ITEM_TYPE.ISSUE,
    name: "Whether the notice was in time",
    createdBy: ids.userA2,
  });
  await database.insert(legalListItems).values({
    entityId: id,
    workspaceId: ids.wsA1,
    listId,
    position,
    addedBy: ids.userA2,
  });
  return id;
};

/** A colleague's changes, recorded one after the other. */
const record = async (events: readonly AuditEvent[]) => {
  const recordEvent = createAuditRecorder({
    organizationId: ids.orgA,
    workspaceId: ids.wsA1,
    userId: ids.userA2,
    request: new Request("https://api.example.test/v1/lists"),
    server: null,
  });
  for (const event of events) {
    await database.transaction(async (tx) => {
      await recordEvent(tx, event);
    });
  }
};

/** The entries about the item, newest first. */
const storedEntries = async () =>
  await database
    .select({ id: auditLogs.id, createdAt: auditLogs.createdAt })
    .from(auditLogs)
    .where(
      and(
        eq(auditLogs.organizationId, ids.orgA),
        eq(auditLogs.resourceId, itemId),
      ),
    )
    .orderBy(desc(auditLogs.createdAt), desc(auditLogs.id));

beforeEach(async () => {
  testState.setConfig("FEATURE_LEGAL_LISTS", true);
  ids = createTestIds();
  await setupRlsTestData(database, ids);
  listId = createSafeId<"legalList">();
  await database.insert(legalLists).values({
    id: listId,
    workspaceId: ids.wsA1,
    name: "Chronology",
    createdBy: ids.userA2,
  });
  itemId = await addItem("a");
  const beside = await addItem("b");
  const itemChange = (
    resourceId: SafeId<"entity">,
    operation: (typeof LEGAL_LIST_ITEM_OPERATION)[keyof typeof LEGAL_LIST_ITEM_OPERATION],
  ): AuditEvent => ({
    action: AUDIT_ACTION.UPDATE,
    resourceType: AUDIT_RESOURCE_TYPE.LEGAL_LIST_ITEM,
    resourceId,
    changes: CHANGES,
    metadata: { operation },
  });
  await record([
    {
      action: AUDIT_ACTION.UPDATE,
      resourceType: AUDIT_RESOURCE_TYPE.ENTITY,
      resourceId: itemId,
      changes: CHANGES,
    },
    itemChange(itemId, LEGAL_LIST_ITEM_OPERATION.itemUpdated),
    ...VERIFICATION_OPERATIONS.map((operation) =>
      itemChange(itemId, operation),
    ),
    itemChange(beside, LEGAL_LIST_ITEM_OPERATION.itemUpdated),
  ]);
});

afterAll(async () => {
  await releaseTestDb();
});

type ReadOptions = {
  features?: readonly FeatureId[];
  list?: SafeId<"legalList">;
  query?: { limit?: number; cursor?: string };
};

const read = async ({
  features = [LEGAL_LISTS_FEATURE_ID, LIST_VERIFICATION_FEATURE_ID],
  list = listId,
  query = {},
}: ReadOptions = {}) => {
  const caller = { organizationId: ids.orgA, userId: ids.userA1 };
  const featureAccessSnapshot = buildFeatureAccessSnapshot({
    ...caller,
    identity: { email: "reviewer@example.test", emailVerified: true },
    enrolments: features.map((featureId) => ({ ...caller, featureId })),
    grants: Object.fromEntries(
      features.map((featureId) => [
        featureId,
        [{ type: "organization" as const, organizationId: ids.orgA }],
      ]),
    ),
  });
  const answer: unknown = await readActivity.handler(
    createTestHandlerContext<Parameters<typeof readActivity.handler>[0]>({
      audit: NO_AUDIT,
      featureAccessSnapshot,
      params: { workspaceId: ids.wsA1, listId: list, itemEntityId: itemId },
      query,
      safeDb: asTestRaw<SafeDb>(
        createMembershipSafeDb(database, {
          ...caller,
          featureAccessSnapshot,
          serverValidatedWorkspaceIds: [],
        }),
      ),
      scopedDb: NO_DB,
      session: { activeOrganizationId: ids.orgA },
      user: { id: ids.userA1 },
      workspaceId: ids.wsA1,
    }),
  );
  return answer;
};

const pageSchema = v.object({
  items: v.array(v.looseObject({ id: v.string() })),
  nextCursor: v.nullable(v.string()),
});

test.each([
  { reader: "with the feature sees every change", invited: true },
  {
    reader: "without the feature sees that its verification changed, not how",
    invited: false,
  },
])("a reader $reader", async ({ invited }) => {
  const colleague =
    (
      await database
        .select({ name: user.name })
        .from(user)
        .where(eq(user.id, ids.userA2))
    ).at(0) ?? panic("The colleague is stored");
  const page = await read(
    invited ? {} : { features: [LEGAL_LISTS_FEATURE_ID] },
  );

  const shown = (operation: string | null) => ({
    changes: CHANGES,
    changesStatus: AUDIT_CHANGES_STATUS.visible,
    operation,
  });
  const newestFirst = [
    ...VERIFICATION_OPERATIONS.toReversed().map((operation) =>
      invited
        ? shown(operation)
        : {
            changes: null,
            changesStatus: AUDIT_CHANGES_STATUS.featureUnavailable,
            operation: null,
          },
    ),
    shown(LEGAL_LIST_ITEM_OPERATION.itemUpdated),
    shown(TASK_CHANGE),
  ];
  const stored = await storedEntries();
  expect(stored).toHaveLength(newestFirst.length);
  expect(page).toEqual({
    items: newestFirst.map((entry, index) => ({
      ...stored.at(index),
      ...entry,
      action: AUDIT_ACTION.UPDATE,
      actorName: colleague.name,
    })),
    limit: expect.any(Number),
    nextCursor: null,
  });
});

test("reading on from a page shows every entry once, those of the same moment included", async () => {
  await database
    .update(auditLogs)
    .set({ createdAt: new Date("2026-07-16T12:00:00Z") })
    .where(eq(auditLogs.resourceId, itemId));
  const stored = await storedEntries();

  const first = v.parse(pageSchema, await read({ query: { limit: 3 } }));
  const second = v.parse(
    pageSchema,
    await read({
      query: {
        limit: 3,
        cursor: first.nextCursor ?? panic("One entry is left"),
      },
    }),
  );
  expect(first.items).toHaveLength(3);
  expect(second.nextCursor).toBeNull();
  expect([...first.items, ...second.items].map(({ id }) => id)).toEqual(
    stored.map(({ id }) => id),
  );
});

test("an item is not found through another list of the matter", async () => {
  const otherList = createSafeId<"legalList">();
  await database.insert(legalLists).values({
    id: otherList,
    workspaceId: ids.wsA1,
    name: "Persons",
    createdBy: ids.userA2,
  });
  expect(await read({ list: otherList })).toEqual({
    code: 404,
    response: { message: "List item not found" },
  });
});
