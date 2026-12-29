import { panic, Result } from "better-result";
import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";

import {
  SKILL_PACKAGE_REFUSAL_CODE,
  SKILL_RESOURCE_REFUSAL_CODE,
} from "@stll/api-contract";
import { SKILL_BUILD_ENTRY_FILE } from "@stll/api-contract/skill-build";
import { sha256Hex } from "@stll/sha256/bun";
import { SKILL_PACKAGE_LIMITS, skillPathExclusion } from "@stll/skills/format";

import {
  agentSkillDraftFiles,
  agentSkillDrafts,
  agentSkillResources,
  agentSkills,
  skillBuilds,
  type SkillDraftFields,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import {
  anchorCitations,
  publishCitationReview,
  publishedCitations,
  recheckCitations,
  reviewBasis,
  stageCitationReview,
} from "@/api/lib/agent-skills/citation-review";
import {
  type prepareSkillCitations,
  rewriteSkillCitations,
} from "@/api/lib/agent-skills/citations";
import {
  hashSkillContent,
  skillContentHashAfter,
} from "@/api/lib/agent-skills/content-hash";
import { workingCopyVersion } from "@/api/lib/agent-skills/copy-version";
import {
  applyDraftFileChanges,
  type DraftFile,
  type PublishedSkillFile,
  type SkillFileFacts,
  type SkillFileWrite,
  type SkillFolderFileChanges,
  type WorkingSkillFile,
  workingSkillFiles,
} from "@/api/lib/agent-skills/draft-files";
import {
  originalColumns,
  type SkillResourceOriginal,
} from "@/api/lib/agent-skills/resource-originals";
import {
  draftChangesText,
  readSkillFolder,
  readSkillFolderFiles,
  type SkillDraftRow,
  skillNotFound,
  workingSkillRow,
} from "@/api/lib/agent-skills/skill-folder";
import {
  type CallerSkillTier,
  callerSkillTier,
} from "@/api/lib/agent-skills/skill-tier";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  type AuditEvent,
  type AuditRecorder,
  type FieldDiffs,
} from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { withAggregateRowQuery } from "@/api/lib/db/aggregate-lock";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";
import { sqlCaseFragment } from "@/api/lib/sql-case-expression";

/**
 * The one way to change a skill's content. An edit to a published skill goes
 * to its draft; an edit to a skill nobody has published yet goes to its own
 * rows. Writers describe the change and never choose, so none of them can
 * publish by accident. `publish-draft.ts` is the only other caller of
 * `writePublishedFolder`.
 */

type SkillRow = typeof agentSkills.$inferSelect;

/** The skill under edit, read while its row is locked. */
export type WorkingSkillFolder = {
  draft: SkillDraftRow | null;
  draftFiles: DraftFile[];
  /** The files as the editors see them, by path. */
  files: Map<string, WorkingSkillFile>;
  published: SkillRow;
  publishedFiles: PublishedSkillFile[];
  /** The skill as the editors see it. */
  skill: SkillRow;
  /** What the caller may do to it, read under the lock. */
  tier: CallerSkillTier;
  /** Names the copy an editor must have read to write. */
  copyVersion: string;
};

/** Whether the skill has changes only its editors see. */
export const hasPendingChanges = ({
  draft,
  draftFiles,
}: Pick<WorkingSkillFolder, "draft" | "draftFiles">): boolean =>
  draftChangesText(draft) || draftFiles.length > 0;

const sha256Of = (column: unknown) =>
  sql<string>`encode(sha256(convert_to(${column}, 'UTF8')), 'hex')`;

export const skillFileWrite = ({
  content,
  original = null,
  path,
}: {
  content: string;
  original?: SkillResourceOriginal | null;
  path: string;
}): SkillFileWrite => {
  const textSha256 = sha256Hex(content);
  return {
    chars: content.length,
    content,
    digest: original === null ? textSha256 : `original:${original.sha256}`,
    original,
    originalSizeBytes: original?.sizeBytes ?? 0,
    path,
    sizeBytes: Buffer.byteLength(content),
    textSha256,
  };
};

/**
 * Read a skill's working state. `skill` is its row, locked by the caller for
 * the rest of the transaction; the lock covers the files and the draft too.
 */
export const loadWorkingSkillFolder = async (
  tx: Transaction,
  skill: SkillRow,
): Promise<Result<WorkingSkillFolder, HandlerError>> => {
  // Read after the lock: a grant taken away while this write waited for it
  // counts. The skill itself may be gone from the caller's sight by then.
  const [access] = await tx
    .select({ draft: agentSkillDrafts, tier: callerSkillTier })
    .from(agentSkills)
    .leftJoin(agentSkillDrafts, eq(agentSkillDrafts.skillId, agentSkills.id))
    .where(eq(agentSkills.id, skill.id))
    .limit(1);
  if (access === undefined) {
    return Result.err(skillNotFound());
  }
  const { draft, tier } = access;
  const publishedFiles = await tx
    .select({
      chars: sql<number>`char_length(${agentSkillResources.content})`,
      digest: sql<string>`COALESCE('original:' || ${agentSkillResources.originalSha256}, ${sha256Of(agentSkillResources.content)})`,
      id: agentSkillResources.id,
      originalSizeBytes: sql<number>`COALESCE(${agentSkillResources.originalSizeBytes}, 0)`,
      path: agentSkillResources.path,
      sizeBytes: agentSkillResources.sizeBytes,
      textSha256: sha256Of(agentSkillResources.content),
    })
    .from(agentSkillResources)
    .where(eq(agentSkillResources.skillId, skill.id));
  const rows =
    draft === null
      ? []
      : await tx
          .select({
            chars: sql<number>`char_length(${agentSkillDraftFiles.content})`,
            digest: sql<string>`COALESCE('original:' || ${agentSkillDraftFiles.originalSha256}, ${sha256Of(agentSkillDraftFiles.content)})`,
            id: agentSkillDraftFiles.id,
            originalSizeBytes: sql<number>`COALESCE(${agentSkillDraftFiles.originalSizeBytes}, 0)`,
            path: agentSkillDraftFiles.path,
            resourceId: agentSkillDraftFiles.resourceId,
            sizeBytes: agentSkillDraftFiles.sizeBytes,
            textSha256: sha256Of(agentSkillDraftFiles.content),
          })
          .from(agentSkillDraftFiles)
          .where(eq(agentSkillDraftFiles.skillId, skill.id));
  const draftFiles = rows.map(
    ({ id, path, resourceId, sizeBytes, ...facts }): DraftFile => ({
      id,
      path,
      resourceId,
      text:
        sizeBytes === null
          ? { type: "published" }
          : { type: "stored", facts: { ...facts, sizeBytes } },
    }),
  );
  return Result.ok({
    copyVersion: workingCopyVersion({
      draftWrites: draft?.copyWrites ?? 0,
      skillWrites: skill.copyWrites,
    }),
    draft,
    draftFiles,
    files: workingSkillFiles(publishedFiles, draftFiles),
    published: skill,
    publishedFiles,
    skill: workingSkillRow(skill, draft),
    tier,
  });
};

/** The text columns one call sets; `slug` follows a new `name`. */
export type SkillTextChanges = SkillDraftFields & { body?: string };

type SkillFolderChanges = SkillFolderFileChanges & {
  text?: SkillTextChanges | undefined;
};

type PreparedCitations = Awaited<ReturnType<typeof prepareSkillCitations>>;

/** What the audit trail says of an edit; the writer names the skill. */
type SkillEditAudit = Pick<AuditEvent, "action" | "changes" | "metadata">;

type FileAudit = { changes: FieldDiffs; metadata: Record<string, string> };

/** Records a save as one event for each file it touched. */
export const auditEachFile =
  (
    recordAuditEvent: AuditRecorder,
    files: readonly FileAudit[],
  ): AuditRecorder =>
  async (tx, saved) =>
    await recordAuditEvent(
      tx,
      [saved].flat().flatMap((event) =>
        files.map(({ changes, metadata }) => ({
          action: event.action,
          changes,
          metadata: { ...event.metadata, ...metadata },
          resourceId: event.resourceId,
          resourceType: AUDIT_RESOURCE_TYPE.AGENT_SKILL,
        })),
      ),
    );

type AuditedWrite = {
  audit: SkillEditAudit;
  recordAuditEvent: AuditRecorder;
};

type WriteSkillFolderOptions = AuditedWrite & {
  changes: SkillFolderChanges;
  editorId: SafeId<"user">;
  /** The law the new instructions cite, read before the transaction. */
  prepared?: PreparedCitations | undefined;
};

/**
 * A path the skill had no file at yet must be one its package carries. What
 * is already stored elsewhere stays editable where it is.
 */
const placementRefusal = (
  before: ReadonlyMap<string, SkillFileFacts>,
  after: ReadonlyMap<string, SkillFileFacts>,
): HandlerError | null => {
  for (const [path, file] of after) {
    const exclusion = before.has(path) ? null : skillPathExclusion(path);
    if (
      exclusion === null ||
      (exclusion === "binary_extension" && file.originalSizeBytes > 0)
    ) {
      continue;
    }
    return new HandlerError({
      status: 400,
      code: SKILL_RESOURCE_REFUSAL_CODE.pathInvalid,
      message: `A skill cannot keep this file at ${path}`,
      hint:
        exclusion === "binary_extension"
          ? "The file is text: give it a text extension such as .md."
          : "Give the file another name or folder.",
    });
  }
  return null;
};

const folderRefusal = (
  files: ReadonlyMap<string, SkillFileFacts>,
): HandlerError | null => {
  if (files.size > LIMITS.agentSkillResourcesPerSkill) {
    return new HandlerError({
      status: 400,
      code: SKILL_RESOURCE_REFUSAL_CODE.countLimit,
      message: "Skill has reached the maximum number of files",
    });
  }
  const bytes = [...files.values()].reduce(
    (total, file) => total + file.sizeBytes + file.originalSizeBytes,
    0,
  );
  // The published files keep the same limit in the database.
  return bytes > SKILL_PACKAGE_LIMITS.packageFilesMaxBytes
    ? new HandlerError({
        status: 413,
        code: SKILL_PACKAGE_REFUSAL_CODE.tooLarge,
        message: "A skill's files exceed the size one skill may have",
        hint: "Remove or shorten some of the skill's files, then try again.",
      })
    : null;
};

export type WrittenSkillFolder = {
  /** Names the copy with this edit in it. */
  copyVersion: string;
  /** The files as the editors now see them, by path. */
  files: Map<string, WorkingSkillFile>;
};

/** Save an edit where edits of this skill go. */
export const writeSkillFolder = async (
  tx: Transaction,
  folder: WorkingSkillFolder,
  {
    audit,
    changes,
    editorId,
    prepared,
    recordAuditEvent,
  }: WriteSkillFolderOptions,
): Promise<Result<WrittenSkillFolder, HandlerError>> => {
  const text = changes.text ?? {};
  const changed = applyDraftFileChanges(
    folder.publishedFiles,
    folder.draftFiles,
    changes,
  );
  const files = workingSkillFiles(folder.publishedFiles, changed);
  const refusal = placementRefusal(folder.files, files) ?? folderRefusal(files);
  if (refusal !== null) {
    return Result.err(refusal);
  }
  switch (folder.published.publication) {
    case "unpublished": {
      const { body } = nextDraftBody(folder.published, null, text.body);
      const skillWrites = await writePublishedFolder(tx, folder, {
        audit,
        editorId,
        files: changed,
        prepared,
        recordAuditEvent,
        text: {
          ...nextDraftFields(folder.published, {}, text),
          ...(body === null ? {} : { body }),
        },
      });
      return Result.ok({
        copyVersion: workingCopyVersion({
          draftWrites: folder.draft?.copyWrites ?? 0,
          skillWrites,
        }),
        files,
      });
    }
    case "published":
      return Result.ok({
        copyVersion: await writeSkillDraft(tx, folder, {
          audit,
          editorId,
          files: changed,
          recordAuditEvent,
          text,
        }),
        files,
      });
    default:
      folder.published.publication satisfies never;
      return panic("Unknown skill publication");
  }
};

const differs = <T>(next: T | undefined, published: T): next is T =>
  next !== undefined && !Bun.deepEquals(next, published);

/** The draft's columns after `text`: only what differs from the published. */
const nextDraftFields = (
  published: SkillRow,
  current: SkillDraftFields,
  text: SkillTextChanges,
): SkillDraftFields => {
  const next: SkillDraftFields = { ...current, ...text };
  const { command, compatibility, description, invocation } = next;
  const { license, metadata, name, slug, version } = next;
  return {
    ...(differs(command, published.command) ? { command } : {}),
    ...(differs(compatibility, published.compatibility)
      ? { compatibility }
      : {}),
    ...(differs(description, published.description) ? { description } : {}),
    ...(differs(invocation, published.invocation) ? { invocation } : {}),
    ...(differs(license, published.license) ? { license } : {}),
    ...(differs(metadata, published.metadata) ? { metadata } : {}),
    ...(differs(name, published.name)
      ? { name, ...(slug === undefined ? {} : { slug }) }
      : {}),
    ...(differs(version, published.version) ? { version } : {}),
  };
};

const nextDraftBody = (
  published: SkillRow,
  draft: SkillDraftRow | null,
  body: string | undefined,
): Pick<SkillDraftRow, "baseBodySha256" | "body"> => {
  if (body === undefined) {
    return {
      baseBodySha256: draft?.baseBodySha256 ?? null,
      body: draft?.body ?? null,
    };
  }
  return body === published.body
    ? { baseBodySha256: null, body: null }
    : {
        // Kept from the first change on: only then does it tell whether the
        // published text moved under the draft.
        baseBodySha256: draft?.baseBodySha256 ?? sha256Hex(published.body),
        body,
      };
};

type WriteSkillDraftOptions = AuditedWrite & {
  editorId: SafeId<"user">;
  /** Every changed file of the draft after the edit. */
  files: readonly DraftFile[];
  text: SkillTextChanges;
};

const writeSkillDraft = async (
  tx: Transaction,
  {
    copyVersion,
    draft,
    draftFiles,
    published,
    publishedFiles,
  }: WorkingSkillFolder,
  { audit, editorId, files, recordAuditEvent, text }: WriteSkillDraftOptions,
): Promise<string> => {
  const fields = nextDraftFields(published, draft?.fields ?? {}, text);
  const instructions = nextDraftBody(published, draft, text.body);
  const textChanged =
    instructions.body !== (draft?.body ?? null) ||
    !Bun.deepEquals(fields, draft?.fields ?? {});
  const before = new Map(draftFiles.map((file) => [file.id, file]));
  const isWritten = (file: DraftFile) => {
    const old = before.get(file.id);
    return (
      file.text.type === "written" ||
      (file.text.type === "published" &&
        (old?.path !== file.path || old.text.type !== "published"))
    );
  };
  const moved = files.flatMap(({ id, path, text: fileText }) =>
    fileText.type === "stored" && path !== null && before.get(id)?.path !== path
      ? [{ id, path }]
      : [],
  );
  const kept = new Set(files.map(({ id }) => id));
  const dropped = draftFiles.flatMap(({ id }) => (kept.has(id) ? [] : [id]));
  const written = files.filter(isWritten);
  if (
    !textChanged &&
    written.length === 0 &&
    moved.length === 0 &&
    dropped.length === 0
  ) {
    return copyVersion;
  }

  const { organizationId } = published;
  const skillId = published.id;
  const row = {
    ...instructions,
    contentHash: hashSkillContent({
      ...published,
      ...fields,
      body: instructions.body ?? published.body,
      resources: [...workingSkillFiles(publishedFiles, files).values()].map(
        ({ digest, path }) => ({
          contentSha256: digest,
          path,
        }),
      ),
    }),
    fields,
    textUpdatedBy: textChanged ? editorId : (draft?.textUpdatedBy ?? null),
  };
  const [stored] = await tx
    .insert(agentSkillDrafts)
    .values({ ...row, organizationId, skillId })
    .onConflictDoUpdate({ target: agentSkillDrafts.skillId, set: row })
    .returning({ copyWrites: agentSkillDrafts.copyWrites });

  if (dropped.length > 0) {
    await tx
      .delete(agentSkillDraftFiles)
      .where(
        and(
          eq(agentSkillDraftFiles.skillId, skillId),
          inArray(agentSkillDraftFiles.id, dropped),
        ),
      );
  }
  const rowsOf = (rows: readonly DraftFile[]) =>
    rows.map(({ id, path, resourceId, text: fileText }) => ({
      ...storedTextColumns(fileText),
      id,
      organizationId,
      path,
      resourceId,
      skillId,
      updatedBy: editorId,
    }));
  const replaceRow = {
    target: agentSkillDraftFiles.id,
    set: {
      ...EXCLUDED_TEXT_COLUMNS,
      path: sql`excluded.path`,
      updatedBy: sql`excluded.updated_by`,
    },
  };
  // Removed files give up their paths before another file takes one.
  const removed = rowsOf(written.filter(({ path }) => path === null));
  if (removed.length > 0) {
    await tx
      .insert(agentSkillDraftFiles)
      .values(removed)
      .onConflictDoUpdate(replaceRow);
  }
  if (moved.length > 0) {
    await tx
      .update(agentSkillDraftFiles)
      .set({
        path: sqlCaseFragment({
          branches: moved.map(({ id, path }) => sql`when ${id} then ${path}`),
          fallback: sql`${agentSkillDraftFiles.path}`,
          operand: sql`${agentSkillDraftFiles.id}`,
        }),
        updatedBy: editorId,
      })
      .where(
        inArray(
          agentSkillDraftFiles.id,
          moved.map(({ id }) => id),
        ),
      );
  }
  const placed = rowsOf(written.filter(({ path }) => path !== null));
  if (placed.length > 0) {
    await tx
      .insert(agentSkillDraftFiles)
      .values(placed)
      .onConflictDoUpdate(replaceRow);
  }
  await recordAuditEvent(tx, {
    ...audit,
    resourceType: AUDIT_RESOURCE_TYPE.AGENT_SKILL,
    resourceId: skillId,
    metadata: { ...audit.metadata, savedTo: "draft" },
  });
  return workingCopyVersion({
    draftWrites: stored?.copyWrites ?? panic("A saved draft has a row"),
    skillWrites: published.copyWrites,
  });
};

const NO_ORIGINAL = {
  originalMediaType: null,
  originalS3Key: null,
  originalSha256: null,
  originalSizeBytes: null,
} as const;

/** The text columns of a draft row whose text is not stored yet. */
const storedTextColumns = (text: DraftFile["text"]) => {
  switch (text.type) {
    case "published":
      return { ...NO_ORIGINAL, content: null, sizeBytes: null };
    case "written":
      return writtenTextColumns(text.file);
    case "stored":
      return panic("A stored text is not written again");
    default:
      text satisfies never;
      return panic("Unknown text of a draft file");
  }
};

const writtenTextColumns = ({
  content,
  original,
  sizeBytes,
}: SkillFileWrite) => ({
  ...(original === null ? NO_ORIGINAL : originalColumns(original)),
  content,
  sizeBytes,
});

const EXCLUDED_TEXT_COLUMNS = {
  content: sql`excluded.content`,
  originalMediaType: sql`excluded.original_media_type`,
  originalS3Key: sql`excluded.original_s3_key`,
  originalSha256: sql`excluded.original_sha256`,
  originalSizeBytes: sql`excluded.original_size_bytes`,
  sizeBytes: sql`excluded.size_bytes`,
};

const citationRecheckDelta = (
  previous: SkillRow["citationReview"],
  next: SkillRow["citationReview"],
) => {
  const confirmed = (state: SkillRow["citationReview"]) =>
    state?.anchors.filter((a) => a.checkedAt !== null).length ?? 0;
  const before = confirmed(previous);
  const after = confirmed(next);
  return before === after ? null : { old: before, new: after };
};

type WritePublishedFolderOptions = AuditedWrite & {
  editorId: SafeId<"user">;
  /** Every file that differs from the published folder. */
  files: readonly DraftFile[];
  prepared: PreparedCitations | undefined;
  /** What publishing sets besides the content. */
  release?: Partial<Pick<SkillRow, "enabled" | "publication">> | undefined;
  /** Only the columns that differ from the published ones. */
  text: SkillTextChanges;
};

/**
 * Write the rows everybody reads. Files keep their ids, which other records
 * refer to, and a file the draft added is stored under the id its editors
 * already saw. Answers how many writes the skill's text and files have had.
 */
export const writePublishedFolder = async (
  tx: Transaction,
  { published, publishedFiles }: WorkingSkillFolder,
  {
    audit,
    editorId,
    files,
    prepared,
    recordAuditEvent,
    release,
    text,
  }: WritePublishedFolderOptions,
): Promise<number> => {
  if (
    files.length === 0 &&
    release === undefined &&
    Object.keys(text).length === 0
  ) {
    return published.copyWrites;
  }
  const skillId = published.id;
  const { organizationId } = published;
  const inSkill = eq(agentSkillResources.skillId, skillId);

  const removed = files.flatMap(({ path, resourceId }) =>
    path === null && resourceId !== null ? [resourceId] : [],
  );
  if (removed.length > 0) {
    await tx
      .delete(agentSkillResources)
      .where(and(inSkill, inArray(agentSkillResources.id, removed)));
  }

  const pathById = new Map(publishedFiles.map(({ id, path }) => [id, path]));
  const moved = files.flatMap(({ path, resourceId }) =>
    path !== null && resourceId !== null && pathById.get(resourceId) !== path
      ? [{ id: resourceId, path }]
      : [],
  );
  const inMoved = and(
    inSkill,
    inArray(
      agentSkillResources.id,
      moved.map(({ id }) => id),
    ),
  );
  // Paths are unique row by row, so files that trade places step aside first.
  const leaving = new Set(moved.map(({ id }) => pathById.get(id)));
  if (moved.some(({ path }) => leaving.has(path))) {
    await tx
      .update(agentSkillResources)
      .set({ path: sql`${agentSkillResources.id}::text` })
      .where(inMoved);
  }
  if (moved.length > 0) {
    await tx
      .update(agentSkillResources)
      .set({
        path: sqlCaseFragment({
          branches: moved.map(({ id, path }) => sql`when ${id} then ${path}`),
          fallback: sql`${agentSkillResources.path}`,
          operand: sql`${agentSkillResources.id}`,
        }),
      })
      .where(inMoved);
  }

  if (files.some((file) => file.text.type === "stored")) {
    await tx
      .update(agentSkillResources)
      .set({
        content: sql`${agentSkillDraftFiles.content}`,
        originalMediaType: sql`${agentSkillDraftFiles.originalMediaType}`,
        originalS3Key: sql`${agentSkillDraftFiles.originalS3Key}`,
        originalSha256: sql`${agentSkillDraftFiles.originalSha256}`,
        originalSizeBytes: sql`${agentSkillDraftFiles.originalSizeBytes}`,
        sizeBytes: sql`${agentSkillDraftFiles.sizeBytes}`,
      })
      .from(agentSkillDraftFiles)
      .where(
        and(
          inSkill,
          eq(agentSkillDraftFiles.resourceId, agentSkillResources.id),
          isNotNull(agentSkillDraftFiles.content),
        ),
      );
    await tx.execute(sql`
      INSERT INTO agent_skill_resources (
        id, organization_id, skill_id, path, content, size_bytes,
        original_s3_key, original_sha256, original_size_bytes, original_media_type
      )
      SELECT id, organization_id, skill_id, path, content, size_bytes,
        original_s3_key, original_sha256, original_size_bytes, original_media_type
      FROM agent_skill_draft_files
      WHERE skill_id = ${skillId} AND resource_id IS NULL
    `);
  }
  const written = files.flatMap((file) =>
    file.text.type === "written" && file.path !== null
      ? [
          {
            ...writtenTextColumns(file.text.file),
            id: file.resourceId ?? file.id,
            organizationId,
            path: file.path,
            skillId,
          },
        ]
      : [],
  );
  if (written.length > 0) {
    await tx.insert(agentSkillResources).values(written).onConflictDoUpdate({
      target: agentSkillResources.id,
      set: EXCLUDED_TEXT_COLUMNS,
    });
  }

  // The hash covers the row and its files and goes out in the same write:
  // the revision trigger snapshots whatever hash the row carries.
  const contentHash = await skillContentHashAfter(tx, { patch: text, skillId });
  const promoted =
    published.citationReview?.pending?.hash === contentHash
      ? publishCitationReview(published.citationReview, contentHash)
      : null;
  const delta = promoted
    ? citationRecheckDelta(published.citationReview, promoted)
    : null;
  const [row] = await tx
    .update(agentSkills)
    .set({
      ...text,
      ...release,
      contentHash,
      ...(promoted ? { citationReview: promoted } : {}),
      copyWrites: sql`${agentSkills.copyWrites} + 1`,
      updatedBy: editorId,
    })
    .where(eq(agentSkills.id, skillId))
    .returning({ copyWrites: agentSkills.copyWrites });
  if (text.body !== undefined) {
    if (prepared?.body !== text.body) {
      return panic("Published instructions need their citations prepared");
    }
    await rewriteSkillCitations(tx, { organizationId, prepared, skillId });
  }
  await recordAuditEvent(tx, {
    ...audit,
    ...(delta ? { changes: { ...audit.changes, citationRecheck: delta } } : {}),
    resourceType: AUDIT_RESOURCE_TYPE.AGENT_SKILL,
    resourceId: skillId,
  });
  return row?.copyWrites ?? panic("Locked skill disappeared during a write");
};

// Save positions for readers who cannot read the author's build. Only
// use the exact checked copy. A failed lookup leaves the independently
// reconciled decisions intact and the new references open.
const locateRecheckedCitations = async (
  tx: Transaction,
  build: Pick<typeof skillBuilds.$inferSelect, "checks" | "checkBasis">,
  {
    review,
    previous,
  }: {
    review: NonNullable<SkillRow["citationReview"]>;
    previous: NonNullable<SkillRow["citationReview"]>;
  },
  ids: {
    skillId: SafeId<"agentSkill">;
    organizationId: SafeId<"organization">;
  },
) => {
  if (!build.checkBasis) {
    return review;
  }
  const folder = await readSkillFolder(tx, { ...ids, state: "draft" });
  if (folder.isErr()) {
    return review;
  }
  const { published, skill } = folder.value;
  const state =
    published.contentHash === build.checkBasis ? "published" : "draft";
  const copy = state === "published" ? published : skill;
  if (copy.contentHash !== build.checkBasis) {
    return review;
  }
  const files = await readSkillFolderFiles(tx, { ...ids, state });
  if (files.isErr()) {
    return state === "draft"
      ? stageCitationReview(previous, review, copy.contentHash)
      : review;
  }
  const matched = publishedCitations(
    review,
    anchorCitations(
      build.checks,
      [{ path: SKILL_BUILD_ENTRY_FILE, content: copy.body }, ...files.value],
      review.basis,
      review.reviewerId,
    ),
  );
  return state === "draft"
    ? stageCitationReview(previous, matched, copy.contentHash)
    : matched;
};

/** Keep the linked skill's check timestamp in Postgres, including its microseconds. */
export const writeSkillCheckSummary = async (
  tx: Transaction,
  build: Pick<
    typeof skillBuilds.$inferSelect,
    "id" | "skillId" | "checkedAt" | "checkBasis" | "checks"
  >,
  {
    editor,
    event,
    partial = false,
  }: {
    partial?: boolean;
    editor: { userId: SafeId<"user">; organizationId: SafeId<"organization"> };
    event: Parameters<AuditRecorder>[1];
  },
  recordAuditEvent: AuditRecorder,
) => {
  if (build.skillId !== null) {
    const cleared = build.checkedAt === null;
    // Serialize with a manual decision. A partial pass must not advance
    // the whole-skill check date or replace a different build's summary.
    const { rows } = await withAggregateRowQuery({
      aggregate: "agentSkill",
      id: { id: build.skillId, organizationId: editor.organizationId },
      mode: "update",
      select: (lockTx) =>
        lockTx
          .select({
            id: agentSkills.id,
            organizationId: agentSkills.organizationId,
            review: agentSkills.citationReview,
            buildId: agentSkills.citationsCheckedBuildId,
          })
          .from(agentSkills),
      tx,
    });
    const [existing] = rows;
    const previous = existing?.review;
    if (partial && (!previous || existing.buildId !== build.id || cleared)) {
      await recordAuditEvent(tx, event);
      return;
    }
    const retained =
      previous && build.checkedAt && previous.reviewerId === editor.userId
        ? recheckCitations(
            previous,
            build.checks,
            reviewBasis(build.id, build.checkedAt, build.checkBasis),
          )
        : null;
    const review =
      retained && previous
        ? await locateRecheckedCitations(
            tx,
            build,
            { review: retained, previous },
            {
              skillId: build.skillId,
              organizationId: editor.organizationId,
            },
          )
        : null;
    const written = await tx
      .update(agentSkills)
      .set({
        updatedBy: editor.userId,
        citationReview: review,
        citationsCheckedAt: sql`${skillBuilds.checkedAt}`,
        citationsCheckedHash: cleared ? null : build.checkBasis,
        citationsCheckedBuildId: cleared ? null : build.id,
      })
      .from(skillBuilds)
      .where(
        and(
          eq(skillBuilds.id, build.id),
          eq(agentSkills.id, build.skillId),
          eq(agentSkills.organizationId, editor.organizationId),
          cleared
            ? eq(agentSkills.citationsCheckedBuildId, build.id)
            : sql`coalesce(${agentSkills.citationsCheckedAt}, '-infinity'::timestamptz) <= ${skillBuilds.checkedAt}`,
        ),
      )
      .returning({ id: agentSkills.id });
    if (previous && written.length > 0) {
      const delta = citationRecheckDelta(previous, review);
      if (delta) {
        await recordAuditEvent(tx, {
          action: AUDIT_ACTION.UPDATE,
          resourceType: AUDIT_RESOURCE_TYPE.AGENT_SKILL,
          resourceId: build.skillId,
          changes: { citationRecheck: delta },
        });
      }
    }
  }
  // A check and its summary are one audited change to the same skill.
  await recordAuditEvent(tx, event);
};

/** One confirmed citation, under the parent lock. No quotation in the event. */
export const writeCitationReview = async (
  tx: Transaction,
  skill: SkillRow,
  {
    review,
    key,
    old,
    checkedAt,
  }: {
    review: NonNullable<SkillRow["citationReview"]>;
    key: string;
    old: string | null;
    checkedAt: string | null;
  },
  recordAuditEvent: AuditRecorder,
) => {
  await tx
    .update(agentSkills)
    .set({ citationReview: review, updatedBy: review.reviewerId })
    .where(
      and(
        eq(agentSkills.organizationId, skill.organizationId),
        eq(agentSkills.id, skill.id),
      ),
    );
  await recordAuditEvent(tx, {
    action: AUDIT_ACTION.UPDATE,
    resourceType: AUDIT_RESOURCE_TYPE.AGENT_SKILL,
    resourceId: skill.id,
    changes: {
      citationCheck: { old: { key, checkedAt: old }, new: { key, checkedAt } },
    },
  });
};

/** The caller holds the folder and capacity locks. The trigger's initial
 * grants and the person's selections become visible at the same commit. */
export const sharePublishedSkill = async (
  tx: Transaction,
  skill: SkillRow,
  recordAuditEvent: AuditRecorder,
) => {
  await tx
    .update(agentSkills)
    // A window that still shows Only me must refresh before it can save.
    .set({
      scope: "team",
      updatedBy: skill.userId,
      copyWrites: sql`${agentSkills.copyWrites} + 1`,
    })
    .where(
      and(
        eq(agentSkills.organizationId, skill.organizationId),
        eq(agentSkills.id, skill.id),
        eq(agentSkills.scope, "private"),
      ),
    );
  await recordAuditEvent(tx, {
    action: AUDIT_ACTION.UPDATE,
    resourceType: AUDIT_RESOURCE_TYPE.AGENT_SKILL,
    resourceId: skill.id,
    changes: { scope: { old: "private", new: "team" } },
  });
};
