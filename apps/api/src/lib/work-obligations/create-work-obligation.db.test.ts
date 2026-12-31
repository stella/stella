import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import {
  entities,
  workObligationEvents,
  workObligations,
} from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import type { TaskStatus } from "@/api/lib/entity-constants";
import { createWorkObligation } from "@/api/lib/work-obligations/create-work-obligation";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

const ids = createTestIds();
let database: TestDatabase;

// timeout: migrates and seeds the shared test database on a first run.
beforeAll(async () => {
  database = await getTestDb();
  await setupRlsTestData(database, ids);
}, 120_000);

afterAll(async () => {
  await releaseTestDb();
});

const OWNERS = {
  colleague: ids.userAdmin,
  creator: ids.userA1,
  nobody: null,
} as const;

type NewWork = {
  acknowledged: boolean;
  /** Each event with the details that tell it apart. */
  events: Record<string, unknown>;
  owner: keyof typeof OWNERS;
  status: string;
  taskStatus: TaskStatus;
};

const CREATED = { type: "created" };

const ownedBy = (owner: keyof typeof OWNERS) => ({
  nextOwnerUserId: OWNERS[owner],
  previousOwnerUserId: null,
  type: "ownership_changed",
});

const NEW_WORK: NewWork[] = [
  {
    acknowledged: false,
    events: { created: CREATED },
    owner: "nobody",
    status: "unassigned",
    taskStatus: "open",
  },
  {
    acknowledged: true,
    events: {
      acknowledged: { type: "acknowledged" },
      created: CREATED,
      owner_assigned: ownedBy("creator"),
    },
    owner: "creator",
    status: "active",
    taskStatus: "open",
  },
  {
    acknowledged: false,
    events: { created: CREATED, owner_assigned: ownedBy("colleague") },
    owner: "colleague",
    status: "awaiting_acknowledgement",
    taskStatus: "open",
  },
  {
    acknowledged: false,
    events: {
      completed: {
        nextStatus: "completed",
        previousStatus: "unassigned",
        type: "status_changed",
      },
      created: CREATED,
    },
    owner: "nobody",
    status: "completed",
    taskStatus: "done",
  },
  {
    acknowledged: false,
    events: {
      cancelled: {
        nextStatus: "cancelled",
        previousStatus: "awaiting_acknowledgement",
        type: "status_changed",
      },
      created: CREATED,
      owner_assigned: ownedBy("colleague"),
    },
    owner: "colleague",
    status: "cancelled",
    taskStatus: "cancelled",
  },
];

test.each(NEW_WORK)(
  "work owned by $owner on a task that is $taskStatus starts $status, with its history",
  async ({ acknowledged, events, owner, status, taskStatus }) => {
    const entityId = createSafeId<"entity">();
    await database.insert(entities).values({
      id: entityId,
      kind: "task",
      name: "File the response",
      status: taskStatus,
      workspaceId: ids.wsA1,
    });

    await database.transaction(async (tx) => {
      await createWorkObligation({
        actorUserId: ids.userA1,
        agendaKind: "task",
        entityId,
        hardDeadlineDate: null,
        ownerUserId: OWNERS[owner],
        taskStatus,
        tx: testTransaction(tx),
        workingTargetDate: null,
        workspaceId: ids.wsA1,
      });
    });

    const [work] = await database
      .select()
      .from(workObligations)
      .where(eq(workObligations.entityId, entityId));
    expect(work).toMatchObject({
      acknowledgedByUserId: acknowledged ? ids.userA1 : null,
      ownerUserId: OWNERS[owner],
      status,
    });
    expect(work?.acknowledgedAt !== null).toBe(acknowledged);
    const stored = await database
      .select()
      .from(workObligationEvents)
      .where(eq(workObligationEvents.obligationEntityId, entityId));
    // No cause: this path is the origin of the work.
    expect(
      new Map<string, unknown>(
        stored.map(({ details, type }) => [type, details]),
      ),
    ).toEqual(new Map(Object.entries(events)));
    expect(stored).toHaveLength(Object.keys(events).length);
    // Whoever owns the work, its creator did all of this.
    expect([...new Set(stored.map(({ actorUserId }) => actorUserId))]).toEqual([
      ids.userA1,
    ]);
  },
);
