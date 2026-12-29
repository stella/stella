import { Result } from "better-result";
import { and, asc, eq } from "drizzle-orm";
import * as v from "valibot";

import type { Transaction } from "@/api/db/root";
import { resultTx } from "@/api/db/safe-db";
import { agentSkillComments } from "@/api/db/schema";
import { loadSkillForCollaboration } from "@/api/lib/agent-skills/access";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import {
  paginationCursorSchema,
  resourceIdSchema,
} from "@/api/lib/custom-schema";
import { createTimestampIdCursorCodec } from "@/api/lib/db-pagination";
import { readCursorPage } from "@/api/lib/db/read-bounded";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";
import type {
  UnbackedProjectionKeys,
  UnprojectedColumns,
} from "@/api/lib/projection-totality";
import { brandPersistedAgentSkillCommentId } from "@/api/lib/safe-id-boundaries";

type AgentSkillCommentRow = typeof agentSkillComments.$inferSelect;

// Columns intentionally not sent to the client.
const UNPROJECTED_SKILL_COMMENT_COLUMNS = [
  // The route is already scoped to one skill via params.skillId; restating
  // it per-comment would be redundant.
  "skillId",
  // Tenant scope, implied by the caller's active organization.
  "organizationId",
] as const satisfies readonly (keyof AgentSkillCommentRow)[];

// The exact `.select({...})` passed to the query below. Hoisted so the
// selection and the derived `SkillCommentListItem` type can never drift
// apart.
const SKILL_COMMENT_LIST_SELECTION = {
  id: agentSkillComments.id,
  revisionId: agentSkillComments.revisionId,
  proposalId: agentSkillComments.proposalId,
  rangeStart: agentSkillComments.rangeStart,
  rangeEnd: agentSkillComments.rangeEnd,
  anchorText: agentSkillComments.anchorText,
  body: agentSkillComments.body,
  authorId: agentSkillComments.authorId,
  resolvedAt: agentSkillComments.resolvedAt,
  resolvedBy: agentSkillComments.resolvedBy,
  createdAt: agentSkillComments.createdAt,
} as const;

const skillCommentCursor = createTimestampIdCursorCodec({
  column: agentSkillComments.createdAt,
  brandId: brandPersistedAgentSkillCommentId,
});

// Select + from only: the row shape this produces is unaffected by the
// `.where()`/`.orderBy()` the real query below chains onto it, so this alone
// is enough to derive `SkillCommentListItem` from.
const selectSkillCommentListRows = (tx: Transaction) =>
  tx
    .select({
      comment: SKILL_COMMENT_LIST_SELECTION,
      createdAtCursor: skillCommentCursor.cursorValue.as("created_at_cursor"),
    })
    .from(agentSkillComments);

type SkillCommentListItem = Awaited<
  ReturnType<typeof selectSkillCommentListRows>
>[number]["comment"];

// Totality guard, bidirectional: every schema column must be projected onto
// the response or explicitly excused above, and the projection cannot carry
// a field that traces back to no real column.
type MissingProjectedSkillCommentColumn = UnprojectedColumns<
  AgentSkillCommentRow,
  SkillCommentListItem,
  (typeof UNPROJECTED_SKILL_COMMENT_COLUMNS)[number]
>;
type UnexpectedProjectedSkillCommentColumn = UnbackedProjectionKeys<
  AgentSkillCommentRow,
  SkillCommentListItem,
  (typeof UNPROJECTED_SKILL_COMMENT_COLUMNS)[number]
>;

true satisfies MissingProjectedSkillCommentColumn extends never ? true : never;
true satisfies UnexpectedProjectedSkillCommentColumn extends never
  ? true
  : never;

const listSkillCommentsQuerySchema = v.strictObject({
  cursor: v.optional(paginationCursorSchema()),
});

const listSkillCommentsParamsSchema = v.object({
  skillId: resourceIdSchema("agentSkill"),
});

const config = {
  effect: "unverified",
  contract: "patch",
  description:
    "List the comments anchored to an agent skill, oldest first, across its " +
    "revisions and proposals. Each carries the character range and the quoted " +
    "text it was written against, and whether it has been resolved. Pass " +
    "nextCursor back as cursor for the next page.",
  permissions: { chat: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  access: "read",
  mcp: {
    type: "capability",
    readClass: "tenant",
    reason: "agent_tool_authoring",
    consumesServices: false,
  },
  params: listSkillCommentsParamsSchema,
  query: listSkillCommentsQuerySchema,
} satisfies HandlerConfig;

const listSkillComments = createSafeRootHandler(
  config,
  async function* ({ memberRole, params, query, safeDb, session }) {
    const cursor =
      query.cursor === undefined
        ? undefined
        : skillCommentCursor.decode(query.cursor);
    if (cursor === null) {
      return Result.err(
        new HandlerError({
          status: 400,
          code: "invalid_cursor",
          message: "Invalid comments cursor",
        }),
      );
    }

    const page = yield* Result.await(
      resultTx(safeDb, async (tx) => {
        const skill = await loadSkillForCollaboration(tx, {
          memberRole,
          skillId: params.skillId,
          organizationId: session.activeOrganizationId,
        });
        if (skill.isErr()) {
          return Result.err(skill.error);
        }

        const read = await readCursorPage(
          selectSkillCommentListRows(tx)
            .where(
              and(
                eq(agentSkillComments.skillId, params.skillId),
                eq(
                  agentSkillComments.organizationId,
                  session.activeOrganizationId,
                ),
                cursor === undefined
                  ? undefined
                  : skillCommentCursor.keysetAfter({
                      cursor,
                      idColumn: agentSkillComments.id,
                      direction: "ascending",
                    }),
              ),
            )
            .orderBy(
              asc(agentSkillComments.createdAt),
              asc(agentSkillComments.id),
            ),
          {
            limit: LIMITS.agentSkillCommentsPageSizeMax,
            cursorForItem: ({ comment, createdAtCursor }) =>
              skillCommentCursor.encode(createdAtCursor, comment.id),
          },
        );

        return Result.ok({
          ...read,
          items: read.items.map(({ comment }) => comment),
        });
      }),
    );

    return Result.ok(page);
  },
);

export default listSkillComments;
