import { panic, Result } from "better-result";
import * as v from "valibot";

import type { SafeDb } from "@/api/db/safe-db-types";
import { CHAT_SKILL_SOURCE } from "@/api/lib/agent-skills/skills";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditEvent, AuditRecorder } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import { recordLibraryUses } from "@/api/lib/templates/library-usage/record";
import type {
  LibraryUse,
  LibraryUseOperationKey,
} from "@/api/lib/templates/library-usage/record";

/** The agent surface that served a skill read. */
export const SKILL_READ_SURFACE = {
  chat: "chat",
  mcp: "mcp",
} as const;

type SkillReadSurface =
  (typeof SKILL_READ_SURFACE)[keyof typeof SKILL_READ_SURFACE];

export const SKILL_READ_OUTCOME = {
  error: "error",
  success: "success",
} as const;

export type SkillReadOutcome =
  (typeof SKILL_READ_OUTCOME)[keyof typeof SKILL_READ_OUTCOME];

/** The skill a read names: its row, or a built-in, which has none. */
type SkillReadSubject =
  | { source: typeof CHAT_SKILL_SOURCE.installed; id: SafeId<"agentSkill"> }
  | { source: typeof CHAT_SKILL_SOURCE.builtIn };

type SkillReadAuditEventOptions = {
  outcome: SkillReadOutcome;
  /** The resource file read, or `null` for the skill's instructions. */
  path: string | null;
  skill: SkillReadSubject;
  slug: string;
  surface: SkillReadSurface;
};

/**
 * The one audit event for an agent reading a skill, whichever surface served
 * it. It names the skill and the file, never the content. A built-in has no
 * row, so its slug is the resource id; `skillSource` says which.
 */
const skillReadAuditMetadataSchema = v.object({
  outcome: v.picklist([SKILL_READ_OUTCOME.error, SKILL_READ_OUTCOME.success]),
  path: v.nullable(v.string()),
  skillSource: v.optional(
    v.picklist([CHAT_SKILL_SOURCE.installed, CHAT_SKILL_SOURCE.builtIn]),
  ),
  slug: v.optional(v.string()),
  surface: v.picklist([SKILL_READ_SURFACE.chat, SKILL_READ_SURFACE.mcp]),
});

export type SkillReadAuditMetadata = v.InferOutput<
  typeof skillReadAuditMetadataSchema
>;

/** Validate persisted skill-read audit metadata against the canonical contract. */
export const parseSkillReadAuditMetadata = (
  metadata: unknown,
): SkillReadAuditMetadata | null => {
  const parsed = v.safeParse(skillReadAuditMetadataSchema, metadata);
  return parsed.success ? parsed.output : null;
};

const skillReadAuditEvent = ({
  outcome,
  path,
  skill,
  slug,
  surface,
}: SkillReadAuditEventOptions): AuditEvent => ({
  action: AUDIT_ACTION.ACCESS,
  resourceType: AUDIT_RESOURCE_TYPE.AGENT_SKILL,
  resourceId: skillReadResourceId({ skill, slug }),
  workspaceId: null,
  metadata: { outcome, path, skillSource: skill.source, slug, surface },
});

const skillReadResourceId = ({
  skill,
  slug,
}: {
  skill: SkillReadSubject;
  slug: string;
}): string => {
  switch (skill.source) {
    case CHAT_SKILL_SOURCE.installed:
      return skill.id;
    case CHAT_SKILL_SOURCE.builtIn:
      return slug;
    default: {
      skill satisfies never;
      return panic("skill read has an unknown source");
    }
  }
};

/**
 * Whether the reads count as uses of the skills read. A use is a successful
 * read of an installed skill's instructions; built-in skills have no row
 * and resource reads follow an instruction read. `operationKey` names what
 * the skill was handed to (one chat message, one MCP call), so repeated reads
 * for the same operation count once.
 */
export type SkillReadUse =
  | {
      type: "counted";
      organizationId: SafeId<"organization">;
      userId: SafeId<"user">;
      operationKey: LibraryUseOperationKey;
    }
  | { type: "not-counted" };

type RecordSkillReadAuditOptions = {
  reads: readonly SkillReadAuditEventOptions[];
  recordAuditEvent: AuditRecorder;
  safeDb: SafeDb;
  use: SkillReadUse;
};

/** The uses a set of skill reads amounts to: each installed skill whose body
 *  was read, once per operation. */
export const skillUsesOf = (
  reads: readonly SkillReadAuditEventOptions[],
  operationKey: LibraryUseOperationKey,
): LibraryUse[] => {
  const ids = new Set<SafeId<"agentSkill">>();
  for (const { outcome, path, skill } of reads) {
    if (
      outcome === SKILL_READ_OUTCOME.success &&
      path === null &&
      skill.source === CHAT_SKILL_SOURCE.installed
    ) {
      ids.add(skill.id);
    }
  }
  return [...ids].map((id) => ({
    item: { kind: "skill", id },
    operationKey,
  }));
};

const SKILL_READ_AUDIT_SINK = failureSink({
  event: "skill_read_audit.write_failed",
  expected: [],
});

/**
 * Writes one skill-read audit event per read, in one statement, and the
 * skill uses the reads amount to when they count. The reads
 * have already been served when this runs, so a failed write is captured
 * rather than turned into a failed read.
 */
export const recordSkillReadAudit = async ({
  reads,
  recordAuditEvent,
  safeDb,
  use,
}: RecordSkillReadAuditOptions): Promise<void> => {
  const result = await safeDb(async (tx) => {
    await recordAuditEvent(
      tx,
      reads.map((read) => skillReadAuditEvent(read)),
    );
    if (use.type === "counted") {
      await recordLibraryUses({
        tx,
        organizationId: use.organizationId,
        userId: use.userId,
        uses: skillUsesOf(reads, use.operationKey),
      });
    }
  });
  if (Result.isError(result)) {
    observeFailure(result.error, { sink: SKILL_READ_AUDIT_SINK });
  }
};
