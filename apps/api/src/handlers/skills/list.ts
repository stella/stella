import { Result } from "better-result";
import { and, asc, desc, eq, gt, or, sql } from "drizzle-orm";
import * as v from "valibot";

import { numberFromString } from "@stll/api-contract/http-input";
import { listSkillMetadata, listSkillResources } from "@stll/skills";
import { readSkillDisplayName } from "@stll/skills/frontmatter";

import { allOf } from "@/api/db/predicates";
import {
  AGENT_SKILL_SCOPES,
  agentSkills,
  type AgentSkillScope,
} from "@/api/db/schema";
import {
  publishedCopyColumns,
  publishedCopyVersion,
} from "@/api/lib/agent-skills/copy-version";
import { skillIconOf } from "@/api/lib/agent-skills/fixed-skill-icon";
import {
  managesTeamSkills,
  skillWriteCondition,
} from "@/api/lib/agent-skills/skill-tier";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import type { SafeId } from "@/api/lib/branded-types";
import { paginationCursorSchema } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import {
  LIBRARY_EDITOR_COLUMNS,
  libraryEditorJoins,
  toLibraryEditor,
} from "@/api/lib/library/last-editor";
import { LIMITS } from "@/api/lib/limits";
import {
  createCursorPage,
  decodePaginationCursor,
  encodePaginationCursor,
  isUuidPaginationCursorPart,
} from "@/api/lib/pagination";
import { normalizeTenantPageLimit } from "@/api/lib/rate-limit/action-size-limits";
import { brandPersistedAgentSkillId } from "@/api/lib/safe-id-boundaries";
import { readLibraryUsage } from "@/api/lib/templates/library-usage/read";

const listSkillsQuerySchema = v.object({
  limit: v.optional(
    numberFromString(
      v.pipe(
        v.number(),
        v.integer(),
        v.minValue(1),
        v.maxValue(LIMITS.agentSkillsPageSizeMax),
      ),
    ),
  ),
  cursor: v.optional(paginationCursorSchema()),
});

const config = {
  effect: "unverified",
  contract: "patch",
  description:
    "List the agent skills visible to you, the organization's team skills " +
    "plus your own private ones, enabled first and then by scope and name, " +
    "with cursor pagination, alongside the skills shipped with stella " +
    "(`builtIn`). Instruction bodies come back only for skills that carry a slash " +
    "command; read one skill in full with skills.get. Each installed skill " +
    "carries `updatedAt` and `updatedBy`: when it last changed and the member " +
    "of the organization who changed it, `updatedBy` null when no member is " +
    "known (a stella starter skill no one has changed, a system write, a " +
    "former member). Every skill carries `invocation`: `auto` when " +
    "the assistant may use it on its own, `manual` when it runs only on the " +
    "user's request. An installed skill bound to one matter or client carries " +
    "`boundWorkspaceId` or `boundClientId`, and is listed only to members who " +
    "reach it. Also reports " +
    "whether you may manage team skills.",
  permissions: { chat: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  access: "read",
  mcp: {
    type: "capability",
    readClass: "tenant",
    reason: "agent_tool_authoring",
    consumesServices: false,
  },
  query: listSkillsQuerySchema,
} satisfies HandlerConfig;

type SkillCursor = {
  enabled: boolean;
  scope: AgentSkillScope;
  name: string;
  id: SafeId<"agentSkill">;
};

const isAgentSkillScope = (value: unknown): value is AgentSkillScope => {
  for (const scope of AGENT_SKILL_SCOPES) {
    if (value === scope) {
      return true;
    }
  }

  return false;
};

const decodeSkillCursor = (cursor: string): SkillCursor | null => {
  const parts = decodePaginationCursor(cursor);
  const enabled = parts?.at(0);
  const scope = parts?.at(1);
  const name = parts?.at(2);
  const id = parts?.at(3);

  if (
    typeof enabled !== "boolean" ||
    !isAgentSkillScope(scope) ||
    typeof name !== "string" ||
    !isUuidPaginationCursorPart(id)
  ) {
    return null;
  }

  return { enabled, scope, name, id: brandPersistedAgentSkillId(id) };
};

const listSkills = createSafeRootHandler(
  config,
  async function* ({ safeDb, session, user: currentUser, memberRole, query }) {
    const limit = normalizeTenantPageLimit(
      query.limit ?? LIMITS.agentSkillsPageSizeDefault,
    );

    const visibilityFilter = and(
      eq(agentSkills.organizationId, session.activeOrganizationId),
      or(
        eq(agentSkills.scope, AGENT_SKILL_SCOPES[0]), // "team"
        eq(agentSkills.userId, currentUser.id),
      ),
    );
    const conditions = [
      visibilityFilter,
      or(
        eq(agentSkills.publication, "published"),
        skillWriteCondition(memberRole, "edit"),
      ),
    ];

    if (query.cursor) {
      const cursor = decodeSkillCursor(query.cursor);

      if (!cursor) {
        return Result.err(
          new HandlerError({ status: 400, message: "Invalid cursor" }),
        );
      }

      const sameEnabledCursorCondition = or(
        and(
          eq(agentSkills.enabled, cursor.enabled),
          gt(agentSkills.scope, cursor.scope),
        ),
        and(
          eq(agentSkills.enabled, cursor.enabled),
          eq(agentSkills.scope, cursor.scope),
          gt(agentSkills.name, cursor.name),
        ),
        and(
          eq(agentSkills.enabled, cursor.enabled),
          eq(agentSkills.scope, cursor.scope),
          eq(agentSkills.name, cursor.name),
          gt(agentSkills.id, cursor.id),
        ),
      );

      const cursorCondition = cursor.enabled
        ? or(eq(agentSkills.enabled, false), sameEnabledCursorCondition)
        : sameEnabledCursorCondition;

      if (cursorCondition) {
        conditions.push(cursorCondition);
      }
    }

    const { installedRows, usageOf } = yield* Result.await(
      safeDb(async (tx) => {
        const {
          member: [editorMember, editorMemberCondition],
          user: [editorUser, editorUserCondition],
        } = libraryEditorJoins(
          agentSkills.updatedBy,
          session.activeOrganizationId,
        );
        const rows = await tx
          .select({
            id: agentSkills.id,
            scope: agentSkills.scope,
            origin: agentSkills.origin,
            slug: agentSkills.slug,
            name: agentSkills.name,
            description: agentSkills.description,
            version: agentSkills.version,
            license: agentSkills.license,
            compatibility: agentSkills.compatibility,
            sourceUrl: agentSkills.sourceUrl,
            contentHash: agentSkills.contentHash,
            enabled: agentSkills.enabled,
            publication: agentSkills.publication,
            invocation: agentSkills.invocation,
            icon: agentSkills.icon,
            boundWorkspaceId: agentSkills.boundWorkspaceId,
            boundClientId: agentSkills.boundClientId,
            command: agentSkills.command,
            body: sql<string | null>`
              case
                when ${agentSkills.command} is not null
                  and ${agentSkills.publication} = 'published' then ${agentSkills.body}
                else null
              end
            `.as("body"),
            userId: agentSkills.userId,
            createdAt: agentSkills.createdAt,
            updatedAt: agentSkills.updatedAt,
            ...publishedCopyColumns(),
            ...LIBRARY_EDITOR_COLUMNS,
          })
          .from(agentSkills)
          .leftJoin(editorMember, editorMemberCondition)
          .leftJoin(editorUser, editorUserCondition)
          .where(allOf(conditions))
          .orderBy(
            desc(agentSkills.enabled),
            asc(agentSkills.scope),
            asc(agentSkills.name),
            asc(agentSkills.id),
          )
          .limit(limit + 1);
        return {
          installedRows: rows,
          // Counted only for the skills this page shows the caller: a
          // colleague's private skill never reaches the read.
          usageOf: await readLibraryUsage(tx, {
            organizationId: session.activeOrganizationId,
            kind: "skill",
            itemIds: rows.map((row) => row.id),
          }),
        };
      }),
    );
    const installedPage = createCursorPage({
      rows: installedRows,
      limit,
      cursorForItem: (item) =>
        encodePaginationCursor([item.enabled, item.scope, item.name, item.id]),
    });

    return Result.ok({
      canManageTeam: managesTeamSkills(memberRole, "edit"),
      builtIn: listSkillMetadata().map((skill) => ({
        id: skill.name,
        scope: "built-in" as const,
        origin: "built-in" as const,
        slug: skill.name,
        name: readSkillDisplayName(skill),
        description: skill.description,
        version: skill.version,
        license: skill.license ?? null,
        compatibility: skill.compatibility ?? null,
        enabled: true,
        invocation: skill.invocation,
        resourceCount: listSkillResources(skill.name).length,
      })),
      installed: installedPage.items.map(
        ({
          draftWrites,
          pending,
          skillWrites,
          updatedById,
          updatedByName,
          updatedByImage,
          ...skill
        }) => ({
          ...skill,
          icon: skillIconOf(skill),
          copyVersion: publishedCopyVersion({
            draftWrites,
            pending,
            skillWrites,
          }),
          updatedBy: toLibraryEditor({
            updatedById,
            updatedByName,
            updatedByImage,
          }),
          usage: usageOf(skill.id),
        }),
      ),
      limit: installedPage.limit,
      nextCursor: installedPage.nextCursor,
    });
  },
);

export default listSkills;
