import { and, eq } from "drizzle-orm";

import { STARTER_SKILLS } from "@stll/skills/starter-skills";

import { agentSkills } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { hashSkillContent } from "@/api/lib/agent-skills/content-hash";
import { INSTALLED_SKILL_USE } from "@/api/lib/agent-skills/skill-publication";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  createBackgroundAuditRecorder,
} from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { lockSkillCapacity } from "@/api/lib/db/aggregate-lock";
import { LIMITS } from "@/api/lib/limits";

const DEFAULT_SKILL_SEED_SOURCE = "membership-created";

type SeedDefaultSkillsOptions = {
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  tx: Transaction;
};

/**
 * Installs the default skills for a new membership. Callers run it once, when
 * the membership is created, so defaults a member later deletes stay deleted.
 * A repeated call for the same member writes nothing: rows conflict on the
 * private (organization, user, slug) unique index. A returning member keeps
 * the skills they had, so the defaults take only the room those leave.
 */
export const seedDefaultSkills = async ({
  organizationId,
  tx,
  userId,
}: SeedDefaultSkillsOptions): Promise<void> => {
  await lockSkillCapacity(tx, { organizationId, userId, scope: "private" });
  const held = await tx.$count(
    agentSkills,
    and(
      eq(agentSkills.organizationId, organizationId),
      eq(agentSkills.userId, userId),
    ),
  );
  const room = Math.max(0, LIMITS.agentSkillsPerUser - held);
  if (room === 0) {
    return;
  }
  const rows = STARTER_SKILLS.slice(0, room).map((skill) => ({
    id: createSafeId<"agentSkill">(),
    organizationId,
    userId,
    scope: "private" as const,
    origin: "default" as const,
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
  }));

  // last-editor: none - starter skills stella seeds for a new member
  const inserted = await tx
    .insert(agentSkills)
    .values(rows)
    .onConflictDoNothing()
    .returning({
      id: agentSkills.id,
      scope: agentSkills.scope,
      slug: agentSkills.slug,
      origin: agentSkills.origin,
      command: agentSkills.command,
    });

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
