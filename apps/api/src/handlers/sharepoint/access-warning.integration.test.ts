import { panic } from "better-result";
/**
 * The organization's SharePoint access policy against a real (PGlite)
 * database, object storage and a fake Graph: who besides the caller can open
 * a matter, and the confirmation an import or a synced link needs under
 * `warn`.
 */
import {
  afterAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { eq, inArray, sql } from "drizzle-orm";

import type { MatterVisibility } from "@stll/api-contract/matter-visibility";
import { SHAREPOINT_FILE_LINK_MODE } from "@stll/api-contract/sharepoint";
import {
  SHAREPOINT_ACCESS_POLICY,
  SHAREPOINT_ACCESS_WARNING_UNCONFIRMED_CODE,
  type SharepointAccessPolicy,
} from "@stll/api-contract/sharepoint-access";
import { rejectionOf } from "@stll/property-testing/rejection";
import { createTestState } from "@stll/test-state";

import {
  entities,
  organizationSettings,
  sharepointConnections,
  sharepointFileLinks,
  workspaces,
} from "@/api/db/schema";
import { createSafeDb, createScopedDb } from "@/api/db/scoped";
import { env } from "@/api/env";
import importSharepointFiles from "@/api/handlers/sharepoint/imports/create";
import updateSharepointLink from "@/api/handlers/sharepoint/links/update";
import listSharepointMatterReaders from "@/api/handlers/sharepoint/readers/list";
import { createSetSharepointAccessPolicy } from "@/api/handlers/sharepoint/set-access-policy";
import setSharepointEnablement from "@/api/handlers/sharepoint/set-enablement";
import sharepointConnectionStatus from "@/api/handlers/sharepoint/status";
import { HttpStatusResponse } from "@/api/http/status";
import type { AuditEvent, AuditRecorder } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { purgeSharepointForOrg } from "@/api/lib/sharepoint-disable-purge";
import {
  createFakeGraph,
  type FakeGraph,
} from "@/api/tests/helpers/fake-graph";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withOutboundTestFetch } from "@/api/tests/helpers/outbound-test-fetch";
import {
  executeRowsSafeDb,
  executeRowsScopedDb,
} from "@/api/tests/helpers/pglite-rows-scoped-db";
import {
  connectSharepointMember,
  importSharepointDocument,
} from "@/api/tests/helpers/sharepoint-documents";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import {
  readScalingViolations,
  writeScalingViolations,
} from "@/api/tests/read-scaling/measurement";
import {
  seedSharepointAccessScaling,
  sharepointAccessPolicyScalingScenario,
  sharepointMatterReadersScalingScenario,
} from "@/api/tests/read-scaling/sharepoint-access";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

// timeout: each test imports into a migrated embedded PostgreSQL with forced row-level security.
setDefaultTimeout(120_000);

const testState = createTestState({ file: import.meta.path, config: env });
let testDb: TestDatabase;
let ids: TestIds;
let fixture: { testDb: TestDatabase; ids: TestIds };
let settingsBefore: {
  sharepointConnectionEnabled: boolean;
  sharepointAccessPolicy: SharepointAccessPolicy;
};
let visibilityBefore: MatterVisibility | null;
const s3 = startFakeS3();

const DRIVE_ID = "b!engagementLetters";
const ITEM_ID = "01LETTER";
const TAGS = { eTag: '"{7A3C},1"', cTag: '"c:{7A3C},1"' } as const;

let graph: FakeGraph;
let events: AuditEvent[];
const documents: SafeId<"entity">[] = [];

const recordAuditEvent: AuditRecorder = async (_tx, event) => {
  events.push(...(Array.isArray(event) ? event : [event]));
  await Promise.resolve();
};

testState.beforeAll(async () => {
  fixture = await getRlsFixture();
  testDb = fixture.testDb;
  ids = fixture.ids;
  const settings = (
    await testDb
      .select({
        sharepointConnectionEnabled:
          organizationSettings.sharepointConnectionEnabled,
        sharepointAccessPolicy: organizationSettings.sharepointAccessPolicy,
      })
      .from(organizationSettings)
      .where(eq(organizationSettings.organizationId, ids.orgA))
  ).at(0);
  if (settings === undefined) {
    panic("Organization A has no settings row");
  }
  settingsBefore = settings;
  visibilityBefore =
    (
      await testDb
        .select({ visibility: workspaces.visibility })
        .from(workspaces)
        .where(eq(workspaces.id, ids.wsA1))
    ).at(0)?.visibility ?? null;
});

const setPolicy = async (policy: SharepointAccessPolicy) =>
  await testDb
    .update(organizationSettings)
    .set({ sharepointAccessPolicy: policy })
    .where(eq(organizationSettings.organizationId, ids.orgA));

const setVisibility = async (visibility: MatterVisibility | null) =>
  await testDb
    .update(workspaces)
    .set({ visibility })
    .where(eq(workspaces.id, ids.wsA1));

/** A handler call by member A1 on matter A1. */
const callAs = (
  userId: SafeId<"user">,
  extra: { body?: unknown; params?: Record<string, string> } = {},
) => ({
  workspaceId: ids.wsA1,
  session: { activeOrganizationId: ids.orgA },
  user: { id: userId },
  safeDb: executeRowsSafeDb(createSafeDb(testDb, [ids.wsA1], ids.orgA, userId)),
  scopedDb: executeRowsScopedDb(
    createScopedDb(testDb, [ids.wsA1], ids.orgA, userId),
  ),
  audit: recordAuditEvent,
  getWorkspaceAccess: async (workspaceId: SafeId<"workspace">) =>
    await Promise.resolve(
      workspaceId === ids.wsA1
        ? { id: workspaceId, status: "active" as const }
        : null,
    ),
  params: { workspaceId: ids.wsA1, ...extra.params },
  ...(extra.body === undefined ? {} : { body: extra.body }),
});

const importFile = async (body: Record<string, unknown> = {}) => {
  graph.put(DRIVE_ID, ITEM_ID, TAGS);
  const answer = await withOutboundTestFetch(
    graph.fetch,
    async () =>
      await importSharepointFiles.handler(
        createTestHandlerContext<
          Parameters<typeof importSharepointFiles.handler>[0]
        >(
          callAs(ids.userA1, {
            body: { items: [{ driveId: DRIVE_ID, itemId: ITEM_ID }], ...body },
          }),
        ),
      ),
  );
  if (!(answer instanceof HttpStatusResponse)) {
    for (const result of answer.results) {
      if (result.status === "created") {
        documents.push(result.entityId);
      }
    }
  }
  return answer;
};

const readers = async () =>
  await listSharepointMatterReaders.handler(
    createTestHandlerContext<
      Parameters<typeof listSharepointMatterReaders.handler>[0]
    >(callAs(ids.userA1)),
  );

const readerIds = async () => {
  const answer = await readers();
  if (answer instanceof HttpStatusResponse) {
    return panic("Reading the matter's readers was refused", { answer });
  }
  return answer.readers.map(({ userId }) => userId).toSorted();
};

const updateLink = async (entityId: SafeId<"entity">, body: unknown) =>
  await updateSharepointLink.handler(
    createTestHandlerContext<
      Parameters<typeof updateSharepointLink.handler>[0]
    >(callAs(ids.userA1, { body, params: { entityId } })),
  );

const refusalOf = (answer: unknown) => {
  if (!(answer instanceof HttpStatusResponse)) {
    return panic("The call should have been refused", { answer });
  }
  return { status: answer.code, body: answer.response };
};

const confirmations = () =>
  events.filter(
    ({ metadata }) =>
      metadata?.["operation"] === "sharepoint_access_warning_confirmed",
  );

const storedMode = async (entityId: SafeId<"entity">) =>
  (
    await testDb
      .select({ mode: sharepointFileLinks.mode })
      .from(sharepointFileLinks)
      .where(eq(sharepointFileLinks.entityId, entityId))
  ).at(0)?.mode;

/** A document imported as a snapshot while nothing is asked. */
const seedSnapshot = async (): Promise<SafeId<"entity">> => {
  graph.put(DRIVE_ID, ITEM_ID, TAGS);
  const imported = (
    await importSharepointDocument(fixture, {
      graph,
      driveId: DRIVE_ID,
      itemId: ITEM_ID,
    })
  ).unwrap();
  if (imported.status !== "created") {
    return panic(`Seeding imported nothing: ${JSON.stringify(imported)}`);
  }
  documents.push(imported.entityId);
  events = [];
  return imported.entityId;
};

beforeEach(async () => {
  testState.setConfig("FEATURE_SHAREPOINT", true);
  testState.setConfig("FEATURE_SHAREPOINT_SYNC", true);
  await testDb
    .delete(sharepointFileLinks)
    .where(eq(sharepointFileLinks.organizationId, ids.orgA));
  await testDb
    .delete(sharepointConnections)
    .where(eq(sharepointConnections.organizationId, ids.orgA));
  await testDb
    .delete(entities)
    .where(inArray(entities.id, documents.splice(0)));
  await testDb
    .update(organizationSettings)
    .set({
      sharepointConnectionEnabled: true,
      sharepointAccessPolicy: SHAREPOINT_ACCESS_POLICY.off,
    })
    .where(eq(organizationSettings.organizationId, ids.orgA));
  await setVisibility(visibilityBefore);
  await connectSharepointMember(fixture, ids.userA1);
  graph = createFakeGraph();
  events = [];
});

afterAll(async () => {
  await testDb
    .delete(sharepointFileLinks)
    .where(eq(sharepointFileLinks.organizationId, ids.orgA));
  await testDb
    .delete(sharepointConnections)
    .where(eq(sharepointConnections.organizationId, ids.orgA));
  await testDb.delete(entities).where(inArray(entities.id, documents));
  await testDb
    .update(organizationSettings)
    .set(settingsBefore)
    .where(eq(organizationSettings.organizationId, ids.orgA));
  await setVisibility(visibilityBefore);
  s3.stop();
  await releaseRlsFixture();
});

describe("who besides the caller can open a matter", () => {
  test("follows the matter's visibility and its assignments", async () => {
    await setVisibility("assigned_only");
    expect(await readerIds()).toEqual([]);

    await setVisibility("admins_and_assigned");
    expect(await readerIds()).toEqual([ids.userAdmin]);

    await setVisibility("all_members");
    expect(await readerIds()).toEqual([ids.userA2, ids.userAdmin].toSorted());
  });

  test("names each person and says what the organization asks", async () => {
    await setVisibility("admins_and_assigned");
    await setPolicy(SHAREPOINT_ACCESS_POLICY.warn);

    expect(await readers()).toEqual({
      policy: SHAREPOINT_ACCESS_POLICY.warn,
      visibility: "admins_and_assigned",
      readers: [
        {
          userId: ids.userAdmin,
          name: expect.any(String),
          email: expect.any(String),
          image: null,
        },
      ],
    });
  });

  test("answers as absent while the organization has SharePoint off", async () => {
    await testDb
      .update(organizationSettings)
      .set({ sharepointConnectionEnabled: false })
      .where(eq(organizationSettings.organizationId, ids.orgA));

    expect(refusalOf(await readers()).status).toBe(403);
  });
});

describe("importing under warn", () => {
  test("imports nothing without the confirmation while others can open the matter", async () => {
    await setVisibility("admins_and_assigned");
    await setPolicy(SHAREPOINT_ACCESS_POLICY.warn);

    expect(refusalOf(await importFile())).toMatchObject({
      status: 409,
      body: { code: SHAREPOINT_ACCESS_WARNING_UNCONFIRMED_CODE },
    });
    expect(graph.requests).toEqual([]);
    expect(documents).toEqual([]);
    expect(events).toEqual([]);
  });

  test("imports with the confirmation and records what was confirmed", async () => {
    await setVisibility("all_members");
    await setPolicy(SHAREPOINT_ACCESS_POLICY.warn);

    const answer = await importFile({ confirmAccessWarning: true });

    expect(answer).toMatchObject({ results: [{ status: "created" }] });
    expect(confirmations()).toEqual([
      expect.objectContaining({
        resourceType: "workspace",
        resourceId: ids.wsA1,
        metadata: {
          operation: "sharepoint_access_warning_confirmed",
          policy: SHAREPOINT_ACCESS_POLICY.warn,
          matterVisibility: "all_members",
          otherReaders: 2,
          files: [{ driveId: DRIVE_ID, itemId: ITEM_ID }],
        },
      }),
    ]);
  });

  test("asks nothing when only the caller can open the matter", async () => {
    await setVisibility("assigned_only");
    await setPolicy(SHAREPOINT_ACCESS_POLICY.warn);

    expect(await importFile()).toMatchObject({
      results: [{ status: "created" }],
    });
    expect(confirmations()).toEqual([]);
  });
});

describe("importing under off", () => {
  test("asks nothing and records no confirmation", async () => {
    await setVisibility("all_members");

    expect(await importFile()).toMatchObject({
      results: [{ status: "created" }],
    });
    expect(confirmations()).toEqual([]);
  });
});

describe("keeping a document up to date under warn", () => {
  test("turning it on needs the confirmation and changes nothing without it", async () => {
    const entityId = await seedSnapshot();
    await setVisibility("admins_and_assigned");
    await setPolicy(SHAREPOINT_ACCESS_POLICY.warn);

    expect(
      refusalOf(
        await updateLink(entityId, { mode: SHAREPOINT_FILE_LINK_MODE.synced }),
      ),
    ).toMatchObject({
      status: 409,
      body: { code: SHAREPOINT_ACCESS_WARNING_UNCONFIRMED_CODE },
    });
    expect(await storedMode(entityId)).toBe(SHAREPOINT_FILE_LINK_MODE.snapshot);
    expect(events).toEqual([]);

    expect(
      await updateLink(entityId, {
        mode: SHAREPOINT_FILE_LINK_MODE.synced,
        confirmAccessWarning: true,
      }),
    ).toMatchObject({ link: { mode: SHAREPOINT_FILE_LINK_MODE.synced } });
    expect(confirmations()).toEqual([
      expect.objectContaining({
        resourceType: "entity",
        resourceId: entityId,
        metadata: {
          operation: "sharepoint_access_warning_confirmed",
          policy: SHAREPOINT_ACCESS_POLICY.warn,
          matterVisibility: "admins_and_assigned",
          otherReaders: 1,
        },
      }),
    ]);
  });

  test("a document already kept up to date is not asked about again", async () => {
    const entityId = await seedSnapshot();
    await updateLink(entityId, { mode: SHAREPOINT_FILE_LINK_MODE.synced });
    await setVisibility("all_members");
    await setPolicy(SHAREPOINT_ACCESS_POLICY.warn);
    events = [];

    expect(
      await updateLink(entityId, { mode: SHAREPOINT_FILE_LINK_MODE.synced }),
    ).toMatchObject({ link: { mode: SHAREPOINT_FILE_LINK_MODE.synced } });
    expect(confirmations()).toEqual([]);
  });

  test("stopping it asks nothing", async () => {
    const entityId = await seedSnapshot();
    await updateLink(entityId, { mode: SHAREPOINT_FILE_LINK_MODE.synced });
    await setVisibility("all_members");
    await setPolicy(SHAREPOINT_ACCESS_POLICY.warn);

    expect(
      await updateLink(entityId, { mode: SHAREPOINT_FILE_LINK_MODE.snapshot }),
    ).toMatchObject({ link: { mode: SHAREPOINT_FILE_LINK_MODE.snapshot } });
  });
});

describe("the organization's policy", () => {
  const setSharepointAccessPolicy = createSetSharepointAccessPolicy(() => true);
  const setAccessPolicy = async (policy: SharepointAccessPolicy) =>
    await setSharepointAccessPolicy.handler(
      asTestRaw<Parameters<typeof setSharepointAccessPolicy.handler>[0]>({
        body: { policy },
        safeDb: createSafeDb(testDb, [], ids.orgA, ids.userAdmin),
        session: { activeOrganizationId: ids.orgA },
        user: { id: ids.userAdmin },
        memberRole: sessionMemberRole("owner"),
        recordAuditEvent,
        request: new Request(
          "https://api.example.test/v1/sharepoint/access-policy",
        ),
        route: "/v1/sharepoint/access-policy",
      }),
    );

  const statusPolicy = async () => {
    const answer = await sharepointConnectionStatus.handler(
      createTestHandlerContext<
        Parameters<typeof sharepointConnectionStatus.handler>[0]
      >(callAs(ids.userA1)),
    );
    if (answer instanceof HttpStatusResponse) {
      return panic("The status read was refused", { answer });
    }
    return answer.accessPolicy;
  };

  test("is stored, audited once per change and read back by the status", async () => {
    expect(await statusPolicy()).toBe(SHAREPOINT_ACCESS_POLICY.off);

    expect(await setAccessPolicy(SHAREPOINT_ACCESS_POLICY.warn)).toEqual({
      policy: SHAREPOINT_ACCESS_POLICY.warn,
    });
    expect(await setAccessPolicy(SHAREPOINT_ACCESS_POLICY.warn)).toEqual({
      policy: SHAREPOINT_ACCESS_POLICY.warn,
    });

    expect(await statusPolicy()).toBe(SHAREPOINT_ACCESS_POLICY.warn);
    expect(events.map(({ changes }) => changes)).toEqual([
      {
        sharepointAccessPolicy: {
          old: SHAREPOINT_ACCESS_POLICY.off,
          new: SHAREPOINT_ACCESS_POLICY.warn,
        },
      },
    ]);
  });

  test("outlasts turning SharePoint off and on again", async () => {
    await setPolicy(SHAREPOINT_ACCESS_POLICY.warn);
    // Turning off runs this purge on the root pool, which the fixture has
    // not got; the purge itself takes the transaction.
    await testDb.transaction(
      async (tx) =>
        await purgeSharepointForOrg(testTransaction(tx), {
          organizationId: ids.orgA,
          recordAuditEvent,
        }),
    );
    const turnOn = async () =>
      await setSharepointEnablement.handler(
        asTestRaw<Parameters<typeof setSharepointEnablement.handler>[0]>({
          body: { enabled: true },
          safeDb: createSafeDb(testDb, [], ids.orgA, ids.userAdmin),
          session: { activeOrganizationId: ids.orgA },
          user: { id: ids.userAdmin },
          memberRole: sessionMemberRole("owner"),
          recordAuditEvent,
          request: new Request(
            "https://api.example.test/v1/sharepoint/enablement",
          ),
          route: "/v1/sharepoint/enablement",
        }),
      );

    expect(
      await testDb
        .select({
          enabled: organizationSettings.sharepointConnectionEnabled,
          policy: organizationSettings.sharepointAccessPolicy,
        })
        .from(organizationSettings)
        .where(eq(organizationSettings.organizationId, ids.orgA)),
    ).toEqual([{ enabled: false, policy: SHAREPOINT_ACCESS_POLICY.warn }]);
    expect(await turnOn()).toEqual({ enabled: true });
    await connectSharepointMember(fixture, ids.userA1);

    expect(await statusPolicy()).toBe(SHAREPOINT_ACCESS_POLICY.warn);
  });

  test("the database takes no other value", async () => {
    const refused = await rejectionOf(
      testDb.execute(
        sql`UPDATE organization_settings SET sharepoint_access_policy = 'block' WHERE organization_id = ${ids.orgA}`,
      ),
    );

    expect(refused).toMatchObject({
      cause: {
        constraint: "organization_settings_sharepoint_access_policy_check",
      },
    });
  });
});

describe("cost", () => {
  const seed = async (size: number) =>
    await seedSharepointAccessScaling(testDb, {
      organizationId: ids.orgA,
      workspaceId: ids.wsA1,
      userId: ids.userA1,
      size,
    });

  test("listing a matter's readers costs the same however many can open it", async () => {
    await setVisibility("all_members");
    const measureAt = async (size: number) => {
      const seeded = await seed(size);
      try {
        return await sharepointMatterReadersScalingScenario.measure(seeded);
      } finally {
        await seeded.cleanup();
      }
    };
    const at10 = await measureAt(10);
    const at200 = await measureAt(200);
    expect(at200.rows - at10.rows).toBe(190);
    expect(
      readScalingViolations({
        small: at10,
        large: at200,
        budget: { maxStatements: 6, maxTransactionRoundTrips: 0 },
      }),
    ).toEqual([]);
  });

  test("changing the policy costs the same however many people the organization holds", async () => {
    const measureAt = async (size: number, policy: SharepointAccessPolicy) => {
      const seeded = await seed(size);
      try {
        return await sharepointAccessPolicyScalingScenario.measure({
          ...seeded,
          policy,
        });
      } finally {
        await seeded.cleanup();
      }
    };
    await setPolicy(SHAREPOINT_ACCESS_POLICY.off);
    const at10 = await measureAt(10, SHAREPOINT_ACCESS_POLICY.warn);
    const at200 = await measureAt(200, SHAREPOINT_ACCESS_POLICY.off);
    expect(
      writeScalingViolations({
        small: at10,
        large: at200,
        budget: { maxStatements: 6, maxTransactionRoundTrips: 0 },
      }),
    ).toEqual([]);
  });
});
