import type { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import { organization, user } from "@/api/db/auth-schema";
import { chatThreads } from "@/api/db/schema";
import { messagePlaceholdersQuery } from "@/api/handlers/chat/history-window";
import { createSafeId } from "@/api/lib/branded-types";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import { planLines } from "@/api/tests/helpers/explain-plan";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import { createTestPglite } from "@/api/tests/pglite-test-db";

const DB_TEST_TIMEOUT_MS = 120_000;
/** Messages of the measured chat; every tenth stores a placeholder. */
const MESSAGES = 4000;
const STORED_PAIRS = MESSAGES / 10;
/** Messages of the other chats in the table. */
const OTHER_MESSAGES = 40_000;
const MESSAGE_TEXT_LENGTH = 2000;

const organizationId = mintAuthProviderId<"organization">();
const userId = mintAuthProviderId<"user">();
const threadId = createSafeId<"chatThread">();
const otherThreadIds = Array.from({ length: 20 }, () =>
  createSafeId<"chatThread">(),
);

let client: PGlite;
let db: ReturnType<typeof drizzle>;

beforeAll(
  async () => {
    client = await createTestPglite();
    db = drizzle({ client });
    await db.insert(user).values({
      email: "thread-restorations@example.test",
      emailVerified: true,
      id: userId,
      name: "Thread restorations",
    });
    await db.insert(organization).values({
      createdAt: new Date("2026-12-01T00:00:00Z"),
      id: organizationId,
      name: "Thread restorations",
      slug: "thread-restorations",
    });
    await db.insert(chatThreads).values(
      [threadId, ...otherThreadIds].map((id) => ({
        id,
        organizationId,
        title: "Thread restorations",
        userId,
      })),
    );
    await db.execute(sql`
      INSERT INTO chat_messages (id, thread_id, user_id, role, content, created_at)
      SELECT gen_random_uuid(), ${threadId}::uuid, ${userId}, 'assistant',
        jsonb_build_object(
          'version', 3,
          'data', jsonb_build_array(jsonb_build_object(
            'type', 'text', 'content', repeat('x', ${MESSAGE_TEXT_LENGTH}::int))))
        || CASE WHEN i % 10 = 0 THEN jsonb_build_object('metadata',
          jsonb_build_object('anonRestorations', jsonb_build_object('pairs',
            jsonb_build_array(jsonb_build_object(
              'placeholder', '[PERSON_' || (i / 10) || ']',
              'original', 'Osoba ' || (i / 10))))))
          ELSE '{}'::jsonb END,
        TIMESTAMPTZ '2026-12-01' + i * INTERVAL '1 minute'
      FROM generate_series(1, ${MESSAGES}::int) AS i
    `);
    await db.execute(sql`
      INSERT INTO chat_messages (id, thread_id, user_id, role, content, created_at)
      SELECT gen_random_uuid(),
        (${sql.param(`{${otherThreadIds.join(",")}}`)}::uuid[])[1 + i % ${otherThreadIds.length}::int],
        ${userId}, 'assistant', '{"version": 3, "data": []}'::jsonb,
        TIMESTAMPTZ '2026-12-01' + i * INTERVAL '1 minute'
      FROM generate_series(1, ${OTHER_MESSAGES}::int) AS i
    `);
    await db.execute(sql`ANALYZE chat_messages`);
  },
  DB_TEST_TIMEOUT_MS, // timeout: the test database installs the migrated schema and seeds the messages once.
);

afterAll(async () => {
  await client.close();
});

test("the placeholders of a long chat are read through the chat's own index", async () => {
  const plan = await db.transaction(async (tx) => {
    const query = messagePlaceholdersQuery({
      threadId,
      tx: testTransaction(tx),
    });
    return planLines(
      await tx.execute(sql`EXPLAIN (COSTS OFF) ${query.getSQL()}`),
    ).join("\n");
  });

  expect(plan).toContain("chat_messages_thread_created_idx");
  expect(plan).not.toContain("Seq Scan");
});

test("a long chat's read carries its placeholders, oldest first, and no message text", async () => {
  const rows = await db.transaction(
    async (tx) =>
      await messagePlaceholdersQuery({ threadId, tx: testTransaction(tx) }),
  );

  expect(rows.toSorted((left, right) => left.place - right.place)).toEqual(
    Array.from({ length: STORED_PAIRS }, (_, index) => ({
      place: index + 1,
      placeholder: `[PERSON_${index + 1}]`,
      original: `Osoba ${index + 1}`,
    })),
  );
});
