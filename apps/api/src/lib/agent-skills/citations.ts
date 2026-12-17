import { panic } from "better-result";
import { and, eq } from "drizzle-orm";

import { chunk } from "@stll/concurrency/chunk";
import { sha256Hex } from "@stll/sha256/bun";

import { agentSkillCitations } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { locateLawCitations } from "@/api/handlers/legal-resolve/law";
import { resolveStatuteExpressionBatch } from "@/api/handlers/legislation/by-eli";
import {
  type ProvisionReading,
  readSkillProvisionBatch,
} from "@/api/lib/agent-skills/law-history";
import { loadLatestSkillRevision } from "@/api/lib/agent-skills/revisions";
import type { SafeId } from "@/api/lib/branded-types";
import { VERSION_CHANGE_COMPARISON_BATCH_MAX } from "@/api/lib/legal-search/legislation-version-blocks";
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

type CitationWork = Pick<Target, "country" | "eli" | "asOf"> & {
  position: number;
  anchors: Set<string>;
};

// Preserve the first-seen work order so repeated mentions share a single
// expression and each distinct provision is decoded once.
const addCitation = (
  works: Map<string, CitationWork>,
  { country, eli, asOf, anchor }: Target,
) => {
  const key = JSON.stringify([country, eli, asOf]);
  const work = works.get(key) ?? {
    country,
    eli,
    asOf,
    position: works.size,
    anchors: new Set<string>(),
  };
  work.anchors.add(anchor);
  works.set(key, work);
  return work.position;
};

const resolveCitationWorks = async (
  works: readonly CitationWork[],
  legislationDb: LegislationReadDb,
) => {
  const rows = await resolveStatuteExpressionBatch(
    works,
    legislationDb,
    "search",
  );
  const documents = new Map<
    Expression["id"],
    Expression & { anchors: Set<string> }
  >();
  for (const row of rows) {
    const work = works.at(row.position) ?? panic("Unknown citation work");
    const document = documents.get(row.id) ?? {
      ...row,
      anchors: new Set<string>(),
    };
    for (const anchor of work.anchors) {
      document.anchors.add(anchor);
    }
    documents.set(row.id, document);
  }
  return {
    expressions: new Map(rows.map((row) => [row.position, row])),
    documents,
  };
};

// The two admitted profiles use § and forms of článek / článok.
export const SKILL_FILE_CITATION_MARKER = /§|[Čč][Ll]/u;

/**
 * Context files carry no revision pins. Resolve their extracted text with
 * the same exact-anchor rules as the instructions, retaining only a bounded
 * batch of corpus documents while the caller checks their wording.
 *
 * @yields The documents and anchors of one batch of distinct works.
 */
export async function* skillFileCitationBatches(
  resources: readonly { content: string }[],
  legislationDb: LegislationReadDb,
) {
  const works = new Map<string, CitationWork>();
  for (const { content } of resources) {
    for (const [line] of content.matchAll(/[^\n]+/gu)) {
      if (!SKILL_FILE_CITATION_MARKER.test(line)) {
        continue;
      }
      for (const { target } of locateLawCitations(line)) {
        if (target !== undefined) {
          addCitation(works, target);
        }
      }
    }
  }
  for (const batch of chunk(
    [...works.values()],
    VERSION_CHANGE_COMPARISON_BATCH_MAX,
  )) {
    const { documents } = await resolveCitationWorks(batch, legislationDb);
    yield documents;
  }
}

export const prepareSkillCitationBatch = async (
  bodies: readonly string[],
  legislationDb: LegislationReadDb,
) => {
  const works = new Map<string, CitationWork>();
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
        const position = addCitation(works, target);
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
  const { expressions, documents } = await resolveCitationWorks(
    [...works.values()],
    legislationDb,
  );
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
