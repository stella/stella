import { panic, Result } from "better-result";
import { and, eq } from "drizzle-orm";

import { SKILL_FILE_NAME } from "@stll/skills/format";
import { parseSkillFile } from "@stll/skills/frontmatter";

import { abortableTx } from "@/api/db/safe-db";
import type { SafeDb, SafeDbError } from "@/api/db/safe-db-types";
import { agentSkills } from "@/api/db/schema";
import type { AgentSkillScope } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { auditedSkillBody } from "@/api/lib/agent-skills/audited-body";
import { UNBOUND } from "@/api/lib/agent-skills/binding";
import { prepareSkillCitations } from "@/api/lib/agent-skills/citations";
import { workingCopyVersion } from "@/api/lib/agent-skills/copy-version";
import { lockSkillFolder } from "@/api/lib/agent-skills/edit-skill";
import { requireEditableSkillOrigin } from "@/api/lib/agent-skills/origin";
import {
  renderSkillFile,
  skillFileName,
} from "@/api/lib/agent-skills/skill-file";
import { skillNotFound } from "@/api/lib/agent-skills/skill-folder";
import {
  loadWorkingSkillFolder,
  skillFileWrite,
  type WorkingSkillFolder,
  writeSkillFolder,
} from "@/api/lib/agent-skills/skill-folder-write";
import {
  blockingSkillPackageDiagnostics,
  checkSkillPackage,
  type SkillPackageCheck,
  type SkillPackageEntry,
  type SkillPackageResourceInput,
} from "@/api/lib/agent-skills/skill-package-check";
import { NEW_SKILL_USE } from "@/api/lib/agent-skills/skill-publication";
import { mayWriteSkill } from "@/api/lib/agent-skills/skill-tier";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import type { AuditRecorder } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { withAggregateSavepoint } from "@/api/lib/db/aggregate-lock";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import type { AuthorizedMemberRole } from "@/api/lib/permission-authorization";
import { installSkill } from "@/api/lib/skills/install";
import { parseSkillFiles } from "@/api/lib/skills/skill-package";

const UTF8_ENCODER = new TextEncoder();

/** What one call changes in a package. */
export type SkillPackageChanges = {
  /** Move to free paths before applying the destination contents. */
  moves?: readonly { from: string; to: string }[];
  /** Paths to remove; a path the package does not hold is left alone. */
  deletePaths: readonly string[];
  /** Files to add, or to replace when the package holds the path. */
  resources: readonly SkillPackageResourceInput[];
  /** A replacement SKILL.md; absent keeps the stored one. */
  skillMd: string | undefined;
};

type StoredResource = {
  chars: number;
  path: string;
  sizeBytes: number;
};

type SavedSkill = {
  body: string;
  id: SafeId<"agentSkill">;
  name: string;
  scope: AgentSkillScope;
  skillMd: string;
  slug: string;
};

type SavedSkillPackage = {
  folder: WorkingSkillFolder;
  resources: StoredResource[];
  skill: SavedSkill;
};

type SkillAccess = {
  memberRole: AuthorizedMemberRole;
  organizationId: SafeId<"organization">;
  skillId: SafeId<"agentSkill">;
  userId: SafeId<"user">;
};

/** The skill as its editors see it: the draft where there is one. */
const loadSavedSkillPackage = async (
  tx: Transaction,
  access: SkillAccess,
): Promise<Result<SavedSkillPackage, HandlerError>> => {
  const [row] = await tx
    .select()
    .from(agentSkills)
    .where(
      and(
        eq(agentSkills.id, access.skillId),
        eq(agentSkills.organizationId, access.organizationId),
      ),
    )
    .limit(1);
  if (row === undefined) {
    return Result.err(skillNotFound());
  }
  const folder = await loadWorkingSkillFolder(tx, row);
  return Result.isError(folder) ? folder : savedPackageOf(folder.value, access);
};

const savedPackageOf = (
  folder: WorkingSkillFolder,
  { memberRole }: SkillAccess,
): Result<SavedSkillPackage, HandlerError> => {
  const { skill } = folder;
  if (!mayWriteSkill({ memberRole, skill: folder, write: "edit" })) {
    return Result.err(
      new HandlerError({
        status: 403,
        message:
          skill.scope === "team"
            ? "Only admins and owners can edit team skills"
            : "Only the skill's author can edit it",
      }),
    );
  }
  const editable = requireEditableSkillOrigin(skill.origin);
  if (Result.isError(editable)) {
    return editable;
  }
  return Result.ok({
    folder,
    resources: [...folder.files.values()],
    skill: {
      id: skill.id,
      name: skill.name,
      scope: skill.scope,
      skillMd: renderSkillFile(skill),
      body: skill.body,
      slug: skill.slug,
    },
  });
};

type ChangedPackage = {
  check: SkillPackageCheck;
  deleted: string[];
};

/** The package a saved one becomes once `changes` apply, checked whole. */
export const checkPackageChanges = (
  saved: { resources: StoredResource[]; skill: Pick<SavedSkill, "skillMd"> },
  changes: SkillPackageChanges,
): ChangedPackage => {
  const written = new Set(changes.resources.map(({ path }) => path));
  const deleting = new Set(changes.deletePaths);
  const moved = new Map(changes.moves?.map(({ from, to }) => [from, to]));
  const kept: SkillPackageEntry[] = saved.resources
    .filter(({ path }) => !deleting.has(path))
    .map(({ chars, path, sizeBytes }) => ({
      chars,
      path: moved.get(path) ?? path,
      sizeBytes,
      type: "stored" as const,
    }))
    .filter(({ path }) => !written.has(path));
  return {
    check: checkSkillPackage({
      resources: [
        ...kept,
        ...changes.resources.map(({ content, path }) => ({
          content,
          path,
          type: "text" as const,
        })),
      ],
      savedPaths: new Set(saved.resources.map(({ path }) => path)),
      skillMd: changes.skillMd ?? saved.skill.skillMd,
    }),
    deleted: saved.resources
      .filter(({ path }) => deleting.has(path))
      .map(({ path }) => path),
  };
};

/**
 * Check a saved skill as it would be after `changes`, without writing. The
 * same reading `writeSavedSkillPackage` decides on.
 */
export const checkSavedSkillPackage = async ({
  changes,
  safeDb,
  ...access
}: SkillAccess & { changes: SkillPackageChanges; safeDb: SafeDb }) =>
  await safeDb(
    async (
      tx,
    ): Promise<
      Result<
        { check: SkillPackageCheck; skill: { id: SafeId<"agentSkill"> } },
        HandlerError
      >
    > => {
      const saved = await loadSavedSkillPackage(tx, access);
      if (Result.isError(saved)) {
        return Result.err(saved.error);
      }
      return Result.ok({
        check: checkPackageChanges(saved.value, changes).check,
        skill: { id: saved.value.skill.id },
      });
    },
  );

/** A save that was refused, or what it wrote. */
export type SkillPackageWriteOutcome =
  | { type: "rejected"; check: SkillPackageCheck }
  | {
      type: "saved";
      copyVersion: string;
      body: string | undefined;
      check: SkillPackageCheck;
      created: string[];
      deleted: string[];
      skill: { id: SafeId<"agentSkill">; name: string; scope: AgentSkillScope };
      updated: string[];
    };

/** Prepare citations outside the transaction, then apply to the locked parent. */
export const prepareSkillPackageWrite = async ({
  changes,
  recordAuditEvent,
  ...access
}: SkillAccess & {
  changes: SkillPackageChanges;
  recordAuditEvent: AuditRecorder;
}) => {
  const parsed =
    changes.skillMd === undefined ? undefined : parseSkillFile(changes.skillMd);
  const prepared = parsed?.isOk()
    ? await prepareSkillCitations(parsed.value.body)
    : undefined;
  return async (
    innerTx: Transaction,
    folder: WorkingSkillFolder,
  ): Promise<Result<SkillPackageWriteOutcome, HandlerError>> => {
    const loaded = savedPackageOf(folder, access);
    if (Result.isError(loaded)) {
      return loaded;
    }
    const saved = loaded.value;
    const { check, deleted } = checkPackageChanges(saved, changes);
    if (blockingSkillPackageDiagnostics(check).length > 0) {
      return Result.ok({ type: "rejected", check });
    }

    const storedPaths = new Set(folder.files.keys());
    if (changes.moves !== undefined) {
      for (const { to } of changes.moves) {
        storedPaths.add(to);
      }
    }
    const created = changes.resources
      .filter(({ path }) => !storedPaths.has(path))
      .map(({ path }) => path);
    const updated = changes.resources
      .filter(({ path }) => storedPaths.has(path))
      .map(({ path }) => path);
    const fields = skillFieldsOf(parsed, saved.skill);
    const written = await writeSkillFolder(innerTx, folder, {
      audit: {
        action: AUDIT_ACTION.UPDATE,
        changes: {
          package: {
            old: null,
            new: {
              bodyReplaced: fields !== null,
              created,
              deleted,
              updated,
              ...(fields === null
                ? {}
                : { body: auditedSkillBody(fields.columns.body) }),
            },
          },
        },
        metadata: { slug: saved.skill.slug },
      },
      recordAuditEvent,
      changes: {
        deletePaths: deleted,
        files: changes.resources.map(skillFileWrite),
        moves: changes.moves,
        text: fields?.columns,
      },
      editorId: access.userId,
      prepared,
    });
    if (Result.isError(written)) {
      return written;
    }
    return Result.ok({
      type: "saved",
      copyVersion: written.value.copyVersion,
      body: fields?.columns.body,
      check,
      created,
      deleted,
      skill: {
        id: saved.skill.id,
        name: fields?.columns.name ?? saved.skill.name,
        scope: saved.skill.scope,
      },
      updated,
    });
  };
};

/**
 * Apply `changes` to a saved skill in one transaction: resources upserted by
 * path, `deletePaths` removed, SKILL.md's fields stored when it is replaced.
 * The changed package is checked first and nothing is written when a
 * diagnostic other than a missing reference stands.
 */
export const writeSavedSkillPackage = async ({
  expectedCopyVersion,
  changes,
  recordAuditEvent,
  safeDb,
  ...access
}: SkillAccess & {
  /** The version the caller read: a save never replaces one it has not. */
  expectedCopyVersion: string;
  changes: SkillPackageChanges;
  recordAuditEvent: AuditRecorder;
  safeDb: SafeDb;
}) => {
  const write = await prepareSkillPackageWrite({
    ...access,
    changes,
    recordAuditEvent,
  });
  return await abortableTx(
    safeDb,
    async (tx) =>
      await withAggregateSavepoint(
        tx,
        async (
          innerTx,
        ): Promise<Result<SkillPackageWriteOutcome, HandlerError>> => {
          const folder = await lockSkillFolder(innerTx, {
            expectedCopyVersion,
            organizationId: access.organizationId,
            skillId: access.skillId,
          });
          return Result.isError(folder)
            ? folder
            : await write(innerTx, folder.value);
        },
      ),
  );
};

/**
 * The stored columns a replacement SKILL.md sets. A name the stored one
 * already writes as (a display name and its slugified form) is no rename.
 * The slug stays: it is the skill's tool name, and references use it.
 */
const skillFieldsOf = (
  parsed: ReturnType<typeof parseSkillFile> | undefined,
  saved: SavedSkill,
) => {
  if (parsed === undefined) {
    return null;
  }
  if (parsed.isErr()) {
    return panic("The package check refuses an unreadable SKILL.md first");
  }
  const { body, metadata } = parsed.value;
  const renamed = skillFileName(saved.name) !== metadata.name;
  return {
    columns: {
      body,
      compatibility: metadata.compatibility ?? null,
      description: metadata.description,
      invocation: metadata.invocation,
      license: metadata.license ?? null,
      metadata: metadata.metadata ?? {},
      name: renamed ? metadata.name : saved.name,
      version: metadata.version,
    },
  };
};

/** A new skill's outcome: refused by the check or a name, or created. */
export type SkillPackageCreateOutcome =
  | { type: "rejected"; check: SkillPackageCheck }
  | {
      type: "name-taken";
      check: SkillPackageCheck;
      skill: { id: SafeId<"agentSkill">; name: string };
    }
  | {
      type: "saved";
      check: SkillPackageCheck;
      created: string[];
      skill: { id: SafeId<"agentSkill">; name: string; scope: AgentSkillScope };
      copyVersion: string;
    };

/**
 * Create an unpublished skill from a package. A skill of the same name the
 * caller already has in that scope is answered with its id instead, so a
 * repeated call continues that skill rather than creating a second one.
 */
export const createSkillPackage = async ({
  memberRole,
  organizationId,
  recordAuditEvent,
  resources,
  safeDb,
  scope,
  skillMd,
  userId,
}: {
  memberRole: AuthorizedMemberRole;
  organizationId: SafeId<"organization">;
  recordAuditEvent: AuditRecorder;
  resources: readonly SkillPackageResourceInput[];
  safeDb: SafeDb;
  scope: AgentSkillScope;
  skillMd: string;
  userId: SafeId<"user">;
}): Promise<Result<SkillPackageCreateOutcome, HandlerError | SafeDbError>> =>
  await Result.gen(async function* () {
    const check = checkSkillPackage({
      resources: resources.map(({ content, path }) => ({
        content,
        path,
        type: "text",
      })),
      skillMd,
    });
    if (blockingSkillPackageDiagnostics(check).length > 0) {
      return Result.ok<SkillPackageCreateOutcome>({ type: "rejected", check });
    }
    // Missing references are allowed: later calls add the files they name.
    const parsed = yield* parseSkillFiles(
      [
        {
          content: skillMd,
          path: SKILL_FILE_NAME,
          sizeBytes: byteLength(skillMd),
        },
        ...resources.map(({ content, path }) => ({
          content,
          path,
          sizeBytes: byteLength(content),
        })),
      ],
      new Set(),
      { entrypointOnly: true },
    );
    const existing = yield* Result.await(
      safeDb((tx) =>
        tx
          .select({ id: agentSkills.id, name: agentSkills.name })
          .from(agentSkills)
          .where(
            and(
              eq(agentSkills.organizationId, organizationId),
              eq(agentSkills.scope, scope),
              eq(agentSkills.name, parsed.name),
              scope === "private" ? eq(agentSkills.userId, userId) : undefined,
            ),
          )
          .limit(1),
      ),
    );
    const taken = existing.at(0);
    if (taken !== undefined) {
      return Result.ok<SkillPackageCreateOutcome>({
        type: "name-taken",
        check,
        skill: taken,
      });
    }
    const stored: { copyWrites: number | null } = { copyWrites: null };
    const installed = yield* Result.await(
      installSkill({
        binding: UNBOUND,
        use: NEW_SKILL_USE,
        memberRole,
        // Read before anyone else can write: the version is what this call
        // stored, never a later one it has not seen.
        onInstalled: async (tx, { id }) => {
          const [row] = await tx
            .select({ copyWrites: agentSkills.copyWrites })
            .from(agentSkills)
            .where(eq(agentSkills.id, id))
            .limit(1);
          stored.copyWrites = row?.copyWrites ?? null;
          return Result.ok(undefined);
        },
        origin: "authored",
        parsed,
        recordAuditEvent,
        safeDb,
        scope,
        session: { activeOrganizationId: organizationId },
        user: { id: userId },
      }),
    );
    return Result.ok<SkillPackageCreateOutcome>({
      type: "saved",
      check,
      created: parsed.resources.map(({ path }) => path),
      skill: { id: installed.id, name: parsed.name, scope },
      copyVersion: workingCopyVersion({
        draftWrites: 0,
        skillWrites: stored.copyWrites ?? panic("An installed skill has a row"),
      }),
    });
  });

const byteLength = (text: string) => UTF8_ENCODER.encode(text).byteLength;
