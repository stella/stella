import { and, asc, eq, inArray } from "drizzle-orm";

import { agentSkillLawMemberSettings, auditLogs } from "@/api/db/schema";
import {
  type LawComputerState,
  readLawComputer,
} from "@/api/lib/agent-skills/law-member-computers";
import { AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import { ownerContext } from "@/api/tests/helpers/law-suggestions-workflow";
import { seedSkillMonitorScaling } from "@/api/tests/read-scaling/skill-monitor";

type LawMemberWorkflow = {
  /** What a request of the member carries. */
  context: ReturnType<typeof ownerContext>;
  /** The same, of a member of another organization, whom nobody asked. */
  otherContext: ReturnType<typeof ownerContext>;
  /** The stored answer as the member's screen gets it. */
  state: () => Promise<LawComputerState>;
  /** The stored rows of both and their audited changes. */
  read: () => Promise<unknown>;
};

/** Two members nobody has asked yet whether their computers write suggestions. */
export const withLawMember = async (
  databaseUrl: string,
  run: (fixture: LawMemberWorkflow) => Promise<void>,
) => {
  await withGatedTestClients(databaseUrl, async ({ openClient }) => {
    const { db } = openClient();
    const fixture = await seedSkillMonitorScaling(db, 1);
    const other = await seedSkillMonitorScaling(db, 1);
    const { organizationId, scopedDb, userId } = fixture;
    const userIds = [userId, other.userId];
    try {
      await run({
        context: ownerContext(fixture),
        otherContext: ownerContext(other),
        state: async () =>
          await scopedDb(
            async (tx) =>
              await readLawComputer(
                tx,
                { organizationId, userId },
                new Date("2026-01-01T00:00:00Z"),
              ),
          ),
        read: async () => {
          const stored = await db
            .select({
              answer: agentSkillLawMemberSettings.answer,
              pausedUntil: agentSkillLawMemberSettings.pausedUntil,
            })
            .from(agentSkillLawMemberSettings)
            .where(inArray(agentSkillLawMemberSettings.userId, userIds));
          const events = await db
            .select({ metadata: auditLogs.metadata })
            .from(auditLogs)
            .where(
              and(
                inArray(auditLogs.userId, userIds),
                eq(
                  auditLogs.resourceType,
                  AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS,
                ),
              ),
            )
            .orderBy(asc(auditLogs.createdAt));
          return {
            stored: stored.map(({ answer, pausedUntil }) => ({
              answer,
              stopped: pausedUntil === null ? "no" : "until_next_day",
            })),
            events: events.map(({ metadata }) => metadata),
          };
        },
      });
    } finally {
      await fixture.cleanup();
      await other.cleanup();
    }
  });
};

export const lawMemberChange = (
  change: "agreed" | "declined" | "stopped_for_today",
) => ({ settings: "law-suggestions-on-own-computer", change });
