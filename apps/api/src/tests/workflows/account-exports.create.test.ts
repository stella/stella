import { spyOn } from "bun:test";
import { eq } from "drizzle-orm";
import { deepStrictEqual } from "node:assert";

import { accountExports } from "@/api/db/schema";
import requestExport from "@/api/handlers/account-exports/create";
import latestExport from "@/api/handlers/account-exports/get";
import { ACCOUNT_EXPORT_LIMITS } from "@/api/lib/account-export/constants";
import * as exportQueue from "@/api/lib/account-export/enqueue";
import { committedEnqueue } from "@/api/tests/helpers/committed-enqueue";
import {
  createTestHandlerContext,
  NO_AUDIT,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import { withFirms } from "@/api/tests/helpers/organization-account-workflow";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";

testRlsWriteWorkflow(
  requestExport,
  "a person asking for their data gets one export even when they ask twice, and a colleague who used up the hour's requests waits",
  async (verify) => {
    using queue = spyOn(exportQueue, "enqueueAccountExport").mockImplementation(
      committedEnqueue(
        "enqueueAccountExport",
        async () => await Promise.resolve(),
      ),
    );
    await withFirms(async ({ db, people, accountEvents }) => {
      const { owner, lawyer } = people;
      const spent = Array.from(
        { length: ACCOUNT_EXPORT_LIMITS.requestsPerWindow },
        () => ({
          id: Bun.randomUUIDv7(),
          userId: lawyer.userId,
          status: "failed" as const,
        }),
      );
      await db.insert(accountExports).values(spent);
      const input = (person: typeof owner) =>
        createTestHandlerContext<Parameters<typeof requestExport.handler>[0]>({
          safeDb: NO_DB,
          scopedDb: NO_DB,
          audit: NO_AUDIT,
          user: { id: person.userId },
          route: "/v1/account-exports",
          request: new Request("https://example.test/v1/account-exports", {
            method: "POST",
          }),
        });
      const latest = async (person: typeof owner) =>
        await latestExport.handler(
          createTestHandlerContext<Parameters<typeof latestExport.handler>[0]>({
            safeDb: NO_DB,
            scopedDb: NO_DB,
            audit: NO_AUDIT,
            user: { id: person.userId },
            route: "/v1/account-exports",
            request: new Request("https://example.test/v1/account-exports"),
          }),
        );
      const read = async () => ({
        own: await latest(owner),
        colleague: await latest(lawyer),
        // The queue holds one job for each export ID it is handed.
        jobs: new Set(queue.mock.calls.flat()),
        requests: await db.$count(accountExports),
        events: await accountEvents(owner),
      });
      const colleague = await latest(lawyer);
      await verify({
        read,
        before: {
          own: { latest: null },
          colleague,
          jobs: new Set(),
          requests: spent.length,
          events: [],
        },
        refused: input(lawyer),
        refusal: {
          code: 429,
          response: {
            code: "account_export_request_limited",
            message: "Try again later.",
          },
        },
        retry: () => input(owner),
        replay: "same-record",
        seededIds: spent.map(({ id }) => id),
        createdResponse: {
          idKey: "id",
          expected: (id) => ({
            id,
            status: "requested",
            nextCall: {
              capability: "account-exports.status.get",
              input: { params: { exportId: id } },
            },
          }),
        },
        created: (id) => ({
          own: { latest: { id, status: "requested" } },
          colleague,
          jobs: new Set([id]),
          requests: spent.length + 1,
          events: [
            { eventType: "account.data_export.requested", resourceId: id },
          ],
        }),
      });
      const [stored] = await db
        .select({ id: accountExports.id })
        .from(accountExports)
        .where(eq(accountExports.userId, owner.userId));
      // Each of the two requests hands the export over once.
      deepStrictEqual(queue.mock.calls, [[stored?.id], [stored?.id]]);
    });
  },
);
