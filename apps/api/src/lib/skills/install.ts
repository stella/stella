import { panic, Result } from "better-result";
import { and, eq, inArray, sql } from "drizzle-orm";
import * as v from "valibot";

import { sha256Hex } from "@stll/sha256/bun";
import { isSkillIcon } from "@stll/ui/skill-icon";

import { resultTx } from "@/api/db/safe-db";
import type { SafeDb } from "@/api/db/safe-db-types";
import {
  AGENT_SKILL_COMMAND_PATTERN,
  agentSkillResources,
  agentSkills,
  RESERVED_AGENT_SKILL_COMMANDS,
} from "@/api/db/schema";
import type { AgentSkillOrigin, AgentSkillScope } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { UNBOUND } from "@/api/lib/agent-skills/binding";
import type { SkillBinding } from "@/api/lib/agent-skills/binding";
import {
  prepareSkillCitations,
  rewriteSkillCitations,
} from "@/api/lib/agent-skills/citations";
import {
  hashSkillPackageContent,
  skillContentHashAfter,
} from "@/api/lib/agent-skills/content-hash";
import {
  abandonSkillResourceOriginals,
  binarySkillResourceText,
  originalColumns,
  publishSkillResourceOriginals,
  storeSkillResourceOriginals,
} from "@/api/lib/agent-skills/resource-originals";
import type { SkillResourceOriginalFile } from "@/api/lib/agent-skills/resource-originals";
import type { SkillUse } from "@/api/lib/agent-skills/skill-publication";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  lockSkillCapacity,
  withAggregateSavepoint,
} from "@/api/lib/db/aggregate-lock";
import { executedRows } from "@/api/lib/db/executed-rows";
import {
  DatabaseError,
  HandlerError,
  unreachable,
} from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";
import { hasManagementPermission } from "@/api/lib/permission-authorization";
import type { AuthorizedMemberRole } from "@/api/lib/permission-authorization";
import { PG_ERROR } from "@/api/lib/pg-error";
import type { writeS3ObjectWithRetry } from "@/api/lib/s3";
import type {
  FetchedSkillPackage,
  ParsedSkillPackage,
  UrlReplayIdentity,
} from "@/api/lib/skills/skill-package";
import { includes } from "@/api/lib/type-guards";

const UTF8_ENCODER = new TextEncoder();

// A URL install must come from a fetched package, which carries how a repeated
// import of it replays; every other origin installs whatever it parsed.
type InstallSkillSource =
  | { origin: "url"; parsed: FetchedSkillPackage }
  | { origin: Exclude<AgentSkillOrigin, "url">; parsed: ParsedSkillPackage };

type InstallSkillProps = InstallSkillSource & {
  /**
   * Files the package keeps as their bytes. Their originals are written to
   * object storage before the install transaction and handed to their rows
   * inside it; an install that stores no row for them abandons them.
   */
  binaryFiles?: readonly SkillResourceOriginalFile[];
  /**
   * The matter or client the new skill is bound to, already authorized by
   * the caller (`authorizeSkillBinding`). Absent installs an unbound skill.
   */
  binding?: SkillBinding;
  /** How the skill enters use: each caller says whether an author made it. */
  use: SkillUse;
  memberRole: AuthorizedMemberRole;
  /**
   * What a slug the scope already holds does. `copy` installs the skill
   * beside it under the next free suffixed slug (`review-2`), keeping its
   * name and touching nothing that exists; `refuse` (the default) answers
   * a name conflict. An import copies: a person importing a package never
   * loses it to a name.
   */
  onSlugTaken?: "copy" | "refuse";
  /** Runs last in the install's transaction; an error rolls the install back. */
  onInstalled?: (
    tx: Transaction,
    skill: { id: SafeId<"agentSkill"> },
  ) => Promise<Result<void, HandlerError>>;
  recordAuditEvent: AuditRecorder;
  safeDb: SafeDb;
  scope: AgentSkillScope;
  session: { activeOrganizationId: SafeId<"organization"> };
  // Override the stored slug. Defaults to the parsed name (the package's own
  // identifier). Callers that instantiate the same package repeatedly (e.g.
  // blueprints) pass a unique slug to avoid (org, scope, slug) collisions.
  slug?: string;
  user: { id: SafeId<"user"> };
  /** Injected by tests; production writes originals to object storage. */
  writeObject?: typeof writeS3ObjectWithRetry;
};

export const SKILL_INSTALL_ERROR_CODE = {
  INSTALL_FAILED: "skill_install_failed",
  NAME_CONFLICT: "skill_name_conflict",
  TEAM_LIMIT_REACHED: "skill_team_limit_reached",
  USER_LIMIT_REACHED: "skill_user_limit_reached",
} as const;

type SkillCapacityRefusal =
  { type: "limit-reached" } | { type: "team-limit-reached" };

/** Counts include skills the caller cannot see. Only the decision leaves
 * the database. Repeat under the capacity lock before committing a write. */
export const skillCapacity = async (
  tx: Transaction,
  slug: string | null = null,
  command: string | null = null,
) => {
  const result = await tx.execute(sql`
   SELECT user_full, team_full, taken FROM public.agent_skill_capacity(
   ${LIMITS.agentSkillsPerUser},${LIMITS.agentSkillsTeamPerOrganization},${slug},${command})
 `);
  const [decision] = v.parse(
    v.array(
      v.object({
        user_full: v.boolean(),
        team_full: v.boolean(),
        taken: v.boolean(),
      }),
    ),
    executedRows(result),
  );
  return decision ?? { user_full: true, team_full: true, taken: false };
};

/** The transaction must insert the new skill before releasing these locks. */
export const checkSkillCapacityForInsert = async (
  tx: Transaction,
  {
    scope,
    session,
    user,
  }: Pick<InstallSkillProps, "scope" | "session" | "user">,
): Promise<SkillCapacityRefusal | undefined> => {
  await lockSkillCapacity(tx, {
    organizationId: session.activeOrganizationId,
    userId: user.id,
    scope,
  });
  const capacity = await skillCapacity(tx);
  if (capacity.user_full) {
    return { type: "limit-reached" };
  }
  if (scope === "team" && capacity.team_full) {
    return { type: "team-limit-reached" };
  }
  return undefined;
};

type InstallSkillTransactionResult =
  | { id: SafeId<"agentSkill">; type: "installed" }
  | { id: SafeId<"agentSkill">; type: "unchanged" }
  | { type: "conflict" }
  | SkillCapacityRefusal;

type PreflightSkillInstallProps = {
  memberRole: AuthorizedMemberRole;
  safeDb: SafeDb;
  scope: AgentSkillScope;
  session: { activeOrganizationId: SafeId<"organization"> };
  slug: string;
  user: { id: SafeId<"user"> };
};

type SkillInstallPreflightResult =
  { type: "duplicate" } | { type: "ready" } | SkillCapacityRefusal;

/**
 * Reject installs that cannot succeed before a catalogue caller performs
 * remote I/O. The install transaction repeats every count under capacity
 * locks; this preflight is only an early, bounded read that avoids fetching
 * immutable upstream content unnecessarily.
 */
export const preflightSkillInstall = async ({
  memberRole,
  safeDb,
  scope,
  session,
  slug,
  user,
}: PreflightSkillInstallProps): Promise<Result<void, HandlerError>> => {
  const authorization = authorizeSkillInstallScope({ memberRole, scope });
  if (Result.isError(authorization)) {
    return Result.err(authorization.error);
  }

  const preflight = await safeDb(async (tx) => {
    const capacity = await skillCapacity(tx, scope === "team" ? slug : null);
    const duplicate =
      scope === "team"
        ? capacity.taken
        : (
            await tx
              .select({ id: agentSkills.id })
              .from(agentSkills)
              .where(
                and(
                  eq(agentSkills.organizationId, session.activeOrganizationId),
                  eq(agentSkills.userId, user.id),
                  eq(agentSkills.scope, "private"),
                  eq(agentSkills.slug, slug),
                ),
              )
              .limit(1)
          ).length > 0;
    if (duplicate) {
      return { type: "duplicate" } satisfies SkillInstallPreflightResult;
    }
    if (capacity.user_full) {
      return { type: "limit-reached" } satisfies SkillInstallPreflightResult;
    }
    if (scope === "team" && capacity.team_full) {
      return {
        type: "team-limit-reached",
      } satisfies SkillInstallPreflightResult;
    }
    return { type: "ready" } satisfies SkillInstallPreflightResult;
  });

  if (Result.isError(preflight)) {
    return Result.err(
      new HandlerError({
        status: 500,
        message: "Failed to check skill installation",
        cause: preflight.error,
      }),
    );
  }

  switch (preflight.value.type) {
    case "duplicate":
      return Result.err(
        new HandlerError({
          status: 409,
          message: `A skill named "${slug}" already exists`,
        }),
      );
    case "limit-reached":
      return Result.err(
        new HandlerError({
          status: 400,
          message: "Skill limit reached for this user",
        }),
      );
    case "team-limit-reached":
      return Result.err(
        new HandlerError({
          status: 400,
          message: "Team skill limit reached for this organization",
        }),
      );
    case "ready":
      return Result.ok(undefined);
    default:
      return unreachable("Unknown skill installation preflight result");
  }
};

const urlReplayIdentityOf = (
  source: InstallSkillSource,
): UrlReplayIdentity | undefined =>
  source.origin === "url" ? source.parsed.urlReplayIdentity : undefined;

/** Longest slug a skill row stores. */
const SKILL_SLUG_MAX_CHARS = 64;

/**
 * Slugs a copy may take, in order: the slug itself, then `slug-2`,
 * `slug-3`, ... with the base cut short so each stays a valid slug. One past
 * the per-user cap: a scope cannot hold more copies than that.
 */
const skillSlugCandidates = (slug: string): string[] => [
  slug,
  ...Array.from({ length: LIMITS.agentSkillsPerUser }, (_, index) => {
    const suffix = `-${String(index + 2)}`;
    // A slug never holds two hyphens in a row, so a cut leaves at most one
    // trailing.
    const base = slug
      .slice(0, SKILL_SLUG_MAX_CHARS - suffix.length)
      .replace(/-$/u, "");
    return `${base}${suffix}`;
  }),
];

/** A command a package carries, or null when it is not one a skill may use. */
const importedCommand = (command: string | null | undefined): string | null =>
  typeof command === "string" &&
  AGENT_SKILL_COMMAND_PATTERN.test(command) &&
  !includes(RESERVED_AGENT_SKILL_COMMANDS, command)
    ? command
    : null;

export const installSkill = async (props: InstallSkillProps) => {
  const {
    binaryFiles = [],
    binding = UNBOUND,
    memberRole,
    onInstalled,
    onSlugTaken = "refuse",
    origin,
    parsed,
    recordAuditEvent,
    safeDb,
    scope,
    session,
    slug: requestedSlug,
    use,
    user,
    writeObject,
  } = props;
  // A stella package restores the slug, display name and command it was
  // exported with; any other source names the skill after SKILL.md.
  const slug = requestedSlug ?? parsed.identity?.slug;
  const name = parsed.identity?.displayName ?? parsed.name;
  const urlReplayIdentity = urlReplayIdentityOf(props);
  // A binary file is stored with a note saying what it is, as its text.
  const binaryRows = binaryFiles.map((file) => {
    const content = binarySkillResourceText({
      mediaType: file.mediaType,
      path: file.path,
      sizeBytes: file.bytes.byteLength,
    });
    return {
      content,
      originalSha256: sha256Hex(file.bytes),
      path: file.path,
      sizeBytes: UTF8_ENCODER.encode(content).byteLength,
    };
  });
  // The hash covers the row as stored, under the name it is stored with.
  const contentHash = hashSkillPackageContent({
    ...parsed,
    name,
    resources: [...parsed.resources, ...binaryRows],
  });
  const authorization = authorizeSkillInstallScope({
    boundToMatter: binding.boundWorkspaceId !== null,
    memberRole,
    scope,
  });
  if (Result.isError(authorization)) {
    return Result.err(authorization.error);
  }

  const prepared = await prepareSkillCitations(parsed.body);
  const stored = await storeSkillResourceOriginals({
    files: binaryFiles,
    organizationId: session.activeOrganizationId,
    safeDb,
    ...(writeObject === undefined ? {} : { writeObject }),
  });
  if (Result.isError(stored)) {
    return Result.err(stored.error);
  }

  const insertResult = await resultTx(safeDb, async (tx) => {
    const outcome = await withAggregateSavepoint(
      tx,
      async (
        innerTx,
      ): Promise<
        InstallSkillTransactionResult | { type: "refused"; error: HandlerError }
      > => {
        const existingSkill = async () => {
          if (urlReplayIdentity === undefined) {
            return undefined;
          }
          const rows = await innerTx
            .select({
              id: agentSkills.id,
              origin: agentSkills.origin,
              sourceUrl: agentSkills.sourceUrl,
            })
            .from(agentSkills)
            .where(
              and(
                eq(agentSkills.organizationId, session.activeOrganizationId),
                eq(agentSkills.scope, scope),
                eq(agentSkills.slug, slug ?? parsed.name),
                scope === "private"
                  ? eq(agentSkills.userId, user.id)
                  : undefined,
              ),
            )
            .limit(1)
            .for("update");
          return rows.at(0);
        };
        const unchangedSkill = async () => {
          const existing = await existingSkill();
          if (!existing || urlReplayIdentity === undefined) {
            return undefined;
          }
          // The stored content_hash may predate the current formula, so the
          // comparison hashes what the row and its resources hold now.
          return isUnchangedUrlSkill({
            existing: {
              ...existing,
              contentHash: await skillContentHashAfter(innerTx, {
                skillId: existing.id,
              }),
            },
            origin,
            parsed: { contentHash, sourceUrl: parsed.sourceUrl },
            replayIdentity: urlReplayIdentity,
          })
            ? existing
            : undefined;
        };
        const unchangedBeforeInsert = await unchangedSkill();
        if (unchangedBeforeInsert) {
          return { id: unchangedBeforeInsert.id, type: "unchanged" };
        }

        const refusal = await checkSkillCapacityForInsert(innerTx, {
          scope,
          session,
          user,
        });
        // A concurrent URL install may have consumed the last slot and
        // supplied this exact skill. Replaying it needs no further slot.
        const unchangedAfterLock = await unchangedSkill();
        if (unchangedAfterLock) {
          return { id: unchangedAfterLock.id, type: "unchanged" };
        }

        if (refusal) {
          return refusal;
        }

        const scopeRows = and(
          eq(agentSkills.organizationId, session.activeOrganizationId),
          eq(agentSkills.scope, scope),
          scope === "private" ? eq(agentSkills.userId, user.id) : undefined,
        );
        const storedSlug = await freeSlug({
          onSlugTaken,
          scope,
          scopeRows,
          slug: slug ?? parsed.name,
          tx: innerTx,
        });
        if (storedSlug === null) {
          return { type: "conflict" };
        }
        const command = importedCommand(parsed.identity?.command);
        // A command another skill of the scope holds stays with that
        // skill; the import keeps everything else.
        const commandTaken =
          command !== null &&
          (scope === "team"
            ? (await skillCapacity(innerTx, null, command)).taken
            : (await innerTx.$count(
                agentSkills,
                and(scopeRows, eq(agentSkills.command, command)),
              )) > 0);

        // Read nothing back from the insert: the default grants that let
        // the author see the skill are written after its row.
        const id = createSafeId<"agentSkill">();
        const newSkill = {
          id,
          organizationId: session.activeOrganizationId,
          userId: user.id,
          scope,
          origin,
          slug: storedSlug,
          name,
          icon: isSkillIcon(parsed.identity?.icon)
            ? parsed.identity.icon
            : null,
          command: commandTaken ? null : command,
          description: parsed.description,
          version: parsed.version,
          license: parsed.license,
          compatibility: parsed.compatibility,
          metadata: parsed.metadata,
          sourceUrl: parsed.sourceUrl,
          contentHash,
          body: parsed.body,
          ...use,
          invocation: parsed.invocation,
          ...binding,
          updatedBy: user.id,
        };
        if (urlReplayIdentity) {
          await innerTx
            .insert(agentSkills)
            .values(newSkill)
            .onConflictDoNothing();
          const inserted = await innerTx.$count(
            agentSkills,
            eq(agentSkills.id, id),
          );
          if (inserted === 0) {
            const unchangedAfterConflict = await unchangedSkill();
            return unchangedAfterConflict
              ? { id: unchangedAfterConflict.id, type: "unchanged" }
              : { type: "conflict" };
          }
        } else {
          await innerTx.insert(agentSkills).values(newSkill);
        }

        await rewriteSkillCitations(innerTx, {
          organizationId: session.activeOrganizationId,
          skillId: id,
          prepared,
          operation: "create",
        });
        await publishSkillResourceOriginals(innerTx, stored.value);
        const resourceRows = [
          ...parsed.resources.map(({ content, path, sizeBytes }) => ({
            content,
            path,
            sizeBytes,
          })),
          ...binaryRows.map(({ content, path, sizeBytes }) => ({
            content,
            path,
            sizeBytes,
            ...originalColumns(
              stored.value.originals.get(path) ??
                panic("Every binary file was stored before its row"),
            ),
          })),
        ];
        if (resourceRows.length > 0) {
          await innerTx.insert(agentSkillResources).values(
            resourceRows.map((resource) => ({
              organizationId: session.activeOrganizationId,
              skillId: id,
              ...resource,
            })),
          );
        }

        await recordAuditEvent(innerTx, {
          action: AUDIT_ACTION.CREATE,
          resourceType: AUDIT_RESOURCE_TYPE.AGENT_SKILL,
          resourceId: id,
          changes: {
            created: {
              old: null,
              new: {
                contentHash,
                origin,
                resourceCount: parsed.resources.length + binaryRows.length,
                scope,
                slug: storedSlug,
              },
            },
          },
        });
        const finished = await onInstalled?.(innerTx, { id });
        if (finished?.isErr()) {
          return { type: "refused", error: finished.error };
        }

        return { id, type: "installed" };
      },
    );
    return outcome.type === "refused"
      ? Result.err(outcome.error)
      : Result.ok(outcome);
  });

  if (Result.isError(insertResult) || insertResult.value.type !== "installed") {
    // No row names the originals: recovery erases them.
    await abandonSkillResourceOriginals({ safeDb, stored: stored.value });
  }

  if (Result.isError(insertResult)) {
    if (HandlerError.is(insertResult.error)) {
      return Result.err(insertResult.error);
    }
    if (
      DatabaseError.is(insertResult.error) &&
      insertResult.error.code === PG_ERROR.UNIQUE_VIOLATION
    ) {
      return Result.err(
        new HandlerError({
          code: SKILL_INSTALL_ERROR_CODE.NAME_CONFLICT,
          status: 409,
          message: `A skill named "${slug ?? parsed.name}" already exists`,
        }),
      );
    }
    return Result.err(
      new HandlerError({
        code: SKILL_INSTALL_ERROR_CODE.INSTALL_FAILED,
        status: 500,
        message: "Failed to install skill",
        cause: insertResult.error,
      }),
    );
  }

  if (insertResult.value.type === "limit-reached") {
    return Result.err(
      new HandlerError({
        code: SKILL_INSTALL_ERROR_CODE.USER_LIMIT_REACHED,
        status: 400,
        message: "Skill limit reached for this user",
      }),
    );
  }

  if (insertResult.value.type === "team-limit-reached") {
    return Result.err(
      new HandlerError({
        code: SKILL_INSTALL_ERROR_CODE.TEAM_LIMIT_REACHED,
        status: 400,
        message: "Team skill limit reached for this organization",
      }),
    );
  }

  if (insertResult.value.type === "conflict") {
    return Result.err(
      new HandlerError({
        code: SKILL_INSTALL_ERROR_CODE.NAME_CONFLICT,
        status: 409,
        message: `A skill named "${parsed.name}" already exists`,
      }),
    );
  }

  return Result.ok({ id: insertResult.value.id });
};

/**
 * The slug a new skill is stored under: the one asked for when the scope
 * does not hold it, else under `copy` the first free suffixed one, else
 * null (a conflict). The caller holds the scope's install lock.
 */
const freeSlug = async ({
  onSlugTaken,
  scope,
  scopeRows,
  slug,
  tx,
}: {
  onSlugTaken: "copy" | "refuse";
  scopeRows: ReturnType<typeof and>;
  scope: "private" | "team";
  slug: string;
  tx: Transaction;
}): Promise<string | null> => {
  if (onSlugTaken === "refuse") {
    // The insert's unique index answers a taken slug as a conflict.
    return slug;
  }
  const candidates = skillSlugCandidates(slug);
  if (scope === "team") {
    // Keep suffix order and probe at most the per-scope limit plus one
    // candidate in a single round trip, including names outside this matter.
    const result = await tx.execute(sql`
      SELECT candidate FROM unnest(ARRAY[${sql.join(
        candidates.map((candidate) => sql`${candidate}`),
        sql`,`,
      )}]::text[]) WITH ORDINALITY AS names(candidate,position)
      WHERE (SELECT NOT taken FROM public.agent_skill_capacity(${LIMITS.agentSkillsPerUser},${LIMITS.agentSkillsTeamPerOrganization},candidate,NULL))
      ORDER BY position LIMIT 1
    `);
    const [available] = v.parse(
      v.array(v.object({ candidate: v.string() })),
      executedRows(result),
    );
    return available?.candidate ?? null;
  }
  const taken = new Set(
    (
      await tx
        .select({ slug: agentSkills.slug })
        .from(agentSkills)
        .where(and(scopeRows, inArray(agentSkills.slug, candidates)))
    ).map((row) => row.slug),
  );
  return candidates.find((candidate) => !taken.has(candidate)) ?? null;
};

export const isUnchangedUrlSkill = ({
  existing,
  origin,
  parsed,
  replayIdentity,
}: {
  existing: Pick<
    typeof agentSkills.$inferSelect,
    "contentHash" | "origin" | "sourceUrl"
  >;
  origin: AgentSkillOrigin;
  parsed: { contentHash: string; sourceUrl: string | null };
  replayIdentity: UrlReplayIdentity;
}): boolean => {
  if (
    origin !== "url" ||
    existing.origin !== "url" ||
    existing.contentHash !== parsed.contentHash
  ) {
    return false;
  }
  switch (replayIdentity) {
    case "content-hash":
      return true;
    case "source-url":
      return (
        parsed.sourceUrl !== null && existing.sourceUrl === parsed.sourceUrl
      );
    default:
      return unreachable("Unknown URL replay identity");
  }
};

/**
 * Team skills install for admins and owners only, except one bound to a
 * matter, which any member who reaches that matter may add (the caller checks
 * the binding itself with `authorizeSkillBinding`; row security backs both).
 */
export const authorizeSkillInstallScope = ({
  boundToMatter = false,
  memberRole,
  scope,
}: {
  boundToMatter?: boolean;
  memberRole: AuthorizedMemberRole;
  scope: AgentSkillScope;
}): Result<void, HandlerError> => {
  if (
    scope !== "team" ||
    boundToMatter ||
    hasManagementPermission(memberRole, { agentSkill: ["create"] })
  ) {
    return Result.ok(undefined);
  }

  return Result.err(
    new HandlerError({
      status: 403,
      message: "Only admins and owners can install team skills",
    }),
  );
};
