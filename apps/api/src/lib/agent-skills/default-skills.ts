import { panic, Result, TaggedError } from "better-result";
import { sql } from "drizzle-orm";
import type { PgAsyncDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";

import { STARTER_SKILLS } from "@stll/skills/starter-skills";

import { agentSkills } from "@/api/db/schema";
import { hashSkillContent } from "@/api/lib/agent-skills/content-hash";
import { INSTALLED_SKILL_USE } from "@/api/lib/agent-skills/skill-publication";
import { createErrorCapture } from "@/api/lib/analytics/capture";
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
import { skillCapacity } from "@/api/lib/skills/capacity";

const DEFAULT_SKILL_SEED_SOURCE = "membership-created";

const STARTER_INSERT_LOCK_TIMEOUT = "1s";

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
  const captureSeedFailure = createErrorCapture(
    handlerErrorContext("skills.seedDefaults", {
      source: DEFAULT_SKILL_SEED_SOURCE,
    }),
  );
  const seeded = await Result.tryPromise(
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
          return panic("Missing membership transaction settings");
        }
        if (!previous.granted) {
          captureSeedFailure(
            new StarterSkillCapacityBusy({
              message: "Personal skill capacity is busy",
            }),
          );
          return;
        }
        await insertDefaults({ organizationId, userId, tx: inner, previous });
      }),
  );
  if (Result.isError(seeded)) {
    captureSeedFailure(seeded.error);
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
      set_config('app.user_id', ${userId}, true), set_config('lock_timeout', ${STARTER_INSERT_LOCK_TIMEOUT}, true)`);
  const inserted = [];
  for (const skill of STARTER_SKILLS) {
    // The decision includes hidden skills and our own prior inserts. A slug
    // or command conflict leaves the same slot for the next starter.
    const capacity = await skillCapacity(
      tx,
      "private",
      [skill.slug],
      skill.command,
    );
    if (capacity.user_full) {
      break;
    }
    if (capacity.available_slug === null || capacity.command_taken) {
      continue;
    }
    // last-editor: none - starter skills stella seeds for a new member
    const [created] = await tx
      .insert(agentSkills)
      .values({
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
      })
      .onConflictDoNothing()
      .returning({
        id: agentSkills.id,
        scope: agentSkills.scope,
        slug: agentSkills.slug,
        origin: agentSkills.origin,
        command: agentSkills.command,
      });

    if (created !== undefined) {
      inserted.push(created);
    }
  }
  await tx.execute(sql`SELECT set_config('app.organization_id', ${previous.organization}, true),
      set_config('app.user_id', ${previous.user}, true), set_config('lock_timeout', ${previous.timeout}, true)`);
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
