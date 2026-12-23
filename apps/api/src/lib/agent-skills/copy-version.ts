import { eq, sql } from "drizzle-orm";
import * as v from "valibot";

import {
  agentSkillDraftFiles,
  agentSkillDrafts,
  agentSkills,
} from "@/api/db/schema";
import { enforceWritePrecondition } from "@/api/lib/write-contract/write-contract";

/**
 * Names the copy of a skill a read returned: its text and its files. Clients
 * hand it back unchanged and read nothing from it.
 *
 * Editors work on one copy: the published skill with its draft laid over it.
 * The database counts the writes to both rows (`copy_writes`), and the two
 * counts together name that copy, so every save, publication and discard
 * makes another one and none ever returns. While nothing is unpublished, a
 * reader of the published skill reads the same copy and may save over it.
 * While something is, they get a value no write to the text accepts.
 */
type SkillCopyCounts = { draftWrites: number; skillWrites: number };

export const workingCopyVersion = ({
  draftWrites,
  skillWrites,
}: SkillCopyCounts): string =>
  `working-${String(skillWrites)}.${String(draftWrites)}`;

export const publishedCopyVersion = ({
  pending,
  ...counts
}: SkillCopyCounts & { pending: boolean }): string =>
  pending
    ? `published-${String(counts.skillWrites)}`
    : workingCopyVersion(counts);

/** What `publishedCopyVersion` needs, for a query over `agent_skills`. */
export const publishedCopyColumns = () => ({
  draftWrites: sql<number>`COALESCE((
    SELECT ${agentSkillDrafts.copyWrites} FROM ${agentSkillDrafts}
    WHERE ${eq(agentSkillDrafts.skillId, agentSkills.id)}
  ), 0)`.mapWith(Number),
  pending: sql<boolean>`CASE
    WHEN EXISTS (
      SELECT 1 FROM ${agentSkillDrafts}
      WHERE ${agentSkillDrafts.skillId} = ${agentSkills.id}
        AND (${agentSkillDrafts.body} IS NOT NULL OR ${agentSkillDrafts.fields} <> '{}'::jsonb)
    ) THEN true
    ELSE EXISTS (
      SELECT 1 FROM ${agentSkillDraftFiles}
      WHERE ${agentSkillDraftFiles.skillId} = ${agentSkills.id}
    )
  END`,
  skillWrites: agentSkills.copyWrites,
});

export const COPY_VERSION_MAX_CHARS = 64;

/** The `copyVersion` of the read or write the caller's text is based on. */
export const expectedCopyVersionSchema = v.pipe(
  v.string(),
  v.minLength(1),
  v.maxLength(COPY_VERSION_MAX_CHARS),
);

export const skillConflict = (
  storedRevision: string,
  expectedRevision: string,
) =>
  enforceWritePrecondition({
    type: "revision",
    field: "expectedCopyVersion",
    storedRevision,
    expectedRevision,
    resource: "Skill",
    recovery: "editor",
  });
