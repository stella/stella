import { Result } from "better-result";
import { and, eq, inArray, sql } from "drizzle-orm";

import { chunk } from "@stll/concurrency/chunk";
import { stripUnicodeMarks } from "@stll/text-normalize";

import type { SafeDb } from "@/api/db/safe-db-types";
import {
  agentSkillCitations as citations,
  agentSkillResources as files,
  legislationDocuments as statutes,
} from "@/api/db/schema";
import {
  SKILL_FILE_CITATION_MARKER,
  skillFileCitationBatches,
} from "@/api/lib/agent-skills/citations";
import { readSkillProvisionBatch } from "@/api/lib/agent-skills/law-history";
import type { SafeId } from "@/api/lib/branded-types";
import { redistributableLegislationVersionFor } from "@/api/lib/legal-search/legislation-redistribution";
import {
  type LegislationVersionAstRow,
  VERSION_CHANGE_COMPARISON_BATCH_MAX,
  versionAstColumns,
} from "@/api/lib/legal-search/legislation-version-blocks";
import {
  legislationPublicReadDb,
  type LegislationReadDb,
} from "@/api/lib/legislation-public-read-db";
import { LIMITS } from "@/api/lib/limits";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";

const UNAVAILABLE = failureSink({
  event: "skills.deadline_suggestion_unavailable",
  expected: [],
});

// The citation resolver admits Czech and Slovak provisions. Look for an
// express time limit or a bounded period, including numbers written out
// ("do patnácti dnů"). A year, a duration alone or a date of entry into
// force is insufficient. This is a suggestion, never a calculated due date.
const TIME_LIMIT =
  /\b(?:lhut(?:a|y|e|u|ou|am|ach|ami)?|lehot(?:a|y|e|u|ou|am|ach|ami)?|najneskor|nejpozdeji|bez (?:zbytecneho|zbytocneho) odkladu|deadlines?|time limit)\b/u;
const PERIOD =
  /\b(?:do|behem|v priebehu|within) (?:[a-z0-9]+ ){0,4}(?:hodin|dne|dna|dnu|dni|tydne|tydnu|tyzdna|tyzdnov|mesice|mesicu|mesiaca|mesiacov|roku|let|rokov|hours?|days?|weeks?|months?|years?)\b/u;

export const provisionMentionsDeadline = (wording: string): boolean => {
  const text = stripUnicodeMarks(wording, {
    form: "NFD",
    markClass: "combining",
  })
    .toLowerCase()
    .replace(/\s+/gu, " ");
  return TIME_LIMIT.test(text) || PERIOD.test(text);
};

type DocumentId = SafeId<"legislationDocument">;
type CitationDocument = LegislationVersionAstRow & {
  country: string;
  anchors: Set<string>;
};

type Suggestion = "deadline" | "unavailable" | null;

const checkDocuments = async (
  documents: Map<DocumentId, CitationDocument>,
  legislationDb: LegislationReadDb,
): Promise<Suggestion> => {
  const readings = await readSkillProvisionBatch(documents, legislationDb);
  let result: Suggestion = null;
  for (const anchors of readings.values()) {
    for (const reading of anchors.values()) {
      if (reading.type === "unreadable" || reading.type === "no-blocks") {
        result = "unavailable";
      }
      if (reading.type === "found" && provisionMentionsDeadline(reading.text)) {
        return "deadline";
      }
    }
  }
  return result;
};

type Sources = {
  pins: {
    documentId: DocumentId;
    anchor: string;
    snapshotText: string | null;
  }[];
  resources: { content: string }[];
};

const checkSources = async (
  { pins, resources }: Sources,
  legislationDb: LegislationReadDb,
): Promise<Suggestion> => {
  const pinned = new Map<DocumentId, Set<string>>();
  for (const { documentId, anchor, snapshotText } of pins) {
    if (snapshotText !== null) {
      if (provisionMentionsDeadline(snapshotText)) {
        return "deadline";
      }
      continue;
    }
    const anchors = pinned.get(documentId) ?? new Set<string>();
    anchors.add(anchor);
    pinned.set(documentId, anchors);
  }

  // A file and the body may name the same document. Decode it only once,
  // and cap how many entire statute ASTs a request retains at a time.
  let result: Suggestion = null;
  for await (const documents of skillFileCitationBatches(
    resources,
    legislationDb,
  )) {
    for (const [id, document] of documents) {
      const anchors = pinned.get(id);
      if (!anchors) {
        continue;
      }
      for (const anchor of anchors) {
        document.anchors.add(anchor);
      }
      pinned.delete(id);
    }
    result = (await checkDocuments(documents, legislationDb)) ?? result;
    if (result === "deadline") {
      return result;
    }
  }

  for (const ids of chunk(
    [...pinned.keys()],
    VERSION_CHANGE_COMPARISON_BATCH_MAX,
  )) {
    const rows = await legislationDb(
      async (tx) =>
        await tx
          .select({ ...versionAstColumns(), country: statutes.country })
          .from(statutes)
          .where(
            and(
              inArray(statutes.id, ids),
              redistributableLegislationVersionFor("search"),
            ),
          )
          .limit(ids.length),
    );
    const documents = new Map<DocumentId, CitationDocument>();
    for (const row of rows) {
      const anchors = pinned.get(row.id);
      if (anchors !== undefined) {
        documents.set(row.id, { ...row, anchors });
      }
    }
    if (documents.size < ids.length) {
      result = "unavailable";
    }
    result = (await checkDocuments(documents, legislationDb)) ?? result;
    if (result === "deadline") {
      return result;
    }
  }
  return result;
};

type DeadlineSuggestionOptions = {
  safeDb: SafeDb;
  organizationId: SafeId<"organization">;
  skillId: SafeId<"agentSkill">;
  legislationDb?: LegislationReadDb;
};

/** Read only after authorizing the Access page. Never hold a tenant
 * transaction while fetching a public corpus object. */
export const readSkillDeadlineSuggestion = async ({
  safeDb,
  organizationId,
  skillId,
  legislationDb = legislationPublicReadDb,
}: DeadlineSuggestionOptions): Promise<Suggestion> => {
  const sources = await safeDb(async (tx) => ({
    pins: await tx
      .selectDistinctOn([citations.documentId, citations.anchor], {
        documentId: citations.documentId,
        anchor: citations.anchor,
        snapshotText: citations.snapshotText,
      })
      .from(citations)
      .where(
        and(
          eq(citations.organizationId, organizationId),
          eq(citations.skillId, skillId),
        ),
      )
      .limit(LIMITS.agentSkillBodyMaxChars),
    resources: await tx
      .select({ content: files.content })
      .from(files)
      .where(
        and(
          eq(files.organizationId, organizationId),
          eq(files.skillId, skillId),
          sql`${files.content} ~ ${SKILL_FILE_CITATION_MARKER.source}`,
        ),
      )
      .limit(LIMITS.agentSkillResourcesPerSkill),
  }));
  if (sources.isErr()) {
    observeFailure(sources.error, { sink: UNAVAILABLE });
    return "unavailable";
  }
  const checked = await Result.tryPromise(
    async () => await checkSources(sources.value, legislationDb),
  );
  if (checked.isErr()) {
    observeFailure(checked.error, { sink: UNAVAILABLE });
    return "unavailable";
  }
  return checked.value;
};
