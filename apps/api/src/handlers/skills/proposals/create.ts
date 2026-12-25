import { panic, Result } from "better-result";
import * as v from "valibot";

import { API_VALIDATION_ERROR_CODE } from "@stll/api-contract";

import { resultTx } from "@/api/db/safe-db";
import { agentSkillProposals } from "@/api/db/schema";
import { skillRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { loadVisibleSkill } from "@/api/lib/agent-skills/access";
import { requireEditableSkillOrigin } from "@/api/lib/agent-skills/origin";
import { authorizeSkillReplay } from "@/api/lib/agent-skills/replay-authorization";
import {
  loadLatestSkillRevision,
  lockSkillForAnchor,
} from "@/api/lib/agent-skills/revisions";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { authorizeOrganizationReplay } from "@/api/lib/idempotency/organization-replay-authorization";
import { LIMITS } from "@/api/lib/limits";

const createSkillProposalParamsSchema = v.object({
  skillId: resourceIdSchema("agentSkill"),
});

const createSkillProposalBodySchema = v.object({
  body: v.optional(
    v.pipe(
      v.string(),
      v.minLength(1),
      v.maxLength(LIMITS.agentSkillBodyMaxChars),
    ),
  ),
  submitRule: v.optional(
    v.pipe(
      v.string(),
      v.trim(),
      v.minLength(1),
      v.maxLength(LIMITS.agentSkillBodyMaxChars),
    ),
  ),
  summary: v.optional(
    v.pipe(v.string(), v.maxLength(LIMITS.agentSkillProposalSummaryMaxChars)),
  ),
});

const config = {
  effect: "write",
  contract: "patch",
  idempotency: { type: "replay" },
  description:
    "Create a proposal against the newest skill revision. For a draft, " +
    "supply body or omit it to copy that revision. To send a rule for " +
    "review immediately, supply submitRule and a nonempty summary without " +
    "body. The rule is appended to the revision in the proposal only. " +
    "Bundled skills are read-only.",
  permissions: { agentSkill: ["propose"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  realtime: skillRealtimeUpdates,
  access: "write",
  mcp: {
    type: "capability",
    reason: "agent_tool_authoring",
    consumesServices: false,
  },
  params: createSkillProposalParamsSchema,
  body: createSkillProposalBodySchema,
} satisfies HandlerConfig;

const createSkillProposal = createSafeRootHandler(
  config,
  async function* ({ body, params, recordAuditEvent, safeDb, session, user }) {
    if (
      body.submitRule !== undefined &&
      (body.body !== undefined || !body.summary?.trim())
    ) {
      return Result.err(
        new HandlerError({
          code: API_VALIDATION_ERROR_CODE,
          status: 422,
          message: "To submit a rule, include a summary and omit body.",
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

        const editableOrigin = requireEditableSkillOrigin(skill.value.origin);
        if (Result.isError(editableOrigin)) {
          return Result.err(editableOrigin.error);
        }

        await lockSkillForAnchor(tx, params.skillId);

        const baseRevision = await loadLatestSkillRevision(tx, {
          skillId: params.skillId,
          organizationId: session.activeOrganizationId,
        });
        if (!baseRevision) {
          panic("agent skill has no revision");
        }

        // Publish the complete proposal in one insert so a disconnected
        // caller can never leave a draft between creation and submission.
        const status = body.submitRule === undefined ? "draft" : "proposed";
        const proposedBody =
          body.submitRule === undefined
            ? (body.body ?? baseRevision.body)
            : `${baseRevision.body}\n\n${body.submitRule}\n`;
        if (proposedBody.length > LIMITS.agentSkillBodyMaxChars) {
          return Result.err(
            new HandlerError({
              code: API_VALIDATION_ERROR_CODE,
              status: 422,
              message:
                "The proposed instructions are too long. Shorten the rule and try again.",
            }),
          );
        }

        const rows = await tx
          .insert(agentSkillProposals)
          .values({
            organizationId: session.activeOrganizationId,
            skillId: params.skillId,
            baseRevisionId: baseRevision.id,
            body: proposedBody,
            summary: body.summary ?? "",
            status,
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

        await recordAuditEvent(tx, {
          action: AUDIT_ACTION.CREATE,
          resourceType: AUDIT_RESOURCE_TYPE.AGENT_SKILL_PROPOSAL,
          resourceId: row.id,
          changes: {
            status: { old: null, new: status },
          },
          metadata: {
            skillId: params.skillId,
            baseRevisionId: baseRevision.id,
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

export default createSkillProposal;
