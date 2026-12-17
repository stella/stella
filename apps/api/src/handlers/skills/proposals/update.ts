import { panic, Result } from "better-result";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import { abortableTx, abortTransaction } from "@/api/db/safe-db";
import { agentSkillProposals } from "@/api/db/schema";
import type { AgentSkillProposalStatus } from "@/api/db/schema";
import { skillRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import {
  canManageSkill,
  loadVisibleSkill,
} from "@/api/lib/agent-skills/access";
import { auditedSkillBody } from "@/api/lib/agent-skills/audited-body";
import type { AuditedSkillBody } from "@/api/lib/agent-skills/audited-body";
import { isDecidedProposalStatus } from "@/api/lib/agent-skills/proposal-status";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { withAggregateRowQuery } from "@/api/lib/db/aggregate-lock";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";
import { expectedUpdatedAtSchema } from "@/api/lib/optimistic-concurrency";
import { enforceWritePrecondition } from "@/api/lib/write-contract/write-contract";

const updateSkillProposalParamsSchema = v.object({
  skillId: resourceIdSchema("agentSkill"),
  proposalId: resourceIdSchema("agentSkillProposal"),
});

const updateSkillProposalBodySchema = v.object({
  expectedUpdatedAt: expectedUpdatedAtSchema,
  body: v.optional(
    v.pipe(
      v.string(),
      v.minLength(1),
      v.maxLength(LIMITS.agentSkillBodyMaxChars),
    ),
  ),
  summary: v.optional(
    v.pipe(v.string(), v.maxLength(LIMITS.agentSkillProposalSummaryMaxChars)),
  ),
  status: v.optional(v.picklist(["draft", "proposed"])),
});

const config = {
  effect: "write",
  contract: "replace",
  aggregateMutation: { type: "aggregate", aggregates: ["agentSkillProposal"] },
  precondition: { type: "updatedAt", field: "expectedUpdatedAt" },
  description:
    "Pass updatedAt from skills.proposals.get as expectedUpdatedAt. On version_conflict, reload and reconcile your edits. " +
    "Edit a change proposal for an agent skill: its proposed body, its " +
    "summary, or whether it is still a draft or now up for review. Only the " +
    "author or someone who may edit the skill can, and only until the " +
    "proposal is decided.",
  permissions: { agentSkill: ["propose"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  realtime: skillRealtimeUpdates,
  access: "write",
  mcp: {
    type: "capability",
    reason: "agent_tool_authoring",
    consumesServices: false,
  },
  params: updateSkillProposalParamsSchema,
  body: updateSkillProposalBodySchema,
} satisfies HandlerConfig;

type ProposalUpdateFields = {
  body?: string;
  summary?: string;
  status?: AgentSkillProposalStatus;
};

type ProposalUpdateChange<T> = { old: T; new: T };

type ProposalUpdateChanges = {
  body?: ProposalUpdateChange<AuditedSkillBody>;
  summary?: ProposalUpdateChange<string>;
  status?: ProposalUpdateChange<AgentSkillProposalStatus>;
};

const updateSkillProposal = createSafeRootHandler(
  config,
  async function* ({
    body,
    memberRole,
    params,
    recordAuditEvent,
    safeDb,
    session,
    user,
  }) {
    if (
      body.body === undefined &&
      body.summary === undefined &&
      body.status === undefined
    ) {
      return Result.err(
        new HandlerError({
          status: 400,
          message: "At least one field must be provided",
        }),
      );
    }

    // A visible proposal is not necessarily editable. Check the author or
    // manager before returning any information about its current version.
    const skill = yield* Result.await(
      abortableTx(safeDb, async (tx) => {
        const visible = await loadVisibleSkill(tx, {
          skillId: params.skillId,
          organizationId: session.activeOrganizationId,
        });
        if (
          !canManageSkill({
            skill: visible,
            memberRole,
            userId: user.id,
            spends: "update",
          })
        ) {
          const [proposal] = await tx
            .select({ authorId: agentSkillProposals.authorId })
            .from(agentSkillProposals)
            .where(
              and(
                eq(agentSkillProposals.id, params.proposalId),
                eq(agentSkillProposals.skillId, params.skillId),
                eq(
                  agentSkillProposals.organizationId,
                  session.activeOrganizationId,
                ),
              ),
            )
            .limit(1);
          if (!proposal) {
            abortTransaction(
              new HandlerError({
                status: 404,
                code: "not_found",
                message: "Proposal not found",
              }),
            );
          }
          if (proposal.authorId !== user.id) {
            abortTransaction(
              new HandlerError({ status: 403, message: "Forbidden" }),
            );
          }
        }
        return visible;
      }),
    );
    const outcome = yield* Result.await(
      safeDb(async (tx) => {
        const acquisition = await withAggregateRowQuery({
          aggregate: "agentSkillProposal",
          id: {
            id: params.proposalId,
            skillId: params.skillId,
            organizationId: session.activeOrganizationId,
          },
          tx,
          mode: "update",
          select: (lockTx) => lockTx.select().from(agentSkillProposals),
        });
        const existing = acquisition.rows.at(0);
        if (!existing) {
          return Result.err(
            new HandlerError({ status: 404, message: "Proposal not found" }),
          );
        }
        const conflict = enforceWritePrecondition({
          type: "updatedAt",
          field: "expectedUpdatedAt",
          storedUpdatedAt: existing.updatedAt,
          expectedUpdatedAt: body.expectedUpdatedAt,
          resource: "Proposal",
          recovery: "editor",
        });
        if (conflict) {
          return Result.err(conflict);
        }
        if (
          existing.authorId !== user.id &&
          !canManageSkill({
            skill,
            memberRole,
            userId: user.id,
            spends: "update",
          })
        ) {
          return Result.err(
            new HandlerError({ status: 403, message: "Forbidden" }),
          );
        }
        if (isDecidedProposalStatus(existing.status)) {
          return Result.err(
            new HandlerError({
              status: 409,
              message: "Proposal has already been decided",
            }),
          );
        }

        const updates: ProposalUpdateFields = {};
        const changes: ProposalUpdateChanges = {};
        if (body.body !== undefined && body.body !== existing.body) {
          updates.body = body.body;
          changes.body = {
            old: auditedSkillBody(existing.body),
            new: auditedSkillBody(body.body),
          };
        }
        if (body.summary !== undefined && body.summary !== existing.summary) {
          updates.summary = body.summary;
          changes.summary = { old: existing.summary, new: body.summary };
        }
        if (body.status !== undefined && body.status !== existing.status) {
          updates.status = body.status;
          changes.status = { old: existing.status, new: body.status };
        }
        if (Object.keys(updates).length === 0) {
          return Result.ok(existing.updatedAt);
        }

        const [written] = await tx
          .update(agentSkillProposals)
          .set(updates)
          .where(eq(agentSkillProposals.id, existing.id))
          .returning({ updatedAt: agentSkillProposals.updatedAt });

        await recordAuditEvent(tx, {
          action: AUDIT_ACTION.UPDATE,
          resourceType: AUDIT_RESOURCE_TYPE.AGENT_SKILL_PROPOSAL,
          resourceId: existing.id,
          changes,
          metadata: { skillId: params.skillId },
        });
        return Result.ok(
          written?.updatedAt ??
            panic("Locked proposal disappeared during update"),
        );
      }),
    );

    const updatedAt = yield* outcome;
    return Result.ok({ id: params.proposalId, updatedAt });
  },
);

export default updateSkillProposal;
