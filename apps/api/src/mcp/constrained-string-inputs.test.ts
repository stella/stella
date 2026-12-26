/**
 * Census: a string an agent writes is constrained by the reader for its kind,
 * never by the field's own schema.
 *
 * A field that declares its own string format -- an `enum`, a `pattern`, a
 * `format`, a short `maxLength` -- rejects the value before any lenient reader
 * sees it, and the rejection is a schema error naming a length or a regex, so
 * the caller cannot act on it. `country` broke that way: declared
 * `v.maxLength(3)`, it rejected `Czechia` and `Czech Republic` at the schema,
 * and the model answered from memory instead of from the corpus. The
 * constraint, not the reader, decided what a spelling meant.
 *
 * So the constraint is the thing enumerated. This walks every registered
 * tool's projected input schema -- the wire schema the factory emits, so
 * derived and helper-built schemas are covered alike -- plus the body, query,
 * and params schemas of the public case-law and legislation routes, read off
 * the mounted route table and rendered the way agents see them, rather than
 * hand-listed. A string property carrying a format constraint has to be
 * owned:
 *
 * - by the `x-stella-agent-input` marker naming a kind the reader dispatches
 *   on, or
 * - by a standard keyword that is itself that annotation: per
 *   `normalizeAgentInput`, a string `enum` is the `enum` kind and
 *   `format: "date"` is the `date` kind. Ownership is decided by asking the
 *   reader whether it claims the schema, not by restating that rule here, so
 *   the exemption cannot drift from the reader, or
 * - by being a UUID, which has one spelling and nothing to normalize. Those
 *   ids are censused by `uuid-id-inputs.test.ts`.
 *
 * Two constraints the wire schema shows in a reduced form still count: a
 * Valibot `regex` behind a `jsonSchemaProjectionWaiver` reaches the projection
 * as its length bound alone, and a route schema's `v.regex` reaches its
 * rendering verbatim.
 *
 * The allowlist only shrinks: every entry must still be flagged, so a field
 * cannot stay on it after it moves to a kind.
 */

import { describe, expect, test } from "bun:test";

import {
  AGENT_INPUT_NORMALIZATION_KEY,
  AGENT_INPUT_NORMALIZATION_KIND,
  normalizeAgentInput,
} from "@stll/agent-input";
import { UUID_PATTERN } from "@stll/uuid-codec";

import { apiRoutes } from "@/api/api-routes";
import type { ApiRouteKey } from "@/api/http/api-route-types";
import { PAGINATION_CURSOR_PATTERN } from "@/api/lib/custom-schema";
import {
  isValibotSchema,
  toRouteJsonSchema,
} from "@/api/lib/json-schema/valibot-to-json-schema";
import { isRecord } from "@/api/lib/type-guards";
import { ALL_MCP_TOOL_DEFINITIONS } from "@/api/mcp/static-tool-definitions";

type ConstrainedInputPath =
  | `${ApiRouteKey}.${(typeof REQUEST_SCHEMA_PARTS)[number]}.${string}`
  | `${Lowercase<string>}.${string}`;

/**
 * Still hand-constrained, by dotted path, with why. A `language` or a
 * `country` here is the same defect the `country` kind was added to fix, one
 * field over; a cursor or an upstream identifier is a value the caller echoes
 * rather than composes.
 */
const HAND_CONSTRAINED_STRING_INPUTS: ReadonlyMap<
  ConstrainedInputPath,
  string
> = new Map([
  [
    "lookup_court_proceeding.source.court",
    "accepts a source-specific court code or name; the registry resolves its vocabulary",
  ],
  [
    "lookup_court_proceeding.source.file_number",
    "source-specific docket grammars are owned by the InfoSoud and ISIR parsers",
  ],
  // A provision path level from the citation resolver; the filter
  // canonicalises each value, so the bound limits size, not spelling.
  [
    "POST /v1/case/decisions/search.body.provision.subsection",
    "provision path value bounded in size; the filter canonicalises case and leading zeros",
  ],
  [
    "POST /v1/case/decisions/search.body.provision.letter",
    "provision path value bounded in size; the filter canonicalises case and leading zeros",
  ],
  [
    "POST /v1/case/decisions/search.body.provision.point",
    "provision path value bounded in size; the filter canonicalises case and leading zeros",
  ],
  [
    "POST /v1/case/decisions/search/facets.body.provision.subsection",
    "provision path value bounded in size; the filter canonicalises case and leading zeros",
  ],
  [
    "POST /v1/case/decisions/search/facets.body.provision.letter",
    "provision path value bounded in size; the filter canonicalises case and leading zeros",
  ],
  [
    "POST /v1/case/decisions/search/facets.body.provision.point",
    "provision path value bounded in size; the filter canonicalises case and leading zeros",
  ],
  // A publisher's own code vocabulary (`xs:integer` in its schema): there is
  // no other spelling of a code to normalise.
  [
    "GET /v1/legislation/search.query.departmentCode",
    "a BOE code is the publisher's integer; no other spelling names it",
  ],
  [
    "GET /v1/legislation/search.query.legalRangeCode",
    "a BOE code is the publisher's integer; no other spelling names it",
  ],
  [
    "GET /v1/legislation/search.query.matterCode",
    "a BOE code is the publisher's integer; no other spelling names it",
  ],
  // A hash the document text carries beside each paragraph, copied back: no
  // other spelling names the same text.
  [
    "suggest_changes.operations[].precondition.blockContentHash",
    "content hash issued with the document text and echoed verbatim",
  ],
  // Clients send the reading order the shared owner builds, already
  // normalised to primary subtags; the pattern bounds its size.
  [
    "GET /v1/case/decisions.query.readingLanguages",
    "comma-separated primary subtags from caseLawReadingLanguages; the parser normalises each",
  ],
  // A BCP-47 language tag bounded at 8 characters instead of bound to the
  // locale kind, so `cs_CZ` and `Czech` are rejected before it runs.
  ["read_statute.language", "language tag length-bounded, not the locale kind"],
  [
    "read_statute_provisions.items[].language",
    "language tag length-bounded, not the locale kind",
  ],
  [
    "read_provision_history.language",
    "language tag length-bounded, not the locale kind",
  ],
  [
    "POST /v1/legislation/corpus/search.body.language",
    "language tag length-bounded, not the locale kind",
  ],
  // This public projection reuses the authenticated search's language schema.
  [
    "POST /v1/law/statutes/search.body.language",
    "language tag length-bounded, not the locale kind",
  ],
  [
    "GET /v1/law/statutes.query.language",
    "language tag length-bounded, not the locale kind",
  ],
  [
    "GET /v1/law/statutes/by-eli.query.language",
    "language tag length-bounded, not the locale kind",
  ],
  [
    "GET /v1/case/decisions.query.language",
    "language tag length-bounded, not the locale kind",
  ],
  [
    "GET /v1/case/decisions/by-slug/:slug.query.language",
    "language tag length-bounded, not the locale kind",
  ],
  [
    "POST /v1/case/decisions/search.body.language",
    "language tag length-bounded, not the locale kind",
  ],
  [
    "POST /v1/case/decisions/search/facets.body.language",
    "language tag length-bounded, not the locale kind",
  ],
  [
    "POST /v1/case/research/columns/suggest-prompt.body.filters.language",
    "language tag length-bounded, not the locale kind",
  ],

  // A slug the corpus minted has exactly one spelling; there is nothing to
  // normalize, and a segment of any other shape names no row.
  [
    "GET /v1/law/statutes/by-slug/:slug.params.slug",
    "a minted statute slug (STATUTE_SLUG_PATTERN), one spelling per row",
  ],
  [
    "GET /v1/case/decisions/by-slug/:slug.params.slug",
    "a minted decision slug (createCaseLawDecisionSlug), one spelling per row",
  ],

  // Still `v.maxLength(3)`, the constraint that rejected
  // `Czechia`: three characters admit the code and refuse the name, so
  // `readPublicLawCountry` never sees the spelling it could read.
  [
    "POST /v1/legislation/corpus/search.body.jurisdiction",
    "ISO 3166-1 code length-bounded, not bound to the country reader",
  ],
  [
    "POST /v1/case/research/columns/suggest-prompt.body.country",
    "ISO 3166-1 code length-bounded, not bound to the country reader",
  ],

  // The BOE publishes and filters on YYYYMMDD. The upstream spelling is the
  // constraint, so an ISO 2026-09-17 is rejected rather than re-spelled.
  [
    "search_boe_legislation.date_from",
    "upstream BOE YYYYMMDD filter, not the date kind",
  ],
  [
    "search_boe_legislation.date_to",
    "upstream BOE YYYYMMDD filter, not the date kind",
  ],
  [
    "GET /v1/legislation/search.query.dateFrom",
    "upstream BOE YYYYMMDD filter, not the date kind",
  ],
  [
    "GET /v1/legislation/search.query.dateTo",
    "upstream BOE YYYYMMDD filter, not the date kind",
  ],
  [
    "GET /v1/legislation/borme/:date.params.date",
    "addresses an upstream BORME daily edition by its YYYYMMDD path spelling",
  ],

  // A BOE consolidated-law id (BOE-A-1889-4763) is minted by the publisher and
  // echoed back from a search result, not composed by the caller.
  [
    "GET /v1/legislation/laws/:lawId.params.lawId",
    "publisher-minted BOE consolidated-law identifier",
  ],
  [
    "GET /v1/legislation/laws/:lawId/structure.params.lawId",
    "publisher-minted BOE consolidated-law identifier",
  ],
  [
    "GET /v1/legislation/laws/:lawId/blocks/:blockId.params.lawId",
    "publisher-minted BOE consolidated-law identifier",
  ],
  [
    "GET /v1/legislation/laws/:lawId/related.params.lawId",
    "publisher-minted BOE consolidated-law identifier",
  ],

  // The OpenAI-compatible id vocabulary: a value `search` mints and the caller
  // echoes back, never one a model composes. Its pattern is rendered from the
  // same grammar the reader tests (`compat-ids.ts`), so there is nothing here
  // for a value-kind reader to normalize.
  ["fetch.id", "an id `search` minted, echoed back verbatim"],
  // A file delivery downloadUrl is minted by a stella file tool and echoed
  // back verbatim; the grant reader checks its origin and path.
  [
    "read_file_delivery_text.download_url",
    "a downloadUrl a stella file tool minted, echoed back verbatim",
  ],
  [
    "save_document.download_url",
    "a downloadUrl a stella file tool minted, echoed back verbatim",
  ],

  // Court paragraph grammar rather than a value kind: the shared range parser
  // is the reader, and its typed issue names the accepted spellings.
  [
    "open_case_law_decision.paragraphs",
    "court paragraph number or range (`48`, `48-53`, `48–53`)",
  ],

  [
    "GET /v1/legislation/search.query.cursor",
    "an opaque server-issued page token, not a model-authored value",
  ],

  // Statute citation grammar rather than a value kind: the request asks for
  // the work an act number names, in the spelling a collection prints.
  [
    "GET /v1/law/statutes.query.number",
    "act number in its `<number>/<year>` citation spelling",
  ],
  [
    "GET /v1/law/statutes.query.collection",
    "publisher collection segment of an ELI (`sb`, `ul1`, `zz`)",
  ],

  // Shard coordinates our own sitemap index emits and a crawler echoes back;
  // the pattern is the shard address, not a spelling a caller chooses.
  [
    "GET /v1/law/sitemap/statutes/shard.query.country",
    "sitemap shard address emitted by the sitemap index",
  ],
  [
    "GET /v1/law/sitemap/statutes/shard.query.bucket",
    "sitemap shard address emitted by the sitemap index",
  ],
  [
    "GET /v1/case/sitemap/decisions/shard.query.country",
    "sitemap shard address emitted by the sitemap index",
  ],
  [
    "GET /v1/case/sitemap/decisions/shard.query.year",
    "sitemap shard address emitted by the sitemap index",
  ],
  [
    "GET /v1/case/sitemap/decisions/shard.query.month",
    "sitemap shard address emitted by the sitemap index",
  ],
  [
    "GET /v1/case/sitemap/decisions/shard.query.bucket",
    "sitemap shard address emitted by the sitemap index",
  ],
  [
    "save_contact.external.source",
    "stable source-system namespace key echoed on re-import; changing its spelling would change record identity",
  ],
]);

/** Route prefixes of the public case-law and legislation surface. */
const PUBLIC_LAW_ROUTE_PREFIXES = [
  "/v1/case/",
  "/v1/law/",
  "/v1/legislation/",
] as const;

/** The request parts whose schema a caller fills in. */
const REQUEST_SCHEMA_PARTS = ["body", "query", "params"] as const;

/**
 * At or below this, a `maxLength` is a format constraint rather than a size
 * limit: it admits a code and rejects the name of the thing the code names.
 */
const SHORT_STRING_MAX_LENGTH = 8;

type StringProperty = { path: string; schema: Record<string, unknown> };

const acceptsString = (schema: Record<string, unknown>): boolean => {
  const type = schema["type"];
  return type === "string" || (Array.isArray(type) && type.includes("string"));
};

/** Every string-accepting property in a schema, at any nesting depth. */
const collectStringProperties = (
  schema: unknown,
  path: string,
  found: StringProperty[],
): void => {
  if (!isRecord(schema)) {
    return;
  }
  if (isRecord(schema["properties"])) {
    for (const [key, property] of Object.entries(schema["properties"])) {
      const propertyPath = `${path}.${key}`;
      if (isRecord(property) && acceptsString(property)) {
        found.push({ path: propertyPath, schema: property });
      }
      collectStringProperties(property, propertyPath, found);
    }
  }
  collectStringProperties(schema["items"], `${path}[]`, found);
  for (const keyword of ["anyOf", "allOf", "oneOf"] as const) {
    const branches = schema[keyword];
    if (!Array.isArray(branches)) {
      continue;
    }
    for (const branch of branches) {
      collectStringProperties(branch, path, found);
    }
  }
};

const toolStringProperties = ALL_MCP_TOOL_DEFINITIONS.flatMap((tool) => {
  const found: StringProperty[] = [];
  collectStringProperties(tool.inputSchema, tool.name, found);
  return found;
});

const publicLawRoutes = apiRoutes.filter((route) =>
  PUBLIC_LAW_ROUTE_PREFIXES.some((prefix) => route.path.startsWith(prefix)),
);

/**
 * A request part as an agent reads it: the route's own valibot schema
 * rendered for the wire, so a wire string shows the value it carries.
 */
const renderedPart = (schema: unknown) =>
  isValibotSchema(schema) ? toRouteJsonSchema(schema) : undefined;

const routeStringProperties = publicLawRoutes.flatMap((route) => {
  const found: StringProperty[] = [];
  for (const part of REQUEST_SCHEMA_PARTS) {
    collectStringProperties(
      renderedPart(route.definition.config[part]),
      `${route.method} ${route.path}.${part}`,
      found,
    );
  }
  return found;
});

const stringProperties = [...toolStringProperties, ...routeStringProperties];

/** The kind the marker names, when it names one the reader dispatches on. */
const declaredKind = (schema: Record<string, unknown>) => {
  const annotation = schema[AGENT_INPUT_NORMALIZATION_KEY];
  if (!isRecord(annotation)) {
    return undefined;
  }
  const kind = annotation["kind"];
  return Object.values(AGENT_INPUT_NORMALIZATION_KIND).find(
    (candidate) => candidate === kind,
  );
};

/**
 * A spelling no kind admits, used to ask the reader whether it claims a
 * schema at all. A claimed schema rejects it with an ask-for-a-fix; an
 * unclaimed one passes it through untouched.
 */
const UNCLAIMED_SPELLING = "zzq-no-kind-claims-this";

const readerClaims = (schema: Record<string, unknown>): boolean =>
  !normalizeAgentInput({ schema, value: UNCLAIMED_SPELLING }).ok;

/**
 * A UUID has one spelling; `uuid-id-inputs.test.ts` censuses these ids. A
 * page cursor is a token this API issued, echoed back verbatim; its pattern
 * is the wire alphabet every cursor shares, not a spelling to normalize.
 */
const isServerMintedId = (schema: Record<string, unknown>): boolean =>
  schema["format"] === "uuid" ||
  schema["pattern"] === UUID_PATTERN ||
  schema["pattern"] === PAGINATION_CURSOR_PATTERN.source;

const constrainsSpelling = (schema: Record<string, unknown>): boolean => {
  const maxLength = schema["maxLength"];
  return (
    schema["enum"] !== undefined ||
    schema["pattern"] !== undefined ||
    schema["format"] !== undefined ||
    (typeof maxLength === "number" && maxLength <= SHORT_STRING_MAX_LENGTH)
  );
};

const handConstrained = stringProperties
  .filter(
    ({ schema }) =>
      constrainsSpelling(schema) &&
      declaredKind(schema) === undefined &&
      !readerClaims(schema) &&
      !isServerMintedId(schema),
  )
  .map(({ path }) => path);

describe("a string input is constrained by its kind, not by its field", () => {
  test("no tool or public-law route constrains a spelling itself", () => {
    const handConstrainedPaths: ReadonlySet<string> = new Set(
      HAND_CONSTRAINED_STRING_INPUTS.keys(),
    );
    const unowned = handConstrained.filter(
      (path) => !handConstrainedPaths.has(path),
    );

    expect(
      unowned,
      `These string inputs declare their own format, so a spelling carrying one meaning is rejected at the schema before any reader normalizes it: ${unowned.join(", ")}. Bind each to an agent-input kind, or add it to HAND_CONSTRAINED_STRING_INPUTS with the reason it stays hand-constrained.`,
    ).toEqual([]);
  });

  test("the allowlist carries nothing stale", () => {
    // Both directions: an entry whose field moved to a kind has to leave the
    // list, or the list stops meaning what it says.
    const flagged = new Set(handConstrained);
    const stale = [...HAND_CONSTRAINED_STRING_INPUTS.keys()].filter(
      (path) => !flagged.has(path),
    );

    expect(
      stale,
      `These HAND_CONSTRAINED_STRING_INPUTS entries name inputs that are no longer hand-constrained, or no longer exist: ${stale.join(", ")}. Remove them so the list can only shrink.`,
    ).toEqual([]);
  });

  test("the walk finds the string inputs both surfaces declare", () => {
    // A walk that matched nothing would satisfy every assertion above.
    expect(toolStringProperties.length).toBeGreaterThan(200);
    expect(publicLawRoutes.length).toBeGreaterThan(30);
    expect(routeStringProperties.length).toBeGreaterThan(50);
  });

  test("every request part of a public-law route is rendered, none skipped", () => {
    // A schema that is not valibot would render as nothing and silently drop
    // out of the walk above.
    const unrendered = publicLawRoutes.flatMap((route) =>
      REQUEST_SCHEMA_PARTS.filter((part) => {
        const schema = route.definition.config[part];
        return schema !== undefined && !isValibotSchema(schema);
      }).map((part) => `${route.method} ${route.path}.${part}`),
    );
    expect(unrendered).toEqual([]);
  });

  test("the reader is asked about a schema, not assumed to claim it", () => {
    // The exemption is only as narrow as the reader's own dispatch: a reader
    // that claimed every string would silently empty this census.
    expect(readerClaims({ type: "string" })).toBe(false);
    expect(readerClaims({ type: "string", maxLength: 3 })).toBe(false);
    expect(readerClaims({ type: "string", enum: ["cites", "cited_by"] })).toBe(
      true,
    );
    expect(readerClaims({ type: "string", format: "date" })).toBe(true);
  });
});
