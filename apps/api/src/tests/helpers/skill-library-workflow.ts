import { Result } from "better-result";
import { spyOn } from "bun:test";
import { eq } from "drizzle-orm";

import { agentSkills, auditLogs } from "@/api/db/schema";
import { INSTALLED_SKILL_USE } from "@/api/lib/agent-skills/skill-publication";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import {
  outboundRequests,
  SafeOutboundFetchError,
} from "@/api/lib/safe-outbound-fetch";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import { seedSkillExportScaling } from "@/api/tests/read-scaling/skill-export";

/** A finished package as its publisher offers it. */
export const NOTICE_SKILL = {
  name: "notice-review",
  description: "Check a notice before it is served.",
  body: "Check the delivery address.",
} as const;

export const NOTICE_SKILL_SOURCE = `---
name: ${NOTICE_SKILL.name}
description: ${NOTICE_SKILL.description}
---

${NOTICE_SKILL.body}
`;

type StoredSkill = Pick<
  typeof agentSkills.$inferSelect,
  "body" | "enabled" | "name" | "origin" | "publication" | "scope"
>;

/** The notice package after an import into its importer's own skills. */
export const installedNotice = (origin: StoredSkill["origin"]) =>
  ({
    body: NOTICE_SKILL.body,
    name: NOTICE_SKILL.name,
    origin,
    scope: "private",
    ...INSTALLED_SKILL_USE,
  }) satisfies StoredSkill;

const libraryFixture = ({
  organizationId,
  recordAuditEvent,
  safeDb,
  scopedDb,
  skillId,
  userId,
}: Awaited<ReturnType<typeof seedSkillExportScaling>>) => {
  const existing = {
    id: skillId,
    body: "Read the references.",
    name: "Export scaling",
    origin: "authored",
    scope: "private",
    ...INSTALLED_SKILL_USE,
  } satisfies StoredSkill & { id: string };
  return {
    context: {
      audit: recordAuditEvent,
      safeDb,
      scopedDb,
      session: { activeOrganizationId: organizationId },
      user: { id: userId },
      memberRole: sessionMemberRole("member"),
    },
    read: async () =>
      await scopedDb(async (tx) => ({
        skills: new Set(
          await tx
            .select({
              id: agentSkills.id,
              body: agentSkills.body,
              enabled: agentSkills.enabled,
              name: agentSkills.name,
              origin: agentSkills.origin,
              publication: agentSkills.publication,
              scope: agentSkills.scope,
            })
            .from(agentSkills)
            .where(eq(agentSkills.organizationId, organizationId)),
        ),
        events: await tx
          .select({
            action: auditLogs.action,
            resourceId: auditLogs.resourceId,
            userId: auditLogs.userId,
          })
          .from(auditLogs)
          .where(eq(auditLogs.organizationId, organizationId)),
      })),
    before: { skills: new Set([existing]), events: [] },
    seededIds: [skillId],
    /** The library holding one more skill, `id`, beside the untouched one. */
    withSkill: (id: string, skill: StoredSkill) => ({
      skills: new Set([existing, { id, ...skill }]),
      events: [{ action: AUDIT_ACTION.CREATE, resourceId: id, userId }],
    }),
  };
};

/** A member with one skill of their own, who adds another. */
export const withSkillLibraryWorkflow = async (
  databaseUrl: string,
  run: (fixture: ReturnType<typeof libraryFixture>) => Promise<void>,
) =>
  await withGatedTestClients(databaseUrl, async ({ openClient }) => {
    const seed = await seedSkillExportScaling(openClient().db, 1);
    try {
      await run(libraryFixture(seed));
    } finally {
      await seed.cleanup();
    }
  });

/** Answers outbound requests from `pages`; any other address is unreachable. */
export const serveSkillSources = (pages: Readonly<Record<string, string>>) =>
  spyOn(outboundRequests, "bytes").mockImplementation(async ({ url }) => {
    const page = pages[url.toString()];
    return await Promise.resolve(
      page === undefined
        ? Result.err(
            new SafeOutboundFetchError({ message: "Source is unreachable" }),
          )
        : Result.ok({
            body: new TextEncoder().encode(page).buffer,
            headers: new Headers(),
            ok: true,
            status: 200,
          }),
    );
  });
