import { panic, Result } from "better-result";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import type { Transaction } from "@/api/db/root";
import { resultTx } from "@/api/db/safe-db";
import {
  agentSkillComments,
  agentSkillProposals,
  agentSkillRevisions,
} from "@/api/db/schema";
import { skillRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { loadVisibleSkill } from "@/api/lib/agent-skills/access";
import { authorizeSkillReplay } from "@/api/lib/agent-skills/replay-authorization";
import { lockSkillForAnchor } from "@/api/lib/agent-skills/revisions";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { authorizeOrganizationReplay } from "@/api/lib/idempotency/organization-replay-authorization";
import { LIMITS } from "@/api/lib/limits";

import { validateCommentRange } from "./range";

const createSkillCommentParamsSchema = v.object({
  skillId: resourceIdSchema("agentSkill"),
});

const createSkillCommentBodySchema = v.object({
  revisionId: v.optional(resourceIdSchema("agentSkillRevision")),
  proposalId: v.optional(resourceIdSchema("agentSkillProposal")),
  rangeStart: v.pipe(v.number(), v.integer(), v.minValue(0)),
  rangeEnd: v.pipe(v.number(), v.integer(), v.minValue(0)),
  body: v.pipe(
    v.string(),
    v.minLength(1),
    v.maxLength(LIMITS.agentSkillCommentBodyMaxChars),
  ),
});

const config = {
  effect: "write",
  contract: "patch",
  idempotency: { type: "replay" },
  description:
    "Comment on a character range of one revision of an agent skill, or of a " +
    "proposal's body. Pass exactly one of revisionId and proposalId; a " +
    "comment on a proposal is also anchored to the revision that proposal " +
    "branched from. The quoted source text is captured from the range so the " +
    "comment survives the text moving on.",
  permissions: { agentSkill: ["comment"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  realtime: skillRealtimeUpdates,
  access: "write",
  mcp: {
    type: "capability",
    reason: "agent_tool_authoring",
    consumesServices: false,
  },
  params: createSkillCommentParamsSchema,
  body: createSkillCommentBodySchema,
} satisfies HandlerConfig;

/** What the comment was written against: a stored revision, or a proposal's
 *  working body. */
type CommentAnchor =
  | { type: "revision"; revisionId: SafeId<"agentSkillRevision"> }
  | { type: "proposal"; proposalId: SafeId<"agentSkillProposal"> };

type CommentTarget = {
  revisionId: SafeId<"agentSkillRevision">;
  /** The text the range is measured against. */
  text: string;
};

type LoadCommentTargetOptions = {
  anchor: CommentAnchor;
  skillId: SafeId<"agentSkill">;
  organizationId: SafeId<"organization">;
};

const loadCommentTarget = async (
  tx: Transaction,
  { anchor, skillId, organizationId }: LoadCommentTargetOptions,
): Promise<Result<CommentTarget, HandlerError>> => {
  switch (anchor.type) {
    case "proposal": {
      const rows = await tx
        .select({
          baseRevisionId: agentSkillProposals.baseRevisionId,
          body: agentSkillProposals.body,
        })
        .from(agentSkillProposals)
        .where(
          and(
            eq(agentSkillProposals.id, anchor.proposalId),
            eq(agentSkillProposals.skillId, skillId),
            eq(agentSkillProposals.organizationId, organizationId),
          ),
        )
        .limit(1);

      const proposal = rows.at(0);
      if (!proposal) {
        return Result.err(
          new HandlerError({
            status: 404,
            message: "Proposal not found",
          }),
        );
      }

      return Result.ok({
        revisionId: proposal.baseRevisionId,
        text: proposal.body,
      });
    }
    case "revision": {
      const rows = await tx
        .select({
          id: agentSkillRevisions.id,
          body: agentSkillRevisions.body,
        })
        .from(agentSkillRevisions)
        .where(
          and(
            eq(agentSkillRevisions.id, anchor.revisionId),
            eq(agentSkillRevisions.skillId, skillId),
            eq(agentSkillRevisions.organizationId, organizationId),
          ),
        )
        .limit(1);

      const revision = rows.at(0);
      if (!revision) {
        return Result.err(
          new HandlerError({
            status: 404,
            message: "Revision not found",
          }),
        );
      }

      return Result.ok({ revisionId: revision.id, text: revision.body });
    }
    default: {
      anchor satisfies never;
      return panic(`Unhandled anchor: ${String(anchor)}`);
    }
  }
};

const resolveCommentAnchor = ({
  proposalId,
  revisionId,
}: {
  proposalId?: SafeId<"agentSkillProposal"> | undefined;
  revisionId?: SafeId<"agentSkillRevision"> | undefined;
}): CommentAnchor | null => {
  if (proposalId !== undefined && revisionId === undefined) {
    return { type: "proposal", proposalId };
  }
  if (revisionId !== undefined && proposalId === undefined) {
    return { type: "revision", revisionId };
  }

  return null;
};

const createSkillComment = createSafeRootHandler(
  config,
  async function* ({ body, params, recordAuditEvent, safeDb, session, user }) {
    const anchor = resolveCommentAnchor({
      proposalId: body.proposalId,
      revisionId: body.revisionId,
    });
    if (!anchor) {
      return Result.err(
        new HandlerError({
          status: 400,
          message: "Pass exactly one of revisionId and proposalId",
        }),
      );
    }

    const created = yield* Result.await(
      resultTx(safeDb, async (tx) => {
        const skill = await loadVisibleSkill(tx, {
          skillId: params.skillId,
          organizationId: session.activeOrganizationId,
        });
        if (skill.isErr()) {
          return Result.err(skill.error);
        }
        await lockSkillForAnchor(tx, params.skillId);

        const loaded = await loadCommentTarget(tx, {
          anchor,
          skillId: params.skillId,
          organizationId: session.activeOrganizationId,
        });
        if (loaded.isErr()) {
          return Result.err(loaded.error);
        }
        const target = loaded.value;

        const range = validateCommentRange({
          rangeStart: body.rangeStart,
          rangeEnd: body.rangeEnd,
          textLength: target.text.length,
        });
        if (Result.isError(range)) {
          return Result.err(range.error);
        }

        const proposalId =
          anchor.type === "proposal" ? anchor.proposalId : null;

        const rows = await tx
          .insert(agentSkillComments)
          .values({
            organizationId: session.activeOrganizationId,
            skillId: params.skillId,
            revisionId: target.revisionId,
            proposalId,
            rangeStart: body.rangeStart,
            rangeEnd: body.rangeEnd,
            // Quoted from the validated range, never taken from the caller,
            // so the stored quote always matches what was selected.
            anchorText: target.text
              .slice(body.rangeStart, body.rangeEnd)
              .slice(0, LIMITS.agentSkillCommentAnchorTextMaxChars),
            body: body.body,
            authorId: user.id,
          })
          .returning({ id: agentSkillComments.id });

        const row = rows.at(0);
        if (!row) {
          return Result.err(
            new HandlerError({
              status: 500,
              message: "Could not create comment",
            }),
          );
        }

        await recordAuditEvent(tx, {
          action: AUDIT_ACTION.CREATE,
          resourceType: AUDIT_RESOURCE_TYPE.AGENT_SKILL_COMMENT,
          resourceId: row.id,
          metadata: {
            skillId: params.skillId,
            revisionId: target.revisionId,
            proposalId,
          },
        });

        return Result.ok(row);
      }),
    );

    return Result.ok({ id: created.id });
  },
  {
    authorize: authorizeOrganizationReplay,
    authorizeReplay: authorizeSkillReplay,
  },
);

export default createSkillComment;
