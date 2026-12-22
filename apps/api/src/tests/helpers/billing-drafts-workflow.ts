import { panic } from "better-result";
import { and, eq } from "drizzle-orm";
import { deepStrictEqual, ok } from "node:assert";

import { auditLogs, organizationSettings } from "@/api/db/schema";
import { createSafeDb, createScopedDb, markRlsDatabase } from "@/api/db/scoped";
import { unwrapStatus } from "@/api/http/status";
import {
  type BillingWorkflow,
  withBillingWorkflow,
} from "@/api/tests/helpers/billing-workflow";
import {
  type ContendingWriters,
  withContendingWriters,
  type WriterRace,
} from "@/api/tests/helpers/contending-writers";

const prepare = async (
  { organizationId, userId, context, scopedRead }: BillingWorkflow,
  { holder, waiter, block, pending }: ContendingWriters & WriterRace,
) => {
  const target = eq(organizationSettings.organizationId, organizationId);
  const revision = async () =>
    await scopedRead(async (tx) => {
      const [row] = await tx
        .select({ updatedAt: organizationSettings.updatedAt })
        .from(organizationSettings)
        .where(target);
      return row?.updatedAt ?? panic("Missing seeded billing settings");
    });
  const start = await revision();
  const verifyClockRollback = async () => {
    const saved = await revision();
    await scopedRead(async (tx) => {
      await tx
        .update(organizationSettings)
        .set({ updatedAt: new Date(0) })
        .where(target);
    });
    ok(
      (await revision()).getTime() > saved.getTime(),
      "A writer with a slower clock must still advance the revision",
    );
  };
  const input = (compete?: () => Promise<unknown>) => {
    const base = context("POST", "owner");
    const database = markRlsDatabase((compete ? holder : waiter).db);
    const audit: typeof base.audit = async (tx, event) => {
      if (compete) {
        await block(compete);
      }
      await base.audit(tx, event);
    };
    return {
      ...base,
      audit,
      safeDb: createSafeDb(database, [], organizationId, userId),
      scopedDb: createScopedDb(database, [], organizationId, userId),
    };
  };
  const read = async () => {
    await Promise.all(pending);
    return await scopedRead(async (tx) => ({
      settings: await tx
        .select({
          mode: organizationSettings.aiBillingDraftsMode,
          minimum: organizationSettings.timeMinimumUnitMinutes,
          updatedAt: organizationSettings.updatedAt,
        })
        .from(organizationSettings)
        .where(target),
      events: await tx
        .select({
          userId: auditLogs.userId,
          action: auditLogs.action,
          resourceType: auditLogs.resourceType,
          resourceId: auditLogs.resourceId,
          changes: auditLogs.changes,
        })
        .from(auditLogs)
        .where(
          and(
            eq(auditLogs.organizationId, organizationId),
            eq(auditLogs.resourceId, organizationId),
          ),
        ),
    }));
  };
  return { start, read, input, organizationId, userId, verifyClockRollback };
};

export const withBillingDrafts = async (
  databaseUrl: string,
  run: (fixture: Awaited<ReturnType<typeof prepare>>) => Promise<void>,
) =>
  await withBillingWorkflow(
    databaseUrl,
    "organization-settings/billing-drafts",
    async (fixture) => {
      await withContendingWriters(databaseUrl, async (writers) => {
        const response = await writers.race(async (race) => {
          await run(await prepare(fixture, { ...writers, ...race }));
        });
        deepStrictEqual(unwrapStatus(response), {
          code: 409,
          value: {
            message: "Billing draft settings changed; reload and try again",
          },
        });
      });
    },
  );
