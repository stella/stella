import {
  afterAll,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";

import { LIMITS } from "@/api/lib/limits";
import { readScalingViolations } from "@/api/tests/read-scaling/measurement";
import {
  measureNotificationPageWork,
  notificationsScalingScenario,
  seedNotificationScaling,
} from "@/api/tests/read-scaling/notifications";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

// timeout: seeds and analyzes thousands of rows per shape.
setDefaultTimeout(120_000);

let testDb: TestDatabase;
let ids: TestIds;

beforeAll(async () => {
  ({ testDb, ids } = await getRlsFixture());
});

afterAll(async () => {
  await releaseRlsFixture();
});

const reader = () => ({
  database: testDb,
  organizationId: ids.orgA,
  otherUserId: ids.userA2,
  userId: ids.userA1,
  workspaceId: ids.wsA1,
});

const EVENTS = 5000;

/**
 * Every statement passes the inbox through a handful of plan nodes. Joining
 * one item's events with each other handles their square instead.
 */
const MAX_ROWS_PER_EVENT = 20;
/** An index probe per event would alone read three or more. */
const MAX_BLOCKS_PER_EVENT = 1;

describe("a page of notifications", () => {
  test("sends the same statements however many events an item holds", async () => {
    const small = await seedNotificationScaling({
      ...reader(),
      concentrated: 1,
      items: LIMITS.notificationsPageSizeDefault,
      eventsPerItem: 1,
    });
    const atOne = await notificationsScalingScenario.measure(small);
    await small.cleanup();
    const large = await seedNotificationScaling({
      ...reader(),
      concentrated: 200,
      items: LIMITS.notificationsPageSizeDefault * 3,
      eventsPerItem: 3,
    });
    try {
      const atMany = await notificationsScalingScenario.measure(large);
      expect(atOne.rows).toBe(LIMITS.notificationsPageSizeDefault);
      expect(atMany.rows).toBe(LIMITS.notificationsPageSizeDefault);
      expect(atOne.statements).toBeGreaterThan(0);
      expect(
        readScalingViolations({
          small: atOne,
          large: atMany,
          budget: { maxStatements: 5, maxTransactionRoundTrips: 0 },
        }),
      ).toEqual([]);
    } finally {
      await large.cleanup();
    }
  });

  test.each([
    { shape: "on one item", concentrated: EVENTS, items: 1, eventsPerItem: 1 },
    {
      shape: "half on one item, half over many",
      concentrated: EVENTS / 2,
      items: EVENTS / 20,
      eventsPerItem: 10,
    },
    {
      shape: "each on its own item",
      concentrated: 1,
      items: EVENTS,
      eventsPerItem: 1,
    },
  ])(
    "costs what its reader's unread events do: $shape",
    async ({ shape: _shape, ...seed }) => {
      const inbox = await seedNotificationScaling({ ...reader(), ...seed });
      try {
        const { blocks, rows } = await measureNotificationPageWork(inbox);
        expect(rows).toBeGreaterThan(EVENTS);
        expect(rows).toBeLessThan(EVENTS * MAX_ROWS_PER_EVENT);
        expect(blocks).toBeLessThan(EVENTS * MAX_BLOCKS_PER_EVENT);
      } finally {
        await inbox.cleanup();
      }
    },
  );
});
