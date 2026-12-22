import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import { auditLogs, organizationSettings } from "@/api/db/schema";
import type { PracticeJurisdiction } from "@/api/db/schema";
import {
  changePracticeJurisdictions,
  savePracticeJurisdictions,
} from "@/api/handlers/organization-settings/practice-jurisdictions";
import {
  AUDIT_ACTION,
  createBackgroundAuditRecorder,
} from "@/api/lib/audit-log";
import { withContendingWriters } from "@/api/tests/helpers/contending-writers";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import { seedMemberBillingScaling } from "@/api/tests/read-scaling/member-billing-access";

describe.skipIf(process.env["STELLA_RUN_POSTGRES_TESTS"] !== "true")(
  "practice jurisdictions under contention",
  () => {
    test("setting the whole list waits for a change under way and audits what it replaced", async () => {
      const databaseUrl =
        process.env["DATABASE_URL"] ?? panic("DATABASE_URL required");
      await withContendingWriters(
        databaseUrl,
        async ({ holder, waiter, observer, race }) => {
          const fixture = await seedMemberBillingScaling(observer.db, 1);
          const { organizationId, actorUserId } = fixture;
          const shared = {
            organizationId,
            recordAuditEvent: createBackgroundAuditRecorder({
              organizationId,
              userId: actorUserId,
              workspaceId: null,
              execution: {
                performer: { type: "user", id: actorUserId },
                trigger: {
                  type: "system",
                  source: "practice_jurisdictions_test",
                },
              },
            }),
          };
          const change = { remove: [], primary: undefined };
          try {
            await holder.db.transaction(async (tx) => {
              await changePracticeJurisdictions({
                ...shared,
                ...change,
                add: ["CZ"],
                tx: testTransaction(tx),
              });
            });
            await race(async ({ block }) => {
              await holder.db.transaction(async (tx) => {
                await changePracticeJurisdictions({
                  ...shared,
                  ...change,
                  add: ["SK"],
                  tx: testTransaction(tx),
                });
                await block(
                  async () =>
                    await waiter.db.transaction(
                      async (waiting) =>
                        await savePracticeJurisdictions({
                          ...shared,
                          requested: [{ countryCode: "DE", isPrimary: true }],
                          tx: testTransaction(waiting),
                        }),
                    ),
                );
              });
            });

            const replaced: PracticeJurisdiction[] = [
              { countryCode: "CZ", isPrimary: true },
              { countryCode: "SK", isPrimary: false },
            ];
            const saved: PracticeJurisdiction[] = [
              { countryCode: "DE", isPrimary: true },
            ];
            expect(
              await observer.db
                .select({
                  practiceJurisdictions:
                    organizationSettings.practiceJurisdictions,
                })
                .from(organizationSettings)
                .where(eq(organizationSettings.organizationId, organizationId)),
            ).toEqual([{ practiceJurisdictions: saved }]);
            const events = await observer.db
              .select({ action: auditLogs.action, changes: auditLogs.changes })
              .from(auditLogs)
              .where(eq(auditLogs.organizationId, organizationId));
            expect(
              events.filter(({ action }) => action === AUDIT_ACTION.UPDATE),
            ).toContainEqual({
              action: AUDIT_ACTION.UPDATE,
              changes: { practiceJurisdictions: { old: replaced, new: saved } },
            });
          } finally {
            await fixture.cleanup();
          }
        },
      );
    });
  },
);
