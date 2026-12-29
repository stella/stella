import { panic, Result } from "better-result";
import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import * as v from "valibot";

import {
  SKILL_PROPOSAL_COMMENTS_MAX,
  SKILL_PROPOSAL_GENERATION_TIMEOUT_MS,
} from "@stll/api-contract/agent-skills";
import type { OwnedResult } from "@stll/api-contract/ai-execution";

import { resultTx } from "@/api/db/safe-db";
import type { SafeDb } from "@/api/db/safe-db-types";
import { agentSkillComments, agentSkillProposals } from "@/api/db/schema";
import { skillRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { loadSkillForCollaboration } from "@/api/lib/agent-skills/access";
import { stripMarkdownFences } from "@/api/lib/agent-skills/markdown-fences";
import { requireEditableSkillOrigin } from "@/api/lib/agent-skills/origin";
import { authorizeSkillWrite } from "@/api/lib/agent-skills/replay-authorization";
import {
  loadLatestSkillRevision,
  lockSkillForAnchor,
} from "@/api/lib/agent-skills/revisions";
import { type OrgAIConfig, resolveCaching } from "@/api/lib/ai-config";
import {
  type CustomerCompletionDeps,
  customerCompletionDeps,
  type CustomerObjectDeps,
  generateCustomerObject,
  ranOnOf,
} from "@/api/lib/ai-execution/customer-completion";
import { recordAIExecution } from "@/api/lib/ai-execution/execution-records";
import { aiWorkSettings } from "@/api/lib/ai-execution/member-ai-access";
import { createTanStackAIAnalyticsCallbacks } from "@/api/lib/analytics/tanstack-ai";
import {
  ACCOUNT_ACCESS,
  configuredModelAdmission,
  createSafeRootHandler,
} from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { readBounded } from "@/api/lib/db/read-bounded";
import { ActionUnavailableError } from "@/api/lib/errors/action-unavailable-error";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { completeHandlerReceipt } from "@/api/lib/idempotency/request-receipts";
import { LIMITS } from "@/api/lib/limits";
import type { AuthorizedMemberRole } from "@/api/lib/permission-authorization";
import { generateTanStackObjectForTask } from "@/api/lib/tanstack-ai-generate";
import { noMatter } from "@/api/lib/usage/usage-attribution";

import { preservesFrontmatter } from "../frontmatter-guard";

const INSTRUCTIONS_MAX_CHARS = 2000;
const SUMMARY_MAX_CHARS = 600;
const GENERATION_MAX_OUTPUT_TOKENS = 8192;

const fromCommentsParamsSchema = v.object({
  skillId: resourceIdSchema("agentSkill"),
});

const fromCommentsBodySchema = v.object({
  commentIds: v.optional(
    v.pipe(
      v.array(resourceIdSchema("agentSkillComment")),
      v.minLength(1),
      v.maxLength(SKILL_PROPOSAL_COMMENTS_MAX),
      v.description(
        "Comments to apply. Omit to apply every unresolved comment written against the skill's newest revision.",
      ),
    ),
  ),
  instructions: v.optional(
    v.pipe(
      v.string(),
      v.maxLength(INSTRUCTIONS_MAX_CHARS),
      v.description(
        "Extra guidance for the revision, applied on top of the comments.",
      ),
    ),
  ),
});

const config = {
  effect: "write",
  contract: "patch",
  idempotency: { type: "replay", commit: "handler" },
  actionAdmission: {
    type: "handler",
    actionKind: "skills.propose-from-comments",
  },
  description:
    "Turn reviewer comments on an agent skill into a draft change proposal: " +
    "the model rewrites SKILL.md so each comment is addressed, and the result " +
    "is stored as a draft branched from the skill's newest revision. Pass " +
    "commentIds to apply specific comments, or omit it to apply every " +
    "unresolved comment on that revision. The skill itself is untouched until " +
    "someone with edit rights accepts the proposal, the comments stay " +
    "unresolved, and bundled skills are refused. Consumes AI usage.",
  permissions: { agentSkill: ["propose"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  realtime: skillRealtimeUpdates,
  access: "write",
  mcp: {
    type: "capability",
    reason: "agent_tool_authoring",
    consumesServices: true,
  },
  params: fromCommentsParamsSchema,
  body: fromCommentsBodySchema,
  // Queued / "flex" tier — applying a comment batch is asynchronous from the
  // user's perspective and tolerates higher latency, so we charge the
  // discounted rate.
  requiresUsage: {
    actionType: "chat",
    serviceTier: "flex",
    modelTask: "short-text",
  },
} satisfies HandlerConfig;

/** Read by the structured-output role contract test. @public */
export const aiRevisionSchema = v.strictObject({
  markdown: v.pipe(
    v.string(),
    v.description(
      "The full revised SKILL.md, frontmatter included and unchanged. No surrounding code fences.",
    ),
  ),
  summary: v.pipe(
    v.string(),
    v.description(
      `One paragraph, at most ${SUMMARY_MAX_CHARS} characters, describing what changed.`,
    ),
  ),
});

type AppliedComment = {
  anchorText: string;
  body: string;
  id: SafeId<"agentSkillComment">;
  rangeEnd: number;
  rangeStart: number;
};

/** Why a batch of comments cannot become one proposal, or null when it can. */
const commentBatchRefusal = (
  read: Awaited<ReturnType<typeof readBounded<{ id: string }>>>,
  commentIds: readonly SafeId<"agentSkillComment">[] | undefined,
): HandlerError | null => {
  // More open comments than one proposal applies: the member picks which,
  // rather than the oldest being applied and the rest silently left out.
  if (read.type === "overflow") {
    return new HandlerError({
      status: 400,
      code: "skill_proposal_comments_too_many",
      message: `This skill has more than ${SKILL_PROPOSAL_COMMENTS_MAX} open comments. Select up to ${SKILL_PROPOSAL_COMMENTS_MAX} to apply.`,
    });
  }
  // An id the caller named but cannot see (another skill, another org)
  // must not be silently dropped from the batch it asked for.
  if (commentIds && read.rows.length !== new Set(commentIds).size) {
    return new HandlerError({
      status: 404,
      code: "not_found",
      message: "Comment not found",
    });
  }
  if (read.rows.length === 0) {
    return new HandlerError({
      status: 400,
      code: "skill_proposal_comments_required",
      message: "No comments to apply",
    });
  }
  return null;
};

/**
 * The skill's latest revision and the comments to apply to it: those the
 * caller named, or every open comment on that revision. Locks the skill's
 * anchor for the batch.
 */
const loadCommentSource = async (
  tx: Parameters<typeof loadSkillForCollaboration>[0],
  {
    skillId,
    organizationId,
    commentIds,
    memberRole,
  }: {
    memberRole: AuthorizedMemberRole;
    skillId: SafeId<"agentSkill">;
    organizationId: SafeId<"organization">;
    commentIds: readonly SafeId<"agentSkillComment">[] | undefined;
  },
) => {
  const skill = await loadSkillForCollaboration(tx, {
    memberRole,
    skillId,
    organizationId,
  });
  if (skill.isErr()) {
    return Result.err(skill.error);
  }

  const editableOrigin = requireEditableSkillOrigin(skill.value.origin);
  if (Result.isError(editableOrigin)) {
    return Result.err(editableOrigin.error);
  }

  await lockSkillForAnchor(tx, skillId);

  const revision = await loadLatestSkillRevision(tx, {
    skillId,

    organizationId,
  });
  if (!revision) {
    panic("agent skill has no revision");
  }

  const scoped = and(
    eq(agentSkillComments.skillId, skillId),
    eq(agentSkillComments.organizationId, organizationId),
  );
  const read = await readBounded(
    tx
      .select({
        id: agentSkillComments.id,
        rangeStart: agentSkillComments.rangeStart,
        rangeEnd: agentSkillComments.rangeEnd,
        anchorText: agentSkillComments.anchorText,
        body: agentSkillComments.body,
      })
      .from(agentSkillComments)
      .where(
        commentIds
          ? and(scoped, inArray(agentSkillComments.id, commentIds))
          : and(
              scoped,
              eq(agentSkillComments.revisionId, revision.id),
              isNull(agentSkillComments.proposalId),
              isNull(agentSkillComments.resolvedAt),
            ),
      )
      .orderBy(asc(agentSkillComments.createdAt), asc(agentSkillComments.id))
      .$dynamic(),
    SKILL_PROPOSAL_COMMENTS_MAX,
  );
  const refusal = commentBatchRefusal(read, commentIds);
  if (refusal !== null) {
    return Result.err(refusal);
  }
  const comments = read.type === "complete" ? read.rows : [];

  return Result.ok({ comments, revision });
};

/** Applying comments' usage metering and analytics, billed at the flex tier. */
const applyCommentsAnalytics = ({
  organizationId,
  safeDb,
  userId,
  orgAIConfig,
  modelTier,
}: {
  organizationId: SafeId<"organization">;
  safeDb: SafeDb;
  userId: SafeId<"user">;
  orgAIConfig: OrgAIConfig | null;
  modelTier: ReturnType<typeof configuredModelAdmission>["modelTier"];
}) =>
  createTanStackAIAnalyticsCallbacks({
    dataClass: "customer",
    usageMetering: {
      actionType: "chat",
      organizationId,
      safeDb,
      serviceTier: "flex",
      userId,
      workspaceId: noMatter("organization"),
    },
    feature: "skills.apply_comments",
    modelTask: "short-text",
    orgAIConfig,
    modelTier,
    properties: { organization_id: organizationId },
    traceId: Bun.randomUUIDv7(),
  });

/**
 * The handler, with where its completion runs supplied: the running service
 * passes `customerCompletionDeps`; a proof passes a fake computer.
 */
export const createCreateProposalFromComments = (
  completionDeps: (
    safeDb: SafeDb,
  ) => CustomerCompletionDeps &
    Partial<
      Pick<CustomerObjectDeps, "generateObject">
    > = customerCompletionDeps,
) =>
  createSafeRootHandler(
    config,
    async function* ({
      modelAdmission,
      memberRole,
      body,
      params,
      recordAuditEvent,
      safeDb,
      session,
      user,
      getOrgAISettings,
      requestReceipt,
    }) {
      const {
        managedAIResidency,
        orgAIConfig,
        orgAIConfigStatus,
        promptCachingEnabled,
      } = aiWorkSettings(await getOrgAISettings());

      const source = yield* Result.await(
        resultTx(
          safeDb,
          async (tx) =>
            await loadCommentSource(tx, {
              memberRole,
              skillId: params.skillId,
              organizationId: session.activeOrganizationId,
              commentIds: body.commentIds,
            }),
        ),
      );

      const aiAnalytics = applyCommentsAnalytics({
        organizationId: session.activeOrganizationId,
        safeDb,
        userId: user.id,
        orgAIConfig,
        modelTier: configuredModelAdmission({ modelAdmission }).modelTier,
      });

      const generation = await Result.tryPromise({
        try: async () =>
          await generateCustomerObject(
            {
              userId: user.id,
              dataClass: "customer",
              admission: configuredModelAdmission({ modelAdmission }),
              deadlineMs: SKILL_PROPOSAL_GENERATION_TIMEOUT_MS,
              maxOutputTokens: GENERATION_MAX_OUTPUT_TOKENS,
              task: "short-text",
              serviceTier: "flex",
              orgAIConfig,
              orgAIConfigStatus,
              storedChat: null,
              managedAIResidency,
              organizationId: session.activeOrganizationId,
              // Root-scoped handler: no workspace id is available here.
              tenantWorkspaceIds: [],
              analytics: aiAnalytics,
              caching: resolveCaching({
                promptCachingEnabled,
                task: "short-text",
                scopeKey: `${session.activeOrganizationId}:skills:${params.skillId}:comments`,
              }),
              outputSchema: aiRevisionSchema,
              prompt: buildPrompt({
                comments: source.comments,
                currentBody: source.revision.body,
                instructions: body.instructions,
              }),
            },
            {
              generateObject: async (cloud) =>
                await generateTanStackObjectForTask(cloud),
              ...completionDeps(safeDb),
            },
          ),
        catch: (cause) => {
          aiAnalytics.captureError(cause);
          if (cause instanceof ActionUnavailableError) {
            return cause;
          }
          return new HandlerError({
            status: 502,
            code: "internal_error",
            message: "Could not apply the comments. Please try again.",
            cause,
          });
        },
      });
      if (Result.isError(generation)) {
        return Result.err(generation.error);
      }

      const markdown = stripMarkdownFences(generation.value.object.markdown);
      if (!markdown) {
        return Result.err(
          new HandlerError({
            status: 502,
            code: "internal_error",
            message: "The revised skill was empty. Please try again.",
          }),
        );
      }
      if (markdown.length > LIMITS.agentSkillBodyMaxChars) {
        return Result.err(
          new HandlerError({
            status: 502,
            code: "internal_error",
            message: "The revised skill exceeds the maximum size.",
          }),
        );
      }
      if (
        !preservesFrontmatter({
          original: source.revision.body,
          revised: markdown,
        })
      ) {
        return Result.err(
          new HandlerError({
            status: 502,
            code: "internal_error",
            message:
              "The revised skill dropped or altered its frontmatter. Please try again.",
          }),
        );
      }

      const summary = generation.value.object.summary
        .trim()
        .slice(0, SUMMARY_MAX_CHARS);
      const commentIds = source.comments.map((comment) => comment.id);

      const created = yield* Result.await(
        resultTx(safeDb, async (tx) => {
          const rows = await tx
            .insert(agentSkillProposals)
            .values({
              organizationId: session.activeOrganizationId,
              skillId: params.skillId,
              baseRevisionId: source.revision.id,
              body: markdown,
              summary,
              status: "draft",
              authorId: user.id,
            })
            .returning({ id: agentSkillProposals.id });

          const row = rows.at(0);
          if (!row) {
            return Result.err(
              new HandlerError({
                status: 500,
                message: "Could not create proposal",
              }),
            );
          }

          // The proposal keeps where it was written.
          await recordAIExecution(tx, {
            organizationId: session.activeOrganizationId,
            subject: { type: "skill_proposal", id: row.id, workspaceId: null },
            record: generation.value.execution,
          });

          await recordAuditEvent(tx, {
            action: AUDIT_ACTION.CREATE,
            resourceType: AUDIT_RESOURCE_TYPE.AGENT_SKILL_PROPOSAL,
            resourceId: row.id,
            changes: {
              status: { old: null, new: "draft" },
            },
            metadata: {
              skillId: params.skillId,
              commentIds,
            },
          });

          const answer = {
            id: row.id,
            summary,
            ranOn: ranOnOf(generation.value.execution),
          } satisfies OwnedResult<{ id: typeof row.id; summary: string }>;
          const completed = await completeHandlerReceipt(tx, {
            requestReceipt,
            body: answer,
          });
          return completed.isErr() ? completed : Result.ok(answer);
        }),
      );

      return Result.ok(created);
    },
    {
      authorize: authorizeSkillWrite,
    },
  );

const buildPrompt = ({
  comments,
  currentBody,
  instructions,
}: {
  comments: readonly AppliedComment[];
  currentBody: string;
  instructions: string | undefined;
}): string => {
  const numbered = comments
    .map(
      (comment, index) =>
        `${index + 1}. Quoted text (characters ${comment.rangeStart}-${comment.rangeEnd}):\n\`\`\`\n${comment.anchorText}\n\`\`\`\nReviewer note: ${comment.body}`,
    )
    .join("\n\n");

  const sections = [
    `You are revising the SKILL.md of a stella agent skill so that it addresses every reviewer comment below.

Rules:
- Apply each comment to the passage it quotes. Leave the rest of the document as it is.
- Keep the YAML frontmatter block byte for byte identical, including the "---" delimiters.
- Return the complete revised SKILL.md, not a diff or an excerpt, and no code fences.
- Never invent legal facts, jurisdictions, citations, or company details.
- Summarise the changes in one paragraph of at most ${SUMMARY_MAX_CHARS} characters.`,
    `Current SKILL.md:\n\`\`\`\n${currentBody}\n\`\`\``,
    `Reviewer comments:\n${numbered}`,
  ];

  const trimmedInstructions = instructions?.trim();
  if (trimmedInstructions) {
    sections.push(`Additional instructions:\n${trimmedInstructions}`);
  }

  return sections.join("\n\n");
};

export default createCreateProposalFromComments();
