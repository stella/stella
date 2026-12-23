import type { PGlite } from "@electric-sql/pglite";
import { panic } from "better-result";
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Logger } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import {
  servableSitemapShardFileFormats,
  SITEMAP_SHARD_BUILDS,
  SITEMAP_SHARD_RENDER_SOURCES,
  sitemapShardFileFormat,
} from "@/api/lib/case-law/sitemap-shard-file";
import type {
  SitemapShardBuild,
  SitemapShardBuilds,
} from "@/api/lib/case-law/sitemap-shard-file";
import { renderSitemapShardBody } from "@/api/lib/case-law/sitemap-shard-render";
import { isRecord } from "@/api/lib/type-guards";
import {
  observeSitemapShardRenders,
  sitemapShardBuildOf,
} from "@/api/tests/helpers/sitemap-shard-evidence";
import type {
  ObservedShardRender,
  SitemapEvidenceShard,
  SitemapShardObservation,
} from "@/api/tests/helpers/sitemap-shard-evidence";
import { createTestPglite } from "@/api/tests/pglite-test-db";

/** An embedded Postgres is not fast, and each render reads thousands of rows. */
const DB_TEST_TIMEOUT_MS = 120_000;
const RECORD_FILE = "src/lib/case-law/sitemap-shard-file.ts";

let client: PGlite;

const openDatabase = (logger: Logger) => drizzle({ client, logger });

// timeout: build the complete migration schema in embedded PostgreSQL once.
beforeAll(async () => {
  client = await createTestPglite();
}, DB_TEST_TIMEOUT_MS);
afterAll(async () => await client.close());

const observationOf = (
  observations: readonly SitemapShardObservation[] | undefined,
  shard: SitemapEvidenceShard,
) =>
  observations?.find((observation) => observation.shard === shard) ??
  panic(`The shard ${shard} was observed`);

const buildLiteral = ({ renderSourceSha256, evidence }: SitemapShardBuild) =>
  `{
    renderSourceSha256:
      "${renderSourceSha256}",
    evidence: {
      listingSources:
        "${evidence.listingSources}",
      statements:
        "${evidence.statements}",
      answers:
        "${evidence.answers}",
      method:
        "${evidence.method}",
    },
  }`;

/** The parts of the evidence two builds differ in. */
const evidenceDifferences = (
  left: SitemapShardBuild["evidence"],
  right: SitemapShardBuild["evidence"],
): string[] =>
  (["listingSources", "statements", "answers", "method"] as const).filter(
    (part) => left[part] !== right[part],
  );

/**
 * What an author has to record for the build `seen`, or null when `builds`
 * states it: the values, and the two cases to choose between.
 */
const missingRecord = (
  builds: SitemapShardBuilds,
  seen: SitemapShardBuild,
): string | null => {
  const { recorded, renderSourceSha256 } = builds;
  if (
    renderSourceSha256 === seen.renderSourceSha256 &&
    Bun.deepEquals(recorded, seen, true)
  ) {
    return null;
  }
  const differences = evidenceDifferences(recorded.evidence, seen.evidence);
  const values = `Record in ${RECORD_FILE}:
  SITEMAP_SHARD_RENDER_SOURCE_SHA256 =
    "${seen.renderSourceSha256}"
  SITEMAP_SHARD_BUILDS.recorded: ${buildLiteral(seen)}`;
  if (recorded.renderSourceSha256 === seen.renderSourceSha256) {
    return `What the sitemap shard render was seen to list and answer changed (${differences.join(", ") || "recorded for other sources"}), but its sources did not.
If a module outside SITEMAP_SHARD_RENDER_SOURCES decides what changed, add it to SITEMAP_SHARD_LISTING_SOURCES first: the stored format then follows it.
${values}
and empty SITEMAP_SHARD_BUILDS.predecessors: evidence is comparable only under the same fixture and recorder.`;
  }
  return `The code that decides a stored sitemap file's content changed (${SITEMAP_SHARD_RENDER_SOURCES.join(", ")}).
${values}
Then choose the case:
1. The same decisions are listed and the same answer is given, as after a refactor of sitemap-shard-render.ts. ${
    differences.length === 0
      ? `Move the previous entry to SITEMAP_SHARD_BUILDS.predecessors, unchanged: ${buildLiteral(recorded)}
   Its stored files are then served while their successors are rendered.`
      : `Not this change: its evidence differs in ${differences.join(", ")}.`
  }
2. What is listed or answered changed: empty SITEMAP_SHARD_BUILDS.predecessors. Each shard is then read live until its file is rendered again. Recording the new values alone reads the previous build's files live too.
The evidence is as strong as its fixture: if the change adds a condition that no decision in src/tests/helpers/sitemap-shard-evidence.ts reaches, add one there first, which makes this case 2.
A predecessor's evidence is what was recorded while that build was current: never edit it or take it again.`;
};

// timeout: renders the fixture's shards once on an embedded Postgres.
test(
  "the recorded build is what this code lists and answers",
  async () => {
    const [observations] = await observeSitemapShardRenders(openDatabase, [
      { render: renderSitemapShardBody },
    ]);
    const seen = await sitemapShardBuildOf(
      observations ?? panic("The render was observed"),
    );
    const missing = missingRecord(SITEMAP_SHARD_BUILDS, seen);
    if (missing !== null) {
      throw new Error(missing);
    }
    expect(SITEMAP_SHARD_BUILDS.recorded).toEqual(seen);
  },
  DB_TEST_TIMEOUT_MS,
);

test("every recorded predecessor answers as this build does", () => {
  const { predecessors, recorded, renderSourceSha256 } = SITEMAP_SHARD_BUILDS;
  for (const { evidence, renderSourceSha256: earlier } of predecessors) {
    const differences = evidenceDifferences(evidence, recorded.evidence);
    if (differences.length > 0) {
      throw new Error(
        `The predecessor ${earlier} differs from this build in ${differences.join(", ")}, so its files are never served: remove it from SITEMAP_SHARD_BUILDS.predecessors in ${RECORD_FILE}.`,
      );
    }
  }
  expect(servableSitemapShardFileFormats(SITEMAP_SHARD_BUILDS)).toEqual(
    [
      renderSourceSha256,
      ...predecessors.map((build) => build.renderSourceSha256),
    ].map(sitemapShardFileFormat),
  );
});

// Equal evidence copied onto an older source hash would pass the test above.
// Whoever adds that comparison replaces this test with it.
test("no predecessor is recorded before one is compared with main's record", () => {
  const { predecessors } = SITEMAP_SHARD_BUILDS;
  if (predecessors.length > 0) {
    throw new Error(
      `SITEMAP_SHARD_BUILDS.predecessors in ${RECORD_FILE} is not empty, but nothing checks yet that a predecessor is the entry main recorded while that build was current. Add that comparison with the merge base first, in place of this test, then record the predecessor. Until then empty the list: each shard is read live until its file is rendered again.`,
    );
  }
});

test("a change to the render asks its author for the case, with the values to record", () => {
  const { recorded } = SITEMAP_SHARD_BUILDS;
  const next = { ...recorded, renderSourceSha256: "a".repeat(64) };
  const refactor = missingRecord(SITEMAP_SHARD_BUILDS, next);
  expect(refactor).toContain(
    `SITEMAP_SHARD_RENDER_SOURCE_SHA256 =\n    "${next.renderSourceSha256}"`,
  );
  expect(refactor).toContain(
    `SITEMAP_SHARD_BUILDS.recorded: ${buildLiteral(next)}`,
  );
  expect(refactor).toContain(`unchanged: ${buildLiteral(recorded)}`);
  expect(refactor).toContain("1. The same decisions are listed");
  expect(refactor).toContain("2. What is listed or answered changed: empty");
  expect(refactor).toContain("never edit it or take it again");

  // Other evidence leaves only the second case.
  const other = missingRecord(SITEMAP_SHARD_BUILDS, {
    ...next,
    evidence: { ...next.evidence, answers: "b".repeat(64) },
  });
  expect(other).toContain("Not this change: its evidence differs in answers.");
  expect(other).toContain("b".repeat(64));
  expect(other).not.toContain(buildLiteral(recorded));

  // The same sources seen to answer otherwise is not a refactor either.
  expect(
    missingRecord(SITEMAP_SHARD_BUILDS, {
      ...recorded,
      evidence: { ...recorded.evidence, method: "c".repeat(64) },
    }),
  ).toContain("(method), but its sources did not");
  expect(missingRecord(SITEMAP_SHARD_BUILDS, recorded)).toBeNull();
});

/** The languages of `GROUP_PAST_ITS_CAP`, in the fixture, but its last two. */
const CAPPED_LANGUAGES =
  "bg cs da de el en es et fi fr ga hr hu is it lt lv mk mt nl no pl pt ro sk sl sq sr sv";

// timeout: renders one of the fixture's shards on an embedded Postgres.
test(
  "the fixture's months list each public document once, with its languages",
  async () => {
    const [observations] = await observeSitemapShardRenders(openDatabase, [
      { render: renderSitemapShardBody, only: ["month", "emptied"] },
    ]);
    const listed = (shard: SitemapEvidenceShard) => {
      const { answer } = observationOf(observations, shard);
      return answer.type === "body"
        ? answer.body.items
        : panic(`The shard ${shard} answers ${answer.type}`);
    };
    // Each decision by its position in the fixture. Not listed: 20, a second
    // version in one language; 21 to 24 and 28 to 31, versions that are not
    // public or are another country's; 32 to 36, decisions of the same kinds.
    expect(
      listed("month").map(({ id, languageAlternates }) => [
        Number(id.slice(-12)),
        languageAlternates.map(({ language }) => language).join(" "),
      ]),
    ).toEqual([
      [1, ""],
      [103, ""],
      [5, "cs de en"],
      [8, "cs en en_US PL  sk "],
      [14, "cs en"],
      [17, ""],
      [19, ""],
      [25, ""],
      [26, "cs en"],
      [37, `${CAPPED_LANGUAGES} tr`],
      [68, CAPPED_LANGUAGES],
      [107, "az-cy-ir ces en-boont es-419"],
      [99, ""],
      [100, ""],
      [101, ""],
      [102, ""],
      [2, ""],
    ]);
    expect(listed("emptied")).toEqual([]);
  },
  DB_TEST_TIMEOUT_MS,
);

const RENDER = "sitemap-shard-render";
const READ_BOUNDED = "read-bounded";
const EDITED_MODULES = {
  [RENDER]: "@/api/lib/case-law/sitemap-shard-render",
  [READ_BOUNDED]: "@/api/lib/db/read-bounded",
} as const;

const OBSERVED_PARTS = ["statements", "answer"] as const;

type RenderEdit = {
  /** What the edited copy of the render no longer does. */
  without: string;
  module: keyof typeof EDITED_MODULES;
  /** Text the module holds exactly once, and what the copy holds instead. */
  from: string;
  to: string;
  /** The fixture's shard that shows it. */
  shard: SitemapEvidenceShard;
  /**
   * Every part of the observation it changes. A step that only spares a read
   * changes the statements alone: the versions it leaves unread are in one
   * language, so none is listed.
   */
  shows: readonly (typeof OBSERVED_PARTS)[number][];
};

/**
 * The language segment pattern with one part loosened or tightened. Two kinds
 * of change are not here, as no stored language shows them
 * (`LONGEST_SUBTAG_LANGUAGE`): a subtag limit of five to seven characters, and
 * one above eight.
 */
const LANGUAGE_SEGMENT_EDITS = [
  ["the refusal of a one-letter tag", "/^[a-z]{1,3}(?:-[a-z0-9]{2,8})*$/u"],
  ["the refusal of a four-letter tag", "/^[a-z]{2,4}(?:-[a-z0-9]{2,8})*$/u"],
  ["tags of two letters", "/^[a-z]{3}(?:-[a-z0-9]{2,8})*$/u"],
  ["tags of three letters", "/^[a-z]{2}(?:-[a-z0-9]{2,8})*$/u"],
  ["the refusal of a digit in a tag", "/^[a-z0-9]{2,3}(?:-[a-z0-9]{2,8})*$/u"],
  [
    "the refusal of letters outside a to z",
    String.raw`/^\p{L}{2,3}(?:-[a-z0-9]{2,8})*$/u`,
  ],
  ["the pattern's letter case", "/^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/iu"],
  [
    "the refusal of a one-character subtag",
    "/^[a-z]{2,3}(?:-[a-z0-9]{1,8})*$/u",
  ],
  ["subtags of two characters", "/^[a-z]{2,3}(?:-[a-z0-9]{3,8})*$/u"],
  ["subtags of five characters", "/^[a-z]{2,3}(?:-[a-z0-9]{2,4})*$/u"],
  ["digits in a subtag", "/^[a-z]{2,3}(?:-[a-z]{2,8})*$/u"],
  ["letters in a subtag", "/^[a-z]{2,3}(?:-[0-9]{2,8})*$/u"],
  ["the refusal of punctuation in a subtag", "/^[a-z]{2,3}(?:-[^-]{2,8})*$/u"],
  ["a second subtag", "/^[a-z]{2,3}(?:-[a-z0-9]{2,8})?$/u"],
  ["a tag with no subtag", "/^[a-z]{2,3}(?:-[a-z0-9]{2,8})+$/u"],
  ["the start of the pattern", "/[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/u"],
  ["the end of the pattern", "/^[a-z]{2,3}(?:-[a-z0-9]{2,8})*/u"],
] as const;

/**
 * Every condition by which the render, or the read helper under it, leaves out
 * a decision or a language version or refuses a shard. An edit whose text is
 * gone fails: restate it for the code that replaced it, so the fixture is
 * shown to reach that code too.
 */
const EDITS: readonly RenderEdit[] = [
  {
    without: "the refusal of a language that is no segment",
    module: RENDER,
    from: "!LANGUAGE_SEGMENT_REGEX.test(alternate.languageSegment)",
    to: "false",
    shard: "month",
    shows: ["answer"],
  },
  {
    without: "the refusal of a single alternate",
    module: RENDER,
    from: "alternates.length > 1",
    to: "alternates.length > 0",
    shard: "month",
    shows: ["answer"],
  },
  {
    without: "one version per language segment",
    module: RENDER,
    from: ".where(eq(versions.segmentRank, 1))",
    to: "",
    shard: "month",
    shows: ["statements", "answer"],
  },
  {
    without: "the cap on a group's languages",
    module: READ_BOUNDED,
    from: "if (count > cap) {\n      overflowed.add(key);",
    to: "if (count < 0) {\n      overflowed.add(key);",
    shard: "month",
    shows: ["answer"],
  },
  {
    without: "the last language under a group's cap",
    module: READ_BOUNDED,
    from: "if (count > cap) {\n      overflowed.add(key);",
    to: "if (count >= cap) {\n      overflowed.add(key);",
    shard: "month",
    shows: ["answer"],
  },
  {
    without: "the sources' redistribution, for alternates",
    module: RENDER,
    from: `sql\`\${SITEMAP_ALTERNATE_GROUP}.key\`,\n        ),\n        redistributableCaseLawSource,`,
    to: `sql\`\${SITEMAP_ALTERNATE_GROUP}.key\`,\n        ),`,
    shard: "month",
    shows: ["statements", "answer"],
  },
  {
    without: "the shard's country, for alternates",
    module: RENDER,
    from: "eq(publishedCaseLawDecisions.country, country),",
    to: "",
    shard: "month",
    shows: ["statements", "answer"],
  },
  {
    without: "the sources' redistribution, for listed decisions",
    module: RENDER,
    from: "redistributableCaseLawSource,\n        sitemapDocumentRepresentativeFor(publishedCaseLawDecisions),",
    to: "sitemapDocumentRepresentativeFor(publishedCaseLawDecisions),",
    shard: "month",
    shows: ["statements", "answer"],
  },
  {
    without: "one listed version per document",
    module: RENDER,
    from: "redistributableCaseLawSource,\n        sitemapDocumentRepresentativeFor(publishedCaseLawDecisions),",
    to: "redistributableCaseLawSource,",
    shard: "month",
    shows: ["statements", "answer"],
  },
  {
    without: "the shard's country, for listed decisions",
    module: RENDER,
    from: "eq(publishedCaseLawDecisions.country, country.toUpperCase()),",
    to: "",
    shard: "month",
    shows: ["statements", "answer"],
  },
  {
    without: "the month's start",
    module: RENDER,
    from: `sql\`\${key} >= \${range.start}::date\`,`,
    to: "",
    shard: "month",
    shows: ["statements", "answer"],
  },
  {
    without: "the month's end",
    module: RENDER,
    from: `sql\`\${key} < \${range.end}::date\`,`,
    to: "",
    shard: "month",
    shows: ["statements", "answer"],
  },
  {
    without: "the undated month's own condition",
    module: RENDER,
    from: `conditions.push(sql\`\${key} = '-infinity'::date\`);`,
    to: "",
    shard: "undated",
    shows: ["statements", "answer"],
  },
  {
    without: "the shard's range",
    module: RENDER,
    from: "...sitemapRangeConditionsFor(publishedCaseLawDecisions, range),",
    to: "",
    shard: "range",
    shows: ["statements", "answer"],
  },
  {
    without: "the ceiling on a shard's count",
    module: RENDER,
    from: "shard.total > SITEMAP_RANGE_ROWS_CEILING",
    to: "shard.total < 0",
    shard: "countedPastCeiling",
    shows: ["statements", "answer"],
  },
  {
    without: "a shard that counts exactly its ceiling",
    module: RENDER,
    from: "shard.total > SITEMAP_RANGE_ROWS_CEILING",
    to: "shard.total >= SITEMAP_RANGE_ROWS_CEILING",
    shard: "atCeiling",
    shows: ["statements", "answer"],
  },
  {
    without: "the ceiling on the decisions read",
    module: READ_BOUNDED,
    from: 'if (rows.length > cap) {\n    return { type: "overflow", cap };',
    to: 'if (rows.length < 0) {\n    return { type: "overflow", cap };',
    shard: "pastCeiling",
    shows: ["answer"],
  },
  {
    without: "a read of exactly its ceiling",
    module: READ_BOUNDED,
    from: 'if (rows.length > cap) {\n    return { type: "overflow", cap };',
    to: 'if (rows.length >= cap) {\n    return { type: "overflow", cap };',
    shard: "atCeiling",
    shows: ["answer"],
  },
  {
    without: "the groups past the first batch",
    module: RENDER,
    from: "of chunkItems(\n    languageGroupKeys,\n    SITEMAP_LANGUAGE_ALTERNATE_GROUP_BATCH_SIZE,\n  )",
    to: "of [\n    languageGroupKeys.slice(0, SITEMAP_LANGUAGE_ALTERNATE_GROUP_BATCH_SIZE),\n  ]",
    shard: "batched",
    shows: ["statements", "answer"],
  },
  {
    without: "the refusal of a year and month that name no shard",
    module: RENDER,
    from: "if (year !== SITEMAP_UNDATED_YEAR || month !== SITEMAP_UNDATED_MONTH) {",
    to: "if (year === month) {",
    shard: "undatedMonth",
    shows: ["statements", "answer"],
  },
  {
    without: "the check for alternates before reading them",
    module: RENDER,
    from: ".filter((row) => row.hasLanguageAlternates)",
    to: "",
    shard: "month",
    shows: ["statements"],
  },
  {
    without: "the answer of a month left with nothing to list",
    module: RENDER,
    from: "const { rows } = read.value;",
    to: 'const { rows } = read.value;\n  if (rows.length === 0) {\n    return { type: "invalidShard" };\n  }',
    shard: "emptied",
    shows: ["answer"],
  },
  ...(LANGUAGE_SEGMENT_EDITS.map(([without, to]) => ({
    without,
    module: RENDER,
    from: "/^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/u",
    to,
    shard: "month",
    shows: ["answer"],
  })) satisfies readonly RenderEdit[]),
];

/** A module's source as JavaScript that imports what the module imports. */
const linkedModule = (
  path: string,
  source: string,
  replaced: ReadonlyMap<string, string>,
): string => {
  const directory = path.slice(0, path.lastIndexOf("/"));
  const code = new Bun.Transpiler({ loader: "ts", target: "bun" })
    .transformSync(source)
    .replaceAll(
      /\bfrom "(?<specifier>[^"]+)"/gu,
      (_match, specifier: string) =>
        `from ${JSON.stringify(
          replaced.get(specifier) ?? Bun.resolveSync(specifier, directory),
        )}`,
    );
  return `data:text/javascript;base64,${Buffer.from(code).toString("base64")}`;
};

/** The export an edited copy keeps under the render's own name. */
const isShardRender = (value: unknown): value is ObservedShardRender =>
  typeof value === "function";

/** A copy of the render with one edit, linked to this build's other modules. */
const editedRender = async (edit: RenderEdit): Promise<ObservedShardRender> => {
  const pathOf = (module: keyof typeof EDITED_MODULES) =>
    Bun.resolveSync(EDITED_MODULES[module], import.meta.dir);
  const edited = pathOf(edit.module);
  const source = await Bun.file(edited).text();
  if (source.split(edit.from).length !== 2) {
    return panic(
      `The render without ${edit.without} cannot be shown: ${edit.module} no longer holds its text once. Restate the edit for the code as it is.`,
    );
  }
  const module = linkedModule(
    edited,
    source.replace(edit.from, () => edit.to),
    new Map(),
  );
  const url =
    edit.module === RENDER
      ? module
      : linkedModule(
          pathOf(RENDER),
          await Bun.file(pathOf(RENDER)).text(),
          new Map([[EDITED_MODULES[edit.module], module]]),
        );
  const loaded: unknown = await import(url);
  const render = isRecord(loaded) ? loaded["renderSitemapShardBody"] : null;
  return isShardRender(render)
    ? render
    : panic("The edited copy exports the render");
};

// timeout: renders one of the fixture's shards per edit on an embedded Postgres.
test(
  "the fixture reaches every condition by which the render leaves something out",
  async () => {
    const [unedited, ...edited] = await observeSitemapShardRenders(
      openDatabase,
      [
        { render: renderSitemapShardBody },
        ...(await Promise.all(
          EDITS.map(async (edit) => ({
            render: await editedRender(edit),
            only: [edit.shard],
          })),
        )),
      ],
    );
    const seen = EDITS.map(({ shard, without }, index) => {
      const before = observationOf(unedited, shard);
      const after = observationOf(edited[index], shard);
      const shows = OBSERVED_PARTS.filter(
        (part) => !Bun.deepEquals(before[part], after[part], true),
      );
      return { without, shows };
    });
    expect(seen).toEqual(
      EDITS.map(({ shows, without }) => ({ without, shows: [...shows] })),
    );
  },
  DB_TEST_TIMEOUT_MS,
);
