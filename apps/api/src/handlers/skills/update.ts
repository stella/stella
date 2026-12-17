import { panic, Result } from "better-result";
import { eq, getColumns } from "drizzle-orm";
import * as v from "valibot";

import { abortTransaction } from "@/api/db/safe-db";
import {
  AGENT_SKILL_COMMAND_PATTERN,
  type AgentSkillInvocation,
  agentSkills,
  RESERVED_AGENT_SKILL_COMMANDS,
} from "@/api/db/schema";
import { skillRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import {
  loadManagedSkill,
  requireSkillManager,
} from "@/api/handlers/skills/managed-skill";
import { tSkillInvocation } from "@/api/handlers/skills/skill-invocation-schema";
import { uniqueSlug } from "@/api/handlers/skills/slug";
import type { SkillSlug } from "@/api/handlers/skills/slug";
import { auditedSkillBody } from "@/api/lib/agent-skills/audited-body";
import type { AuditedSkillBody } from "@/api/lib/agent-skills/audited-body";
import {
  prepareSkillCitations,
  rewriteSkillCitations,
} from "@/api/lib/agent-skills/citations";
import { skillContentHashAfter } from "@/api/lib/agent-skills/content-hash";
import { requireEditableSkillOrigin } from "@/api/lib/agent-skills/origin";
import { proposeSkillSave } from "@/api/lib/agent-skills/propose-save";
import { visibleSkillTier } from "@/api/lib/agent-skills/skill-tier";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { displayNameSchema, resourceIdSchema } from "@/api/lib/custom-schema";
import {
  withAggregateRowQuery,
  withAggregateSavepoint,
} from "@/api/lib/db/aggregate-lock";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";
import { expectedUpdatedAtSchema } from "@/api/lib/optimistic-concurrency";
import { isPgError, PG_ERROR } from "@/api/lib/pg-error";
import { includes } from "@/api/lib/type-guards";
import { enforceWritePrecondition } from "@/api/lib/write-contract/write-contract";

const updateSkillParamsSchema = v.object({
  skillId: resourceIdSchema("agentSkill"),
});

const updateSkillBodySchema = v.object({
  expectedUpdatedAt: expectedUpdatedAtSchema,
  enabled: v.optional(v.boolean()),
  invocation: v.optional(tSkillInvocation()),
  name: v.optional(displayNameSchema({ maxLength: 64 })),
  description: v.optional(
    v.pipe(
      v.string(),
      v.minLength(1),
      v.maxLength(LIMITS.agentSkillDescriptionMaxChars),
    ),
  ),
  body: v.optional(
    v.pipe(
      v.string(),
      v.minLength(1),
      v.maxLength(LIMITS.agentSkillBodyMaxChars),
    ),
  ),
  version: v.optional(
    v.union([
      v.pipe(v.string(), v.maxLength(LIMITS.agentSkillVersionMaxChars)),
      v.null(),
    ]),
  ),
  command: v.optional(
    v.union([v.pipe(v.string(), v.minLength(1), v.maxLength(50)), v.null()]),
  ),
});

const config = {
  effect: "write",
  contract: "replace",
  aggregateMutation: { type: "aggregate", aggregates: ["agentSkill"] },
  precondition: { type: "updatedAt", field: "expectedUpdatedAt" },
  description:
    "Pass updatedAt from skills.get as expectedUpdatedAt. On version_conflict, reload and reconcile your edits. " +
    "Change an agent skill: enable or disable it, set its invocation (`auto`: " +
    "the assistant may use it on its own; `manual`: only when the user " +
    "invokes it), or edit its name, description, instruction body, version, " +
    "or slash command. Pass command as null to clear it; at least one field " +
    "is required. Enabling, disabling and the invocation work on any skill " +
    "you may manage, but editing the content of a bundled skill is refused. " +
    "A proposalId means content edits await approval by another skill admin. Changes to enabled and invocation take effect immediately. " +
    "A rename derives a new unique slug from the " +
    "name; a command already taken in the organization is a 409.",
  permissions: { agentSkill: ["update"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  realtime: skillRealtimeUpdates,
  mcp: {
    type: "capability",
    reason: "agent_tool_authoring",
    consumesServices: false,
  },
  params: updateSkillParamsSchema,
  body: updateSkillBodySchema,
} satisfies HandlerConfig;

type SkillUpdateFields = {
  body?: string;
  description?: string;
  enabled?: boolean;
  invocation?: AgentSkillInvocation;
  name?: string;
  slug?: SkillSlug;
  version?: string | null;
  command?: string | null;
};

type SkillUpdateChange<T> = { old: T; new: T };

type SkillUpdateChanges = {
  body?: SkillUpdateChange<AuditedSkillBody>;
  description?: SkillUpdateChange<string>;
  enabled?: SkillUpdateChange<boolean>;
  invocation?: SkillUpdateChange<AgentSkillInvocation>;
  name?: SkillUpdateChange<string>;
  slug?: SkillUpdateChange<string>;
  version?: SkillUpdateChange<string | null>;
  command?: SkillUpdateChange<string | null>;
};

type SkillUpdateExisting = {
  body: string;
  description: string;
  enabled: boolean;
  invocation: AgentSkillInvocation;
  name: string;
  slug: string;
  version: string | null;
  command: string | null;
};

type SkillUpdateBody = {
  enabled?: boolean | undefined;
  invocation?: AgentSkillInvocation | undefined;
  name?: string | undefined;
  description?: string | undefined;
  body?: string | undefined;
  version?: string | null | undefined;
  command?: string | null | undefined;
};

type SkillUpdateDiff = {
  updates: SkillUpdateFields;
  changes: SkillUpdateChanges;
};

const validateRequestedCommand = (
  command: string | null | undefined,
): Result<void, HandlerError> => {
  if (typeof command !== "string") {
    return Result.ok(undefined);
  }
  if (!AGENT_SKILL_COMMAND_PATTERN.test(command)) {
    return Result.err(
      new HandlerError({
        status: 400,
        message:
          "Command must start with a letter or digit and contain only lowercase letters, digits, hyphens, and underscores",
      }),
    );
  }
  if (includes(RESERVED_AGENT_SKILL_COMMANDS, command)) {
    return Result.err(
      new HandlerError({
        status: 400,
        message: `"/${command}" is a reserved command`,
      }),
    );
  }
  return Result.ok(undefined);
};

const buildSkillUpdateDiff = (
  body: SkillUpdateBody,
  existing: SkillUpdateExisting,
): SkillUpdateDiff => {
  const updates: SkillUpdateFields = {};
  const changes: SkillUpdateChanges = {};

  if (body.enabled !== undefined && body.enabled !== existing.enabled) {
    updates.enabled = body.enabled;
    changes.enabled = { old: existing.enabled, new: body.enabled };
  }
  if (
    body.invocation !== undefined &&
    body.invocation !== existing.invocation
  ) {
    updates.invocation = body.invocation;
    changes.invocation = { old: existing.invocation, new: body.invocation };
  }
  if (body.name !== undefined && body.name !== existing.name) {
    const slug = uniqueSlug(body.name);
    updates.name = body.name;
    updates.slug = slug;
    changes.name = { old: existing.name, new: body.name };
    changes.slug = { old: existing.slug, new: slug };
  }
  if (
    body.description !== undefined &&
    body.description !== existing.description
  ) {
    updates.description = body.description;
    changes.description = {
      old: existing.description,
      new: body.description,
    };
  }
  if (body.body !== undefined && body.body !== existing.body) {
    updates.body = body.body;
    changes.body = {
      old: auditedSkillBody(existing.body),
      new: auditedSkillBody(body.body),
    };
  }
  if (body.version !== undefined && body.version !== existing.version) {
    updates.version = body.version;
    changes.version = { old: existing.version, new: body.version };
  }
  if (body.command !== undefined && body.command !== existing.command) {
    updates.command = body.command;
    changes.command = { old: existing.command, new: body.command };
  }

  return { updates, changes };
};

const updateSkill = createSafeRootHandler(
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
    const hasMetadataEdit =
      body.name !== undefined ||
      body.description !== undefined ||
      body.body !== undefined ||
      body.version !== undefined ||
      body.command !== undefined;
    if (
      body.enabled === undefined &&
      body.invocation === undefined &&
      !hasMetadataEdit
    ) {
      return Result.err(
        new HandlerError({
          status: 400,
          message: "At least one field must be provided",
        }),
      );
    }

    yield* validateRequestedCommand(body.command);

    // A readable skill can be hidden by the write policy on FOR UPDATE.
    const visible = yield* Result.await(
      loadManagedSkill({
        safeDb,
        skillId: params.skillId,
        organizationId: session.activeOrganizationId,
        memberRole,
        userId: user.id,
        action: "edit",
      }),
    );
    if (hasMetadataEdit) {
      yield* requireEditableSkillOrigin(visible.origin);
    }
    const prepared =
      body.body === undefined
        ? undefined
        : await prepareSkillCitations(body.body);
    const outcome = yield* Result.await(
      safeDb(async (tx) => {
        const acquisition = await withAggregateRowQuery({
          aggregate: "agentSkill",
          id: {
            id: params.skillId,
            organizationId: session.activeOrganizationId,
          },
          tx,
          mode: "update",
          select: (lockTx) =>
            lockTx
              .select({
                ...getColumns(agentSkills),
                databaseTier: visibleSkillTier,
              })
              .from(agentSkills),
        });
        const existing = acquisition.rows.at(0);
        if (!existing) {
          return Result.err(
            new HandlerError({ status: 404, message: "Skill not found" }),
          );
        }
        const conflict = enforceWritePrecondition({
          type: "updatedAt",
          field: "expectedUpdatedAt",
          storedUpdatedAt: existing.updatedAt,
          expectedUpdatedAt: body.expectedUpdatedAt,
          resource: "Skill",
          recovery: "editor",
        });
        if (conflict) {
          return Result.err(conflict);
        }
        const manager = requireSkillManager({
          skill: existing,
          memberRole,
          userId: user.id,
          action: "edit",
        });
        if (Result.isError(manager)) {
          return manager;
        }
        if (hasMetadataEdit) {
          const editable = requireEditableSkillOrigin(existing.origin);
          if (Result.isError(editable)) {
            return editable;
          }
        }

        const diff = buildSkillUpdateDiff(body, existing);
        const { enabled, invocation, ...content } = diff.updates;
        const needsReview =
          existing.reviewPolicy === "second_admin" &&
          Object.keys(content).length > 0;
        // Invocation and availability remain live even when submitted with
        // content. The proposal must branch from their new write base.
        const { updates, changes } = needsReview
          ? buildSkillUpdateDiff({ enabled, invocation }, existing)
          : diff;

        const written = await Result.tryPromise(async () =>
          withAggregateSavepoint(tx, async (innerTx) => {
            let updatedAt = existing.updatedAt;
            if (Object.keys(updates).length > 0) {
              const contentHash =
                updates.body !== undefined ||
                updates.description !== undefined ||
                updates.name !== undefined ||
                updates.version !== undefined
                  ? await skillContentHashAfter(innerTx, {
                      skillId: params.skillId,
                      patch: updates,
                    })
                  : undefined;
              const [row] = await innerTx
                .update(agentSkills)
                .set({ ...updates, contentHash, updatedBy: user.id })
                .where(eq(agentSkills.id, params.skillId))
                .returning({ updatedAt: agentSkills.updatedAt });
              updatedAt =
                row?.updatedAt ??
                panic("Locked skill disappeared during update");
              if (updates.body !== undefined && prepared !== undefined) {
                await rewriteSkillCitations(innerTx, {
                  organizationId: session.activeOrganizationId,
                  skillId: params.skillId,
                  prepared,
                });
              }
              await recordAuditEvent(innerTx, {
                action: AUDIT_ACTION.UPDATE,
                resourceType: AUDIT_RESOURCE_TYPE.AGENT_SKILL,
                resourceId: params.skillId,
                changes,
                metadata: { slug: updates.slug ?? existing.slug },
              });
            }
            const { body: instructions, ...fields } = content;
            const proposalId = needsReview
              ? await proposeSkillSave(innerTx, {
                  baseSkillUpdatedAt: updatedAt,
                  organizationId: session.activeOrganizationId,
                  skillId: params.skillId,
                  userId: user.id,
                  body: instructions ?? existing.body,
                  fields,
                  recordAuditEvent,
                })
              : undefined;
            return { updatedAt, proposalId };
          }),
        );
        if (
          written.isErr() &&
          !isPgError(written.error.cause, PG_ERROR.UNIQUE_VIOLATION)
        ) {
          abortTransaction(written.error.cause);
        }
        return written.mapError(
          () =>
            new HandlerError({
              status: 409,
              message:
                typeof body.command === "string"
                  ? `A skill with command "/${body.command}" already exists`
                  : "A skill with the same name already exists",
            }),
        );
      }),
    );
    const saved = yield* outcome;
    return Result.ok({ id: params.skillId, ...saved });
  },
);

export default updateSkill;
