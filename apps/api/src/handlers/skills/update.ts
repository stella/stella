import { panic, Result } from "better-result";
import { eq } from "drizzle-orm";
import * as v from "valibot";

import { SKILL_PROPOSAL_TAKE_OVER_REFUSAL_CODE } from "@stll/api-contract";
import { SKILL_ICONS } from "@stll/ui/skill-icon";
import type { SkillIconName } from "@stll/ui/skill-icon";

import { abortTransaction } from "@/api/db/safe-db";
import {
  AGENT_SKILL_COMMAND_PATTERN,
  type AgentSkillInvocation,
  agentSkills,
  RESERVED_AGENT_SKILL_COMMANDS,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { skillRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import {
  loadManagedSkill,
  requireSkillManager,
} from "@/api/handlers/skills/managed-skill";
import { tSkillInvocation } from "@/api/handlers/skills/skill-invocation-schema";
import { uniqueSlug } from "@/api/handlers/skills/slug";
import { auditedSkillBody } from "@/api/lib/agent-skills/audited-body";
import type { AuditedSkillBody } from "@/api/lib/agent-skills/audited-body";
import { prepareSkillCitations } from "@/api/lib/agent-skills/citations";
import {
  expectedCopyVersionSchema,
  skillConflict,
} from "@/api/lib/agent-skills/copy-version";
import { lockSkillFolder } from "@/api/lib/agent-skills/edit-skill";
import {
  fixedSkillIcon,
  skillIconOf,
} from "@/api/lib/agent-skills/fixed-skill-icon";
import { requireEditableSkillOrigin } from "@/api/lib/agent-skills/origin";
import {
  type ProposalToTake,
  readProposalToTake,
  requireTakeOver,
} from "@/api/lib/agent-skills/proposal-take-over";
import {
  publishSkillFolder,
  skillNameTaken,
} from "@/api/lib/agent-skills/publish-draft";
import { readSkillFolder } from "@/api/lib/agent-skills/skill-folder";
import {
  type SkillTextChanges,
  type WorkingSkillFolder,
  writeSkillFolder,
} from "@/api/lib/agent-skills/skill-folder-write";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  type AuditRecorder,
} from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { displayNameSchema, resourceIdSchema } from "@/api/lib/custom-schema";
import { withAggregateSavepoint } from "@/api/lib/db/aggregate-lock";
import { transactionResult } from "@/api/lib/db/transaction-abort";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";
import { expectedUpdatedAtSchema } from "@/api/lib/optimistic-concurrency";
import { isPgError, PG_ERROR } from "@/api/lib/pg-error";
import { includes } from "@/api/lib/type-guards";

const updateSkillParamsSchema = v.object({
  skillId: resourceIdSchema("agentSkill"),
});

const updateSkillBodySchema = v.object({
  expectedCopyVersion: expectedCopyVersionSchema,
  enabled: v.optional(v.boolean()),
  invocation: v.optional(tSkillInvocation()),
  icon: v.optional(v.picklist(SKILL_ICONS)),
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
  proposal: v.optional(
    v.strictObject({
      id: resourceIdSchema("agentSkillProposal"),
      expectedUpdatedAt: expectedUpdatedAtSchema,
    }),
  ),
});

const config = {
  effect: "write",
  // Only the fields sent change. New text is written over the copy it was
  // typed into, compared under the skill's lock; a switch that changes no text
  // is not.
  contract: "patch",
  aggregateMutation: { type: "aggregate", aggregates: ["agentSkill"] },
  description:
    "Pass copyVersion from skills.get as expectedCopyVersion. On version_conflict, reload and reconcile your edits. " +
    "Change an agent skill: enable or disable it, set its invocation (`auto`: " +
    "the assistant may use it on its own; `manual`: only when the user " +
    "invokes it), or edit its name, description, instruction body, version, " +
    "or slash command, or its `icon`, a name from the fixed set. Pass command as null to clear it; at least one field " +
    "is required. Enabling, disabling, the invocation and the icon work on any skill " +
    "you may manage, apply at once and return the copyVersion you sent, but editing the content of a bundled skill is refused. " +
    "Edits of a published skill go to its draft until skills.publish; enabling an unpublished skill publishes it. " +
    "A rename derives a new unique slug from the " +
    "name; a command already taken in the organization is a 409. " +
    "Pass proposal alone, with updatedAt from skills.proposals.get, to save an open proposal's text as the instructions; it is not accepted by that, and a draft holding other instructions is a 409.",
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

type SkillUpdateChange<T> = { old: T; new: T };

type SkillUpdateChanges = {
  body?: SkillUpdateChange<AuditedSkillBody>;
  description?: SkillUpdateChange<string>;
  enabled?: SkillUpdateChange<boolean>;
  invocation?: SkillUpdateChange<AgentSkillInvocation>;
  icon?: SkillUpdateChange<SkillIconName>;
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
  icon: SkillIconName | null;
  origin: WorkingSkillFolder["published"]["origin"];
  name: string;
  slug: string;
  version: string | null;
  command: string | null;
};

type SkillUpdateBody = {
  enabled?: boolean | undefined;
  invocation?: AgentSkillInvocation | undefined;
  icon?: SkillIconName | undefined;
  name?: string | undefined;
  description?: string | undefined;
  body?: string | undefined;
  version?: string | null | undefined;
  command?: string | null | undefined;
};

type SkillUpdateDiff = {
  changes: SkillUpdateChanges;
  /** Settings of the skill itself: they apply at once, never in a draft. */
  control: {
    enabled?: boolean;
    icon?: SkillIconName;
    invocation?: AgentSkillInvocation;
  };
  text: SkillTextChanges;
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
  const control: SkillUpdateDiff["control"] = {};
  const text: SkillTextChanges = {};
  const changes: SkillUpdateChanges = {};

  if (body.enabled !== undefined && body.enabled !== existing.enabled) {
    control.enabled = body.enabled;
    changes.enabled = { old: existing.enabled, new: body.enabled };
  }
  if (
    body.invocation !== undefined &&
    body.invocation !== existing.invocation
  ) {
    control.invocation = body.invocation;
    changes.invocation = { old: existing.invocation, new: body.invocation };
  }
  const shownIcon = skillIconOf(existing);
  if (body.icon !== undefined && body.icon !== shownIcon) {
    control.icon = body.icon;
    changes.icon = { old: shownIcon, new: body.icon };
  }
  if (body.name !== undefined && body.name !== existing.name) {
    const slug = uniqueSlug(body.name);
    text.name = body.name;
    text.slug = slug;
    changes.name = { old: existing.name, new: body.name };
    changes.slug = { old: existing.slug, new: slug };
    // Its own sign is found by the slug, so a rename writes it down.
    const own = existing.icon === null ? fixedSkillIcon(existing) : undefined;
    if (control.icon === undefined && own !== undefined) {
      control.icon = own;
    }
  }
  if (
    body.description !== undefined &&
    body.description !== existing.description
  ) {
    text.description = body.description;
    changes.description = {
      old: existing.description,
      new: body.description,
    };
  }
  if (body.body !== undefined && body.body !== existing.body) {
    text.body = body.body;
    changes.body = {
      old: auditedSkillBody(existing.body),
      new: auditedSkillBody(body.body),
    };
  }
  if (body.version !== undefined && body.version !== existing.version) {
    text.version = body.version;
    changes.version = { old: existing.version, new: body.version };
  }
  if (body.command !== undefined && body.command !== existing.command) {
    text.command = body.command;
    changes.command = { old: existing.command, new: body.command };
  }

  return { changes, control, text };
};

type SaveSkillUpdateOptions = SkillUpdateDiff & {
  editorId: SafeId<"user">;
  folder: WorkingSkillFolder;
  prepared: Awaited<ReturnType<typeof prepareSkillCitations>> | undefined;
  /** The proposal the text comes from. */
  proposalId: SafeId<"agentSkillProposal"> | undefined;
  recordAuditEvent: AuditRecorder;
};

const saveSkillUpdate = async (
  tx: Transaction,
  {
    changes,
    control,
    editorId,
    folder,
    prepared,
    proposalId,
    recordAuditEvent,
    text,
  }: SaveSkillUpdateOptions,
): Promise<Result<void, HandlerError>> => {
  const skillId = folder.published.id;
  const { slug } = folder.published;
  const { enabled, icon, invocation, ...textChanges } = changes;
  // Turning on a skill nobody has published yet publishes it, after the
  // text this call saves with it.
  const publishes =
    control.enabled === true && folder.published.publication === "unpublished";
  const settings = publishes ? { ...control, enabled: undefined } : control;
  let current = folder;
  if (
    settings.enabled !== undefined ||
    settings.icon !== undefined ||
    settings.invocation !== undefined
  ) {
    const [row] = await tx
      .update(agentSkills)
      .set({
        enabled: settings.enabled,
        icon: settings.icon,
        invocation: settings.invocation,
        updatedBy: editorId,
      })
      .where(eq(agentSkills.id, skillId))
      .returning();
    const published = row ?? panic("Locked skill disappeared during update");
    await recordAuditEvent(tx, {
      action: AUDIT_ACTION.UPDATE,
      resourceType: AUDIT_RESOURCE_TYPE.AGENT_SKILL,
      resourceId: skillId,
      changes: {
        ...(enabled === undefined || publishes ? {} : { enabled }),
        ...(icon === undefined ? {} : { icon }),
        ...(invocation === undefined ? {} : { invocation }),
      },
      metadata: { slug },
    });
    current = { ...folder, published };
  }
  const saved = await writeSkillFolder(tx, current, {
    audit: {
      action: AUDIT_ACTION.UPDATE,
      changes: textChanges,
      metadata: {
        slug:
          folder.published.publication === "unpublished"
            ? (text.slug ?? slug)
            : slug,
        ...(proposalId === undefined ? {} : { proposalId }),
      },
    },
    changes: {
      text: {
        ...text,
        // A SKILL.md saved to the draft may carry its own invocation; the
        // setting made here replaces it.
        ...(control.invocation === undefined
          ? {}
          : { invocation: control.invocation }),
      },
    },
    editorId,
    prepared,
    recordAuditEvent,
  });
  if (Result.isError(saved)) {
    return saved;
  }
  if (publishes) {
    const released = await publishSkillFolder(tx, current, {
      editorId,
      onConflict: "refuse",
      prepared: undefined,
      recordAuditEvent,
    });
    if (Result.isError(released)) {
      return released;
    }
  }
  return Result.ok(undefined);
};

/** What the caller holds after the save, and when the skill last changed. */
const savedSkillState = async (
  tx: Transaction,
  options: {
    /** The caller's own version, when they need not have read the text. */
    heldVersion: string | null;
    organizationId: SafeId<"organization">;
    skillId: SafeId<"agentSkill">;
  },
) =>
  (
    await readSkillFolder(tx, {
      organizationId: options.organizationId,
      skillId: options.skillId,
      state: "draft",
    })
  ).map(({ copyVersion, skill }) => ({
    copyVersion: options.heldVersion ?? copyVersion,
    updatedAt: skill.updatedAt,
  }));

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
    const { expectedCopyVersion: _base, proposal, ...fields } = body;
    // A proposal's text goes into the draft and does nothing else: it never
    // turns on, and so publishes, the skill in the same call.
    if (
      proposal !== undefined &&
      Object.values(fields).some((field) => field !== undefined)
    ) {
      return Result.err(
        new HandlerError({
          status: 400,
          code: SKILL_PROPOSAL_TAKE_OVER_REFUSAL_CODE.combined,
          message: "Pass proposal without any other change",
        }),
      );
    }
    const hasMetadataEdit =
      proposal !== undefined ||
      body.name !== undefined ||
      body.description !== undefined ||
      body.body !== undefined ||
      body.version !== undefined ||
      body.command !== undefined;
    if (
      body.enabled === undefined &&
      body.icon === undefined &&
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
    const readProposal = async (
      tx: Transaction,
    ): Promise<Result<ProposalToTake | undefined, HandlerError>> =>
      proposal === undefined
        ? Result.ok(undefined)
        : await readProposalToTake(tx, {
            expectedUpdatedAt: proposal.expectedUpdatedAt,
            organizationId: session.activeOrganizationId,
            proposalId: proposal.id,
            skillId: params.skillId,
          });
    // Read again under the lock; the version it is asked for names the text.
    const proposed = yield* yield* Result.await(safeDb(readProposal));
    const instructions = proposed?.body ?? body.body;
    const prepared =
      instructions === undefined
        ? undefined
        : await prepareSkillCitations(instructions);
    const outcome = yield* Result.await(
      safeDb(async (tx) => {
        const locked = await lockSkillFolder(tx, {
          organizationId: session.activeOrganizationId,
          skillId: params.skillId,
        });
        if (Result.isError(locked)) {
          return locked;
        }
        const folder = locked.value;
        // Turning a skill on or off, or choosing its invocation, changes no
        // text: it needs no read of the unpublished changes, unless it
        // replaces one of them or publishes the skill for the first time.
        const changesCopy =
          hasMetadataEdit ||
          (body.invocation !== undefined &&
            folder.draft?.fields.invocation !== undefined) ||
          (body.enabled === true &&
            folder.published.publication === "unpublished");
        const conflict = changesCopy
          ? skillConflict(folder.copyVersion, body.expectedCopyVersion)
          : null;
        if (conflict) {
          return Result.err(conflict);
        }
        const manager = requireSkillManager({
          skill: { ...folder.published, tier: folder.tier },
          memberRole,
          userId: user.id,
          action: "edit",
        });
        if (Result.isError(manager)) {
          return manager;
        }
        if (hasMetadataEdit) {
          const editable = requireEditableSkillOrigin(folder.published.origin);
          if (Result.isError(editable)) {
            return editable;
          }
        }

        const taken = await readProposal(tx);
        if (Result.isError(taken)) {
          return taken;
        }
        if (taken.value !== undefined) {
          const takeOver = requireTakeOver({
            baseBody: taken.value.baseBody,
            draftBody: folder.draft?.body ?? null,
            proposal: taken.value,
            publishedBody: folder.published.body,
          });
          if (Result.isError(takeOver)) {
            return takeOver;
          }
        }

        const { changes, control, text } = buildSkillUpdateDiff(
          { ...fields, body: instructions },
          folder.skill,
        );
        const answer = async (answerTx: Transaction) =>
          await savedSkillState(answerTx, {
            heldVersion: changesCopy ? null : body.expectedCopyVersion,
            organizationId: session.activeOrganizationId,
            skillId: params.skillId,
          });
        if (Object.keys(changes).length === 0) {
          return await answer(tx);
        }

        const written = await Result.tryPromise(async () =>
          transactionResult(
            async (run) => await withAggregateSavepoint(tx, run),
            async (innerTx: Transaction) =>
              await saveSkillUpdate(innerTx, {
                changes,
                control,
                editorId: user.id,
                folder,
                prepared,
                proposalId: proposal?.id,
                recordAuditEvent,
                text,
              }),
          ),
        );
        if (written.isOk()) {
          return Result.isError(written.value)
            ? written.value
            : await answer(tx);
        }
        if (!isPgError(written.error.cause, PG_ERROR.UNIQUE_VIOLATION)) {
          abortTransaction(written.error.cause);
        }
        return Result.err(skillNameTaken(body.command ?? folder.skill.command));
      }),
    );
    return Result.ok({ id: params.skillId, ...(yield* outcome) });
  },
);

export default updateSkill;
