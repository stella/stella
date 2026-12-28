import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

/**
 * The kind each engine read of a search is counted as is chosen where the
 * read is made. These tests pin every such place, so a read moved to another
 * kind, or a new read that reaches the client without one, fails here rather
 * than skewing the per-kind engine time a search reports.
 */
const SOURCES = {
  search: path.resolve(
    import.meta.dir,
    "../../handlers/case-law/decisions/search.ts",
  ),
  pagination: path.resolve(import.meta.dir, "corpus-index-pagination.ts"),
} as const;

type TaggedRead = {
  /** The call the read is handed to, or the function that makes it directly. */
  site: string | undefined;
  kind: string | undefined;
  method: string | undefined;
};

const FUNCTION_START = /^\s*(?:export )?const (\w+) = (?:async|<)/u;
const HANDED_TO = /([A-Za-z_][\w.]*)\(\{\s*$/u;
/** How far above a read the call it is handed to may open. */
const HANDED_TO_REACH = 8;

/** Each `corpusEngineReads` read in source order: where, which kind, which method. */
const taggedReads = (file: string): TaggedRead[] => {
  const lines = readFileSync(file, "utf-8").split("\n");
  const reads: TaggedRead[] = [];
  for (const [index, line] of lines.entries()) {
    if (
      !line.includes("corpusEngineReads(") ||
      line.trimStart().startsWith("import")
    ) {
      continue;
    }
    const call = lines.slice(index, index + 4).join("\n");
    const handedTo = lines
      .slice(Math.max(0, index - HANDED_TO_REACH), index)
      .toReversed()
      .map((earlier) => HANDED_TO.exec(earlier)?.[1])
      .find((name) => name !== undefined);
    reads.push({
      site:
        handedTo ??
        lines
          .slice(0, index + 1)
          .toReversed()
          .map((earlier) => FUNCTION_START.exec(earlier)?.[1])
          .find((name) => name !== undefined),
      kind: /CORPUS_ENGINE_REQUEST_KIND\.(\w+)/u.exec(call)?.[1],
      method: /\)\.(search|scoredSearch|aggregateBatch|aggregate)\b/u.exec(
        call,
      )?.[1],
    });
  }
  return reads;
};

describe("the kind of each engine read a search makes", () => {
  test("the scan, highlight and scored reads of a page", () => {
    expect(taggedReads(SOURCES.pagination)).toEqual([
      { site: "search", kind: "highlight", method: "search" },
      { site: "readScanRound", kind: "scan", method: "search" },
      { site: "readScoredScanRound", kind: "scan", method: "scoredSearch" },
    ]);
  });

  test("the facet, word, coverage and count reads of a search", () => {
    expect(taggedReads(SOURCES.search)).toEqual([
      {
        site: "caseLawFacetAggregateCache.reader",
        kind: "facets",
        method: "aggregate",
      },
      {
        site: "readDecisionsCitingKey",
        kind: "coverage",
        method: "aggregateBatch",
      },
      {
        site: "readRankedTermDecisionCounts",
        kind: "counts",
        method: "aggregateBatch",
      },
      {
        site: "readWordsAtCopies",
        kind: "pageWords",
        method: "aggregateBatch",
      },
      {
        site: "readRankedPageWords",
        kind: "pageWords",
        method: "aggregateBatch",
      },
      {
        site: "readWordsAtCopies",
        kind: "coverage",
        method: "aggregateBatch",
      },
      {
        site: "readTermDecisionCounts",
        kind: "counts",
        method: "aggregateBatch",
      },
    ]);
  });

  test.each(Object.entries(SOURCES))(
    "no read in %s reaches the client without a kind",
    (_name, file) => {
      expect(readFileSync(file, "utf-8")).not.toContain(
        "getCorpusIndexClient(",
      );
    },
  );
});
