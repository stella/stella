import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import nodePath from "node:path";

import {
  type Node,
  parseSource,
  walk,
} from "../packages/scripts/src/syntax-tree";
import {
  publicLawListNames,
  publicLawListReads,
  UNRESOLVED_SURFACE,
} from "./public-law-list-names";

/**
 * Every consumer of the public country lists names the surface it serves.
 *
 * Three lists exist: the countries whose decisions resolve by identity, the
 * countries whose pages are public (decision and statute pages, sitemaps, crawl
 * rules) and the countries admitted to search (search handlers, MCP, chat). A
 * consumer reads exactly one of them. A source file that reads a list under any
 * name its defining modules export and is not registered here fails, so a new
 * consumer cannot ship without choosing.
 */

type SurfaceCategory =
  "identity" | "pages" | "sitemap" | "crawl" | "search" | "mcp";

const LIST_READ_BY_CATEGORY = {
  identity: "identity",
  pages: "pages",
  sitemap: "pages",
  crawl: "pages",
  search: "search",
  mcp: "search",
} as const satisfies Record<SurfaceCategory, "identity" | "pages" | "search">;

const SURFACE_LITERAL = {
  identity: /surface: "identity"/u,
  pages: /surface: "pages"|, "pages"\)/u,
  search: /surface: "search"|, "search"\)/u,
} as const satisfies Record<"identity" | "pages" | "search", RegExp>;

const CONSUMERS = {
  // Decisions and IDs resolved by identity.
  "apps/api/src/handlers/legal-resolve/decision.ts": "identity",
  "apps/api/src/mcp/legal-resolve-input.ts": "identity",
  // Decision and statute pages, and the API reads that serve them.
  "apps/api/src/handlers/case-law/decisions/lookup-by-identity.ts": "pages",
  "apps/api/src/handlers/case-law/public-routes.ts": "pages",
  "apps/api/src/lib/case-law/decision-badges.ts": "pages",
  "apps/api/src/lib/document-citations/read-links.ts": "pages",
  "apps/api/src/lib/case-law/public-reference-resolution.ts": "pages",
  "apps/api/src/lib/case-law/decision-reviews.ts": "pages",
  "apps/api/src/lib/case-law/language-alternates.ts": "pages",
  "apps/api/src/handlers/legislation/by-slug.ts": "pages",
  "apps/api/src/handlers/legislation/reader-address.ts": "pages",
  "apps/web/src/routes/law/-case-detail.logic.ts": "pages",
  "apps/web/src/components/chat/case-law-open.ts": "pages",
  "apps/web/src/components/chat/chat-decision-citation.tsx": "pages",
  "apps/web/src/components/chat/source-chips.logic.ts": "pages",
  "apps/web/src/features/statutes/statute-route-resolution.ts": "pages",
  "apps/web/src/routes/knowledge/-components/skill-citation-review.tsx":
    "pages",
  // The iOS app opens decisions as the web's decision pages do.
  "apps/mobile/src/state/case-law.ts": "pages",
  // Jurisdiction and court hubs: crawlable pages that link into decisions.
  "apps/api/src/handlers/case-law/decisions/browse-hubs.ts": "pages",
  "apps/web/src/features/case-law/browse-hub-path.ts": "pages",
  "apps/web/src/routes/law/$country/index.tsx": "pages",
  // The jurisdiction hub's page links the statutes of a public jurisdiction.
  "apps/web/src/routes/law/$country/-index.page.tsx": "pages",
  "apps/web/src/routes/law/$country/courts/$.tsx": "pages",
  "apps/landing/src/data/public-law-hubs.ts": "pages",
  // Sitemaps.
  "apps/api/src/handlers/case-law/decisions/sitemap.ts": "sitemap",
  "apps/api/src/handlers/legislation/sitemap.ts": "sitemap",
  "apps/api/src/lib/case-law/sitemap-shard-refresh.ts": "sitemap",
  "apps/api/src/lib/case-law/sitemap-shard-files.ts": "sitemap",
  "apps/web/src/lib/public-law-sitemap.ts": "sitemap",
  "apps/web/src/features/statutes/statute-sitemap.ts": "sitemap",
  "apps/web/src/routes/sitemaps/law-cases/$country/$year/{$month}[.]xml.ts":
    "sitemap",
  "apps/web/src/routes/sitemaps/law-cases/$country/$year/$month/{$bucket}[.]xml.ts":
    "sitemap",
  "apps/web/src/routes/sitemaps/law-statutes/{$country}[.]xml.ts": "sitemap",
  "apps/web/src/routes/sitemaps/law-statutes/$country/{$bucket}[.]xml.ts":
    "sitemap",
  // Crawler rules.
  "apps/web/src/public-crawl-policy.ts": "crawl",
  // Search, listing and browse.
  "apps/api/src/handlers/case-law/decisions/filter-validation.ts": "search",
  "apps/api/src/lib/case-law/filter-country-scope.ts": "search",
  "apps/api/src/handlers/case-law/decisions/list.ts": "search",
  "apps/api/src/handlers/case-law/decisions/search.ts": "search",
  "apps/api/src/handlers/case-law/decisions/search-expand.ts": "search",
  "apps/api/src/handlers/case-law/decisions/search-refine.ts": "search",
  // The editor's citation check resolves a reference like the search box.
  "apps/api/src/handlers/case-law/citations/check.logic.ts": "search",
  "apps/api/src/handlers/case-law/decisions/latest.ts": "search",
  "apps/api/src/handlers/case-law/decisions/facets.ts": "search",
  "apps/api/src/handlers/case-law/decisions/status.ts": "search",
  "apps/api/src/handlers/case-law/decisions/coverage.ts": "search",
  "apps/api/src/handlers/case-law/decisions/read-coverage.ts": "search",
  "apps/api/src/handlers/case-law/provisions/citing-decisions.ts": "search",
  "apps/api/src/handlers/case-law/provisions/citation-counts.ts": "search",
  "apps/api/src/handlers/legislation/shelf.ts": "search",
  "apps/api/src/handlers/legislation/list.ts": "search",
  "apps/api/src/handlers/legislation/facets.ts": "search",
  "apps/api/src/handlers/legislation/public-search.ts": "search",
  "apps/api/src/handlers/legislation/resolve.ts": "search",
  "apps/api/src/handlers/legislation/search.ts": "search",
  "apps/api/src/handlers/legislation/search-schema.ts": "search",
  "apps/api/src/lib/legal-search/legislation-matter-link-provisions.ts":
    "search",
  "apps/api/src/lib/legal-search/legislation-query.ts": "search",
  "apps/api/src/lib/legal-search/legislation-work-names.ts": "search",
  "apps/api/src/lib/legal-search/case-law-multi-country.ts": "search",
  "apps/api/src/handlers/chat/chat-prompt.ts": "search",
  "apps/api/src/lib/observability/data-invariants/catalog.ts": "search",
  // The calendar census compares the counts of the countries the pages serve.
  "apps/api/src/lib/observability/data-invariants/case-law-calendar.ts":
    "pages",
  // A skill is built for a country whose law stella can search.
  "apps/web/src/routes/knowledge/-member/skill-build/skill-build.logic.ts":
    "search",
  // Setup names a country's law where stella can search it.
  "apps/web/src/components/setup/country-sources.logic.ts": "search",
  "apps/web/src/lib/case-law-route.ts": "search",
  "apps/web/src/components/legal-citation-search.ts": "search",
  "apps/web/src/routes/law/index.tsx": "search",
  "apps/web/src/routes/law/-law-home/law-home.page.tsx": "search",
  "apps/web/src/routes/law/cases/index.tsx": "search",
  "apps/web/src/routes/law/$country/statutes/index.tsx": "search",
  "apps/web/src/routes/law/-law-home/jurisdictions.logic.ts": "search",
  "apps/web/src/routes/law/-law-home/law-home.pending.tsx": "search",
  "apps/web/src/features/case-law/components/top-bar-country.tsx": "search",
  "apps/web/src/features/chat/hooks/use-global-chat-mention-registration.ts":
    "search",
  // Tests and query-plan fixtures that mirror a surface's country filter.
  "apps/web/src/__fixtures__/route-shell/route-shell-public-fixtures.ts":
    "pages",
  "apps/api/src/tests/query-plans/old-sitemap-refresh-fixture.ts": "sitemap",
  "apps/api/src/tests/query-plans/registry.ts": "search",
  "apps/api/src/tests/query-perf/request-work-seed.ts": "search",
  "apps/api/src/tests/security/public-law-search-census.ts": "search",
  // Facet snapshots feed search facets.
  "apps/api/src/lib/legal-search/legislation-facet-refresh.ts": "search",
  // Search-call telemetry names the country a call reads, as search reads it.
  "apps/api/src/handlers/case-law/decisions/search-call-shape.ts": "search",
  // Agent surfaces.
  "apps/api/src/mcp/stella-tools.ts": "mcp",
  "apps/api/src/mcp/legislation-tools.ts": "mcp",
  "apps/api/src/mcp/case-law-search-guidance.ts": "mcp",
  "apps/api/src/mcp/case-law-search-input.ts": "mcp",
  "apps/api/src/mcp/case-law-court-catalog-input.ts": "mcp",
  "apps/api/src/mcp/compat-contract.ts": "mcp",
  "apps/api/src/mcp/compat-corpus.ts": "mcp",
  "apps/api/src/mcp/compat-shared.ts": "mcp",
  "packages/mcp-apps/src/case-law-results/view.tsx": "mcp",
} as const satisfies Record<string, SurfaceCategory>;

/** Files that define the lists for their layer; they must expose both. */
const DEFINERS = [
  "apps/web/src/features/case-law/case-law-jurisdiction.ts",
  "apps/web/src/lib/statutes/statute-route.ts",
  "apps/api/src/lib/legal-search/legislation-redistribution.ts",
  // The decision gate page routes and agent tools share: each caller names
  // the surface it reads for.
  "apps/api/src/lib/case-law/public-subject.ts",
  // Sets every list for a test that opens or closes one jurisdiction.
  "apps/api/src/tests/helpers/eu-legislation-capability.ts",
] as const;

/**
 * Callers of the SQL helpers that embed a country list, with the surface each
 * must pass. A helper takes the surface as an argument, so a caller cannot
 * read a list without naming it.
 */
const SQL_HELPER_CALLERS = {
  // Page reads and the SQL behind sitemaps.
  "apps/api/src/handlers/legislation/by-slug.ts": "pages",
  "apps/api/src/handlers/legislation/amendment-addresses.ts": "pages",
  "apps/api/src/handlers/legislation/reader-address.ts": "pages",
  "apps/api/src/handlers/legislation/provision-preview.ts": "pages",
  "apps/api/src/handlers/legislation/matter-links/link-writes.ts": "search",
  "apps/api/src/lib/legal-search/legislation-matter-link-provisions.ts":
    "search",
  "apps/api/src/lib/legal-search/statute-sitemap-shard-sql.ts": "pages",
  // Search, listing, facets, agent and reader surfaces.
  "apps/api/src/lib/agent-skills/law-history.ts": "search",
  "apps/api/src/handlers/legislation/search.ts": "search",
  "apps/api/src/handlers/legislation/list.ts": "search",
  "apps/api/src/handlers/legislation/shelf.ts": "search",
  "apps/api/src/handlers/legislation/facets.ts": "search",
  "apps/api/src/handlers/chat/chat-prompt.ts": "search",
  "apps/api/src/handlers/legal-reader/annotations/document-blocks.ts": "search",
  "apps/api/src/handlers/legislation/resolve.ts": "search",
  "apps/api/src/lib/legal-search/legislation-work-names.ts": "search",
  "apps/api/src/lib/legal-search/legislation-facet-refresh.ts": "search",
  "apps/api/src/mcp/legislation-tools.ts": "search",
  // A library citation is read against a searchable act and opens its page.
  "apps/api/src/lib/library/act-provisions.ts": "search",
  "apps/api/src/lib/library/corpus-act-links.ts": "pages",
  "apps/api/src/lib/library/held-laws.ts": "pages",
} as const satisfies Record<string, "pages" | "search">;

/**
 * Files that define the helpers, or reads built on them that page routes and
 * agent tools share: they take the surface as a parameter, and each caller
 * names its own.
 */
const SQL_HELPER_DEFINERS = [
  "apps/api/src/lib/legal-search/legislation-redistribution.ts",
  "apps/api/src/lib/legal-search/legislation-version-blocks.ts",
  "apps/api/src/lib/legal-search/statute-expression-batch.ts",
  "apps/api/src/handlers/legislation/by-eli.ts",
  "apps/api/src/handlers/legislation/get.ts",
  "apps/api/src/handlers/legislation/work-key.ts",
  "apps/api/src/handlers/legislation/provision-versions.ts",
  "apps/api/src/handlers/legislation/provision-history.ts",
  "apps/api/src/handlers/case-law/provisions/previews-for-decision.ts",
  // Resolves against the country list its caller's surface resolved to.
  "apps/api/src/lib/legal-search/legislation-works-at-date.ts",
  // Test helpers: one passes on the surface the tool under test names, one
  // walks every surface.
  "apps/api/src/tests/helpers/legislation-mcp-context.ts",
  "apps/api/src/tests/helpers/eu-legislation-capability.ts",
] as const;

const SQL_HELPER_NAME =
  /\b(?:publishedLegislation\w*(?:For|In)|legislationCountriesFor|redistributableLegislationVersionFor|readVersionBlocks|readVersionText|readVersionAst|readStoredVersionAst|readBlocks)\(/gu;

/** The balanced argument text of every call to a country-list SQL helper. */
const helperCalls = (source: string): string[] => {
  const calls: string[] = [];
  for (const match of source.matchAll(SQL_HELPER_NAME)) {
    const start = match.index + match[0].length;
    let depth = 1;
    let end = start;
    while (end < source.length && depth > 0) {
      const char = source[end];
      if (char === "(") {
        depth += 1;
      } else if (char === ")") {
        depth -= 1;
      }
      end += 1;
    }
    calls.push(source.slice(start, end - 1));
  }
  return calls;
};

/** Null marks a helper reference whose domain cannot be statically verified. */
const countryReadDomains = (source: string): (string | null)[] => {
  const parsed = parseSource("country-reader.ts", source);
  const helperNames = new Set([
    "readPublicLawCountry",
    "publicLawCountryUnavailable",
  ]);
  const names = new Set(helperNames);
  const domains: (string | null)[] = [];
  for (const statement of parsed.program.body) {
    if (
      statement.type !== "ImportDeclaration" ||
      !statement.source.value.endsWith("/public-law-country")
    ) {
      continue;
    }
    // Empty named clauses and bare imports both have no specifiers in ESTree.
    let prefix = source.slice(statement.start, statement.source.start);
    for (const comment of parsed.comments.toReversed()) {
      if (
        comment.start >= statement.start &&
        comment.end <= statement.source.start
      ) {
        prefix =
          prefix.slice(0, comment.start - statement.start) +
          prefix.slice(comment.end - statement.start);
      }
    }
    if (!prefix.includes("{")) {
      domains.push(null);
      continue;
    }
    for (const binding of statement.specifiers) {
      if (binding.type !== "ImportSpecifier") {
        continue;
      }
      const imported =
        binding.imported.type === "Identifier"
          ? binding.imported.name
          : binding.imported.value;
      if (helperNames.has(imported)) {
        names.add(binding.local.name);
      }
    }
  }
  walk(parsed.program, (node, ancestors) => {
    if (node.type === "ImportDeclaration") {
      return "skip-children";
    }
    if (node.type !== "Identifier" || !names.has(node.name)) {
      return undefined;
    }
    if (ancestors.at(-1)?.type === "TSTypeQuery") {
      return undefined;
    }
    let expression: Node = node;
    let parentIndex = ancestors.length - 1;
    let parent = ancestors.at(parentIndex);
    while (
      parent?.type === "ParenthesizedExpression" ||
      (parent?.type === "LogicalExpression" && parent.operator === "??")
    ) {
      expression = parent;
      parentIndex -= 1;
      parent = parentIndex >= 0 ? ancestors.at(parentIndex) : undefined;
    }
    if (parent?.type !== "CallExpression" || parent.callee !== expression) {
      domains.push(null);
      return undefined;
    }
    const options = parent.arguments.at(1);
    if (
      options?.type !== "ObjectExpression" ||
      options.properties.some((property) => property.type === "SpreadElement")
    ) {
      domains.push(null);
      return undefined;
    }
    const domain = options.properties.filter(
      (property) =>
        property.type === "Property" &&
        !property.computed &&
        ((property.key.type === "Identifier" &&
          property.key.name === "domain") ||
          (property.key.type === "Literal" && property.key.value === "domain")),
    );
    const property = domain.at(0);
    domains.push(
      domain.length === 1 &&
        property?.type === "Property" &&
        property.kind === "init" &&
        !property.method &&
        !property.shorthand &&
        property.value.type === "Literal" &&
        typeof property.value.value === "string"
        ? property.value.value
        : null,
    );
    return undefined;
  });
  return domains;
};

const repoRoot = nodePath.resolve(import.meta.dir, "..");
const readSource = async (path: string) =>
  await Bun.file(nodePath.resolve(repoRoot, path)).text();

const isProductSource = (path: string) =>
  !path.includes("node_modules") &&
  !path.includes("/generated/") &&
  !/\.(test|spec|fixtures?|gen|d)\.tsx?$/u.test(path);

const CONTRACT_SOURCES = "packages/api-contract/src/";
/**
 * Reads the search list to state which citations are counted; its exports
 * admit no country to a surface.
 */
const CONTRACT_LIST_READER = `${CONTRACT_SOURCES}statute-citation-tracking.ts`;
const listNames = publicLawListNames(
  await Promise.all(
    [
      ...[
        ...new Bun.Glob(`${CONTRACT_SOURCES}**/*.ts`).scanSync({
          cwd: repoRoot,
        }),
      ].filter(
        (path) => isProductSource(path) && path !== CONTRACT_LIST_READER,
      ),
      ...DEFINERS,
    ].map(readSource),
  ),
);

const READ_BATCH = 64;

/** Every product source that calls a helper or reads a list, in one pass. */
const scanCountryReaders = async () => {
  const helperCallers: string[] = [];
  const listReaders: string[] = [];
  const paths = [
    ...new Bun.Glob("{apps,packages}/*/src/**/*.{ts,tsx}").scanSync({
      cwd: repoRoot,
    }),
  ].filter(
    (path) =>
      !path.includes("node_modules") &&
      !/\.(test|spec|fixtures?|gen|d)\.tsx?$/u.test(path),
  );
  for (let start = 0; start < paths.length; start += READ_BATCH) {
    const batch = paths.slice(start, start + READ_BATCH);
    const sources = await Promise.all(batch.map(readSource));
    for (const [index, path] of batch.entries()) {
      const source = sources[index] ?? panic(`Unread source: ${path}`);
      if (path.startsWith("apps/") && helperCalls(source).length > 0) {
        helperCallers.push(path);
      }
      if (
        isProductSource(path) &&
        !path.startsWith(CONTRACT_SOURCES) &&
        publicLawListReads(path, source, listNames).size > 0
      ) {
        listReaders.push(path);
      }
    }
  }
  return { helperCallers, listReaders };
};

const countryReaders = await scanCountryReaders();

describe("public law surface consumers", () => {
  test("each domain derives both serving lists from its own capability", async () => {
    const owners = {
      "packages/api-contract/src/case-law-launch-readiness.ts": "caseLaw",
      "packages/api-contract/src/legislation-publication.ts": "legislation",
    } as const;
    for (const [path, domain] of Object.entries(owners)) {
      const source = await readSource(path);
      const reads = [
        ...source.matchAll(
          /publicCountriesFor\(\s*"(caseLaw|legislation)",\s*"(pages|search)",?\s*\)/gu,
        ),
      ].map((match) => [match[1], match[2]]);
      expect(reads).toHaveLength(2);
      expect(reads).toEqual(
        expect.arrayContaining([
          [domain, "pages"],
          [domain, "search"],
        ]),
      );
    }
  });

  test("country-read detection includes nested inputs and imported aliases", () => {
    const source = `
      import { readPublicLawCountry as read, publicLawCountryUnavailable } from "@/api/lib/legal-search/public-law-country";
      read(
        normalize(input, { locale: choose("en", "cs") }),
        { domain: 'legislation', surface: "search" }
      );
      publicLawCountryUnavailable
        (choose(input, "fallback"),
        { surface: "pages", domain: "caseLaw" });
    `;
    expect(countryReadDomains(source)).toEqual(["legislation", "caseLaw"]);
    expect(
      countryReadDomains(
        `(injected ?? publicLawCountryUnavailable)(input, { domain: "legislation" }); type Reader = typeof publicLawCountryUnavailable;`,
      ),
    ).toEqual(["legislation"]);
    expect(
      countryReadDomains(
        source.replace("domain: 'legislation'", "domain: 'caseLaw'"),
      ),
    ).toEqual(["caseLaw", "caseLaw"]);
  });

  test("unverifiable country-read references fail closed", () => {
    expect(
      countryReadDomains(`
      const indirect = readPublicLawCountry;
      indirect(input, options);
      publicLawCountryUnavailable(input, { ...options, domain: "caseLaw" });
      readPublicLawCountry(input, { domain: selectedDomain });
    `),
    ).toEqual([null, null, null]);
    expect(
      countryReadDomains(
        'import * as country from "@/api/lib/legal-search/public-law-country";',
      ),
    ).toEqual([null]);
  });

  test("country reads preserve import-clause and static-key distinctions", () => {
    for (const bindings of ["{}", "defaultReader, {}", "/* { */ {} /* } */"]) {
      expect(
        countryReadDomains(`import ${bindings} from "./public-law-country";`),
      ).toEqual([]);
    }
    for (const clause of [
      "",
      "defaultReader from ",
      "/* { */ * as readers from ",
    ]) {
      expect(
        countryReadDomains(`import ${clause}"./public-law-country";`),
      ).toEqual([null]);
    }
    expect(
      countryReadDomains(
        'readPublicLawCountry(input, { ["domain"]: "caseLaw" });',
      ),
    ).toEqual([null]);
  });

  test("every HTTP country read chooses its owning domain", async () => {
    const glob = new Bun.Glob(
      "apps/api/src/handlers/{case-law,legislation}/**/*.ts",
    );
    for await (const path of glob.scan({ cwd: repoRoot })) {
      if (/\.(test|spec)\.ts$/u.test(path)) {
        continue;
      }
      const source = await readSource(path);
      const domain = path.includes("/legislation/") ? "legislation" : "caseLaw";
      for (const detected of countryReadDomains(source)) {
        expect({ path, domain: detected }).toEqual({ path, domain });
      }
    }
  });

  test.each(Object.entries(CONSUMERS))(
    "%s reads only the list of its category (%s)",
    async (path, category) => {
      const source = await readSource(path);
      const reads = LIST_READ_BY_CATEGORY[category];
      const named = publicLawListReads(path, source, listNames);

      expect([...named].filter((surface) => surface !== reads)).toEqual([]);
      expect(named.has(reads) || SURFACE_LITERAL[reads].test(source)).toBe(
        true,
      );
      // Resolving by identity next to a search is a choice its call states.
      for (const surface of ["pages", "search"] as const) {
        if (surface !== reads) {
          expect(SURFACE_LITERAL[surface].test(source)).toBe(false);
        }
      }
    },
  );

  test.each(DEFINERS)("%s defines the page and search lists", async (path) => {
    const reads = publicLawListReads(path, await readSource(path), listNames);
    expect(reads).toContain("search");
    expect(reads).toContain("pages");
  });

  test("a new name for a list counts as soon as its module exports it", () => {
    const names = publicLawListNames([
      `import { publicCountriesFor as countriesFor } from "./capability";
      const SEARCHED = countriesFor("caseLaw", "search");
      export const SEARCH_COUNTRIES = SEARCHED;
      export const isSearched = (country: string) => SEARCH_COUNTRIES.includes(country);`,
      `import { SEARCH_COUNTRIES as COUNTRIES } from "./search";
      const SEARCHED = ["private to this module"];
      export const OTHER = SEARCHED;
      export const BY_SURFACE = {
        pages: publicCountriesFor("caseLaw", "pages"),
        search: COUNTRIES,
      } as const satisfies Record<string, readonly string[]>;
      export const countriesOf = (surface: "pages" | "search") => BY_SURFACE[surface];`,
    ]);
    expect(names).toEqual({
      lists: new Map([
        ["SEARCH_COUNTRIES", "search"],
        ["isSearched", "search"],
      ]),
      tables: new Set(["BY_SURFACE"]),
    });
    const reads = (source: string) => [
      ...publicLawListReads("reader.ts", source, names),
    ];
    expect(reads("// isSearched is described here only")).toEqual([]);
    expect(
      reads('import { isSearched as open } from "./search"; open("CZE");'),
    ).toEqual(["search"]);
    expect(
      reads('import { BY_SURFACE as lists } from "./table"; use(lists.pages);'),
    ).toEqual(["pages"]);
    expect(
      reads(
        'import * as table from "./table"; use(table.BY_SURFACE["search"]);',
      ),
    ).toEqual(["search"]);
    expect(
      reads(
        'import type { isSearched } from "./search"; type A = typeof isSearched;',
      ),
    ).toEqual([]);
    for (const indirect of [
      "use(BY_SURFACE[surface]);",
      "const { pages } = BY_SURFACE;",
      'publicCountriesFor("caseLaw", surface);',
    ]) {
      expect(reads(indirect)).toEqual([UNRESOLVED_SURFACE]);
    }
  });

  test.each(Object.entries(SQL_HELPER_CALLERS))(
    "%s passes its surface (%s) at every country-list SQL helper call",
    async (path, surface) => {
      const calls = helperCalls(await readSource(path));
      expect(calls.length).toBeGreaterThan(0);
      for (const call of calls) {
        const literals = [...call.matchAll(/"(pages|search)"/gu)].map(
          (literal) => literal[1],
        );
        expect({ call: call.slice(0, 80), literals }).toEqual({
          call: call.slice(0, 80),
          literals: [surface],
        });
      }
    },
  );

  test("the helper matcher reads the surface and country-list forms alike", () => {
    expect(
      helperCalls(
        'a(publishedLegislationDocumentFor("pages")); b(publishedLegislationDocumentIn(countries)); c(legislationCountriesFor("search"));',
      ),
    ).toEqual(['"pages"', "countries", '"search"']);
  });

  test("no unregistered source file calls a country-list SQL helper", () => {
    const registered = new Set<string>([
      ...Object.keys(SQL_HELPER_CALLERS),
      ...SQL_HELPER_DEFINERS,
    ]);
    expect(
      countryReaders.helperCallers.filter((path) => !registered.has(path)),
    ).toEqual([]);
  });

  test("no unregistered source file reads a list", () => {
    const registered = new Set<string>([
      ...Object.keys(CONSUMERS),
      ...DEFINERS,
    ]);
    expect(
      countryReaders.listReaders.filter((path) => !registered.has(path)),
    ).toEqual([]);
  });
});
