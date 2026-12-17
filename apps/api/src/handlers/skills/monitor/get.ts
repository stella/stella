import { Result } from "better-result";
import { and, asc, desc, eq, sql } from "drizzle-orm";
import * as v from "valibot";

import { agentSkillResources, auditLogs } from "@/api/db/schema";
import { loadManagedSkill } from "@/api/handlers/skills/managed-skill";
import {
  aggregateSkillMonitor,
  SKILL_MONITOR_WINDOWS,
  type SkillMonitorWindowDays,
} from "@/api/handlers/skills/monitor/monitor.logic";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { readCursorPage } from "@/api/lib/db/read-bounded";
import { LIMITS } from "@/api/lib/limits";
import type {
  UnbackedProjectionKeys,
  UnprojectedColumns,
} from "@/api/lib/projection-totality";

type AgentSkillResourceRow = typeof agentSkillResources.$inferSelect;

const MONITOR_RESOURCE_SELECTION = {
  path: agentSkillResources.path,
} as const;

const UNPROJECTED_MONITOR_RESOURCE_COLUMNS = [
  // Only the path is shown in the context-file usage table; internal IDs,
  // tenant/skill foreign keys, file contents, sizes, and binary storage
  // metadata are not part of usage analytics.
  "id",
  "organizationId",
  "skillId",
  "content",
  "sizeBytes",
  "originalS3Key",
  "originalSha256",
  "originalSizeBytes",
  "originalMediaType",
  "createdAt",
] as const satisfies readonly (keyof AgentSkillResourceRow)[];

type MissingMonitorResourceColumn = UnprojectedColumns<
  AgentSkillResourceRow,
  typeof MONITOR_RESOURCE_SELECTION,
  (typeof UNPROJECTED_MONITOR_RESOURCE_COLUMNS)[number]
>;
type UnexpectedMonitorResourceColumn = UnbackedProjectionKeys<
  AgentSkillResourceRow,
  typeof MONITOR_RESOURCE_SELECTION,
  (typeof UNPROJECTED_MONITOR_RESOURCE_COLUMNS)[number]
>;

true satisfies MissingMonitorResourceColumn extends never ? true : never;
true satisfies UnexpectedMonitorResourceColumn extends never ? true : never;

const MONITOR_AUDIT_ROW_LIMIT = 20_000;

const monitorParamsSchema = v.object({
  skillId: resourceIdSchema("agentSkill"),
});

const monitorQuerySchema = v.object({
  days: v.optional(
    v.pipe(
      v.string(),
      v.maxLength(4),
      v.transform(Number),
      v.picklist(SKILL_MONITOR_WINDOWS),
    ),
  ),
});

const config = {
  effect: "unverified",
  contract: "patch",
  description:
    "Read usage monitoring metrics for one agent skill over a 7, 30, or 90 " +
    "day window: runs, unique users, average DAU, Chat vs. MCP reads, daily " +
    "trend, and per-file context reads. Restricted to skill managers " +
    "(private skill owner, or org admins/owners for team skills).",
  permissions: { chat: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  access: "read",
  mcp: {
    type: "capability",
    readClass: "tenant",
    reason: "agent_tool_authoring",
    consumesServices: false,
  },
  params: monitorParamsSchema,
  query: monitorQuerySchema,
} satisfies HandlerConfig;

const getSkillMonitor = createSafeRootHandler(
  config,
  async function* ({ memberRole, params, query, safeDb, session, user }) {
    const skill = yield* Result.await(
      loadManagedSkill({
        action: "edit",
        memberRole,
        organizationId: session.activeOrganizationId,
        safeDb,
        skillId: params.skillId,
        userId: user.id,
      }),
    );

    const windowDays: SkillMonitorWindowDays = query.days ?? 7;
    const now = new Date();

    const [resourceRows, auditRows, truncated] = yield* Result.await(
      safeDb(async (tx) => {
        const resourcesPage = await readCursorPage(
          tx
            .select(MONITOR_RESOURCE_SELECTION)
            .from(agentSkillResources)
            .where(
              and(
                eq(agentSkillResources.skillId, skill.id),
                eq(
                  agentSkillResources.organizationId,
                  session.activeOrganizationId,
                ),
              ),
            )
            .orderBy(asc(agentSkillResources.path)),
          {
            limit: LIMITS.agentSkillResourcesPerSkill,
            cursorForItem: (row) => row.path,
          },
        );
        const resources = resourcesPage.items;

        const logsPage = await readCursorPage(
          tx
            .select({
              createdAt: auditLogs.createdAt,
              metadata: auditLogs.metadata,
              runId: auditLogs.runId,
              userId: auditLogs.userId,
            })
            .from(auditLogs)
            .where(
              and(
                eq(auditLogs.organizationId, session.activeOrganizationId),
                eq(auditLogs.resourceType, AUDIT_RESOURCE_TYPE.AGENT_SKILL),
                eq(auditLogs.resourceId, skill.id),
                eq(auditLogs.action, AUDIT_ACTION.ACCESS),
                sql`${auditLogs.createdAt} >= now() - make_interval(days => ${windowDays})`,
              ),
            )
            .orderBy(desc(auditLogs.createdAt)),
          {
            limit: MONITOR_AUDIT_ROW_LIMIT,
            cursorForItem: (row) => row.createdAt.toISOString(),
          },
        );

        return [
          resources,
          logsPage.items,
          logsPage.nextCursor !== null,
        ] as const;
      }),
    );

    return Result.ok(
      aggregateSkillMonitor({
        now,
        resourcePaths: resourceRows.map((row) => row.path),
        rows: auditRows,
        truncated,
        windowDays,
      }),
    );
  },
);

export default getSkillMonitor;
