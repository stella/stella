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
  type SkillBuildSource,
  skillBuildSourceKey,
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
import { readSkillFolder } from "@/api/lib/agent-skills/skill-folder";
import { writeSkillCheckSummary } from "@/api/lib/agent-skills/skill-folder-write";
import { mayWriteSkill } from "@/api/lib/agent-skills/skill-tier";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  type AuditRecorder,
} from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { isWithdrawnMarker } from "@/api/lib/case-law/withdrawn-copies";
import {
  type ReadWithdrawnCopies,
  readWithdrawnCopyProjection,
} from "@/api/lib/case-law/withdrawn-copy-read";
import {
  lockSkillForPublication,
  withAggregateRowQuery,
} from "@/api/lib/db/aggregate-lock";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";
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

const findStoredThreadBuild = async (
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

type SkillBuildReader = {
  interfaceLanguage: UiLocale | null;
  readWithdrawnCopies?: ReadWithdrawnCopies | undefined;
};

/** Looked up only for sources that name a decision, and never from a cache. */
const readWithdrawal = async (
  {
    interfaceLanguage,
    readWithdrawnCopies = readWithdrawnCopyProjection,
  }: SkillBuildReader,
  sources: readonly SkillBuildSource[],
) =>
  await readWithdrawnCopies({
    values: sources,
    snapshot: "fresh",
    ...(interfaceLanguage === null ? {} : { locale: interfaceLanguage }),
  });

/**
 * The build as its author may read it. Everything this module hands out goes
 * through here; when the lookup fails, so does the read.
 */
const toReadable = async (
  reader: SkillBuildReader,
  build: SkillBuildRow,
): Promise<SkillBuildRow> =>
  (await readWithdrawal(reader, build.sources)).skillBuild(build);

export const findThreadSkillBuild = async (
  tx: Transaction,
  {
    owner,
    threadId,
    ...reader
  }: SkillBuildReader & {
    owner: SkillBuildOwner;
    threadId: SafeId<"chatThread">;
  },
): Promise<SkillBuildRow | null> => {
  const build = await findStoredThreadBuild(tx, { owner, threadId });
  return build === null ? null : await toReadable(reader, build);
};

/**
 * The sources to store for a written list. The writer read a withdrawn
 * decision's source without its words, so the stored row stays as it is until
 * the writer leaves it out, and what stood in for those words is never stored.
 */
const sourcesToStore = async (
  reader: SkillBuildReader,
  {
    stored,
    written,
  }: {
    stored: readonly SkillBuildSource[];
    written: readonly SkillBuildSource[];
  },
): Promise<Result<SkillBuildSource[], HandlerError<422>>> => {
  const withdrawal = await readWithdrawal(reader, [...stored, ...written]);
  const storedByKey = new Map(
    stored.map((source) => [skillBuildSourceKey(source), source]),
  );
  const sources: SkillBuildSource[] = [];
  for (const source of written) {
    const kept = storedByKey.get(skillBuildSourceKey(source));
    // The marker alone means the decision came back since the writer read it.
    const hasLostWords =
      withdrawal.marker(source) !== null ||
      isWithdrawnMarker(source.title) ||
      isWithdrawnMarker(source.note);
    if (!hasLostWords && (!kept || withdrawal.marker(kept) === null)) {
      sources.push(source);
    } else if (kept) {
      sources.push(kept);
    } else {
      return Result.err(
        new HandlerError({
          status: 422,
          code: API_VALIDATION_ERROR_CODE,
          message:
            "A source names a court decision that was withdrawn. Leave it out and save again.",
        }),
      );
    }
  }
  return Result.ok(sources);
};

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

type CreateSkillBuildOptions = SkillBuildReader & {
  build: NewSkillBuild;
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

/** The chat's build made a skill its author may no longer open. */
const chatSkillOutOfReach = () =>
  new HandlerError({
    status: 404,
    code: "not_found",
    message:
      "The skill this chat made is no longer available to you. Start a new chat to build another one, or ask an administrator for access.",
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
): Promise<Result<string, HandlerError>> => {
  const skill = await readSkillFolder(tx, {
    state: "draft",
    organizationId: owner.organizationId,
    skillId,
  });
  if (Result.isError(skill)) {
    return Result.err(skill.error);
  }
  return mayWriteSkill({ memberRole, skill: skill.value, write: "edit" })
    ? Result.ok(skill.value.skill.contentHash)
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
  options: CreateSkillBuildOptions,
): Promise<Result<SkillBuildRow, HandlerError>> => {
  const { build, interfaceLanguage, memberRole, owner, recordAuditEvent } =
    options;
  const skillId = build.mode === "own_files" ? build.skillId : null;
  let checkBasis: string | null = null;
  if (skillId !== null) {
    const editable = await requireEditableSkill(tx, {
      memberRole,
      owner,
      skillId,
    });
    if (Result.isError(editable)) {
      return Result.err(editable.error);
    }
    checkBasis = editable.value;
    const recorded = await findOwnFilesBuild(tx, { owner, skillId });
    if (recorded !== null) {
      return await repeatOwnFilesBuild(tx, { ...options, recorded });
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
  const sources =
    build.changes.sources === undefined
      ? null
      : await sourcesToStore(options, {
          stored: [],
          written: build.changes.sources,
        });
  if (sources !== null && Result.isError(sources)) {
    return Result.err(sources.error);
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
      checkBasis,
      ...checkDate(build.changes),
    })
    .onConflictDoNothing()
    .returning();
  if (created) {
    if (created.checkedAt === null) {
      await recordAuditEvent(tx, createdBuildEvent(created));
    } else {
      await writeSkillCheckSummary(
        tx,
        created,
        { editor: owner, event: createdBuildEvent(created) },
        recordAuditEvent,
      );
    }
    return Result.ok(await toReadable(options, created));
  }
  const overtakenBy =
    skillId === null ? null : await findOwnFilesBuild(tx, { owner, skillId });
  if (overtakenBy !== null) {
    return await repeatOwnFilesBuild(tx, { ...options, recorded: overtakenBy });
  }
  const stored =
    build.threadId === null
      ? null
      : await findStoredThreadBuild(tx, { owner, threadId: build.threadId });
  return Result.err(stored === null ? chatSkillOutOfReach() : chatHasBuild());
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
    ...reader
  }: CreateSkillBuildOptions & { recorded: SkillBuildRow },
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
    return Result.ok(await toReadable(reader, recorded));
  }
  if (threadId !== null && threadId !== recorded.threadId) {
    if (!(await ensureOwnThread(tx, { owner, recordAuditEvent, threadId }))) {
      return Result.err(chatNotFound());
    }
    if ((await findStoredThreadBuild(tx, { owner, threadId })) !== null) {
      return Result.err(chatHasBuild());
    }
  }
  return await updateSkillBuild(tx, {
    ...reader,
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

type SkillBuildWrite = SkillBuildReader & {
  keepsEarlierChecks?: boolean;
  changes: SkillBuildChanges;
  recordAuditEvent: AuditRecorder;
  /** Applied to the stored proposal and its checks together. */
  relocation?: SkillBuildRelocation | undefined;
  /** The chat to join; left out, the build stays with the one it has. */
  threadId?: SafeId<"chatThread"> | null | undefined;
};

/** Change a build from the state the caller read; the row stays locked between. */
export const updateSkillBuild = async (
  tx: Transaction,
  {
    expectedUpdatedAt,
    id,
    owner,
    ...write
  }: SkillBuildWrite & {
    expectedUpdatedAt: string;
    id: SafeId<"skillBuild">;
    owner: SkillBuildOwner;
  },
): Promise<Result<SkillBuildRow, HandlerError<404 | 409 | 422>>> => {
  // The skill precedes its build in the aggregate lock order. A chat may
  // link the build between the lookup and the lock without changing updatedAt.
  const [linked] =
    write.changes.checks === undefined
      ? []
      : await tx
          .select({ skillId: skillBuilds.skillId })
          .from(skillBuilds)
          .where(and(eq(skillBuilds.id, id), ownedBy(owner)))
          .limit(1);
  if (linked?.skillId) {
    const parent = await lockSkillForPublication(tx, {
      id: linked.skillId,
      organizationId: owner.organizationId,
    });
    if (!parent) {
      return Result.err(
        new HandlerError({
          status: 404,
          code: "not_found",
          message: "Skill not found",
        }),
      );
    }
  }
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
  if (
    write.changes.checks !== undefined &&
    locked.skillId !== linked?.skillId
  ) {
    return Result.err(
      new HandlerError({
        status: 409,
        code: VERSION_CONFLICT_ERROR_CODE,
        message: "Read the linked skill before updating its checks.",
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
  return await writeLockedSkillBuild(tx, { ...write, locked, owner });
};

const checkDate = (changes: SkillBuildChanges) =>
  changes.checks === undefined
    ? {}
    : {
        checkedAt: changes.checks.length === 0 ? null : sql`clock_timestamp()`,
      };

/** Store changes to a row the caller locked and compared with what it read. */
export const writeLockedSkillBuild = async (
  tx: Transaction,
  {
    changes,
    keepsEarlierChecks = false,
    locked,
    owner,
    recordAuditEvent,
    relocation,
    threadId,
    ...reader
  }: SkillBuildWrite & { locked: SkillBuildRow; owner: SkillBuildOwner },
): Promise<Result<SkillBuildRow, HandlerError<422>>> => {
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
  const sources =
    changes.sources === undefined
      ? null
      : await sourcesToStore(reader, {
          stored: locked.sources,
          written: changes.sources,
        });
  if (sources !== null && Result.isError(sources)) {
    return Result.err(sources.error);
  }
  const [updated] = await tx
    .update(skillBuilds)
    .set({
      ...changes,
      ...relocated,
      ...(keepsEarlierChecks ? {} : checkDate(changes)),
      ...(sources === null ? {} : { sources: sources.value }),
      ...(threadId === undefined ? {} : { threadId }),
      updatedAt: nextUpdatedAt,
    })
    .where(and(eq(skillBuilds.id, locked.id), ownedBy(owner)))
    .returning();
  if (!updated) {
    return panic("Locked skill build disappeared before update");
  }
  const event = {
    action: AUDIT_ACTION.UPDATE,
    ...auditTarget(updated),
    metadata: {
      skillBuild: { fields: Object.keys({ ...changes, ...relocated }) },
    },
  } satisfies Parameters<AuditRecorder>[1];
  if (changes.checks === undefined) {
    await recordAuditEvent(tx, event);
  } else {
    await writeSkillCheckSummary(
      tx,
      updated,
      { editor: owner, event, partial: keepsEarlierChecks },
      recordAuditEvent,
    );
  }
  return Result.ok(await toReadable(reader, updated));
};

const SKILL_LINK_SINK = failureSink({
  event: "skill_build.skill_link_failed",
  expected: [],
});

/**
 * Name the skill a build chat saved, once: later saves of the same skill, or
 * of another one, keep the first. One statement decides it, so a build the
 * page starts meanwhile gets the skill too. The skill is already stored, so a
 * failure is reported and left to the next save rather than failing this one.
 * The write base stays: neither the page nor the chat writes this field.
 */
export const linkSavedSkillToBuild = async ({
  copyVersion,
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
  copyVersion?: string;
  skillId: SafeId<"agentSkill">;
  threadId: SafeId<"chatThread">;
}): Promise<void> => {
  const linked = await safeDb(async (tx) => {
    if (!(await ensureOwnThread(tx, { owner, recordAuditEvent, threadId }))) {
      return Result.err(chatNotFound());
    }
    // Take the same parent lock before linking a build and its summary.
    const parent = await lockSkillForPublication(tx, {
      id: skillId,
      organizationId: owner.organizationId,
    });
    if (!parent) {
      return Result.err(
        new HandlerError({
          status: 404,
          code: "not_found",
          message: "Skill not found",
        }),
      );
    }
    // A concurrent save must not attach old checks to the newer text.
    const folder = await readSkillFolder(tx, {
      skillId,
      organizationId: owner.organizationId,
      state: "draft",
    });
    if (Result.isError(folder)) {
      return Result.err(folder.error);
    }
    const checkBasis =
      folder.value.copyVersion === copyVersion
        ? folder.value.skill.contentHash
        : null;
    const [build] = await tx
      .insert(skillBuilds)
      .values({
        ...owner,
        checkBasis,
        threadId,
        skillId,
        mode: "stella",
        ...(await loadSkillBuildDefaults(tx, { interfaceLanguage, owner })),
      })
      .onConflictDoUpdate({
        target: skillBuilds.threadId,
        set: { skillId, checkBasis },
        setWhere: sql`${ownedBy(owner)} AND ${skillBuilds.skillId} IS NULL`,
      })
      .returning();
    if (build) {
      if (build.checkedAt === null) {
        await recordAuditEvent(tx, createdBuildEvent(build));
      } else {
        await writeSkillCheckSummary(
          tx,
          build,
          { editor: owner, event: createdBuildEvent(build) },
          recordAuditEvent,
        );
      }
    }
    return Result.ok();
  });
  const settled = linked.andThen<unknown, Error>((result) => result);
  if (Result.isError(settled)) {
    observeFailure(settled.error, {
      sink: SKILL_LINK_SINK,
      ctx: { organizationId: owner.organizationId },
    });
  }
};
