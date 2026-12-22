import { panic } from "better-result";
import { and, eq } from "drizzle-orm";

import { chunk } from "@stll/concurrency/chunk";
import { sha256Hex } from "@stll/sha256/bun";

import { agentSkillCitations } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { locateLawCitations } from "@/api/handlers/legal-resolve/law";
import {
  type ProvisionReading,
  readSkillProvisionBatch,
} from "@/api/lib/agent-skills/law-history";
import { loadLatestSkillRevision } from "@/api/lib/agent-skills/revisions";
import type { SafeId } from "@/api/lib/branded-types";
import { resolveStatuteExpressionBatch } from "@/api/lib/legal-search/statute-expression-batch";
import {
  legislationPublicReadDb,
  type LegislationReadDb,
} from "@/api/lib/legislation-public-read-db";
import { logger } from "@/api/lib/observability/logger";

type Target = NonNullable<
  ReturnType<typeof locateLawCitations>[number]["target"]
>;

type Expression = Awaited<
  ReturnType<typeof resolveStatuteExpressionBatch>
>[number];

const readCitation = (
  { country, anchor, provision }: Target,
  { id: documentId, eli, versionValidFrom }: Expression,
  reading: ProvisionReading,
) => {
  const identity = { country, eli, anchor, provision, documentId };
  if (reading.type === "absent") {
    return null;
  }
  // A dated expression is itself the baseline. Its structure may become
  // readable on a later work change, without having to resave the skill.
  if (versionValidFrom !== null) {
    return {
      ...identity,
      kind: "dated" as const,
      appliedVersion: versionValidFrom,
      snapshotText: null,
      snapshotHash: null,
    };
  }
  // An undated source has no historical baseline to recover later.
  if (reading.type !== "found") {
    return null;
  }
  return {
    ...identity,
    kind: "undated" as const,
    appliedVersion: null,
    snapshotText: reading.text,
    snapshotHash: sha256Hex(reading.text),
  };
};

type Citation = NonNullable<ReturnType<typeof readCitation>>;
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
  const result = (await prepareSkillCitationBatch([body], legislationDb)).get(
    body,
  );
  if (!result) {
    panic("Expected prepared skill body");
  }
  return result;
};

export const prepareSkillCitationBatch = async (
  bodies: readonly string[],
  legislationDb: LegislationReadDb,
) => {
  const addresses = new Map<string, number>();
  const works: Target[] = [];
  const mentions: {
    target: Target;
    position: number;
    result: PreparedCitations;
    passage: string;
  }[] = [];
  const prepared = new Map<string, PreparedCitations>();
  for (const body of new Set(bodies)) {
    const result: PreparedCitations = { body, rows: [], unresolved: 0 };
    for (const [index, line] of body.split("\n").entries()) {
      for (const { start, target } of locateLawCitations(line)) {
        if (target === undefined) {
          result.unresolved += 1;
          continue;
        }
        const key = JSON.stringify([target.country, target.eli, target.asOf]);
        let position = addresses.get(key);
        if (position === undefined) {
          position = works.length;
          addresses.set(key, position);
          works.push(target);
        }
        mentions.push({
          target,
          result,
          position,
          passage: `L${String(index + 1)}:${String(start + 1)}`,
        });
      }
    }
    prepared.set(body, result);
  }
  if (!mentions.length) {
    return prepared;
  }
  const rows = await resolveStatuteExpressionBatch(
    works,
    legislationDb,
    "search",
  );
  const expressions = new Map(rows.map((row) => [row.position, row]));
  const documents = new Map<
    Expression["id"],
    Expression & { anchors: Set<string> }
  >();
  for (const { position, target } of mentions) {
    const row = expressions.get(position);
    if (!row) {
      continue;
    }
    const document = documents.get(row.id) ?? {
      ...row,
      anchors: new Set<string>(),
    };
    document.anchors.add(target.anchor);
    documents.set(row.id, document);
  }
  const readings = await readSkillProvisionBatch(documents, legislationDb);
  for (const { position, target, passage, result } of mentions) {
    const row = expressions.get(position);
    const reading = row && readings.get(row.id)?.get(target.anchor);
    const pin = row && reading && readCitation(target, row, reading);
    if (!pin) {
      result.unresolved += 1;
      continue;
    }
    result.rows.push({ ...pin, passage });
  }
  return prepared;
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
    await insertSkillCitationRows(
      tx,
      prepared.rows.map((row) => ({
        ...row,
        organizationId,
        skillId,
        revisionId: revision.id,
      })),
    );
  }
  logSkillCitations(prepared);
};

export const insertSkillCitationRows = async (
  tx: Transaction,
  rows: (typeof agentSkillCitations.$inferInsert)[],
) => {
  // audit: skip - revision-bound projections are derived from the audited skill body.
  for (const batch of chunk(rows, CITATIONS_PER_INSERT)) {
    await tx.insert(agentSkillCitations).values(batch);
  }
};

export const logSkillCitations = (prepared: PreparedCitations) => {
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
