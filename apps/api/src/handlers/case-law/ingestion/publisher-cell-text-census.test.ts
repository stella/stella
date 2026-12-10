import { describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import nodePath from "node:path";

import { repoRelativePath } from "@stll/portable-path";

const repoRoot = nodePath.resolve(import.meta.dirname, "../../../../../..");
const OWNER = "packages/case-law-parsers/src/publisher-cell-text.ts";

/**
 * The trees that turn publisher markup into stored text: the crawl and its
 * retention projections, the roster import, and the packages the adapters and
 * parsers live in. Paths are relative to the repository root.
 */
const SCANNED_TREES = [
  "apps/api/src/handlers/case-law/ingestion",
  "apps/api/src/handlers/case-law/judges",
  "packages/case-law-adapters/src",
  "packages/case-law-ingestion-core/src",
  "packages/case-law-parsers/src",
] as const;

/**
 * Retention projections read the stored raw on their own
 * (`retention-source-independence`): they are the independent check on what
 * the parsers keep, so they spell their break handling themselves rather than
 * share the owner's. These are the ones that do.
 */
const RETENTION_BREAK_READERS = [
  "apps/api/src/handlers/case-law/ingestion/retention/sources/cz-nss.ts",
  "apps/api/src/handlers/case-law/ingestion/retention/sources/cz-us.ts",
] as const;

/**
 * Trees where `no-raw-parser-html` already rejects a raw Cheerio `.text()`;
 * the census below covers the rest of the scan. The oracle is outside that
 * rule on purpose, so it stays in the census.
 */
const RAW_TEXT_LINTED_TREES = [
  "apps/api/src/handlers/case-law/ingestion/parsers/",
  "apps/api/src/handlers/case-law/ingestion/adapters/",
  "packages/case-law-adapters/src/",
  "packages/case-law-parsers/src/",
] as const;
const RAW_TEXT_LINT_EXCLUDED = [
  "apps/api/src/handlers/case-law/ingestion/parsers/courtlistener/test-oracle.ts",
] as const;

/**
 * Cheerio's `.text()` drops a `<br>` outright and welds the words on either
 * side of it together. Outside the linted trees, these are the calls left,
 * each on markup with no `<br>` to lose. The map is the census in both
 * directions: a new call fails, and so does a removed one until its count
 * here drops with it.
 */
const READS_WITHOUT_BREAKS = {
  "apps/api/src/handlers/case-law/ingestion/parsers/courtlistener/test-oracle.ts":
    {
      calls: 1,
      reason:
        "A test word oracle reading a <pre> source, whose text carries its own line ends.",
    },
  "apps/api/src/handlers/case-law/ingestion/retention/sources/at-findok.ts": {
    calls: 2,
    reason:
      "Reads an XML text element holding escaped XHTML, then checks a body for emptiness.",
  },
  "apps/api/src/handlers/case-law/ingestion/retention/sources/cz-nss.ts": {
    calls: 1,
    reason:
      "An independent retention reader; it turns every break into a line end before reading.",
  },
  "apps/api/src/handlers/case-law/ingestion/retention/sources/cz-us.ts": {
    calls: 1,
    reason:
      "An independent retention reader; it turns every break and block end into a line end before reading.",
  },
  "apps/api/src/handlers/case-law/ingestion/retention/sources/pl-uodo.ts": {
    calls: 1,
    reason: "Reads printed elements of the publisher's XML unit tree.",
  },
  "apps/api/src/handlers/case-law/judges/import-cz-us-roster.ts": {
    calls: 2,
    reason: "Reads a justice's name from an h1 or h3 heading.",
  },
} as const satisfies Record<string, { calls: number; reason: string }>;

/** A comment is free to name `.text()`; only a call reads markup. */
const withoutComments = (source: string): string =>
  source.replaceAll(/\/\*[\s\S]*?\*\//gu, "").replaceAll(/\/\/[^\n]*/gu, "");

const TEXT_CALL = /\.text\(\)/gu;
/** `await response.text()`, `await archive.entry(path)?.text()`: a body, not markup. */
const AWAITED_BODY_READ =
  /\bawait\s+[\w$]+(?:\??\.[\w$]+|\([^()]*\))*\??\.text\(\)/gu;
/** `$("br").replaceWith(...)`, `.find("br").each(...)`: a hand-written break copy. */
const BREAK_REWRITE =
  /\(\s*["'`]br["'`]\s*\)\s*\.\s*(?:replaceWith|each|remove|after|before|text)\b/gu;

const countOf = (code: string, pattern: RegExp): number =>
  code.match(pattern)?.length ?? 0;

const markupTextCalls = (code: string): number =>
  countOf(code, TEXT_CALL) - countOf(code, AWAITED_BODY_READ);

const modulesUnder = (tree: string): readonly string[] =>
  readdirSync(nodePath.resolve(repoRoot, tree), {
    recursive: true,
    withFileTypes: true,
  })
    .filter(
      (entry) =>
        entry.isFile() &&
        /\.tsx?$/u.test(entry.name) &&
        !/\.test\.tsx?$/u.test(entry.name) &&
        !entry.parentPath.split(nodePath.sep).includes("__fixtures__"),
    )
    .map((entry) =>
      repoRelativePath(
        repoRoot,
        nodePath.resolve(entry.parentPath, entry.name),
      ),
    );

const scannedModules = SCANNED_TREES.flatMap(modulesUnder).toSorted();

const rawTextLinted = (entry: string): boolean =>
  !RAW_TEXT_LINT_EXCLUDED.some((excluded) => excluded === entry) &&
  RAW_TEXT_LINTED_TREES.some((tree) => entry.startsWith(tree));

const codeOf = async (entry: string): Promise<string> =>
  withoutComments(await Bun.file(nodePath.resolve(repoRoot, entry)).text());

describe("publisher markup is read with its line breaks", () => {
  test("the patterns match the copies they replace and spare body reads", () => {
    const copies = [
      'cell.find("br").replaceWith("\\n");',
      '$("br").replaceWith(" ");',
      "copy.find('br').each((_, br) => {});",
      '$( "br" )\n  .replaceWith(" ");',
    ];
    for (const copy of copies) {
      expect(countOf(copy, BREAK_REWRITE)).toBe(1);
    }
    // A break a walker inspects without rewriting it is not a copy.
    expect(countOf('$("br").toArray().filter(Boolean)', BREAK_REWRITE)).toBe(0);
    expect(markupTextCalls("const t = cell.text().trim();")).toBe(1);
    expect(markupTextCalls("const t = $(node).first().text();")).toBe(1);
    expect(markupTextCalls("const body = await response.text();")).toBe(0);
    expect(markupTextCalls("const x = await archive.entry(p)?.text();")).toBe(
      0,
    );
    expect(
      markupTextCalls(withoutComments("// Cheerio's .text() drops breaks")),
    ).toBe(0);
  });

  test("the scan covers the crawl, the roster import and the parser packages", () => {
    for (const entry of [
      OWNER,
      ...RETENTION_BREAK_READERS,
      "apps/api/src/handlers/case-law/ingestion/adapters/cz-us.ts",
      "apps/api/src/handlers/case-law/judges/import-cz-us-roster.ts",
      "packages/case-law-parsers/src/cz-ns-sbirka.ts",
    ]) {
      expect(scannedModules).toContain(entry);
    }
    expect(rawTextLinted("packages/case-law-parsers/src/cz-ns.ts")).toBe(true);
    expect(
      rawTextLinted(
        "apps/api/src/handlers/case-law/judges/import-cz-us-roster.ts",
      ),
    ).toBe(false);
  });

  test("only the owner and the independent retention readers rewrite breaks", async () => {
    const rewriting: string[] = [];
    for (const entry of scannedModules) {
      if (entry !== OWNER && countOf(await codeOf(entry), BREAK_REWRITE) > 0) {
        rewriting.push(entry);
      }
    }
    expect(rewriting).toEqual([...RETENTION_BREAK_READERS]);
  });

  test("every .text() call outside the linted trees reads markup with no breaks", async () => {
    const census: Record<string, number> = {};
    for (const entry of scannedModules.filter(
      (module) => !rawTextLinted(module),
    )) {
      const calls = markupTextCalls(await codeOf(entry));
      if (calls > 0) {
        census[entry] = calls;
      }
    }
    expect(census).toEqual(
      Object.fromEntries(
        Object.entries(READS_WITHOUT_BREAKS).map(([entry, { calls }]) => [
          entry,
          calls,
        ]),
      ),
    );
  });
});
