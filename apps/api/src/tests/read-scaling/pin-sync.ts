import { panic, Result } from "better-result";

import { PIN_SALT_BYTES } from "@stll/api-contract/pin-sync";

import type { SafeDb } from "@/api/db/safe-db";
import { clipboardPinEnvelopes } from "@/api/db/schema";
import readPins from "@/api/handlers/pin-sync/read";
import type { ApiRoutePath } from "@/api/http/api-route-types";
import { HttpStatusResponse } from "@/api/http/status";
import { runWithMeasuredQueryCounter } from "@/api/lib/db-query-counter";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import type { GatedTestDb } from "@/api/tests/gated-test-database";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

const route = "/v1/desktop/pin-sync" satisfies ApiRoutePath;

export const pinSyncScalingScenario = {
  name: "member clipboard pin envelope",
  definition: readPins,
  measure: async (db: GatedTestDb, size: number) => {
    const organizationId = mintAuthProviderId<"organization">();
    const userId = mintAuthProviderId<"user">();
    const own = Buffer.alloc(4096, 1);
    const peer = Buffer.alloc(4096, 2);
    // Seed both kinds of non-matching rows first so dropping either predicate
    // can return someone else's envelope even with a one-row limit.
    await db.insert(clipboardPinEnvelopes).values([
      {
        organizationId: mintAuthProviderId<"organization">(),
        userId,
        ciphertext: peer,
      },
      ...Array.from({ length: size }, () => ({
        organizationId,
        userId: mintAuthProviderId<"user">(),
        ciphertext: peer,
      })),
      { organizationId, userId, ciphertext: own },
    ]);
    const safeDb: SafeDb = async (work) =>
      await Result.tryPromise(async () => await db.transaction(work));
    return await runWithMeasuredQueryCounter(async (counter) => {
      const response = await readPins.handler(
        asTestRaw<Parameters<typeof readPins.handler>[0]>({
          session: { activeOrganizationId: organizationId },
          user: {
            id: userId,
            email: `${userId}@example.test`,
            emailVerified: true,
          },
          memberRole: sessionMemberRole("member"),
          safeDb,
          request: new Request(new URL(route, "https://example.test").href),
          route,
        }),
      );
      if (
        response instanceof HttpStatusResponse ||
        response.envelope === null ||
        response.envelope.organizationId !== organizationId ||
        response.envelope.userId !== userId ||
        response.envelope.ciphertext !==
          own.subarray(PIN_SALT_BYTES).toString("base64")
      ) {
        return panic("Expected the member's own clipboard pin envelope");
      }
      return {
        statements: counter.count,
        transactionRoundTrips: counter.transactions,
        responseBytes: Buffer.byteLength(JSON.stringify(response)),
        rows: 1,
      };
    });
  },
};
