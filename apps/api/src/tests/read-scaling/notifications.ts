import { panic } from "better-result";
import { eq, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";

import {
  NOTIFICATION_ENTITY_TYPE,
  NOTIFICATION_KIND,
} from "@stll/api-contract/notifications";

import { entities, notifications } from "@/api/db/schema";
import { createMembershipSafeDb } from "@/api/db/scoped";
import listNotifications from "@/api/handlers/notifications/list";
import type { SafeId } from "@/api/lib/branded-types";
import { runWithMeasuredQueryCounter } from "@/api/lib/db-query-counter";
import { executedRows } from "@/api/lib/db/executed-rows";
import { isRecord, isUnknownArray } from "@/api/lib/type-guards";
import {
  createTestHandlerContext,
  NO_AUDIT,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import {
  type TestDatabase,
  withQueryLogger,
} from "@/api/tests/security/test-utils";

type NotificationReader = {
  database: TestDatabase;
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  workspaceId: SafeId<"workspace">;
};

type SeedOptions = NotificationReader & {
  /** Unread events of one item, all newer than the others. */
  concentrated: number;
  /** Items with `eventsPerItem` unread events each. */
  items: number;
  eventsPerItem: number;
  /** Somebody else in the firm, whose rows fill the rest of the table. */
  otherUserId: SafeId<"user">;
};

/** Other people's rows, so that one inbox is a small part of the table. */
const OTHER_ROWS = 10_000;

const TASK_NAME = "Check the minutes";

/** An inbox of unread comments: one busy task, and many quieter ones. */
export const seedNotificationScaling = async ({
  concentrated,
  eventsPerItem,
  items,
  otherUserId,
  ...reader
}: SeedOptions) => {
  const { database, organizationId, userId, workspaceId } = reader;
  await database.execute(sql`
    INSERT INTO entities (id, workspace_id, kind, name)
    SELECT gen_random_uuid(), ${workspaceId}, 'task', ${TASK_NAME}
      FROM generate_series(0, ${items}::int)`);
  // Task 0 holds the concentrated events; the rest are spread round by round.
  await database.execute(sql`
    INSERT INTO notifications
      (id, user_id, organization_id, workspace_id, kind, metadata,
       entity_type, entity_id, idempotency_key, created_at)
    SELECT gen_random_uuid(), ${userId}, ${organizationId}, ${workspaceId},
           ${NOTIFICATION_KIND.COMMENT}, '{"actorName":"Ada"}'::jsonb,
           ${NOTIFICATION_ENTITY_TYPE.TASK}, task.id::text,
           'scaling:' || task.id || ':' || event,
           timestamptz '2026-12-01 09:00:00Z'
             + (CASE task.position WHEN 0 THEN 100000000 ELSE task.position END
                + event * 10000) * interval '1 millisecond'
      FROM (SELECT id, row_number() OVER (ORDER BY id) - 1 AS position
              FROM entities
             WHERE workspace_id = ${workspaceId} AND name = ${TASK_NAME}) task
      CROSS JOIN LATERAL generate_series(
        1, CASE task.position WHEN 0 THEN ${concentrated}::int
             ELSE ${eventsPerItem}::int END) event`);
  await database.execute(sql`
    INSERT INTO notifications
      (id, user_id, organization_id, workspace_id, kind, metadata,
       entity_type, entity_id, idempotency_key, created_at)
    SELECT gen_random_uuid(), ${otherUserId}, ${organizationId}, ${workspaceId},
           ${NOTIFICATION_KIND.COMMENT}, '{"actorName":"Ada"}'::jsonb,
           ${NOTIFICATION_ENTITY_TYPE.TASK}, gen_random_uuid()::text,
           'scaling:' || event,
           timestamptz '2026-12-01 09:00:00Z' + event * interval '1 minute'
      FROM generate_series(1, ${OTHER_ROWS}::int) event`);
  await database.execute(sql`ANALYZE notifications`);
  return {
    ...reader,
    cleanup: async () => {
      await database
        .delete(notifications)
        .where(sql`${notifications.idempotencyKey} like 'scaling:%'`);
      await database.delete(entities).where(eq(entities.name, TASK_NAME));
      await database.execute(sql`ANALYZE notifications`);
    },
  };
};

type NotificationFixture = Awaited<ReturnType<typeof seedNotificationScaling>>;

type SentStatement = { params: readonly unknown[]; text: string };

const inboxDb = (
  { organizationId, userId }: NotificationReader,
  database: TestDatabase,
) =>
  createMembershipSafeDb(database, {
    organizationId,
    serverValidatedWorkspaceIds: [],
    userId,
  });

const listPage = async (
  reader: NotificationFixture,
  sent: SentStatement[] = [],
) => {
  const response = await listNotifications.handler(
    createTestHandlerContext<Parameters<typeof listNotifications.handler>[0]>({
      safeDb: inboxDb(
        reader,
        withQueryLogger(reader.database, {
          logQuery: (text, params) => {
            sent.push({ params, text });
          },
        }),
      ),
      scopedDb: NO_DB,
      audit: NO_AUDIT,
      session: { activeOrganizationId: reader.organizationId },
      user: { id: reader.userId },
      query: {},
    }),
  );
  return "items" in response
    ? response
    : panic("Notification scaling requires a page");
};

export const notificationsScalingScenario = {
  name: "notifications",
  definition: listNotifications,
  measure: async (fixture: NotificationFixture) =>
    await runWithMeasuredQueryCounter(async (counter) => {
      const response = await listPage(fixture);
      return {
        statements: counter.count,
        transactionRoundTrips: counter.transactions,
        responseBytes: Buffer.byteLength(JSON.stringify(response)),
        rows: response.items.length,
      };
    }),
};

/** A logged statement with its parameters bound again. */
const boundStatement = ({ params, text }: SentStatement): SQL =>
  sql.join(
    text
      .split(/\$(\d+)/u)
      .map((part, index) =>
        index % 2 === 0 ? sql.raw(part) : sql`${params[Number(part) - 1]}`,
      ),
  );

const numberField = (node: Record<string, unknown>, field: string): number => {
  const value = node[field];
  return typeof value === "number"
    ? value
    : panic(`EXPLAIN reports no ${field}`);
};

/** Rows a plan's nodes produced or threw away, over all their loops. */
const rowsHandled = (node: Record<string, unknown>): number => {
  const count = (field: string) =>
    field in node ? numberField(node, field) : 0;
  const children = node["Plans"] ?? [];
  if (!isUnknownArray(children) || !children.every(isRecord)) {
    return panic("EXPLAIN plan has malformed children");
  }
  return (
    (count("Actual Rows") +
      count("Rows Removed by Filter") +
      count("Rows Removed by Join Filter")) *
      count("Actual Loops") +
    children.reduce((total, child) => total + rowsHandled(child), 0)
  );
};

/**
 * What a page's statements about notifications cost together, under the row
 * security the page is read with: shared blocks, and the rows their plans
 * handle, which show a join of an item's events with each other.
 */
export const measureNotificationPageWork = async (
  fixture: NotificationFixture,
) => {
  const sent: SentStatement[] = [];
  await listPage(fixture, sent);
  const reads = sent.filter(
    ({ text }) =>
      /^\s*(?:select|with)\b/iu.test(text) && text.includes('"notifications"'),
  );
  const measured = await inboxDb(
    fixture,
    fixture.database,
  )(async (tx) => {
    const work = { blocks: 0, rows: 0 };
    for (const read of reads) {
      const [explained] = executedRows(
        await tx.execute(
          sql`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${boundStatement(read)}`,
        ),
      );
      const plans = isRecord(explained) ? explained["QUERY PLAN"] : undefined;
      const top = isUnknownArray(plans) ? plans.at(0) : undefined;
      const root = isRecord(top) ? top["Plan"] : undefined;
      if (!isRecord(top) || !isRecord(root)) {
        return panic("EXPLAIN returned no plan");
      }
      work.blocks +=
        numberField(root, "Shared Hit Blocks") +
        numberField(root, "Shared Read Blocks");
      work.rows += rowsHandled(root);
    }
    return work;
  });
  return measured.unwrap("Notification statements are explained");
};
