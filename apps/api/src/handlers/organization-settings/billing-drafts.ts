import { Result } from "better-result";
import { and, eq, gt, ilike, inArray, like, sql } from "drizzle-orm";
import * as v from "valibot";

import { agentSkillResources, agentSkills } from "@/api/db/schema";
import { COPY_VERSION_MAX_CHARS } from "@/api/lib/agent-skills/copy-version";
import { EDITABLE_AGENT_SKILL_ORIGINS } from "@/api/lib/agent-skills/origin";
import {
  readSkillCopy,
  readSkillFolderFiles,
} from "@/api/lib/agent-skills/skill-folder";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import {
  paginationCursorSchema,
  resourceIdSchema,
  searchQueryParamSchema,
} from "@/api/lib/custom-schema";
import { readCursorPage } from "@/api/lib/db/read-bounded";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { escapeLike } from "@/api/lib/escape-like";
import { LIMITS } from "@/api/lib/limits";
import {
  decodePaginationCursor,
  encodePaginationCursor,
  isUuidPaginationCursorPart,
} from "@/api/lib/pagination";
import { projectionPayload } from "@/api/lib/projection-totality";

const BILLING_KNOWLEDGE_FILES_PAGE_SIZE = 20;

const knowledgeFileSchema = v.strictObject({
  id: resourceIdSchema("agentSkillResource"),
  path: v.pipe(v.string(), v.maxLength(LIMITS.agentSkillResourcePathMaxChars)),
  skillId: resourceIdSchema("agentSkill"),
  skillName: v.pipe(v.string(), v.maxLength(64)),
});
const knowledgeFilesResponseSchema = v.strictObject({
  items: v.pipe(
    v.array(knowledgeFileSchema),
    v.maxLength(BILLING_KNOWLEDGE_FILES_PAGE_SIZE),
  ),
  nextCursor: v.nullable(paginationCursorSchema()),
  limit: v.pipe(
    v.number(),
    v.integer(),
    v.minValue(BILLING_KNOWLEDGE_FILES_PAGE_SIZE),
    v.maxValue(BILLING_KNOWLEDGE_FILES_PAGE_SIZE),
  ),
});
const knowledgeContentResponseSchema = v.strictObject({
  /** Names the copy `content` comes from; a save hands it back. */
  copyVersion: v.pipe(v.string(), v.maxLength(COPY_VERSION_MAX_CHARS)),
  path: knowledgeFileSchema.entries.path,
  content: v.pipe(v.string(), v.maxLength(LIMITS.agentSkillResourceMaxChars)),
});

const permissions = {
  organizationSettings: ["update"],
} satisfies HandlerConfig["permissions"];
export const listBillingKnowledgeFiles = createSafeRootHandler(
  {
    effect: "unverified",
    contract: "patch",
    permissions,
    featureAccess: { featureId: "time-billing", type: "required" },
    accountAccess: ACCOUNT_ACCESS.accountControl,
    mcp: { type: "internal", reason: "auth_plumbing" },
    response: { 200: knowledgeFilesResponseSchema },
    query: v.object({
      query: v.optional(v.pipe(searchQueryParamSchema, v.maxLength(200))),
      cursor: v.optional(paginationCursorSchema()),
    }),
  },
  async function* ({ safeDb, session, query }) {
    const cursorParts = query.cursor
      ? decodePaginationCursor(query.cursor)
      : null;
    const afterResourceId = cursorParts?.at(0);
    if (
      query.cursor &&
      (cursorParts?.length !== 1 ||
        !isUuidPaginationCursorPart(afterResourceId))
    ) {
      return Result.err(
        new HandlerError({
          status: 400,
          message: "Invalid knowledge-file cursor",
        }),
      );
    }

    const page = yield* Result.await(
      safeDb(
        async (tx) =>
          await readCursorPage(
            tx
              .select({
                id: agentSkillResources.id,
                path: agentSkillResources.path,
                skillId: agentSkills.id,
                skillName: agentSkills.name,
              })
              .from(agentSkillResources)
              .innerJoin(
                agentSkills,
                eq(agentSkills.id, agentSkillResources.skillId),
              )
              .where(
                and(
                  eq(
                    agentSkillResources.organizationId,
                    session.activeOrganizationId,
                  ),
                  eq(agentSkills.organizationId, session.activeOrganizationId),
                  eq(agentSkills.scope, "team"),
                  eq(agentSkills.publication, "published"),
                  inArray(agentSkills.origin, EDITABLE_AGENT_SKILL_ORIGINS),
                  like(agentSkillResources.path, "references/%"),
                  afterResourceId !== undefined
                    ? gt(agentSkillResources.id, sql`${afterResourceId}`)
                    : undefined,
                  query.query
                    ? // sql-perf-allow: index agent_skill_resources_path_billing_trgm_idx
                      ilike(
                        agentSkillResources.path,
                        `%${escapeLike(query.query)}%`,
                      )
                    : undefined,
                ),
              )
              .orderBy(agentSkillResources.id),
            {
              limit: BILLING_KNOWLEDGE_FILES_PAGE_SIZE,
              cursorForItem: (file) => encodePaginationCursor([file.id]),
            },
          ),
      ),
    );
    return Result.ok(projectionPayload(knowledgeFilesResponseSchema, page));
  },
);

export const readBillingKnowledgeFile = createSafeRootHandler(
  {
    effect: "unverified",
    contract: "patch",
    permissions,
    featureAccess: { featureId: "time-billing", type: "required" },
    accountAccess: ACCOUNT_ACCESS.accountControl,
    mcp: { type: "internal", reason: "auth_plumbing" },
    response: { 200: knowledgeContentResponseSchema },
    params: v.object({ resourceId: resourceIdSchema("agentSkillResource") }),
  },
  async function* ({ safeDb, session, params }) {
    // With the skill's unpublished changes: a save is checked against them.
    const read = yield* Result.await(
      safeDb(async (tx) => {
        const owner = await tx
          .select({ skillId: agentSkillResources.skillId })
          .from(agentSkillResources)
          .where(
            and(
              eq(agentSkillResources.id, params.resourceId),
              eq(
                agentSkillResources.organizationId,
                session.activeOrganizationId,
              ),
            ),
          )
          .limit(1);
        const skillId = owner.at(0)?.skillId;
        if (skillId === undefined) {
          return Result.ok(null);
        }
        const copy = await readSkillCopy(
          tx,
          {
            organizationId: session.activeOrganizationId,
            skillId,
            state: "draft",
          },
          async ({ skill }) =>
            skill.scope === "team"
              ? await readSkillFolderFiles(tx, {
                  selection: { resourceIds: [params.resourceId] },
                  skillId,
                  state: "draft",
                })
              : Result.ok([]),
        );
        return copy.map(({ contents, copyVersion }) => {
          const row = contents.at(0);
          return row?.path.startsWith("references/")
            ? { content: row.content, copyVersion, path: row.path }
            : null;
        });
      }),
    );
    const file = yield* read;
    if (!file) {
      return Result.err(
        new HandlerError({ status: 404, message: "Knowledge file not found" }),
      );
    }
    return Result.ok(projectionPayload(knowledgeContentResponseSchema, file));
  },
);
