import { panic } from "better-result";
import { and, eq } from "drizzle-orm";

import { chunk } from "@stll/concurrency/chunk";
import { sha256Hex } from "@stll/sha256/bun";

import { agentSkillCitations } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { locateLawCitations } from "@/api/handlers/legal-resolve/law";
import { resolveStatuteExpression } from "@/api/handlers/legislation/by-eli";
import { readSkillProvision } from "@/api/lib/agent-skills/law-history";
import { loadLatestSkillRevision } from "@/api/lib/agent-skills/revisions";
import type { SafeId } from "@/api/lib/branded-types";
import {
  legislationPublicReadDb,
  type LegislationReadDb,
} from "@/api/lib/legislation-public-read-db";
import { logger } from "@/api/lib/observability/logger";

type Target = NonNullable<
  ReturnType<typeof locateLawCitations>[number]["target"]
>;

const readCitation = async (
  { asOf, country, eli, anchor, provision }: Target,
  legislationDb: LegislationReadDb,
) => {
  const expression = await resolveStatuteExpression(
    { eli, asOf },
    legislationDb,
    "search",
  );
  if (expression.type !== "expression") {
    return null;
  }
  const documentId = expression.id;
  const reading = await readSkillProvision({
    documentId,
    anchor,
    legislationDb,
  });
  if (reading === null) {
    return null;
  }
  const identity = { country, eli: reading.eli, anchor, provision, documentId };
  return reading.versionValidFrom === null
    ? {
        ...identity,
        kind: "undated" as const,
        appliedVersion: null,
        snapshotText: reading.text,
        snapshotHash: sha256Hex(reading.text),
      }
    : {
        ...identity,
        kind: "dated" as const,
        appliedVersion: reading.versionValidFrom,
        snapshotText: null,
        snapshotHash: null,
      };
};

type Citation = NonNullable<Awaited<ReturnType<typeof readCitation>>>;
type PreparedCitations = {
  body: string;
  rows: (Citation & { passage: string })[];
  unresolved: number;
};

/** Read object storage before locking the skill. Repeated mentions share one reading. */
export const prepareSkillCitations = async (
  body: string,
  legislationDb: LegislationReadDb = legislationPublicReadDb,
): Promise<PreparedCitations> => {
  const readings = new Map<string, Citation | null>();
  const result: PreparedCitations = { body, rows: [], unresolved: 0 };
  for (const [index, line] of body.split("\n").entries()) {
    for (const { start, target } of locateLawCitations(line)) {
      if (target === undefined) {
        result.unresolved += 1;
        continue;
      }
      const key = JSON.stringify([
        target.country,
        target.eli,
        target.anchor,
        target.asOf,
      ]);
      let reading = readings.get(key);
      if (reading === undefined) {
        reading = await readCitation(target, legislationDb);
        readings.set(key, reading);
      }
      if (reading === null) {
        result.unresolved += 1;
        continue;
      }
      result.rows.push({
        ...reading,
        passage: `L${String(index + 1)}:${String(start + 1)}`,
      });
    }
  }
  return result;
};

// Even a dense 80k-character body must stay below Postgres's bind limit.
const CITATIONS_PER_INSERT = 500;

type RewriteOptions = {
  organizationId: SafeId<"organization">;
  skillId: SafeId<"agentSkill">;
  prepared: PreparedCitations;
  operation?: "create" | "replace";
};

/** The AFTER trigger may coalesce a save into the last revision, keeping its id. */
export const rewriteSkillCitations = async (
  tx: Transaction,
  { organizationId, skillId, prepared, operation = "replace" }: RewriteOptions,
) => {
  // audit: skip - the enclosing skill mutation audits this derived projection.
  if (operation === "replace") {
    await tx
      .delete(agentSkillCitations)
      .where(
        and(
          eq(agentSkillCitations.organizationId, organizationId),
          eq(agentSkillCitations.skillId, skillId),
        ),
      );
  }
  if (prepared.rows.length > 0) {
    const revision = await loadLatestSkillRevision(tx, {
      organizationId,
      skillId,
    });
    if (revision === undefined || revision.body !== prepared.body) {
      panic("Skill citations require the revision of the prepared body");
    }
    for (const batch of chunk(prepared.rows, CITATIONS_PER_INSERT)) {
      await tx.insert(agentSkillCitations).values(
        batch.map((row) => ({
          ...row,
          organizationId,
          skillId,
          revisionId: revision.id,
        })),
      );
    }
  }
  if (prepared.unresolved > 0 || prepared.rows.length > 0) {
    const dated = prepared.rows.filter((row) => row.kind === "dated").length;
    logger.info("skill.citations_extracted", {
      dated,
      undated: prepared.rows.length - dated,
      resolved: prepared.rows.length,
      unresolved: prepared.unresolved,
    });
  }
};
