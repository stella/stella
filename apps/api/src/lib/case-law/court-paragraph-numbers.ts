import { inArray } from "drizzle-orm";

import { courtParagraphNumbersByAnchor } from "@stll/legal-ast/court-paragraph-number";
import type { Block } from "@stll/legal-ast/document-ast";

import { publishedCaseLawDecisions } from "@/api/db/schema";
import { corpusStorageMode } from "@/api/env-base";
import type { SafeId } from "@/api/lib/branded-types";
import { caseLawPublicReadDb } from "@/api/lib/case-law-public-read-db";
import type { CaseLawPublicReadDb } from "@/api/lib/case-law-public-read-db";
import { readDecisionAnalysisAst } from "@/api/lib/case-law/decision-analysis";
import { decisionTextAvailabilitySelection } from "@/api/lib/case-law/decision-text-availability";
import { withRedistributableDecisions } from "@/api/lib/case-law/public-subject";
import { pgTimestampCursorValue } from "@/api/lib/db-pagination";
import { readCorpusTombstones } from "@/api/lib/legal-search/corpus-reads";

/** Court numbers by the anchor each numbered block is cited by. */
export type CourtParagraphNumbersByDecision = ReadonlyMap<
  SafeId<"caseLawDecision">,
  ReadonlyMap<string, number>
>;

/**
 * The most decisions one call resolves. A turn cites a handful; the bound
 * keeps a text stuffed with links from turning one answer into a corpus scan.
 */
export const COURT_PARAGRAPH_NUMBER_DECISIONS_MAX = 16;

/** Each decision's blocks, by the decision they belong to. */
export type DecisionBlocksByDecision = ReadonlyMap<
  SafeId<"caseLawDecision">,
  readonly Block[]
>;

type LoadDecisionBlocksOptions = {
  caseLawDb?: CaseLawPublicReadDb | undefined;
  decisionIds: readonly SafeId<"caseLawDecision">[];
};

/**
 * The blocks of the named decisions, through the public corpus gate: one
 * statement decides which decisions the public may read and fetches their
 * document pointers. A decision that is missing, restricted, absorbed, or
 * over the bound, or whose document holds no AST, is absent from the result.
 */
export const loadDecisionBlocks = async ({
  caseLawDb = caseLawPublicReadDb,
  decisionIds,
}: LoadDecisionBlocksOptions): Promise<DecisionBlocksByDecision> => {
  const ids = [...new Set(decisionIds)].slice(
    0,
    COURT_PARAGRAPH_NUMBER_DECISIONS_MAX,
  );
  if (ids.length === 0) {
    return new Map();
  }
  const rows = await withRedistributableDecisions(
    caseLawDb,
    "search",
    ids,
    async (subjects) => {
      const [first] = subjects;
      return first === undefined
        ? []
        : await first.tx
            .select({
              id: publishedCaseLawDecisions.id,
              astS3Key: publishedCaseLawDecisions.astS3Key,
              contentHash: publishedCaseLawDecisions.contentHash,
              documentAst: publishedCaseLawDecisions.documentAst,
              versionTimestamp: pgTimestampCursorValue(
                publishedCaseLawDecisions.updatedAt,
              ),
              ...decisionTextAvailabilitySelection(publishedCaseLawDecisions),
            })
            .from(publishedCaseLawDecisions)
            .where(
              inArray(
                publishedCaseLawDecisions.id,
                subjects.map((subject) => subject.id),
              ),
            );
    },
  );
  // Outside the gate's transaction: the documents live in object storage. A
  // read that fails rejects the whole lookup; the caller decides what a
  // failed lookup costs.
  const entries = await Promise.all(
    rows.map(async (row) => {
      const ast = await readDecisionAnalysisAst(row, {
        storageMode: corpusStorageMode(),
        readTombstones: readCorpusTombstones,
      });
      return ast === null ? null : ([row.id, ast.blocks] as const);
    }),
  );
  return new Map(entries.filter((entry) => entry !== null));
};

/**
 * The court paragraph numbers of the named decisions (`loadDecisionBlocks`),
 * keeping only the numbered blocks' anchors of each document. An absent
 * decision reads as "no number".
 */
export const loadCourtParagraphNumbers = async (
  options: LoadDecisionBlocksOptions,
): Promise<CourtParagraphNumbersByDecision> =>
  new Map(
    [...(await loadDecisionBlocks(options))].map(([id, blocks]) => [
      id,
      courtParagraphNumbersByAnchor(blocks),
    ]),
  );
