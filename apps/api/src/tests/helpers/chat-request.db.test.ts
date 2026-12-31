import { afterAll, beforeAll, expect, test } from "bun:test";

import { caseLawRemovedDecisions } from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import { caseLawPublicReadDb } from "@/api/lib/case-law-public-read-db";
import type { CaseLawPublicReadTransaction } from "@/api/lib/case-law-public-read-db";
import { readChatCopyProjection } from "@/api/lib/chat/withdrawn-copies";
import { getRequestContext } from "@/api/lib/observability/request-context";
import { dispatchChatRequest } from "@/api/tests/helpers/chat-request";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";

let db: Awaited<ReturnType<typeof getTestDb>>;
beforeAll(async () => {
  db = await getTestDb();
});
afterAll(releaseTestDb);

test("a new chat request sees a decision withdrawn after the previous request", async () => {
  const decisionId = createSafeId<"caseLawDecision">();
  const threadId = createSafeId<"chatThread">();
  const values = { decisionId };
  const read = async () =>
    await db.transaction(
      async (tx) =>
        await readChatCopyProjection({
          tx: testTransaction(tx),
          caseLawDb: Object.assign(
            async <T>(
              fn: (inner: CaseLawPublicReadTransaction) => Promise<T>,
            ) => await fn(testTransaction(tx)),
            caseLawPublicReadDb,
          ),
          threadIds: [threadId],
          values,
        }),
    );
  const route = {
    handler: async () => {
      const context = getRequestContext();
      expect(context).toBeDefined();
      const first = await read();
      expect(await read()).toBe(first);
      return { context, marker: first.projection.marker(values) };
    },
  };
  const request = async () =>
    await dispatchChatRequest(route, {
      request: new Request("http://localhost/v1/chat"),
    });
  const before = await request();
  expect(before.marker).toBeNull();
  await db.insert(caseLawRemovedDecisions).values({ decisionId });
  const after = await request();
  expect(after.context).not.toBe(before.context);
  expect(after.marker).not.toBeNull();
});
