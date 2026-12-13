import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";

import { organization } from "@/api/db/auth-schema";
import { markRlsDatabase } from "@/api/db/scoped";
import { createSafeId } from "@/api/lib/branded-types";
import { lockMatterCreationClient } from "@/api/lib/db/aggregate-lock";
import { withOwnerOrganizationScope } from "@/api/lib/db/owner-organization-scope";
import { drainSanctionsContactMarks } from "@/api/lib/lists/sanctions/monitoring-drain";
import { createMembershipFence } from "@/api/lib/review-organization/reset";
import { createRootOrganizationBackgroundDb } from "@/api/lib/root-scoped-db";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import type { GatedTestDb } from "@/api/tests/gated-test-database";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import { insertOwnerContacts } from "@/api/tests/helpers/owner-contacts";
import { waitForBlockedPid } from "@/api/tests/helpers/wait-for-blocked-pid";

const databaseUrl = process.env["DATABASE_URL"];
const enabled = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

const backendPid = async (db: Pick<GatedTestDb, "execute">) =>
  (await db.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`)).at(0)
    ?.pid ?? panic("Missing backend pid");

if (!databaseUrl || !enabled) {
  describe.skip("monitoring organization lock order (postgres)", () => {
    test("requires STELLA_RUN_POSTGRES_TESTS=true and DATABASE_URL", () => {});
  });
} else {
  describe("monitoring organization lock order (postgres)", () => {
    test("a drain and whole-organization work on the same contact both finish", async () => {
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        // Lock waits are the point; the observer ends them, never a server
        // deadline that can fire while the test is descheduled.
        const open = () =>
          openClient({ max: 1, connection: { statement_timeout: 0 } });
        const observer = open();
        const whole = open();
        const monitoring = open();
        const organizationId = mintAuthProviderId<"organization">();
        const userId = mintAuthProviderId<"user">();
        const contactId = createSafeId<"contact">();
        const email = `${userId}@example.test`;
        await observer.sql`
          INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at)
          VALUES (${userId}, 'Lock order', ${email}, true, now(), now())`;
        await observer.db.insert(organization).values({
          id: organizationId,
          name: "Monitoring lock order",
          slug: `monitoring-lock-${contactId}`,
          createdAt: new Date("2026-01-05T09:00:00Z"),
        });
        try {
          await observer.sql`
            INSERT INTO member (id, organization_id, user_id, role, created_at)
            VALUES (${Bun.randomUUIDv7()}, ${organizationId}, ${userId}, 'owner', now())`;
          await insertOwnerContacts(observer.db, [
            {
              id: contactId,
              organizationId,
              type: "person",
              displayName: "Synthetic Client",
            },
          ]);
          // Due by the server's clock, which stamped the contact's mark.
          const due =
            (
              await observer.db.execute<{ at: string }>(
                sql`SELECT (now() + interval '1 second')::text AS at`,
              )
            ).at(0)?.at ?? panic("Missing server time");
          const drainPid = await backendPid(monitoring.db);
          const wholePid = await backendPid(whole.db);
          const organizationHeld = Promise.withResolvers<undefined>();
          const drainWaits = Promise.withResolvers<undefined>();
          const fence = createMembershipFence(
            { organizationId, userId, email, role: "owner" },
            undefined,
          );
          const creatingMatter = withOwnerOrganizationScope(
            whole.db,
            organizationId,
            async (tx) => {
              await fence.assert(tx);
              organizationHeld.resolve(undefined);
              await drainWaits.promise;
              return await lockMatterCreationClient({
                tx,
                organizationId,
                contactId,
              });
            },
          );
          await Promise.race([organizationHeld.promise, creatingMatter]);
          const draining = drainSanctionsContactMarks({
            db: createRootOrganizationBackgroundDb(
              organizationId,
              markRlsDatabase(monitoring.db),
            ),
            organizationId,
            now: new Date(due),
            signal: new AbortController().signal,
          });
          try {
            // It waits for the organization holding nothing. Had it locked
            // the contact first, it would wait here holding it, and the
            // matter's client lock below would close the cycle.
            await waitForBlockedPid(observer.sql, {
              waitingPid: drainPid,
              holdingPid: wholePid,
            });
          } finally {
            drainWaits.resolve(undefined);
            await Promise.allSettled([creatingMatter, draining]);
          }
          expect(await creatingMatter).toEqual({ id: contactId });
          expect((await draining).unwrap()).toEqual({
            claimed: 1,
            terminal: 1,
            hasMore: false,
          });
        } finally {
          await deleteOrganizationsForTest(observer.db, [organizationId]);
          await observer.sql`DELETE FROM "user" WHERE id = ${userId}`;
        }
      });
    }, 30_000); // timeout: two transactions on separate clients, bounded by the observer's wait
  });
}
