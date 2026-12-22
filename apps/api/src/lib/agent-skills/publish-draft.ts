import { panic, Result } from "better-result";
import { and, asc, eq, inArray, sql } from "drizzle-orm";

import {
  SKILL_DRAFT_CONFLICT_CODE,
  SKILL_NAME_TAKEN_CODE,
  SKILL_NOTHING_TO_PUBLISH_CODE,
} from "@stll/api-contract";
import { sha256Hex } from "@stll/sha256/bun";

import { member, user } from "@/api/db/auth-schema";
import {
  agentSkillDraftFiles,
  agentSkillDrafts,
  agentSkillProposals,
  agentSkillResources,
  billingGuidelineFiles,
  type SkillDraftFields,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { auditedSkillBody } from "@/api/lib/agent-skills/audited-body";
import type { prepareSkillCitations } from "@/api/lib/agent-skills/citations";
import { workingCopyVersion } from "@/api/lib/agent-skills/copy-version";
import type { DraftFile } from "@/api/lib/agent-skills/draft-files";
import type {
  SkillDraftRow,
  SkillFolder,
} from "@/api/lib/agent-skills/skill-folder";
import {
  hasPendingChanges,
  type WorkingSkillFolder,
  writePublishedFolder,
} from "@/api/lib/agent-skills/skill-folder-write";
import { FIRST_PUBLICATION_USE } from "@/api/lib/agent-skills/skill-publication";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  type AuditRecorder,
} from "@/api/lib/audit-log";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";

/**
 * What to do with instructions that were also published by someone else (an
 * accepted proposal, a scheduled law change) since the draft changed them.
 */
export const SKILL_DRAFT_CONFLICT_CHOICES = ["refuse", "keep_draft"] as const;
export type SkillDraftConflictChoice =
  (typeof SKILL_DRAFT_CONFLICT_CHOICES)[number];

const instructionsConflict = (
  draft: Pick<SkillDraftRow, "baseBodySha256">,
  publishedBody: string,
): boolean =>
  draft.baseBodySha256 !== null &&
  draft.baseBodySha256 !== sha256Hex(publishedBody);

/** A unique index refused the skill's slug or its slash command. */
export const skillNameTaken = (command: string | null) =>
  new HandlerError({
    status: 409,
    code: SKILL_NAME_TAKEN_CODE,
    message:
      command === null
        ? "A skill with the same name already exists"
        : `A skill with the same name or the command "/${command}" already exists`,
  });

/**
 * Published files whose path a draft file took without naming them, as their
 * removals: the editors see only the draft's file there.
 */
const replacedFiles = ({
  draftFiles,
  files,
  publishedFiles,
}: WorkingSkillFolder): DraftFile[] => {
  const named = new Set(draftFiles.map(({ resourceId }) => resourceId));
  return publishedFiles.flatMap(({ id, path }) =>
    named.has(id) || files.get(path)?.id === id
      ? []
      : [
          {
            id: createSafeId<"agentSkillResource">(),
            path: null,
            resourceId: id,
            text: { type: "published" },
          },
        ],
  );
};

type PublishSkillOptions = {
  recordAuditEvent: AuditRecorder;
  editorId: SafeId<"user">;
  onConflict: SkillDraftConflictChoice;
  prepared: Awaited<ReturnType<typeof prepareSkillCitations>> | undefined;
};

/**
 * Make what the skill's editors see what everybody gets, in one transaction.
 * `folder` is locked and is the copy the person reviewed. Answers the version
 * of the copy everybody has now.
 */
export const publishSkillFolder = async (
  tx: Transaction,
  folder: WorkingSkillFolder,
  { editorId, onConflict, prepared, recordAuditEvent }: PublishSkillOptions,
): Promise<Result<string, HandlerError>> => {
  const { draft, draftFiles, published } = folder;
  const audit = {
    action: AUDIT_ACTION.UPDATE,
    changes: {
      publication: { old: published.publication, new: "published" },
      ...(draft === null || draft.body === null
        ? {}
        : {
            body: {
              old: auditedSkillBody(published.body),
              new: auditedSkillBody(draft.body),
            },
          }),
    },
    metadata: {
      slug: published.slug,
      event: "publish",
      fields: Object.keys(draft?.fields ?? {}),
      changedFiles: draftFiles.length,
    },
  };
  if (published.publication === "unpublished") {
    const skillWrites = await writePublishedFolder(tx, folder, {
      audit,
      editorId,
      files: [],
      prepared: undefined,
      recordAuditEvent,
      release: FIRST_PUBLICATION_USE,
      text: {},
    });
    return Result.ok(
      workingCopyVersion({ draftWrites: draft?.copyWrites ?? 0, skillWrites }),
    );
  }
  if (draft === null || !hasPendingChanges(folder)) {
    return Result.err(
      new HandlerError({
        status: 409,
        code: SKILL_NOTHING_TO_PUBLISH_CODE,
        message: "This skill has no unpublished changes.",
      }),
    );
  }
  if (onConflict === "refuse" && instructionsConflict(draft, published.body)) {
    return Result.err(
      new HandlerError({
        status: 409,
        code: SKILL_DRAFT_CONFLICT_CODE,
        message:
          "The published instructions changed after this draft changed them. Compare both, then publish the draft's or take the published ones.",
      }),
    );
  }
  // Each publication is its own entry in the history of the instructions,
  // however soon it follows another by the same person.
  await tx.execute(sql`SET LOCAL app.agent_skill_revision_mode = 'isolated'`);
  const copyWrites = await writePublishedFolder(tx, folder, {
    audit,
    editorId,
    files: [...draftFiles, ...replacedFiles(folder)],
    prepared,
    recordAuditEvent,
    text: {
      ...draft.fields,
      ...(draft.body === null ? {} : { body: draft.body }),
    },
  });
  return Result.ok(
    await emptySkillDraft(
      tx,
      { ...folder, published: { ...published, copyWrites } },
      { event: "draft_published", recordAuditEvent },
    ),
  );
};

/**
 * Drop every unpublished change. The row stays and counts this write, so an
 * editor still open on the old draft is told instead of restoring it. The
 * hash goes, so a chat that read the draft loads the skill again.
 */
export const emptySkillDraft = async (
  tx: Transaction,
  { draft, draftFiles, published }: WorkingSkillFolder,
  {
    event,
    recordAuditEvent,
  }: {
    event: "draft_discarded" | "draft_published";
    recordAuditEvent: AuditRecorder;
  },
): Promise<string> => {
  await tx
    .delete(agentSkillDraftFiles)
    .where(eq(agentSkillDraftFiles.skillId, published.id));
  const [emptied] = await tx
    .update(agentSkillDrafts)
    .set({
      baseBodySha256: null,
      body: null,
      contentHash: null,
      fields: {},
      textUpdatedBy: null,
    })
    .where(eq(agentSkillDrafts.skillId, published.id))
    .returning({ copyWrites: agentSkillDrafts.copyWrites });
  await recordAuditEvent(tx, {
    action: AUDIT_ACTION.DELETE,
    resourceType: AUDIT_RESOURCE_TYPE.AGENT_SKILL,
    resourceId: published.id,
    changes: {
      draft: {
        old: {
          changedFiles: draftFiles.length,
          fields: Object.keys(draft?.fields ?? {}),
          instructionsChanged: draft !== null && draft.body !== null,
        },
        new: null,
      },
    },
    metadata: { slug: published.slug, event },
  });
  return workingCopyVersion({
    draftWrites: emptied?.copyWrites ?? panic("An emptied draft had a row"),
    skillWrites: published.copyWrites,
  });
};

/** How a file of the draft differs from the published folder. */
export const SKILL_DRAFT_FILE_CHANGES = [
  "added",
  "changed",
  "deleted",
  "renamed",
] as const;
type SkillDraftFileChange = (typeof SKILL_DRAFT_FILE_CHANGES)[number];

type SkillDraftFileSummary = {
  change: SkillDraftFileChange;
  /** Who last changed it in the draft; one of the summary's `editors`. */
  editorId: string | null;
  /** Where the file is, or was for a deleted one. */
  path: string;
  /** Where a renamed file is published. */
  publishedPath: string | null;
  /** The draft replaces the file's text, whether or not it also moves it. */
  textChanged: boolean;
  /** The billing guidelines name this file and lose it with a deletion. */
  usedByBilling: boolean;
};

export const fileChangeOf = ({
  content,
  path,
  publishedPath,
}: {
  content: boolean;
  path: string | null;
  publishedPath: string | null;
}): SkillDraftFileChange | null => {
  if (path === null) {
    return "deleted";
  }
  if (publishedPath === null) {
    return "added";
  }
  if (path !== publishedPath) {
    return "renamed";
  }
  // Without a text of its own the file moved, and was published there since.
  return content ? "changed" : null;
};

/** The details a draft can change, in the order a review shows them. */
const NAMED_DRAFT_FIELDS = {
  name: true,
  slug: true,
  description: true,
  command: true,
  invocation: true,
  version: true,
  license: true,
  compatibility: true,
  metadata: true,
} as const satisfies Record<keyof SkillDraftFields, true>;

type NamedDraftField = keyof typeof NAMED_DRAFT_FIELDS;

/** Every detail a publish can change, as one copy of the skill has it. */
const skillDetailsOf = (row: SkillFolder["skill"]) =>
  ({
    name: row.name,
    slug: row.slug,
    description: row.description,
    command: row.command,
    invocation: row.invocation,
    version: row.version,
    license: row.license,
    compatibility: row.compatibility,
    metadata: row.metadata,
  }) satisfies Record<NamedDraftField, unknown>;

/** Those details as published and as publishing the draft would leave them. */
export const comparedSkillDetails = ({
  draft,
  published,
  skill,
}: SkillFolder) => ({
  // The draft's copy keeps the published slug until it is published.
  after: skillDetailsOf({
    ...skill,
    slug: draft?.fields.slug ?? published.slug,
  }),
  before: skillDetailsOf(published),
});

const isNamedDraftField = (field: string): field is NamedDraftField =>
  Object.hasOwn(NAMED_DRAFT_FIELDS, field);

/** What publishing a skill's draft would change, or null when nothing. */
export const readSkillDraftSummary = async (
  tx: Transaction,
  { draft, published }: Pick<SkillFolder, "draft" | "published">,
) => {
  if (draft === null) {
    return null;
  }
  const rows = await tx
    .select({
      billing: sql<boolean>`EXISTS (SELECT 1 FROM ${billingGuidelineFiles} WHERE ${billingGuidelineFiles.resourceId} = ${agentSkillDraftFiles.resourceId})`,
      content: sql<boolean>`${agentSkillDraftFiles.content} IS NOT NULL`,
      id: agentSkillDraftFiles.id,
      path: agentSkillDraftFiles.path,
      publishedPath: agentSkillResources.path,
      updatedBy: agentSkillDraftFiles.updatedBy,
    })
    .from(agentSkillDraftFiles)
    .leftJoin(
      agentSkillResources,
      eq(agentSkillResources.id, agentSkillDraftFiles.resourceId),
    )
    .where(eq(agentSkillDraftFiles.skillId, published.id))
    .orderBy(asc(agentSkillDraftFiles.path), asc(agentSkillDraftFiles.id))
    // Per file at most one row for its published file and one of its own.
    .limit(LIMITS.agentSkillResourcesPerSkill * 2);
  const files = rows.flatMap(
    ({
      billing,
      content,
      path,
      publishedPath,
      updatedBy,
    }): SkillDraftFileSummary[] => {
      const change = fileChangeOf({ content, path, publishedPath });
      return change === null
        ? []
        : [
            {
              change,
              editorId: updatedBy,
              path:
                path ??
                publishedPath ??
                panic("A deleted draft file was published"),
              publishedPath: change === "renamed" ? publishedPath : null,
              textChanged: content,
              usedByBilling: billing,
            },
          ];
    },
  );
  const instructionsChanged = draft.body !== null;
  const scheduled = instructionsChanged
    ? await tx.$count(
        agentSkillProposals,
        and(
          eq(agentSkillProposals.skillId, published.id),
          eq(agentSkillProposals.status, "scheduled"),
        ),
      )
    : 0;
  const editorIds = new Set(
    [draft.textUpdatedBy, ...rows.map(({ updatedBy }) => updatedBy)].filter(
      (id) => id !== null,
    ),
  );
  const editors =
    editorIds.size === 0
      ? []
      : await tx
          .select({ id: user.id, image: user.image, name: user.name })
          .from(member)
          .innerJoin(user, eq(user.id, member.userId))
          .where(
            and(
              eq(member.organizationId, published.organizationId),
              inArray(member.userId, [...editorIds]),
            ),
          )
          .orderBy(asc(user.name), asc(user.id))
          .limit(editorIds.size);
  return {
    /** The published instructions moved on since the draft changed them. */
    conflict: instructionsConflict(draft, published.body),
    /** The members whose changes these are. */
    editors,
    fields: Object.keys(NAMED_DRAFT_FIELDS)
      .filter(isNamedDraftField)
      .filter((field) => draft.fields[field] !== undefined),
    files,
    instructionsChanged,
    /** Publishing changed instructions sends a scheduled change back. */
    scheduledChange: scheduled > 0,
    /** Who last changed the instructions or the details in the draft. */
    textEditorId: draft.textUpdatedBy,
    updatedAt: draft.updatedAt,
  };
};
