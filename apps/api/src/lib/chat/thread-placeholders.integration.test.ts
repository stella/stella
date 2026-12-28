import { panic } from "better-result";
import { afterAll, describe, expect, test } from "bun:test";
import { inArray } from "drizzle-orm";

import { createTestState } from "@stll/test-state";

import {
  chatThreadPlaceholders,
  chatThreads,
  chatThreadShares,
} from "@/api/db/schema";
import { createScopedDb } from "@/api/db/scoped";
import { env } from "@/api/env";
import { toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { getPgErrorCode, PG_ERROR } from "@/api/lib/pg-error";
import { driverScopedDb } from "@/api/tests/helpers/test-transaction";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";

const testState = createTestState({ file: import.meta.path, config: env });
let fixture: Awaited<ReturnType<typeof getRlsFixture>>;
const seededThreadIds: SafeId<"chatThread">[] = [];

testState.beforeAll(async () => {
  fixture = await getRlsFixture();
});

afterAll(async () => {
  if (seededThreadIds.length > 0) {
    await fixture.testDb
      .delete(chatThreads)
      .where(inArray(chatThreads.id, seededThreadIds));
  }
  await releaseRlsFixture();
});

/** A thread of A1 with one placeholder, shared with the admin to read and
 *  with A2 to write. */
const seedSharedThread = async () => {
  const { ids, testDb } = fixture;
  const threadId = toSafeId<"chatThread">(Bun.randomUUIDv7());
  seededThreadIds.push(threadId);
  await testDb.insert(chatThreads).values({
    id: threadId,
    organizationId: ids.orgA,
    title: "Placeholders",
    userId: ids.userA1,
  });
  await testDb.insert(chatThreadPlaceholders).values({
    label: "PERSON",
    number: 1,
    original: "Klára Hollensteiner",
    threadId,
  });
  await testDb.insert(chatThreadShares).values(
    [
      { role: "view" as const, userId: ids.userAdmin },
      { role: "cowork" as const, userId: ids.userA2 },
    ].map((share) => ({
      ...share,
      invitedByUserId: ids.userA1,
      organizationId: ids.orgA,
      targetKind: "member" as const,
      threadId,
    })),
  );
  return threadId;
};

const ownerOf = (ids: TestIds) => ({
  organizationId: ids.orgA,
  userId: ids.userA1,
  workspaceIds: [ids.wsA1, ids.wsA2],
});

/** Who may read a thread's placeholders and add to them. */
const PEOPLE = {
  "its owner": { access: true, of: ownerOf },
  "a co-worker": {
    access: true,
    of: (ids: TestIds) => ({ ...ownerOf(ids), userId: ids.userA2 }),
  },
  "a reader it is shared with": {
    access: false,
    of: (ids: TestIds) => ({ ...ownerOf(ids), userId: ids.userAdmin }),
  },
  "its owner in another organization": {
    access: false,
    of: (ids: TestIds) => ({
      ...ownerOf(ids),
      organizationId: ids.orgB,
      workspaceIds: [ids.wsB1],
    }),
  },
  "a member of another organization": {
    access: false,
    of: (ids: TestIds) => ({
      organizationId: ids.orgB,
      userId: ids.userB1,
      workspaceIds: [ids.wsB1],
    }),
  },
} as const satisfies Record<
  string,
  {
    access: boolean;
    of: (ids: TestIds) => {
      organizationId: SafeId<"organization">;
      userId: SafeId<"user">;
      workspaceIds: SafeId<"workspace">[];
    };
  }
>;

/** How many of the thread's placeholders a person reads, and why the database
 *  refuses one they add, if it does. */
const accessTo = async (
  threadId: SafeId<"chatThread">,
  of: (typeof PEOPLE)[keyof typeof PEOPLE]["of"],
) => {
  const { organizationId, userId, workspaceIds } = of(fixture.ids);
  const scopedDb = driverScopedDb(
    createScopedDb(fixture.testDb, workspaceIds, organizationId, userId),
  );
  const read = await scopedDb(
    async (tx) =>
      await tx
        .select({ original: chatThreadPlaceholders.original })
        .from(chatThreadPlaceholders)
        .where(inArray(chatThreadPlaceholders.threadId, [threadId])),
  );
  try {
    await scopedDb(async (tx) => {
      await tx.insert(chatThreadPlaceholders).values({
        label: "PERSON",
        number: 2,
        original: "Tomáš Vrbický",
        threadId,
      });
    });
    return { read: read.length, refusal: undefined };
  } catch (error) {
    return {
      read: read.length,
      refusal:
        getPgErrorCode(error) ?? panic("The insert failed otherwise", error),
    };
  }
};

describe("who reads and extends a thread's placeholders", () => {
  for (const [person, { access, of }] of Object.entries(PEOPLE)) {
    test(person, async () => {
      const threadId = await seedSharedThread();

      expect(await accessTo(threadId, of)).toEqual(
        access
          ? { read: 1, refusal: undefined }
          : { read: 0, refusal: PG_ERROR.INSUFFICIENT_PRIVILEGE },
      );
    });
  }

  test("a member it is not shared with", async () => {
    const threadId = await seedSharedThread();
    await fixture.testDb
      .delete(chatThreadShares)
      .where(inArray(chatThreadShares.threadId, [threadId]));
    const { ids, testDb } = fixture;
    const scopedDb = driverScopedDb(
      createScopedDb(testDb, [ids.wsA1, ids.wsA2], ids.orgA, ids.userA2),
    );

    expect(
      await scopedDb(
        async (tx) =>
          await tx
            .select({ original: chatThreadPlaceholders.original })
            .from(chatThreadPlaceholders)
            .where(inArray(chatThreadPlaceholders.threadId, [threadId])),
      ),
    ).toEqual([]);
  });
});
