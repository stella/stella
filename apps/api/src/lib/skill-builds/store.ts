import { panic, Result } from "better-result";
import { and, eq, sql } from "drizzle-orm";

import { countryCodeIn, normalizeCountry } from "@stll/agent-input";
import { API_VALIDATION_ERROR_CODE } from "@stll/api-contract";
import { CHAT_THREAD_PLACEHOLDER_TITLE } from "@stll/api-contract/chat-thread-state";
import {
  relocateSkillBuildFiles,
  type SkillBuildChanges,
  type SkillBuildChat,
  type SkillBuildDefaults,
  type SkillBuildRelocation,
  type SkillBuildRelocationProblem,
  skillBuildRelocationProblem,
} from "@stll/api-contract/skill-build";
import type { UiLocale } from "@stll/locales";
import type { BuiltInSkillId } from "@stll/skills";

import type { SafeDb } from "@/api/db/safe-db-types";
import {
  chatThreads,
  organizationSettings,
  skillBuilds,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import {
  canManageSkill,
  loadVisibleSkill,
} from "@/api/lib/agent-skills/access";
import { captureError } from "@/api/lib/analytics/capture";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  type AuditRecorder,
} from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { withAggregateRowQuery } from "@/api/lib/db/aggregate-lock";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import { VERSION_CONFLICT_ERROR_CODE } from "@/api/lib/optimistic-concurrency";
import type { AuthorizedMemberRole } from "@/api/lib/permission-authorization";
import { enforceWritePrecondition } from "@/api/lib/write-contract/write-contract";

/** stella's own skill that a build chat runs. */
export const SKILL_BUILDER_SKILL_NAME =
  "skill-builder" satisfies BuiltInSkillId;

type SkillBuildRow = typeof skillBuilds.$inferSelect;

export type SkillBuildOwner = {
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
};

const ownedBy = ({ organizationId, userId }: SkillBuildOwner) =>
  and(
    eq(skillBuilds.organizationId, organizationId),
    eq(skillBuilds.userId, userId),
  );

export const findThreadSkillBuild = async (
  tx: Transaction,
  {
    owner,
    threadId,
  }: { owner: SkillBuildOwner; threadId: SafeId<"chatThread"> },
): Promise<SkillBuildRow | null> =>
  (
    await tx
      .select()
      .from(skillBuilds)
      .where(and(eq(skillBuilds.threadId, threadId), ownedBy(owner)))
      .limit(1)
  ).at(0) ?? null;

/** What the chat is to its author; read when it has no build. */
export const findSkillBuildChat = async (
  tx: Transaction,
  {
    owner,
    threadId,
  }: { owner: SkillBuildOwner; threadId: SafeId<"chatThread"> },
): Promise<SkillBuildChat> => {
  const [thread] = await tx
    .select({ activeSkill: chatThreads.activeSkill })
    .from(chatThreads)
    .where(ownThread(owner, threadId))
    .limit(1);
  if (thread === undefined) {
    return "missing";
  }
  const { activeSkill } = thread;
  return activeSkill !== null &&
    activeSkill.skillId === undefined &&
    activeSkill.skillName === SKILL_BUILDER_SKILL_NAME
    ? "build"
    : "other";
};

const ownThread = (owner: SkillBuildOwner, threadId: SafeId<"chatThread">) =>
  and(
    eq(chatThreads.id, threadId),
    eq(chatThreads.organizationId, owner.organizationId),
    eq(chatThreads.userId, owner.userId),
  );

/** The thing an audit entry names: builds have no page of their own. */
const auditTarget = (
  build: Pick<SkillBuildRow, "id" | "skillId" | "threadId">,
) => {
  if (build.skillId !== null) {
    return {
      resourceType: AUDIT_RESOURCE_TYPE.AGENT_SKILL,
      resourceId: build.skillId,
    };
  }
  if (build.threadId !== null) {
    return {
      resourceType: AUDIT_RESOURCE_TYPE.CHAT_THREAD,
      resourceId: build.threadId,
    };
  }
  return panic("A skill build has a chat or a skill");
};

/**
 * The author's chat, stored before its first message when it is new, as a
 * setting chosen before the first message is.
 */
const ensureOwnThread = async (
  tx: Transaction,
  {
    owner,
    recordAuditEvent,
    threadId,
  }: {
    owner: SkillBuildOwner;
    recordAuditEvent: AuditRecorder;
    threadId: SafeId<"chatThread">;
  },
): Promise<boolean> => {
  const [created] = await tx
    .insert(chatThreads)
    .values({
      id: threadId,
      ...owner,
      workspaceId: null,
      dataWorkspaceIds: [],
      contextMatterIds: [],
      title: CHAT_THREAD_PLACEHOLDER_TITLE,
    })
    .onConflictDoNothing()
    .returning({ id: chatThreads.id });
  if (created) {
    await recordAuditEvent(tx, {
      action: AUDIT_ACTION.CREATE,
      resourceType: AUDIT_RESOURCE_TYPE.CHAT_THREAD,
      resourceId: created.id,
      workspaceId: null,
      changes: { created: { old: null, new: { workspaceId: null } } },
      metadata: { source: "skill_build" },
    });
    return true;
  }
  const own = await tx
    .select({ id: chatThreads.id })
    .from(chatThreads)
    .where(ownThread(owner, threadId))
    .limit(1);
  return own.length > 0;
};

export type NewSkillBuild = { changes: SkillBuildChanges } & (
  | {
      /** The skill joins with its first save, in `linkSavedSkillToBuild`. */
      mode: "stella";
      threadId: SafeId<"chatThread">;
    }
  | {
      mode: "own_files";
      skillId: SafeId<"agentSkill">;
      threadId: SafeId<"chatThread"> | null;
    }
);

type CreateSkillBuildOptions = {
  build: NewSkillBuild;
  interfaceLanguage: UiLocale | null;
  memberRole: AuthorizedMemberRole;
  owner: SkillBuildOwner;
  recordAuditEvent: AuditRecorder;
};

const chatNotFound = () =>
  new HandlerError({
    status: 404,
    code: "not_found",
    message: "Chat thread not found",
  });

const chatHasBuild = () =>
  new HandlerError({
    status: 409,
    code: VERSION_CONFLICT_ERROR_CODE,
    message:
      "This chat already has a skill build. Read it and change that one.",
  });

/** The author's record of files they brought, one per skill. */
const findOwnFilesBuild = async (
  tx: Transaction,
  { owner, skillId }: { owner: SkillBuildOwner; skillId: SafeId<"agentSkill"> },
): Promise<SkillBuildRow | null> =>
  (
    await tx
      .select()
      .from(skillBuilds)
      .where(
        and(
          ownedBy(owner),
          eq(skillBuilds.skillId, skillId),
          eq(skillBuilds.mode, "own_files"),
        ),
      )
      .limit(1)
  ).at(0) ?? null;

/** A build counts in the skill's check state, so it takes an editor to add one. */
const requireEditableSkill = async (
  tx: Transaction,
  {
    memberRole,
    owner,
    skillId,
  }: Pick<CreateSkillBuildOptions, "memberRole" | "owner"> & {
    skillId: SafeId<"agentSkill">;
  },
): Promise<Result<void, HandlerError>> => {
  const skill = await loadVisibleSkill(tx, {
    organizationId: owner.organizationId,
    skillId,
  });
  if (Result.isError(skill)) {
    return Result.err(skill.error);
  }
  return canManageSkill({
    memberRole,
    skill: skill.value,
    spends: "update",
    userId: owner.userId,
  })
    ? Result.ok()
    : Result.err(
        new HandlerError({
          status: 403,
          message:
            "Only someone who can edit this skill can record its files. Ask its author or an administrator.",
        }),
      );
};

/**
 * Start a build. A second start for the same chat is a version conflict, so
 * whoever came second reads the first one's build before changing it. The
 * same files recorded again, after an answer the author never got, change the
 * first record: an unchecked second one would lower the skill's check state.
 */
export const createSkillBuild = async (
  tx: Transaction,
  {
    build,
    interfaceLanguage,
    memberRole,
    owner,
    recordAuditEvent,
  }: CreateSkillBuildOptions,
): Promise<Result<SkillBuildRow, HandlerError>> => {
  const skillId = build.mode === "own_files" ? build.skillId : null;
  if (skillId !== null) {
    const editable = await requireEditableSkill(tx, {
      memberRole,
      owner,
      skillId,
    });
    if (Result.isError(editable)) {
      return Result.err(editable.error);
    }
    const recorded = await findOwnFilesBuild(tx, { owner, skillId });
    if (recorded !== null) {
      return await repeatOwnFilesBuild(tx, {
        build,
        owner,
        recordAuditEvent,
        recorded,
      });
    }
  }
  if (
    build.threadId !== null &&
    !(await ensureOwnThread(tx, {
      owner,
      recordAuditEvent,
      threadId: build.threadId,
    }))
  ) {
    return Result.err(chatNotFound());
  }
  // Either unique index may refuse: the chat's or the brought files'.
  const [created] = await tx
    .insert(skillBuilds)
    .values({
      ...owner,
      threadId: build.threadId,
      skillId,
      mode: build.mode,
      ...(await loadSkillBuildDefaults(tx, { interfaceLanguage, owner })),
      ...givenChanges(build.changes),
    })
    .onConflictDoNothing()
    .returning();
  if (created) {
    await recordAuditEvent(tx, createdBuildEvent(created));
    return Result.ok(created);
  }
  const overtakenBy =
    skillId === null ? null : await findOwnFilesBuild(tx, { owner, skillId });
  return overtakenBy === null
    ? Result.err(chatHasBuild())
    : await repeatOwnFilesBuild(tx, {
        build,
        owner,
        recordAuditEvent,
        recorded: overtakenBy,
      });
};

/** The fields a caller named; one left out must not overwrite a default. */
const givenChanges = (changes: SkillBuildChanges): SkillBuildChanges =>
  Object.fromEntries(
    Object.entries(changes).filter(([, value]) => value !== undefined),
  );

/**
 * What a build holds before anything is recorded. The page and the chat both
 * read it from here, and the first write stores it.
 */
export const loadSkillBuildDefaults = async (
  tx: Transaction,
  {
    interfaceLanguage,
    owner,
  }: { interfaceLanguage: UiLocale | null; owner: SkillBuildOwner },
): Promise<SkillBuildDefaults> => {
  const [settings] = await tx
    .select({
      practiceJurisdictions: organizationSettings.practiceJurisdictions,
    })
    .from(organizationSettings)
    .where(eq(organizationSettings.organizationId, owner.organizationId))
    .limit(1);
  const primary = settings?.practiceJurisdictions.find(
    ({ isPrimary }) => isPrimary,
  );
  const country =
    primary === undefined ? null : normalizeCountry(primary.countryCode);
  return {
    country: country?.ok ? countryCodeIn(country.value) : null,
    language: interfaceLanguage,
  };
};

/**
 * The same files recorded again. The author may have changed the fields or
 * turned a check on since, so those are written; a chat already linked stays.
 */
const repeatOwnFilesBuild = async (
  tx: Transaction,
  {
    build,
    owner,
    recordAuditEvent,
    recorded,
  }: Pick<CreateSkillBuildOptions, "build" | "owner" | "recordAuditEvent"> & {
    recorded: SkillBuildRow;
  },
): Promise<Result<SkillBuildRow, HandlerError>> => {
  const threadId = recorded.threadId ?? build.threadId;
  const { country, language } = {
    country: recorded.country,
    language: recorded.language,
    ...givenChanges(build.changes),
  };
  if (
    threadId === recorded.threadId &&
    country === recorded.country &&
    language === recorded.language
  ) {
    return Result.ok(recorded);
  }
  if (threadId !== null && threadId !== recorded.threadId) {
    if (!(await ensureOwnThread(tx, { owner, recordAuditEvent, threadId }))) {
      return Result.err(chatNotFound());
    }
    if ((await findThreadSkillBuild(tx, { owner, threadId })) !== null) {
      return Result.err(chatHasBuild());
    }
  }
  return await updateSkillBuild(tx, {
    changes: { country, language },
    expectedUpdatedAt: recorded.updatedAt.toISOString(),
    id: recorded.id,
    owner,
    recordAuditEvent,
    threadId,
  });
};

const createdBuildEvent = (created: SkillBuildRow) => ({
  action: AUDIT_ACTION.UPDATE,
  ...auditTarget(created),
  metadata: { skillBuild: { created: created.mode } },
});

/** The next write base: a write in one clock tick must still invalidate the last. */
const nextUpdatedAt = sql`greatest(date_trunc('milliseconds', clock_timestamp()), date_trunc('milliseconds', ${skillBuilds.updatedAt}) + interval '1 millisecond')`;

const RELOCATION_PROBLEM_MESSAGE = {
  invalid: "That is not a valid path for a skill file. Choose another name.",
  missing: "The build has no such file or folder. Read the build again.",
  taken: "The skill already has a file or folder there. Choose another name.",
} as const satisfies Record<SkillBuildRelocationProblem, string>;

/** Change a build from the state the caller read; the row stays locked between. */
export const updateSkillBuild = async (
  tx: Transaction,
  {
    changes,
    expectedUpdatedAt,
    id,
    owner,
    recordAuditEvent,
    relocation,
    threadId,
  }: {
    changes: SkillBuildChanges;
    expectedUpdatedAt: string;
    id: SafeId<"skillBuild">;
    owner: SkillBuildOwner;
    recordAuditEvent: AuditRecorder;
    /** Applied to the stored proposal and its checks together. */
    relocation?: SkillBuildRelocation | undefined;
    /** The chat to join; left out, the build stays with the one it has. */
    threadId?: SafeId<"chatThread"> | null | undefined;
  },
): Promise<Result<SkillBuildRow, HandlerError<404 | 409 | 422>>> => {
  const acquisition = await withAggregateRowQuery({
    aggregate: "skillBuild",
    id: { id, ...owner },
    tx,
    mode: "update",
    select: (lockTx) => lockTx.select().from(skillBuilds),
  });
  const locked = acquisition.rows.at(0);
  if (!locked) {
    return Result.err(
      new HandlerError({
        status: 404,
        code: "not_found",
        message: "Skill build not found",
      }),
    );
  }
  const conflict = enforceWritePrecondition({
    type: "updatedAt",
    field: "expectedUpdatedAt",
    storedUpdatedAt: locked.updatedAt,
    expectedUpdatedAt,
    resource: "Skill build",
  });
  if (conflict) {
    return Result.err(conflict);
  }
  const problem =
    relocation === undefined
      ? null
      : skillBuildRelocationProblem(locked.folders, relocation);
  if (problem !== null) {
    return Result.err(
      new HandlerError({
        status: 422,
        code: API_VALIDATION_ERROR_CODE,
        message: RELOCATION_PROBLEM_MESSAGE[problem],
      }),
    );
  }
  const relocated =
    relocation === undefined ? {} : relocateSkillBuildFiles(locked, relocation);
  const [updated] = await tx
    .update(skillBuilds)
    .set({
      ...changes,
      ...relocated,
      ...(threadId === undefined ? {} : { threadId }),
      updatedAt: nextUpdatedAt,
    })
    .where(and(eq(skillBuilds.id, id), ownedBy(owner)))
    .returning();
  if (!updated) {
    return panic("Locked skill build disappeared before update");
  }
  await recordAuditEvent(tx, {
    action: AUDIT_ACTION.UPDATE,
    ...auditTarget(updated),
    metadata: {
      skillBuild: { fields: Object.keys({ ...changes, ...relocated }) },
    },
  });
  return Result.ok(updated);
};

/**
 * Name the skill a build chat saved, once: later saves of the same skill, or
 * of another one, keep the first. One statement decides it, so a build the
 * page starts meanwhile gets the skill too. The skill is already stored, so a
 * failure is reported and left to the next save rather than failing this one.
 * The write base stays: neither the page nor the chat writes this field.
 */
export const linkSavedSkillToBuild = async ({
  interfaceLanguage,
  owner,
  recordAuditEvent,
  safeDb,
  skillId,
  threadId,
}: {
  interfaceLanguage: UiLocale | null;
  owner: SkillBuildOwner;
  recordAuditEvent: AuditRecorder;
  safeDb: SafeDb;
  skillId: SafeId<"agentSkill">;
  threadId: SafeId<"chatThread">;
}): Promise<void> => {
  const linked = await safeDb(async (tx) => {
    if (!(await ensureOwnThread(tx, { owner, recordAuditEvent, threadId }))) {
      return Result.err(chatNotFound());
    }
    const [build] = await tx
      .insert(skillBuilds)
      .values({
        ...owner,
        threadId,
        skillId,
        mode: "stella",
        ...(await loadSkillBuildDefaults(tx, { interfaceLanguage, owner })),
      })
      .onConflictDoUpdate({
        target: skillBuilds.threadId,
        set: { skillId },
        setWhere: sql`${ownedBy(owner)} AND ${skillBuilds.skillId} IS NULL`,
      })
      .returning();
    if (build) {
      await recordAuditEvent(tx, createdBuildEvent(build));
    }
    return Result.ok();
  });
  const settled = linked.andThen<unknown, Error>((result) => result);
  if (Result.isError(settled)) {
    captureError(
      settled.error,
      handlerErrorContext("skillBuilds.linkSavedSkillToBuild", {
        source: "skill-builds",
      }),
    );
  }
};
