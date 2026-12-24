import { and, asc, desc, eq, exists, gt, sql } from "drizzle-orm";

import type { createScriptBackfillRuntime } from "@/api/db/backfill-runtime";
import {
  agentSkillCitations as citations,
  agentSkillRevisions as revisions,
  agentSkills as skills,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import {
  insertSkillCitationRows,
  logSkillCitations,
  prepareSkillCitationBatch,
} from "@/api/lib/agent-skills/citations";
import { lockSkillsForCitationBackfill } from "@/api/lib/db/aggregate-lock";
import { readCapped } from "@/api/lib/db/read-bounded";
import type { LegislationReadDb } from "@/api/lib/legislation-public-read-db";
import { brandPersistedAgentSkillId } from "@/api/lib/safe-id-boundaries";

type Runtime = ReturnType<typeof createScriptBackfillRuntime>;

// The revision trigger can update the latest row in place, so the revision
// id alone cannot establish that the text read outside the transaction still
// belongs to this revision.
const activeSkills = (tx: Transaction) => {
  const active = tx
    .select({ id: revisions.id, body: revisions.body })
    .from(revisions)
    .where(
      and(
        eq(revisions.skillId, skills.id),
        eq(revisions.organizationId, skills.organizationId),
      ),
    )
    .orderBy(desc(revisions.revisionNumber))
    .limit(1)
    .as("active_revision");
  return tx
    .select({
      id: skills.id,
      organizationId: skills.organizationId,
      revisionId: active.id,
      body: active.body,
      pinned: exists(
        tx
          .select({ id: citations.id })
          .from(citations)
          .where(
            and(
              eq(citations.organizationId, skills.organizationId),
              eq(citations.skillId, skills.id),
              eq(citations.revisionId, active.id),
            ),
          ),
      ).mapWith(Boolean),
    })
    .from(skills)
    .innerJoinLateral(active, sql`true`);
};

export const readSkillCitationPage = async (
  tx: Transaction,
  cursor: string | null,
  size: number,
) =>
  await readCapped(
    activeSkills(tx)
      .where(
        cursor === null
          ? undefined
          : gt(skills.id, brandPersistedAgentSkillId(cursor)),
      )
      .orderBy(asc(skills.id)),
    size,
  );

type BackfillStepOptions = {
  runtime: Runtime;
  legislationDb: LegislationReadDb;
  remaining: number;
  pageSize: number;
};

/** Gate both phases. Reading a corpus AST never holds the checkpoint or skill locks. */
export const backfillSkillCitationsStep = async ({
  runtime,
  legislationDb,
  remaining,
  pageSize,
}: BackfillStepOptions) => {
  const page = await runtime.step(async ({ tx, size, cursor }) => {
    const value = await readSkillCitationPage(
      tx,
      cursor,
      Math.min(size, remaining, pageSize),
    );
    const pageSkills = value.type === "complete" ? value.rows : value.shown;
    return {
      cursor,
      done: pageSkills.length === 0,
      value: { skills: pageSkills, more: value.type === "partial" },
    };
  });
  const counts = { scanned: 0, inserted: 0, unresolved: 0, pinned: 0 };
  if (page.done) {
    return { ...page, value: counts };
  }
  const prepared = await prepareSkillCitationBatch(
    page.value.skills
      .filter((skill) => !skill.pinned)
      .map((skill) => skill.body),
    legislationDb,
  );
  return await runtime.step(async ({ tx, size, cursor }) => {
    if (cursor !== page.cursor) {
      // An overlapping pass committed first. Resume at its checkpoint.
      return { cursor, done: false, value: counts };
    }
    const batch = page.value.skills.slice(0, size);
    const locked = await lockSkillsForCitationBackfill(
      tx,
      batch.map(({ id }) => id),
    );
    // Take a fresh statement snapshot after any wait for a concurrent save.
    const current = await activeSkills(tx).where(locked.where());
    const inserts: (typeof citations.$inferInsert)[] = [];
    let last = cursor;
    for (const skill of batch) {
      const row = current.find(({ id }) => id === skill.id);
      if (row?.pinned) {
        counts.pinned += 1;
      } else if (row !== undefined) {
        const input = prepared.get(skill.body);
        if (
          row.organizationId !== skill.organizationId ||
          row.revisionId !== skill.revisionId ||
          input?.body !== row.body
        ) {
          // Re-read the changed body before advancing past this skill.
          break;
        }
        for (const pin of input.rows) {
          inserts.push({
            ...pin,
            organizationId: row.organizationId,
            skillId: row.id,
            revisionId: row.revisionId,
          });
        }
        logSkillCitations(input);
        counts.inserted += input.rows.length;
        counts.unresolved += input.unresolved;
      }
      last = skill.id;
      counts.scanned += 1;
    }
    await insertSkillCitationRows(tx, inserts);
    return {
      cursor: last,
      done:
        counts.scanned === batch.length &&
        !page.value.more &&
        batch.length === page.value.skills.length,
      value: counts,
    };
  });
};
