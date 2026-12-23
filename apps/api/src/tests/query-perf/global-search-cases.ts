import { panic } from "better-result";

/**
 * The calls the matter search scorecard makes, as one typed shape per call.
 *
 * Two rules choose the cases. Every surface answers every kind of query in its
 * plainest call: a member's first page, unfiltered. Beyond those, every pair of
 * values a caller can combine appears in at least one case. The full product
 * is thousands of calls, and few costs depend on three values at once.
 * The cases are generated in a fixed order, so the same dimensions give the
 * same cases, and a new value needs its baseline written.
 */
const GLOBAL_SEARCH_DIMENSIONS = {
  /**
   * What the caller asks for; `inMatter` is a search narrowed to one matter.
   *
   * NOT COVERED: the MCP tools that search across matters
   * (`search_across_matters` and the compatible `search`). They read through
   * `getSearchReader` (`pg-fts-provider.ts`), other statements than these.
   */
  surface: [
    "hits",
    "inMatter",
    "counts",
    "facetWorkspace",
    "facetEditor",
    "facetMimeType",
    "preview",
  ],
  query: [
    "common",
    "rare",
    "several",
    "phrase",
    "name",
    "fileName",
    "noHit",
    "none",
  ],
  result: ["any", "document", "matter", "contact", "chat"],
  filter: ["none", "matter", "date", "matterAndDate", "editor", "mimeType"],
  page: ["first", "second", "far"],
  role: ["member", "owner", "external"],
} as const;

type Dimensions = typeof GLOBAL_SEARCH_DIMENSIONS;
type Dimension = keyof Dimensions;
export type GlobalSearchCallShape = {
  readonly [Name in Dimension]: Dimensions[Name][number];
};

export const globalSearchCallKey = ({
  surface,
  query,
  result,
  filter,
  page,
  role,
}: GlobalSearchCallShape) =>
  [surface, query, result, filter, page, role].join("/");

/** Queries with matches enough for a page past the first. */
const PAGED_QUERIES: ReadonlySet<GlobalSearchCallShape["query"]> = new Set([
  "common",
  "several",
  "none",
]);
const PAGED_SURFACES: ReadonlySet<GlobalSearchCallShape["surface"]> = new Set([
  "hits",
  "inMatter",
]);
/** Filters only documents have a value for. */
const DOCUMENT_FILTERS: ReadonlySet<GlobalSearchCallShape["filter"]> = new Set([
  "editor",
  "mimeType",
]);

/** Whether a caller can make the call and the fixture can answer its page. */
const isPossibleCall = ({
  surface,
  query,
  result,
  filter,
  page,
}: GlobalSearchCallShape) => {
  const listsDocuments = result === "any" || result === "document";
  if (surface === "preview") {
    // A preview names one result: no filter, no page, and a type of its own.
    return (
      result !== "any" &&
      filter === "none" &&
      page === "first" &&
      query !== "none"
    );
  }
  if (
    surface === "inMatter" &&
    (filter === "matter" || filter === "matterAndDate")
  ) {
    return false;
  }
  if (DOCUMENT_FILTERS.has(filter) && !listsDocuments) {
    return false;
  }
  // The endpoints refuse an empty query that nothing but a matter narrows.
  if (
    query === "none" &&
    result === "any" &&
    (filter === "none" || filter === "matter")
  ) {
    return false;
  }
  if (page === "first") {
    return true;
  }
  if (
    !PAGED_SURFACES.has(surface) ||
    !PAGED_QUERIES.has(query) ||
    !listsDocuments
  ) {
    return false;
  }
  return (
    page === "second" ||
    (surface === "hits" && filter !== "matter" && filter !== "matterAndDate")
  );
};

const possibleCalls = (): GlobalSearchCallShape[] => {
  const { surface, query, result, filter, page, role } =
    GLOBAL_SEARCH_DIMENSIONS;
  return surface
    .flatMap((value) => query.map((next) => ({ surface: value, query: next })))
    .flatMap((shape) => result.map((next) => ({ ...shape, result: next })))
    .flatMap((shape) => filter.map((next) => ({ ...shape, filter: next })))
    .flatMap((shape) => page.map((next) => ({ ...shape, page: next })))
    .flatMap((shape) => role.map((next) => ({ ...shape, role: next })))
    .filter(isPossibleCall);
};

/** Each pair of values of two dimensions the call combines. */
export const globalSearchCallPairs = (
  shape: GlobalSearchCallShape,
): string[] => {
  const values = [
    `surface:${shape.surface}`,
    `query:${shape.query}`,
    `result:${shape.result}`,
    `filter:${shape.filter}`,
    `page:${shape.page}`,
    `role:${shape.role}`,
  ];
  return values.flatMap((left, index) =>
    values.slice(index + 1).map((right) => `${left}|${right}`),
  );
};

/** Every pair some possible call combines. */
export const possibleGlobalSearchPairs = () =>
  new Set(possibleCalls().flatMap(globalSearchCallPairs));

/** The surface's plainest call with this query, which has to narrow something. */
const plainCall = (
  surface: GlobalSearchCallShape["surface"],
  query: GlobalSearchCallShape["query"],
): GlobalSearchCallShape => ({
  surface,
  query,
  result: surface === "preview" ? "document" : "any",
  filter: query === "none" ? "date" : "none",
  page: "first",
  role: "member",
});

/**
 * The plain calls, then, call by call, the one that adds the most pairs not
 * yet covered; the first in the dimensions' order wins a tie.
 */
export const globalSearchCases = (): GlobalSearchCallShape[] => {
  const { surface: surfaces, query: queries } = GLOBAL_SEARCH_DIMENSIONS;
  const cases = surfaces
    .flatMap((surface) => queries.map((query) => plainCall(surface, query)))
    .filter(isPossibleCall);
  let candidates = possibleCalls().map((shape) => ({
    shape,
    pairs: globalSearchCallPairs(shape),
  }));
  const open = possibleGlobalSearchPairs();
  for (const pair of cases.flatMap(globalSearchCallPairs)) {
    open.delete(pair);
  }
  while (open.size > 0) {
    let best = candidates.at(0) ?? panic("Pairs left without a call");
    let bestAdded = 0;
    // A call that adds nothing now never will: what is covered stays covered.
    const useful: typeof candidates = [];
    for (const candidate of candidates) {
      const added = candidate.pairs.filter((pair) => open.has(pair)).length;
      if (added > 0) {
        useful.push(candidate);
      }
      if (added > bestAdded) {
        best = candidate;
        bestAdded = added;
      }
    }
    candidates = useful;
    for (const pair of best.pairs) {
      open.delete(pair);
    }
    cases.push(best.shape);
  }
  return cases;
};
