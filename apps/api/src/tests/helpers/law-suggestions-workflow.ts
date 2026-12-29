import { and, eq, inArray } from "drizzle-orm";

import { auditLogs, organizationSettings } from "@/api/db/schema";
import { AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import { takeLawSuggestions } from "@/api/tests/helpers/law-suggestions";
import { seedSkillMonitorScaling } from "@/api/tests/read-scaling/skill-monitor";

export const ownerContext = ({
  organizationId,
  userId,
  scopedDb,
  safeDb,
  recordAuditEvent,
}: Awaited<ReturnType<typeof seedSkillMonitorScaling>>) => ({
  memberRole: sessionMemberRole("owner"),
  user: { id: userId },
  session: { activeOrganizationId: organizationId },
  scopedDb,
  safeDb,
  audit: recordAuditEvent,
});

/**
 * Two organizations with law suggestions off. The first has its own AI key;
 * the second has none, and keeps AI actions off its members' computers.
 */
export const withLawSuggestionOwners = async (
  databaseUrl: string,
  run: (fixture: {
    userId: string;
    organizationId: string;
    /** What a request of the named organization's owner carries. */
    owner: (which: "keyed" | "keyless") => ReturnType<typeof ownerContext>;
    read: () => Promise<unknown>;
  }) => Promise<void>,
) => {
  await withGatedTestClients(databaseUrl, async ({ openClient }) => {
    const { db } = openClient();
    const keyed = await seedSkillMonitorScaling(db, 1);
    const keyless = await seedSkillMonitorScaling(db, 1);
    const organizationIds = [keyed.organizationId, keyless.organizationId];
    try {
      await takeLawSuggestions(db, keyed.organizationId, {
        key: true,
        since: null,
      });
      await takeLawSuggestions(db, keyless.organizationId, {
        key: false,
        since: null,
        computers: "off",
      });
      await run({
        userId: keyed.userId,
        organizationId: keyed.organizationId,
        owner: (which) => ownerContext(which === "keyed" ? keyed : keyless),
        read: async () => {
          const settings = await db
            .select({
              organizationId: organizationSettings.organizationId,
              since: organizationSettings.lawSuggestionsEnabledAt,
            })
            .from(organizationSettings)
            .where(
              inArray(organizationSettings.organizationId, organizationIds),
            );
          const isOn = (organizationId: string) =>
            settings.some(
              (row) =>
                row.organizationId === organizationId && row.since !== null,
            );
          return {
            keyed: isOn(keyed.organizationId),
            keyless: isOn(keyless.organizationId),
            events: await db
              .select({
                userId: auditLogs.userId,
                action: auditLogs.action,
                resourceId: auditLogs.resourceId,
              })
              .from(auditLogs)
              .where(
                and(
                  inArray(auditLogs.organizationId, organizationIds),
                  eq(
                    auditLogs.resourceType,
                    AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS,
                  ),
                ),
              ),
          };
        },
      });
    } finally {
      await keyed.cleanup();
      await keyless.cleanup();
    }
  });
};
