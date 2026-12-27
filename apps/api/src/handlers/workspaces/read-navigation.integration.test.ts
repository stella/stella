import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { eq, sql } from "drizzle-orm";

import { member, organization, user } from "@/api/db/auth-schema";
import {
  contacts,
  workspaceMembers,
  workspaces,
  workspaceViews,
} from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import type { ApiRoutePath } from "@/api/http/api-route-types";
import { createSafeId } from "@/api/lib/branded-types";
import {
  createFeatureAccessSnapshot,
  decideFeatureAccess,
} from "@/api/lib/feature-access/policy";
import { FEATURE_REGISTRY } from "@/api/lib/feature-access/registry";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import {
  createTestHandlerContext,
  NO_AUDIT,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestDatabase } from "@/api/tests/security/test-utils";

import readWorkspaceNavigation from "./read-navigation";

// timeout: the shared RLS fixture builds the complete migration schema on first use.
setDefaultTimeout(120_000);

type Context = Parameters<typeof readWorkspaceNavigation.handler>[0];

const organizationId = mintAuthProviderId<"organization">();
const userId = mintAuthProviderId<"user">();
const clientId = createSafeId<"contact">();
const firstViewId = createSafeId<"workspaceView">();

const matter = (
  name: string,
  lastActivityAt: string,
  status: "active" | "archived" | "deleting" = "active",
) => ({ id: createSafeId<"workspace">(), name, lastActivityAt, status });

// The first two differ by a microsecond, which a JavaScript date drops; the
// last two not at all. Ids rise in this order.
const appeal = matter("Appeal", "2026-07-30T12:00:00.000002Z", "archived");
const merger = matter("Merger", "2026-07-30T12:00:00.000001Z");
const lease = matter("Office lease", "2026-07-28T12:00:00.000000Z");
const loan = matter("Bank loan", "2026-07-28T12:00:00.000000Z");
const removed = matter("Closing", "2026-07-31T12:00:00.000000Z", "deleting");
const matters = [appeal, merger, lease, loan, removed];

let testDb: TestDatabase;
let foreignWorkspaceId: ReturnType<typeof createSafeId<"workspace">>;

beforeAll(async () => {
  const fixture = await getRlsFixture();
  testDb = fixture.testDb;
  foreignWorkspaceId = fixture.ids.wsB1;
  await testDb.insert(user).values({
    id: userId,
    name: "Tereza Hlaváčková",
    email: `${userId}@example.com`,
  });
  await testDb.insert(organization).values({
    id: organizationId,
    name: "Navigation",
    slug: organizationId,
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
  });
  await testDb.insert(member).values({
    id: Bun.randomUUIDv7(),
    organizationId,
    userId,
    role: "owner",
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
  });
  await testDb.insert(contacts).values({
    id: clientId,
    organizationId,
    type: "organization",
    displayName: "Vltava Logistics",
  });
  await testDb.insert(workspaces).values(
    matters.map(({ id, name, status }) => ({
      id,
      organizationId,
      name,
      reference: `REF ${name}`,
      status,
      ...(id === merger.id ? { clientId, color: "blue" } : {}),
    })),
  );
  await testDb
    .insert(workspaceMembers)
    .values(matters.map(({ id }) => ({ workspaceId: id, userId })));
  const layout = {
    type: "overview" as const,
    version: 1 as const,
    filters: [],
    sorts: [],
    hiddenProperties: [],
    calculations: [],
  };
  await testDb.insert(workspaceViews).values([
    {
      id: createSafeId<"workspaceView">(),
      workspaceId: merger.id,
      name: "Second",
      layout,
      position: 1,
    },
    {
      id: firstViewId,
      workspaceId: merger.id,
      name: "First",
      layout,
      position: 0,
    },
  ]);
  // Last, so that nothing written above counts as later activity.
  for (const { id, lastActivityAt } of matters) {
    // db-await-in-loop: five fixture rows, each with its own time.
    await testDb
      .update(workspaces)
      .set({ lastActivityAt: sql`${lastActivityAt}::timestamptz` })
      .where(eq(workspaces.id, id));
  }
});

afterAll(async () => {
  try {
    await deleteOrganizationsForTest(testDb, [organizationId]);
    await testDb.delete(user).where(eq(user.id, userId));
  } finally {
    await releaseRlsFixture();
  }
});

const noFeatures = createFeatureAccessSnapshot({
  organizationId,
  userId,
  decisions: new Map(),
});

const navigate = async (
  query: Context["query"],
  featureAccessSnapshot: Context["featureAccessSnapshot"] = noFeatures,
) =>
  await readWorkspaceNavigation.handler(
    createTestHandlerContext<Context>({
      audit: NO_AUDIT,
      featureAccessSnapshot,
      query,
      request: new Request("https://example.test/v1/workspaces/navigation"),
      route: "/v1/workspaces/navigation" satisfies ApiRoutePath,
      safeDb: createSafeDb(
        testDb,
        [...matters.map(({ id }) => id), foreignWorkspaceId],
        organizationId,
        userId,
      ),
      scopedDb: NO_DB,
      session: { activeOrganizationId: organizationId },
      user: { id: userId },
    }),
  );

const page = async (query: Context["query"]) => {
  const result = await navigate(query);
  if (!("items" in result)) {
    return expect.unreachable("the matters are listed");
  }
  return result;
};

const plain = {
  client: null,
  clientId: null,
  color: null,
  defaultViewId: null,
};

test("the matters open in order of their last activity, with client and first view", async () => {
  const listed = await page({ statusScope: "active-and-archived" });

  const expected = [
    {
      ...plain,
      id: appeal.id,
      name: "Appeal",
      reference: "REF Appeal",
      status: "archived",
      lastActivityAt: new Date("2026-07-30T12:00:00.000Z"),
    },
    {
      id: merger.id,
      name: "Merger",
      reference: "REF Merger",
      status: "active",
      color: "blue",
      clientId,
      client: { id: clientId, displayName: "Vltava Logistics" },
      defaultViewId: firstViewId,
      lastActivityAt: new Date("2026-07-30T12:00:00.000Z"),
    },
    {
      ...plain,
      id: loan.id,
      name: "Bank loan",
      reference: "REF Bank loan",
      status: "active",
      lastActivityAt: new Date("2026-07-28T12:00:00.000Z"),
    },
    {
      ...plain,
      id: lease.id,
      name: "Office lease",
      reference: "REF Office lease",
      status: "active",
      lastActivityAt: new Date("2026-07-28T12:00:00.000Z"),
    },
  ];
  expect(listed).toEqual(
    expect.objectContaining({
      features: expect.objectContaining({ timeBilling: false }),
      items: expected.map(({ client, ...rest }): unknown =>
        expect.objectContaining({
          ...rest,
          client: client === null ? null : expect.objectContaining(client),
        }),
      ),
      nextCursor: null,
    }),
  );
  expect(listed.items).toHaveLength(expected.length);
  expect(listed.workspaces).toEqual(listed.items);
});

test("archived matters are left out unless asked for", async () => {
  const listed = await page({});

  expect(listed.items.map(({ name }) => name)).toEqual([
    "Merger",
    "Bank loan",
    "Office lease",
  ]);
});

test("one matter at a time, the pages show each matter once", async () => {
  const seen: string[] = [];
  let cursor: string | undefined;
  do {
    // db-await-in-loop: each page starts where the one before it ended.
    const listed = await page({
      limit: 1,
      statusScope: "active-and-archived",
      ...(cursor === undefined ? {} : { cursor }),
    });
    expect(listed.items).toHaveLength(1);
    expect(listed.limit).toBe(1);
    seen.push(...listed.items.map(({ name }) => name));
    cursor = listed.nextCursor ?? undefined;
  } while (cursor !== undefined && seen.length < matters.length);

  expect(seen).toEqual(["Appeal", "Merger", "Bank loan", "Office lease"]);
});

test("a cursor that cannot be read is refused", async () => {
  expect(await navigate({ cursor: "not-a-cursor" })).toMatchObject({
    code: 400,
    response: { message: "Invalid cursor" },
  });
});

test.each([
  { who: "someone enrolled", enrolled: true, deployed: true, offered: true },
  { who: "someone else", enrolled: false, deployed: true, offered: false },
  {
    who: "someone enrolled where it is switched off",
    enrolled: true,
    deployed: false,
    offered: false,
  },
])(
  "time billing is offered to $who: $offered",
  async ({ enrolled, deployed, offered }) => {
    const featureId = "time-billing";
    const decision = decideFeatureAccess({
      registry: FEATURE_REGISTRY,
      grants: {},
      featureId,
      organizationId,
      userId,
      user: { email: "tereza@hlavackova.test", emailVerified: true },
      membership: true,
      enrolments: enrolled ? [{ featureId, organizationId, userId }] : [],
      deploymentEnabled: deployed,
    });

    const listed = await navigate(
      {},
      createFeatureAccessSnapshot({
        organizationId,
        userId,
        decisions: new Map([[featureId, decision]]),
      }),
    );

    expect(listed).toMatchObject({ features: { timeBilling: offered } });
  },
);
