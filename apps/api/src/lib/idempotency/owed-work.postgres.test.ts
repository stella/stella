import { Result } from "better-result";
import { describe, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";

import { waitFor } from "@stll/test-kit";

import { organization } from "@/api/db/auth-schema";
import { owedWork } from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import {
  defineOwedWork,
  oweWork,
  runOwedWork,
} from "@/api/lib/idempotency/owed-work";
import type { SchedulerDb } from "@/api/lib/scheduler/types";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import { countHeldLockWaiters } from "@/api/tests/helpers/held-lock-waiters";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

const databaseUrl = process.env["DATABASE_URL"];
const runPostgres = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

if (!runPostgres || !databaseUrl) {
  describe.skip("owed work claimed by two connections (postgres)", () => {
    test("requires STELLA_RUN_POSTGRES_TESTS=true and DATABASE_URL", () => {});
  });
} else {
  describe("owed work claimed by two connections (postgres)", () => {
    test("two holders that read the same row do its work once", async () => {
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const { db: first } = openClient();
        const { db: second } = openClient();
        const organizationId = mintAuthProviderId<"organization">();
        const connectionId = createSafeId<"mcpUserConnection">();
        await first.insert(organization).values({
          id: organizationId,
          name: "Owed work",
          slug: organizationId,
          createdAt: new Date("2020-01-01T00:00:00.000Z"),
        });
        try {
          await first.transaction(async (tx) => {
            await oweWork(tx, {
              kind: "mcp_token_revocation",
              sourceId: connectionId,
              organizationId,
              payload: {
                userId: mintAuthProviderId<"user">(),
                connectionId,
                connectorId: createSafeId<"mcpConnector">(),
                accessTokenEncrypted: null,
                accessTokenIv: null,
                refreshTokenEncrypted: null,
                refreshTokenIv: null,
                resourceUrl: null,
                authorizationServerUrl: null,
              },
            });
          });
          let attempts = 0;
          const work = defineOwedWork("mcp_token_revocation", async () => {
            attempts += 1;
            return await Promise.resolve(Result.ok());
          });

          // The late holder has read the row and waits to claim it while the
          // first one claims it, does the work and commits.
          const late = await first.transaction(async (tx) => {
            await tx
              .select({ kind: owedWork.kind })
              .from(owedWork)
              .where(eq(owedWork.sourceId, connectionId))
              .for("update");
            const started = runOwedWork(second, work, {
              sourceId: connectionId,
            });
            await waitFor(
              async () =>
                (await countHeldLockWaiters(
                  async (text) => await tx.execute(sql.raw(text)),
                )) === 1
                  ? true
                  : undefined,
              { description: "the late claim to wait on the row" },
            );
            expect(
              await runOwedWork(asTestRaw<SchedulerDb>(tx), work, {
                sourceId: connectionId,
              }),
            ).toBe("done");
            return { started };
          });
          expect(await late.started).toBe("taken");
          expect(attempts).toBe(1);
          expect(
            await first.$count(owedWork, eq(owedWork.sourceId, connectionId)),
          ).toBe(0);
        } finally {
          await deleteOrganizationsForTest(first, [organizationId]);
        }
      });
    });
  });
}
