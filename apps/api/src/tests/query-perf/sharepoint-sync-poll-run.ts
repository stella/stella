import { panic } from "better-result";
import { eq, sql } from "drizzle-orm";

import { SHAREPOINT_FILE_LINK_MODE } from "@stll/api-contract/sharepoint";
import { Temporal } from "@stll/time";

import { member, organization, user } from "@/api/db/auth-schema";
import { stella } from "@/api/db/rls";
import {
  entities,
  organizationSettings,
  sharepointConnections,
  sharepointFileLinks,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import { markRlsDatabase, type TransactionOf } from "@/api/db/scoped";
import { delegatedReadScopes } from "@/api/lib/auth/microsoft365/capabilities";
import { encryptSharepointSecret } from "@/api/lib/auth/microsoft365/crypto";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import { createSharepointSyncPollTask } from "@/api/lib/scheduler/tasks/sharepoint-sync-poll";
import type { SchedulerTask } from "@/api/lib/scheduler/types";
import { recordNewOrganizationAccessState } from "@/api/lib/usage/organization-access-state";
import type {
  GatedTestClientScope,
  GatedTestDb,
} from "@/api/tests/gated-test-database";
import { mintAuthProviderIdValue } from "@/api/tests/helpers/auth-provider-id";
import { createFakeGraph } from "@/api/tests/helpers/fake-graph";
import { withTestFetch } from "@/api/tests/helpers/test-fetch";

import { measureScheduledTaskReplay } from "./scheduled-task-replay";
import { QUERY_PERF_CONNECTION_SETTINGS } from "./settings";

const ORGANIZATION_ID = toSafeId<"organization">(
  "01990000-00d2-7000-8000-000000000001",
);
const USER_ID = toSafeId<"user">("01990000-00d2-7000-8000-000000000002");
const WORKSPACE_ID = toSafeId<"workspace">(
  "01990000-00d2-7000-8000-000000000003",
);
const NOW = new Date("2026-12-07T09:00:00Z");
const DRIVE_ID = "b!measurementDrive";
const ORIGINAL = { eTag: '"{A},1"', cTag: '"c:{A},1"' } as const;
const EDITED = { eTag: '"{A},2"', cTag: '"c:{A},2"' } as const;
/** Links due for their check: the run's fixed batch. */
const DUE_LINKS = 25;
/** Due links whose item changed in SharePoint since; the rest are unchanged. */
const CHANGED_LINKS = 5;
const INSERT_CHUNK = 1000;

/**
 * Links are under forced row-level security: seed them as the application
 * role, inside the measured matter.
 */
const asMatter = async <T>(
  db: GatedTestDb,
  run: (tx: TransactionOf<GatedTestDb>) => Promise<T>,
) =>
  await db.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL ROLE ${sql.identifier(stella.name)}`);
    await tx.execute(
      sql`SELECT set_config('app.organization_id', ${ORGANIZATION_ID}, true), set_config('app.workspace_ids', ${`{${WORKSPACE_ID}}`}, true)`,
    );
    return await run(tx);
  });

/** `count` documents of the measured matter, each linked to an item of its own. */
const insertLinks = async (
  db: GatedTestDb,
  { count, nextCheckAt }: { count: number; nextCheckAt: Date },
) => {
  const itemIds: string[] = [];
  for (let start = 0; start < count; start += INSERT_CHUNK) {
    const rows = Array.from(
      { length: Math.min(INSERT_CHUNK, count - start) },
      () => ({
        entityId: createSafeId<"entity">(),
        itemId: createSafeId<"sharepointFileLink">(),
      }),
    );
    // db-await-in-loop: seeds the links in bounded chunks before the measured run.
    await db.insert(entities).values(
      rows.map(({ entityId, itemId }) => ({
        id: entityId,
        workspaceId: WORKSPACE_ID,
        kind: "document" as const,
        name: `${itemId}.docx`,
        createdBy: USER_ID,
      })),
    );
    // db-await-in-loop: each chunk's documents get their links in the same chunk.
    await asMatter(db, async (tx) => {
      await tx.insert(sharepointFileLinks).values(
        rows.map(({ entityId, itemId }) => ({
          organizationId: ORGANIZATION_ID,
          workspaceId: WORKSPACE_ID,
          entityId,
          driveId: DRIVE_ID,
          itemId,
          webUrl: `https://contoso.sharepoint.com/${itemId}.docx`,
          remoteEtag: ORIGINAL.eTag,
          remoteCtag: ORIGINAL.cTag,
          remoteContentHash: "a".repeat(64),
          createdBy: USER_ID,
          mode: SHAREPOINT_FILE_LINK_MODE.synced,
          syncUserId: USER_ID,
          nextCheckAt,
        })),
      );
    });
    itemIds.push(...rows.map(({ itemId }) => itemId));
  }
  return itemIds;
};

/**
 * The member's due links beside `history` synced links checked recently,
 * which the claim must not walk.
 */
const seedLinks = async (db: GatedTestDb, history: number) => {
  await asMatter(
    db,
    async (tx) =>
      await tx
        .delete(sharepointFileLinks)
        .where(eq(sharepointFileLinks.organizationId, ORGANIZATION_ID)),
  );
  await db.delete(entities).where(eq(entities.workspaceId, WORKSPACE_ID));
  const due = await insertLinks(db, {
    count: DUE_LINKS,
    nextCheckAt: new Date(NOW.getTime() - 60 * 1000),
  });
  await insertLinks(db, {
    count: history,
    nextCheckAt: new Date(NOW.getTime() + 60 * 1000),
  });
  await db.execute(sql`ANALYZE sharepoint_file_links, entities`);
  return due;
};

/** The organization, its owner assigned to one matter, and the owner's live connection. */
const seedMember = async (db: GatedTestDb) => {
  await db
    .insert(user)
    .values({
      email: "sharepoint-sync-measurement@example.test",
      emailVerified: true,
      id: USER_ID,
      name: "SharePoint sync measurement",
    })
    .onConflictDoNothing();
  await db
    .insert(organization)
    .values({
      createdAt: NOW,
      id: ORGANIZATION_ID,
      name: "SharePoint sync measurement",
      slug: "sharepoint-sync-measurement",
    })
    .onConflictDoNothing();
  await recordNewOrganizationAccessState(db, {
    organizationId: ORGANIZATION_ID,
    now: NOW,
  });
  await db
    .insert(member)
    .values({
      id: mintAuthProviderIdValue(),
      organizationId: ORGANIZATION_ID,
      userId: USER_ID,
      role: "owner",
      createdAt: NOW,
    })
    .onConflictDoNothing();
  await db
    .insert(workspaces)
    .values({
      id: WORKSPACE_ID,
      organizationId: ORGANIZATION_ID,
      name: "SharePoint sync measurement",
      reference: WORKSPACE_ID,
    })
    .onConflictDoNothing();
  await db
    .insert(workspaceMembers)
    .values({ workspaceId: WORKSPACE_ID, userId: USER_ID })
    .onConflictDoNothing();
  await db
    .insert(organizationSettings)
    .values({
      organizationId: ORGANIZATION_ID,
      sharepointConnectionEnabled: true,
    })
    .onConflictDoUpdate({
      target: organizationSettings.organizationId,
      set: { sharepointConnectionEnabled: true },
    });
  await db
    .delete(sharepointConnections)
    .where(eq(sharepointConnections.organizationId, ORGANIZATION_ID));
  const encrypted = await encryptSharepointSecret({
    purpose: "sharepoint_access_token",
    secret: "graph-access-token",
    organizationId: ORGANIZATION_ID,
    userId: USER_ID,
  });
  await db.insert(sharepointConnections).values({
    id: createSafeId<"sharepointConnection">(),
    organizationId: ORGANIZATION_ID,
    userId: USER_ID,
    accessTokenEncrypted: encrypted.ciphertext,
    accessTokenIv: encrypted.iv,
    // The token store judges expiry by the wall clock, not the due slot.
    expiresAt: new Date(Temporal.Now.instant().epochMilliseconds + 3_600_000),
    status: "connected",
    scope: delegatedReadScopes(["files.read"]),
  });
};

/**
 * The check's member actor opens its transactions on the replay's database,
 * so its statements land in the rolled-back measurement and are recorded.
 */
const pollOnReplayDatabase: SchedulerTask = async (context) =>
  await createSharepointSyncPollTask({
    database: markRlsDatabase(context.db),
  })(context);

/**
 * The check's fixed due batch (25 links of one member, 5 of them changed in
 * SharePoint), measured beside 1,000 and 10,000 synced links not yet due.
 * Graph is an in-memory fake: the budget covers the database work only.
 */
export const measureSharepointSyncPollHistory = async (
  openClient: GatedTestClientScope["openClient"],
) => {
  const { db } = openClient({ connection: QUERY_PERF_CONNECTION_SETTINGS });
  await seedMember(db);
  const measurements = [];
  for (const history of [1000, 10_000]) {
    // db-await-in-loop: each history size is seeded on its own before its run is measured.
    const due = await seedLinks(db, history);
    const graph = createFakeGraph();
    for (const [index, itemId] of due.entries()) {
      graph.put(DRIVE_ID, itemId, index < CHANGED_LINKS ? EDITED : ORIGINAL);
    }
    // db-await-in-loop: one measured check per independently seeded history size.
    const measured = await withTestFetch(
      graph.fetch,
      async () =>
        await measureScheduledTaskReplay({
          openClient,
          label: "SharePoint sync poll",
          task: pollOnReplayDatabase,
          now: NOW,
        }),
    );
    if (graph.requests.length !== DUE_LINKS) {
      panic("The SharePoint check measurement missed its due links", {
        requests: graph.requests.length,
      });
    }
    measurements.push({ history, ...measured });
  }
  return measurements;
};
