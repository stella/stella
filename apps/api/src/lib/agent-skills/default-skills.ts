import { panic, Result, TaggedError } from "better-result";
import { sql } from "drizzle-orm";
import type { PgAsyncDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";

import { STARTER_SKILLS } from "@stll/skills/starter-skills";

import { agentSkills } from "@/api/db/schema";
import { sharedLockTimeoutSql } from "@/api/db/shared-pool-timeouts";
import { hashSkillContent } from "@/api/lib/agent-skills/content-hash";
import { INSTALLED_SKILL_USE } from "@/api/lib/agent-skills/skill-publication";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  tryLockPersonalSkillCapacity,
  withAggregateSavepoint,
} from "@/api/lib/db/aggregate-lock";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  createBackgroundAuditRecorder,
} from "@/api/lib/db/audit-recording";
import type { AuditRecorder } from "@/api/lib/db/audit-recording";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import { availablePrivateSkills } from "@/api/lib/skills/capacity";

const DEFAULT_SKILL_SEED_SOURCE = "membership-created";

const STARTER_INSERT_LOCK_TIMEOUT_MS = 1000;

class StarterSkillCapacityBusy extends TaggedError("StarterSkillCapacityBusy")<{
  message: string;
}> {}

type SeedDefaultSkillsOptions = {
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  tx: Parameters<AuditRecorder>[0] &
    Pick<PgAsyncDatabase<PgQueryResultHKT>, "execute" | "transaction">;
};

/** A failed seed rolls back its rows and audit together, leaving admission intact. */
export const seedDefaultSkills = async ({
  organizationId,
  userId,
  tx,
}: SeedDefaultSkillsOptions): Promise<void> => {
  const seeded = Result.flatten(
    await Result.tryPromise(
      async () =>
        await withAggregateSavepoint(tx, async (inner) => {
          // Owner transactions do not carry the new member's identity. The capacity
          // function uses these settings even when the caller itself bypasses RLS.
          const [previous] = await inner
            .select({
              granted: tryLockPersonalSkillCapacity({ organizationId, userId }),
              organization: sql<string>`coalesce(current_setting('app.organization_id', true), '')`,
              user: sql<string>`coalesce(current_setting('app.user_id', true), '')`,
              timeout: sql<string>`current_setting('lock_timeout')`,
            })
            .from(sql`(SELECT 1) AS seed_context`);
          if (!previous) {
            panic("Missing membership transaction settings");
          }
          if (!previous.granted) {
            return Result.err(
              new StarterSkillCapacityBusy({
                message: "Personal skill capacity is busy",
              }),
            );
          }
          await insertDefaults({ organizationId, userId, tx: inner, previous });
          return Result.ok();
        }),
    ),
  );
  if (Result.isError(seeded)) {
    // Migrations load this module without telemetry settings. Even a failed
    // reporter must leave the caller's admission transaction intact.
    const reported = await Result.tryPromise(async () => {
      const { captureError } = await import("@/api/lib/analytics/capture");
      captureError(
        seeded.error,
        handlerErrorContext("skills.seedDefaults", {
          source: DEFAULT_SKILL_SEED_SOURCE,
        }),
      );
    });
    reported.unwrapOr(undefined);
  }
};

const insertDefaults = async ({
  organizationId,
  userId,
  tx,
  previous,
}: SeedDefaultSkillsOptions & {
  previous: { organization: string; user: string; timeout: string };
}) => {
  // Allow brief organization FK waits while bounding contention on skill inserts.
  await tx.execute(sql`SELECT set_config('app.organization_id', ${organizationId}, true),
      set_config('app.user_id', ${userId}, true), ${sharedLockTimeoutSql({ requestedMs: STARTER_INSERT_LOCK_TIMEOUT_MS })}`);
  const available = await availablePrivateSkills(tx, STARTER_SKILLS);
  const restoreSettings = sql`SELECT set_config('app.organization_id', ${previous.organization}, true),
      set_config('app.user_id', ${previous.user}, true), ${sharedLockTimeoutSql({ restore: previous.timeout })}`;
  if (available.length === 0) {
    await tx.execute(restoreSettings);
    return;
  }
  // last-editor: none - starter skills stella seeds for a new member
  const inserted = await tx
    .insert(agentSkills)
    .values(
      available.map(
        (skill) =>
          ({
            id: createSafeId<"agentSkill">(),
            organizationId,
            userId,
            scope: "private",
            origin: "default",
            slug: skill.slug,
            name: skill.name,
            description: skill.description,
            metadata: {},
            contentHash: hashSkillContent({
              body: skill.body,
              compatibility: null,
              description: skill.description,
              license: null,
              metadata: {},
              name: skill.name,
              resources: [],
              version: null,
            }),
            body: skill.body,
            enabled: INSTALLED_SKILL_USE.enabled,
            publication: INSTALLED_SKILL_USE.publication,
            command: skill.command,
          }) as const,
      ),
    )
    .onConflictDoNothing()
    .returning({
      id: agentSkills.id,
      scope: agentSkills.scope,
      slug: agentSkills.slug,
      origin: agentSkills.origin,
      command: agentSkills.command,
    });
  await tx.execute(restoreSettings);
  if (inserted.length === 0) {
    return;
  }

  const recordAuditEvent = createBackgroundAuditRecorder({
    organizationId,
    workspaceId: null,
    userId,
    execution: {
      performer: { type: "user", id: userId },
      trigger: { type: "system", source: DEFAULT_SKILL_SEED_SOURCE },
    },
  });
  await recordAuditEvent(
    tx,
    inserted.map(({ id, ...created }) => ({
      action: AUDIT_ACTION.CREATE,
      resourceType: AUDIT_RESOURCE_TYPE.AGENT_SKILL,
      resourceId: id,
      changes: { created: { old: null, new: created } },
      metadata: { seeded: true },
    })),
  );
};
