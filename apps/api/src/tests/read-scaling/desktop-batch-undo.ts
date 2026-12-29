import { panic, Result } from "better-result";
import { eq } from "drizzle-orm";

import {
  desktopTimeEntryBatches,
  organizationSettings,
  timeEntries,
} from "@/api/db/schema";
import undoDesktopBatchEntry, {
  createDesktopBatchUndoEndpoint,
} from "@/api/handlers/desktop-time-entries/batch-undo";
import type { ApiRoutePath } from "@/api/http/api-route-types";
import { HttpStatusResponse } from "@/api/http/status";
import { runWithMeasuredQueryCounter } from "@/api/lib/db-query-counter";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

import {
  type DesktopDayEntriesFixture,
  fixtureDesktopAccount,
} from "./desktop-day-entries";

const route = "/v1/desktop/time-entries/batch/undo" satisfies ApiRoutePath;

/** Remove one draft with ten or two hundred entries on the same matter. */
export const desktopBatchUndoScalingScenario = {
  name: "desktop time entry undo",
  definition: undoDesktopBatchEntry,
  measure: async (fixture: DesktopDayEntriesFixture) => {
    const { db, organizationId, userId, workspaceId } = fixture;
    const entryId = fixture.entryIdsOnDate[0] ?? panic("Missing draft");
    const [entry] = await db
      .select({ updatedAt: timeEntries.updatedAt })
      .from(timeEntries)
      .where(eq(timeEntries.id, entryId));
    if (!entry?.updatedAt) {
      panic("Missing version");
    }
    const idempotencyKey = "remove-one";
    await db
      .insert(organizationSettings)
      .values({ organizationId, timeEditWindowDays: 100_000 });
    const request = new Request(`https://example.test${route}`, {
      method: "PUT",
    });
    const account = await fixtureDesktopAccount(fixture, { request });
    const updatedAt = entry.updatedAt.toISOString();
    await account.scopedDb(async (tx) => {
      await tx.insert(desktopTimeEntryBatches).values({
        organizationId,
        userId,
        idempotencyKey,
        status: "committed",
        requestFingerprint: "0".repeat(64),
        result: {
          entries: [
            {
              id: entryId,
              matterId: workspaceId,
              updatedAt,
              undo: "available",
            },
          ],
        },
      });
    });
    const endpoint = createDesktopBatchUndoEndpoint(
      async () => await Promise.resolve(Result.ok(account)),
    );
    return await runWithMeasuredQueryCounter(async (counter) => {
      const response = await endpoint.handler(
        asTestRaw<Parameters<typeof endpoint.handler>[0]>({
          request,
          route,
          body: { entryId, idempotencyKey },
          set: { headers: {} },
        }),
      );
      if (
        response instanceof HttpStatusResponse ||
        response.type !== "removed"
      ) {
        panic("Undo scaling requires a removed draft");
      }
      return {
        statements: counter.count,
        transactionRoundTrips: counter.transactions,
        responseBytes: Buffer.byteLength(JSON.stringify(response)),
      };
    });
  },
};
