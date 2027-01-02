import { Glob } from "bun";
import { describe, expect, test } from "bun:test";
import { getTableName, is } from "drizzle-orm";
import { PgTable } from "drizzle-orm/pg-core";
import { readFile } from "node:fs/promises";
import path from "node:path";

import { publicCountriesFor } from "@stll/api-contract/public-country-capability";

import * as schema from "@/api/db/schema";
import type { StatuteRoadName } from "@/api/tests/helpers/statute-roads";

/**
 * Every module that names a table of the laws, or a projection of one, and
 * what it does there. A new module fails until it is listed: one that serves
 * a law asks whether the law may be shown and names the roads that prove it
 * (`statute-country-gate.db.test.ts`), so no new way out goes unasked,
 * whichever route, tool or job opens it.
 */

/** Modules that ask the one question themselves, and the roads they stand on. */
const SERVES = {
  "handlers/chat/chat-prompt.ts": ["chat"],
  "handlers/legal-reader/annotations/document-blocks.ts": ["agentAnnotations"],
  "handlers/legislation/amendment-addresses.ts": ["byId"],
  "handlers/legislation/by-eli.ts": ["byEli", "byOtherAddress"],
  "handlers/legislation/by-slug.ts": ["bySlug"],
  "handlers/legislation/facets.ts": ["facets"],
  "handlers/legislation/get.ts": ["byId", "memberRead", "MCP read_statute"],
  "handlers/legislation/list.ts": ["list"],
  "handlers/legislation/matter-links/link-writes.ts": ["matterLink"],
  "handlers/legislation/provision-preview.ts": [
    "provisionPreview",
    "MCP preview_cited_provision",
  ],
  "handlers/legislation/provision-versions.ts": ["MCP read_statute_provisions"],
  "handlers/legislation/reader-address.ts": ["libraryReaderAddress"],
  "handlers/legislation/search.ts": ["search", "searchAnyCountry"],
  "handlers/legislation/shelf.ts": ["shelf"],
  "handlers/legislation/sitemap.ts": ["sitemap", "sitemapIndex"],
  "handlers/legislation/work-key.ts": ["versions", "provisionHistory"],
  "lib/agent-skills/law-history.ts": [
    "skillReview",
    "skillCitation",
    "skillLawWatch",
  ],
  "lib/legal-search/legislation-matter-link-provisions.ts": ["matterLink"],
  "lib/legal-search/legislation-work-names.ts": ["searchByName"],
  "lib/legal-search/legislation-works-at-date.ts": [
    "citationResolver",
    "citedProvisionsOfDecision",
  ],
  "lib/legal-search/statute-expression-batch.ts": ["libraryProvisions"],
  "lib/legal-search/statute-sitemap-shard-sql.ts": ["sitemap"],
  "lib/library/corpus-act-links.ts": ["citedActLink"],
  "lib/library/held-laws.ts": ["libraryReaderAddress"],
} as const satisfies Record<string, readonly StatuteRoadName[]>;

/** Modules that answer about a law a module above has admitted, and how. */
const ASKED_BY_ITS_CALLER: Record<string, string> = {
  "handlers/case-law/provisions/previews-for-decision.ts":
    "takes its versions from legislation-works-at-date",
  "handlers/legislation/citation-count.ts":
    "a count beside a law get or list shows",
  "handlers/legislation/provision-history.ts": "takes its work from work-key",
  "handlers/legislation/versions.ts": "takes its work from work-key",
  "handlers/legislation/resolve.ts":
    "takes its ids from legislation-works-at-date",
  "lib/legal-search/legislation-amendments.ts":
    "the changes announced for the law get shows; asks for their source",
  "lib/legal-search/legislation-act-number.ts":
    "a condition inside the statement of list and search",
  "lib/legal-search/legislation-corpus-projection.ts":
    "a condition inside the statement of search",
  "lib/legal-search/legislation-current-version.ts":
    "conditions inside the statements of the readers above",
  "lib/legal-search/legislation-expression-label.ts":
    "columns of a version a reader above admitted",
  "lib/legal-search/legislation-listed-version.ts":
    "a condition inside the statements of list and facets",
  "lib/legal-search/legislation-provision-preview.ts":
    "columns of a preview a reader above admitted",
  "lib/legal-search/legislation-validity-window.ts":
    "conditions inside the statements of the readers above",
  "lib/legal-search/legislation-version-predecessor.ts":
    "a condition inside the statement of versions",
  "lib/legal-search/legislation-window-gap.ts":
    "dates of a work by-eli or legislation-works-at-date admitted",
  "lib/legal-search/legislation-work-identifiers.ts":
    "conditions inside the statements of by-eli and the library; writes for the import",
  "lib/legal-search/legislation-version-blocks.ts":
    "the wording of a version whose id a reader above admitted",
};

/**
 * Modules that name no law table and import one of the modules above, which
 * does not ask: where the law they hand on was asked for.
 */
const IMPORTS_A_READER: Record<string, string> = {
  "handlers/case-law/decisions/reader.ts":
    "a decision's cited provisions, from legislation-works-at-date",
  "handlers/case-law/public-routes.ts":
    "the route of a decision's cited provisions",
  "handlers/chat/tools/execute/chat-step-answers.test-helper.ts":
    "answers for tests",
  "handlers/legal-resolve/law.ts":
    "takes its versions from by-eli and legislation-works-at-date",
  "handlers/legislation/public-resolve.ts": "the route of resolve",
  "handlers/legislation/public-routes.ts":
    "the routes of history, sitemap and versions",
  "handlers/legislation/reader-response.ts":
    "shapes of an answer a reader above gives",
  "handlers/legislation/revision.ts": "the revision of a law get shows",
  "handlers/library/editions/sections/citations/list.ts":
    "a condition on dates; links its acts through corpus-act-links",
  "lib/legal-search/corpus-index-projection-revision-block.ts":
    "writer of the search index",
  "lib/legal-search/legal-answer-basis.ts":
    "words for a law a reader above answered about",
  "lib/library/act-provisions.ts":
    "takes its versions from statute-expression-batch",
  "mcp/legislation-tools.ts":
    "takes its versions from by-eli, get and provision-versions",
  "mcp/public-law-handlers.ts": "the handlers of versions and history",
};

/** Ways a member reaches a law through a module above, and its road. */
const REACHES_THROUGH: Record<
  string,
  { through: keyof typeof SERVES; road: StatuteRoadName }
> = {
  "lib/workspaces/deadlines/operations.ts": {
    through: "lib/legal-search/legislation-matter-link-provisions.ts",
    road: "matterLink",
  },
  "handlers/library/editions/sections/citations/list.ts": {
    through: "lib/library/corpus-act-links.ts",
    road: "citedActLink",
  },
  "lib/document-citations/resolve.ts": {
    through: "lib/library/corpus-act-links.ts",
    road: "citedActLink",
  },
  "lib/document-citations/read-links.ts": {
    through: "lib/library/corpus-act-links.ts",
    road: "citedActLink",
  },
  "handlers/skill-builds/review.ts": {
    through: "lib/agent-skills/law-history.ts",
    road: "skillReview",
  },
};

/** Modules that answer without asking, each accepted until a country opens. */
const ACCEPTED = {
  "handlers/chat/tools/corpus-resource-countries.ts": {
    name: "country of a law outside the countries chosen for a chat",
    reason: "says only that a law is stored, never its text",
    untilOpen: "EU",
  },
} as const;

/** What a member or an organization stored while the law was open. */
const SHOWS_WHAT_A_MEMBER_KEPT: Record<string, string> = {
  "handlers/legislation/matter-links/delete.ts": "removes a link of the matter",
  "handlers/legislation/matter-links/list.ts":
    "lists the links a matter made while the law was open",
  "handlers/workspaces/read-overview-activity.query.ts":
    "names the law of a link a matter made while it was open",
  "lib/agent-skills/law-proposals.ts":
    "drafts a change of a skill from wording stored with the skill",
};

/** Modules that fill, repair or measure the corpus and answer nobody, and as what. */
const KEEPS_THE_CORPUS: Record<string, string> = {
  "handlers/legislation/address-owner.ts": "import: gives an act its address",
  "handlers/legislation/ingestion.ts": "import",
  "handlers/legislation/search-index.ts": "writer of the search copies",
  "handlers/legislation/slug-backfill.ts": "repair of addresses",
  "handlers/legislation/version-changes-backfill.ts":
    "repair of stored change counts",
  "handlers/legislation/withdrawal.ts":
    "import: marks what the publisher took back",
  "handlers/legislation/work-name-backfill.ts": "repair of stored names",
  "handlers/legislation/work-windows.ts": "import: dates of a work",
  "lib/corpus-ingestion-checkpoint.ts": "import: where a run stopped",
  "lib/legal-search/case-law-corpus-upload-intents.ts":
    "writer of stored copies",
  "lib/legal-search/corpus-index-generation-store.ts":
    "administration of the search index",
  "lib/legal-search/corpus-index-projection-bootstrap.ts":
    "writer of the search index",
  "lib/legal-search/corpus-index-projection-desired-state.ts":
    "writer of the search index",
  "lib/legal-search/corpus-index-projection-materials.ts":
    "writer of the search index",
  "lib/legal-search/corpus-index-route-seeding.ts":
    "administration of the search index",
  "lib/legal-search/corpus-projectability-write.ts":
    "writer of the search index",
  "lib/legal-search/legislation-corpus-storage-backfill.ts":
    "repair of stored copies",
  "lib/legal-search/legislation-corrections.ts": "import of corrigenda",
  "lib/legal-search/legislation-facet-refresh.ts":
    "hourly counts, asked for by facets",
  "lib/legal-search/legislation-version-changes.ts":
    "writer of stored change counts",
  "lib/legal-search/statute-sitemap-shard-refresh.ts":
    "hourly lists, asked for by sitemap",
  "lib/scheduler/tasks/corpus-index-job-detail-backfill.ts":
    "repair of index jobs",
  "lib/scheduler/tasks/legislation-expression-id-backfill.ts":
    "repair of stored ids",
  "lib/scheduler/tasks/skill-law-watch.ts":
    "job: queues changed works, read through law-history",
};

/** Modules that name a table, a column or its type and read no law. */
const READS_NO_LAW: Record<string, string> = {
  "handlers/legislation/non-redistributable-sources.ts":
    "reads which sources are closed",
  "lib/account-export/registry.ts": "names the tables an export leaves out",
  "lib/db/aggregate-lock.ts": "names tables to lock",
  "lib/db/enum-column-roles.ts": "names columns",
  "lib/db/transition-specs.ts": "names states and their columns",
  "lib/legal-search/corpus-projectability.ts": "the type of a row",
  "lib/legal-search/corrigendum-transitions.ts": "names states",
  "lib/legal-search/legislation-redistribution.ts": "the question itself",
  "lib/public-law-relations.ts": "names what the public reader may read",
};

/** The one question: may this law be shown. */
const ASKS =
  /\b(?:publishedLegislation(?:DocumentFor|DocumentIn|CountryFor|ProjectionFor)|redistributableLegislationVersionFor|statuteSitemapBodyServableSql)\(/u;

const lawTables = Object.entries(schema).flatMap(([name, table]) =>
  is(table, PgTable) && /^(?:legislation|statute)_/u.test(getTableName(table))
    ? [name, getTableName(table)]
    : [],
);
const NAMES_A_LAW_TABLE = new RegExp(`\\b(?:${lawTables.join("|")})\\b`, "u");

const apiSrc = path.resolve(import.meta.dir, "../..");
/** The schema, its migrations and one-time repairs run by hand serve nobody. */
const OUTSIDE_THE_SERVER = ["db/", "scripts/", "tests/"];
const isServerModule = (file: string) =>
  !file.endsWith(".test.ts") &&
  !file.endsWith(".gen.ts") &&
  !file.includes("/tests/") &&
  OUTSIDE_THE_SERVER.every((folder) => !file.startsWith(folder));

/** A comment names a table and a type copies its shape; neither reads it. */
const COMMENTS_AND_TYPES =
  /\/\*[\s\S]*?\*\/|^\s*\/\/.*$|\bimport type \{[^}]*\}|\btypeof \w+/gmu;
const readCode = async (file: string) =>
  (await readFile(path.join(apiSrc, file), "utf-8")).replaceAll(
    COMMENTS_AND_TYPES,
    "",
  );

const TYPE_IMPORTS = /\bimport type\b[^;]*;/gu;
const IMPORTS = /\bfrom\s+"([^"]+)"|\bimport\("([^"]+)"\)/gu;
/** The server modules a module imports for more than their types. */
const importsOf = async (file: string) =>
  [
    ...(await readFile(path.join(apiSrc, file), "utf-8"))
      .replaceAll(TYPE_IMPORTS, "")
      .matchAll(IMPORTS),
  ].flatMap(([, source = "", lazySource = ""]) => {
    const from = source || lazySource;
    if (from.startsWith("@/api/")) {
      return [`${from.slice("@/api/".length)}.ts`];
    }
    return from.startsWith(".")
      ? [`${path.join(path.dirname(file), from)}.ts`]
      : [];
  });

const registered = [
  ...Object.keys(SERVES),
  ...Object.keys(ASKED_BY_ITS_CALLER),
  ...Object.keys(ACCEPTED),
  ...Object.keys(SHOWS_WHAT_A_MEMBER_KEPT),
  ...Object.keys(KEEPS_THE_CORPUS),
  ...Object.keys(READS_NO_LAW),
];

describe("modules that read the laws", () => {
  test("are each listed once, and none is listed that stopped", async () => {
    const found: string[] = [];
    for await (const file of new Glob("**/*.{ts,tsx}").scan(apiSrc)) {
      if (
        isServerModule(file) &&
        NAMES_A_LAW_TABLE.test(await readCode(file))
      ) {
        found.push(file);
      }
    }
    expect(registered.toSorted()).toEqual(found.toSorted());
  });

  test("ask whether a law may be shown where they serve it", async () => {
    const silent: string[] = [];
    for (const file of Object.keys(SERVES)) {
      if (!ASKS.test(await readCode(file))) {
        silent.push(file);
      }
    }
    expect(silent).toEqual([]);
  });

  test("are imported, where they do not ask, only by a module listed for it", async () => {
    const found: string[] = [];
    for await (const file of new Glob("**/*.{ts,tsx}").scan(apiSrc)) {
      if (
        isServerModule(file) &&
        !registered.includes(file) &&
        (await importsOf(file)).some((source) =>
          Object.hasOwn(ASKED_BY_ITS_CALLER, source),
        )
      ) {
        found.push(file);
      }
    }
    expect(Object.keys(IMPORTS_A_READER).toSorted()).toEqual(found.toSorted());
  });

  test("are what a deadline, a citation or a review reaches a law through", async () => {
    for (const [file, { road, through }] of Object.entries(REACHES_THROUGH)) {
      expect(await importsOf(file), file).toContain(through);
      const roads: readonly StatuteRoadName[] = SERVES[through];
      expect(roads, file).toContain(road);
    }
  });

  test("an accepted exception ends with the opening it waits for", () => {
    const open: readonly string[] = publicCountriesFor("legislation", "search");
    expect(
      Object.values(ACCEPTED).filter(({ untilOpen }) =>
        open.includes(untilOpen),
      ),
    ).toEqual([]);
  });

  test("the scan knows a table by its export and by its name in SQL", () => {
    for (const code of [
      "tx.select().from(legislationDocuments)",
      "sql`SELECT title FROM legislation_documents`",
      "sql`SELECT body FROM statute_sitemap_shards`",
    ]) {
      expect(NAMES_A_LAW_TABLE.test(code), code).toBe(true);
    }
  });
});
