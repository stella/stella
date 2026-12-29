import { afterAll, describe, expect, test } from "bun:test";
import { PgDialect } from "drizzle-orm/pg-core";
import * as fc from "fast-check";
import nodePath from "node:path";
import * as v from "valibot";

import {
  PUBLIC_CASE_LAW_COUNTRIES,
  PUBLIC_CASE_LAW_PAGE_COUNTRIES,
} from "@stll/api-contract/case-law-launch-readiness";
import { PUBLIC_COUNTRIES } from "@stll/api-contract/public-country-capability";
import { DECISION_LIST_SORTS } from "@stll/api-contract/search";
import { NO_EXPANSION_DICTIONARY_IDENTITY } from "@stll/legal-morphology/dictionary";
import { assertProperty } from "@stll/property-testing";
import { RUNTIME_MODE } from "@stll/runtime-mode";
import { createTestState } from "@stll/test-state";

import type { ScopedDb } from "@/api/db/safe-db";
import { caseLawDecisions } from "@/api/db/schema";
import { env } from "@/api/env";
import {
  decodeCitationCursor,
  encodeCitationCursor,
  encodeCitationPageCursor,
} from "@/api/handlers/case-law/decisions/citation-graph";
import {
  decodeDecisionCitationCursor,
  encodeDecisionCitationCursor,
} from "@/api/handlers/case-law/decisions/get";
import { searchDecisionsBodySchema } from "@/api/handlers/case-law/decisions/search-schema";
import { sitemapShardDecisionsQuerySchema } from "@/api/handlers/case-law/decisions/sitemap";
import {
  decodeCitingDecisionsCursor,
  encodeCitingDecisionsCursor,
} from "@/api/handlers/case-law/provisions/citing-decisions";
import {
  decodeProvisionCursor,
  encodeProvisionCursor,
  type listDecisionProvisionsHandler,
} from "@/api/handlers/case-law/provisions/list-for-decision";
import { publicCaseLawRoute } from "@/api/handlers/case-law/public-routes";
import {
  decodeListCursor,
  encodeListCursor,
} from "@/api/handlers/legislation/list";
import {
  decodeProvisionHistoryCursor,
  encodeProvisionHistoryCursor,
} from "@/api/handlers/legislation/provision-history";
import { publicLegislationRoute } from "@/api/handlers/legislation/public-routes";
import {
  decodeVersionCursor,
  encodeVersionCursor,
} from "@/api/handlers/legislation/versions";
import { createHttpApp } from "@/api/http/app";
import type { RouteDefinition, RouteEntry } from "@/api/http/route";
import { isPublicReadBudgetHandler } from "@/api/lib/api-handlers";
import type { SafeId } from "@/api/lib/branded-types";
import type {
  CaseLawPublicReadDb,
  CaseLawPublicReadTransaction,
} from "@/api/lib/case-law-public-read-db";
import {
  decodeDecisionDateCursor,
  encodeDecisionDateCursor,
} from "@/api/lib/case-law/decision-date-order";
import {
  decodeDecisionSearchCursor,
  encodeDecisionSearchCursor,
} from "@/api/lib/case-law/decision-search-cursor";
import { CASE_LAW_SURFACE_COUNTRIES } from "@/api/lib/case-law/public-subject";
import {
  publishedCaseLawDecisionFor,
  publishedCaseLawDecisionSqlFor,
} from "@/api/lib/case-law/published-decisions-sql";
import { isValibotSchema } from "@/api/lib/json-schema/valibot-to-json-schema";
import { corpusIndexReadContract } from "@/api/lib/legal-search/corpus-index-read-contract";
import {
  decodeCorpusSearchCursor,
  encodeCorpusSearchCursor,
} from "@/api/lib/legal-search/corpus-search-cursor";
import {
  PARTIAL_OBSERVATION_FIELD,
  PARTIAL_OBSERVATION_KEY,
} from "@/api/lib/legal-search/partial-observation-sql";
import { errorBoundary } from "@/api/lib/observability/request-lifecycle";
import { encodePaginationCursor } from "@/api/lib/pagination";
import {
  brandPersistedCaseLawCitationId,
  brandPersistedCaseLawDecisionId,
  brandPersistedLegislationDocumentId,
} from "@/api/lib/safe-id-boundaries";
import { encodeCursor } from "@/api/lib/search/cursor";
import { setRuntimeModeForTesting } from "@/api/runtime-mode";
import { serveForTest } from "@/api/tests/helpers/test-server";

const testState = createTestState({ file: import.meta.path, config: env });

type ScopedDbIsPublicReadDb = ScopedDb extends CaseLawPublicReadDb
  ? true
  : false;

// @ts-expect-error ScopedDb must not satisfy the branded public-read boundary.
true satisfies ScopedDbIsPublicReadDb;

type ProvisionsSubject = Parameters<
  typeof listDecisionProvisionsHandler
>[0]["subject"];
type UngatedDecision = Pick<ProvisionsSubject, "id" | "tx">;
type IsProvisionsSubject<T> = T extends ProvisionsSubject ? true : false;

// @ts-expect-error A decision the public gate did not approve, given as its id alone or with a transaction, must not list provisions.
true satisfies IsProvisionsSubject<SafeId<"caseLawDecision"> | UngatedDecision>;

const DEFERRED_DOCUMENT_FILE =
  "apps/api/src/handlers/case-law/decisions/get-deferred-document.ts";
const SEARCH_DECISIONS_FILE =
  "apps/api/src/handlers/case-law/decisions/search.ts";
const PUBLIC_READ_DB_FILE = "apps/api/src/lib/public-law-read-db.ts";
const SHARED_POOL_TIMEOUTS_FILE = "apps/api/src/db/shared-pool-timeouts.ts";
const RESEARCH_SUGGEST_PROMPT_FILE =
  "apps/api/src/handlers/case-law/research/columns-suggest-prompt.ts";
const CITATION_AUTHORITY_FILE =
  "apps/api/src/lib/case-law/citation-authority.ts";

/**
 * Every route this slice mounts, sorted.
 *
 * The factory census below asks which mounted handlers carry the stamp.
 * Pinning the mounted set here is what stops the census from passing an
 * empty check: a route that quietly disappeared fails this list instead.
 */
const PUBLIC_CASE_LAW_ROUTES = [
  "GET /case/browse/calendar",
  "GET /case/browse/courts",
  "GET /case/coverage",
  "GET /case/decisions",
  "GET /case/decisions/:decisionId",
  "GET /case/decisions/:decisionId/citations",
  "GET /case/decisions/:decisionId/citations/leading",
  "GET /case/decisions/:decisionId/citations/summary",
  "GET /case/decisions/:decisionId/provisions",
  "GET /case/decisions/:decisionId/summary",
  "GET /case/decisions/by-slug/:slug",
  "GET /case/decisions/facets",
  "GET /case/decisions/filter-validation",
  "GET /case/decisions/latest",
  "GET /case/decisions/status",
  "GET /case/judges/:judgeId/portrait",
  "GET /case/provisions/citation-counts",
  "GET /case/sitemap/decisions/shard",
  "GET /case/sitemap/shards",
  "POST /case/decisions/:decisionId/anchor-redirects",
  "POST /case/decisions/quotes/verify",
  "POST /case/decisions/search",
  "POST /case/decisions/search/facets",
  "POST /case/provisions/citing-decisions",
] as const;

const repoRoot = nodePath.resolve(import.meta.dir, "../../../../..");
const readSource = async (path: string) =>
  await Bun.file(nodePath.resolve(repoRoot, path)).text();

const TEST_DECISION_ID = brandPersistedCaseLawDecisionId(
  "00000000-0000-4000-8000-000000000001",
);
const TEST_CITATION_ID = brandPersistedCaseLawCitationId(
  "00000000-0000-4000-8000-000000000002",
);
const TEST_DOCUMENT_ID = brandPersistedLegislationDocumentId(
  "00000000-0000-4000-8000-000000000003",
);
const TEST_CONTEXT = "a".repeat(64);
const CITATION_QUERY = { direction: "outgoing" } as const;

const publicCursorRouteKey = (method: string, path: string, field: string) =>
  `${method} ${path}#${field}`;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The field names a valibot object schema (or each option of a union) reads. */
const schemaFields = (schema: unknown): string[] => {
  if (!isRecord(schema)) {
    return [];
  }
  const entries = schema["entries"];
  if (isRecord(entries)) {
    return Object.keys(entries);
  }
  const options = schema["options"];
  return Array.isArray(options) ? options.flatMap(schemaFields) : [];
};

const cursorFields = (schema: unknown) => [
  ...new Set(
    schemaFields(schema).filter((field) =>
      field.toLowerCase().endsWith("cursor"),
    ),
  ),
];

const PUBLIC_LAW_ROUTES: readonly RouteEntry[] = [
  ...publicCaseLawRoute,
  ...publicLegislationRoute,
];

const publicCursorRoutes = PUBLIC_LAW_ROUTES.flatMap((route) =>
  (["query", "body"] as const).flatMap((location) => {
    const schema = route.definition.config[location];
    return cursorFields(schema).map((field) => ({
      field,
      key: publicCursorRouteKey(route.method, route.path, field),
      location,
      schema: isValibotSchema(schema) ? schema : undefined,
    }));
  }),
);

/**
 * Whether the route's own schema refuses the request's cursor, read the way
 * the core reads that slot. A route whose schema decodes the cursor (on the
 * field, or across fields as a citation cursor bound to its direction does)
 * refuses it as an invalid request; one that decodes it in the handler
 * answers it there.
 */
const schemaRefusesCursor = async (
  schema: v.GenericSchema | undefined,
  location: "query" | "body",
  field: string,
  request: Request,
): Promise<boolean> => {
  if (schema === undefined) {
    return false;
  }
  const input: unknown =
    location === "query"
      ? Object.fromEntries(new URL(request.url).searchParams)
      : await request.json();
  const { issues } = await v.safeParseAsync(schema, input);
  return (issues ?? []).some((issue) =>
    (issue.path ?? []).some((item) => item.key === field),
  );
};

/** The public law routes alone, behind the boundary that answers failures. */
const publicLawServer = serveForTest(
  createHttpApp({ routes: PUBLIC_LAW_ROUTES, middleware: [errorBoundary] }),
);
afterAll(async () => {
  await publicLawServer.stop();
});

/** The safe factory's handler a definition carries, when a factory built it. */
const handlerOf = (definition: RouteDefinition): unknown =>
  "handler" in definition ? definition.handler : undefined;

const publicCursorRouteRequests: Record<string, () => Request> = {
  "GET /case/decisions#cursor": () =>
    new Request(
      "http://localhost/case/decisions?country=CZE&cursor=not-a-cursor",
    ),
  "GET /case/decisions/by-slug/:slug#caseFileCursor": () =>
    new Request(
      "http://localhost/case/decisions/by-slug/test?country=CZE&caseFileCursor=not-a-cursor",
    ),
  "GET /case/decisions/by-slug/:slug#citationsCursor": () =>
    new Request(
      "http://localhost/case/decisions/by-slug/test?country=CZE&citationsCursor=not-a-cursor",
    ),
  "GET /case/decisions/:decisionId#caseFileCursor": () =>
    new Request(
      `http://localhost/case/decisions/${TEST_DECISION_ID}?caseFileCursor=not-a-cursor`,
    ),
  "GET /case/decisions/:decisionId#citationsCursor": () =>
    new Request(
      `http://localhost/case/decisions/${TEST_DECISION_ID}?citationsCursor=not-a-cursor`,
    ),
  "GET /case/decisions/:decisionId/citations#cursor": () =>
    new Request(
      `http://localhost/case/decisions/${TEST_DECISION_ID}/citations?direction=incoming&cursor=not-a-cursor`,
    ),
  "GET /case/decisions/:decisionId/provisions#cursor": () =>
    new Request(
      `http://localhost/case/decisions/${TEST_DECISION_ID}/provisions?cursor=not-a-cursor`,
    ),
  "POST /case/provisions/citing-decisions#cursor": () =>
    new Request("http://localhost/case/provisions/citing-decisions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jurisdiction: "CZE",
        work: "test",
        cursor: "not-a-cursor",
      }),
    }),
  "POST /case/decisions/search#cursor": () =>
    new Request("http://localhost/case/decisions/search", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        country: "CZE",
        query: "test",
        cursor: "not-a-cursor",
      }),
    }),
  "GET /law/statutes#cursor": () =>
    new Request(
      "http://localhost/law/statutes?country=CZE&cursor=not-a-cursor",
    ),
  "POST /law/statutes/search#cursor": () =>
    new Request("http://localhost/law/statutes/search", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        country: "CZE",
        query: "test",
        cursor: "not-a-cursor",
      }),
    }),
  "GET /law/statutes/:documentId/versions#cursor": () =>
    new Request(
      `http://localhost/law/statutes/${TEST_DOCUMENT_ID}/versions?cursor=not-a-cursor`,
    ),
  "GET /law/statutes/:documentId/provisions/:anchor/history#cursor": () =>
    new Request(
      `http://localhost/law/statutes/${TEST_DOCUMENT_ID}/provisions/p-1/history?cursor=not-a-cursor`,
    ),
};

/** Private data, stored analysis, and the crawl's position, lease and errors. */
const PRIVATE_FIELD =
  /analysis|workspace|organization|matter|syncCursor|lease|observationOrder|walkError|errorMessage/iu;

const successSchemas = ({ config: { response } }: RouteDefinition) =>
  isRecord(response)
    ? Object.entries(response).filter(([status]) => status.startsWith("2"))
    : [];

const isGetter = (value: unknown): value is (input: unknown) => unknown =>
  typeof value === "function";

/** Schemas whose value cannot carry a field. */
const FIELDLESS_TYPES = new Set([
  "bigint",
  "boolean",
  "date",
  "enum",
  "literal",
  "never",
  "null",
  "number",
  "picklist",
  "string",
  "undefined",
  "void",
]);
/** Schemas that take no field but those of the schemas they hold. */
const CLOSED_TYPES = new Set([
  "array",
  "exact_optional",
  "intersect",
  "lazy",
  "non_nullable",
  "non_nullish",
  "non_optional",
  "nullable",
  "nullish",
  "object",
  "optional",
  "set",
  "strict_object",
  "strict_tuple",
  "tuple",
  "tuple_with_rest",
  "undefinedable",
  "union",
  "variant",
]);

/**
 * Every field an answer declares, with its place, and every place that
 * takes a value its schema does not describe. Read from the schema itself:
 * its JSON Schema writes a loose object like a closed one. A kind of schema
 * neither list above names counts as open.
 */
const declaredShape = (schema: unknown) => {
  const fields = new Set<string>();
  const open = new Set<string>();
  const visit = (node: unknown, place: string, parents: readonly unknown[]) => {
    if (!isValibotSchema(node)) {
      open.add(`${place} no schema`);
      return;
    }
    if (parents.includes(node) || FIELDLESS_TYPES.has(node.type)) {
      return;
    }
    if (!CLOSED_TYPES.has(node.type)) {
      open.add(`${place} ${node.type}`.trim());
    }
    const within = [...parents, node];
    const inner: Record<string, unknown> = { ...node };
    if (isRecord(inner["entries"])) {
      for (const [field, value] of Object.entries(inner["entries"])) {
        const inside = place === "" ? field : `${place}.${field}`;
        fields.add(inside);
        visit(value, inside, within);
      }
    }
    if (inner["wrapped"] !== undefined) {
      visit(inner["wrapped"], place, within);
    }
    if (inner["item"] !== undefined) {
      visit(inner["item"], `${place}[]`, within);
    }
    if (inner["rest"] !== undefined) {
      visit(inner["rest"], `${place}[]`, within);
    }
    for (const list of [inner["items"], inner["options"]]) {
      if (Array.isArray(list)) {
        for (const member of list) {
          visit(member, place, within);
        }
      }
    }
    if (isGetter(inner["getter"])) {
      visit(inner["getter"](undefined), place, within);
    }
  };
  visit(schema, "", []);
  return { fields: [...fields], open: [...open] };
};

describe("public case-law route boundary", () => {
  test("public law APIs are dark-launched outside local development", async () => {
    const previousFeature = env.FEATURE_PUBLIC_LAW;
    testState.setConfig("FEATURE_PUBLIC_LAW", false);
    const restoreRuntimeMode = setRuntimeModeForTesting({
      mode: RUNTIME_MODE.strict,
    });
    try {
      // Each route mounts its own response schema; the gate's 404 must be
      // served for all of them, not rejected by response validation.
      for (const path of [
        "/case/coverage",
        "/case/decisions",
        "/case/decisions/status",
        "/law/statutes",
        "/law/statutes/facets?country=CZE",
      ]) {
        const response = await publicLawServer.fetch(`http://localhost${path}`);

        expect({ path, status: response.status }).toEqual({
          path,
          status: 404,
        });
      }
    } finally {
      restoreRuntimeMode();
      testState.setConfig("FEATURE_PUBLIC_LAW", previousFeature);
    }
  });

  test("public read transaction cannot mutate data", () => {
    type PublicTxHasInsert = "insert" extends keyof CaseLawPublicReadTransaction
      ? true
      : false;
    type PublicTxHasUpdate = "update" extends keyof CaseLawPublicReadTransaction
      ? true
      : false;
    type PublicTxHasDelete = "delete" extends keyof CaseLawPublicReadTransaction
      ? true
      : false;

    const publicTxHasInsert: PublicTxHasInsert = false;
    const publicTxHasUpdate: PublicTxHasUpdate = false;
    const publicTxHasDelete: PublicTxHasDelete = false;

    expect(publicTxHasInsert).toBe(false);
    expect(publicTxHasUpdate).toBe(false);
    expect(publicTxHasDelete).toBe(false);
  });

  test("external role validation is bounded and retries after failure", async () => {
    // oxlint-disable-next-line no-source-text-assertion/no-source-text-assertion -- an older check, still to be replaced by a reader whose first role check fails or hangs and whose next read checks again
    const source = await readSource(PUBLIC_READ_DB_FILE);
    // oxlint-disable-next-line no-source-text-assertion/no-source-text-assertion -- an older check, still to be replaced by reading the settings back inside a shared read transaction
    const timeoutSource = await readSource(SHARED_POOL_TIMEOUTS_FILE);
    const guards = source.slice(
      source.indexOf("const PUBLIC_LAW_READ_GUARDS"),
      source.indexOf("export const configureReadTransaction"),
    );
    const readConfiguration = source.slice(
      source.indexOf("export const configureReadTransaction"),
      source.indexOf("const publicLawReadGuards"),
    );
    const validation = source.slice(
      source.indexOf("const validateRole"),
      source.indexOf("const ensureRoleValidated"),
    );
    const publicRead = source.slice(
      source.indexOf("export const publicLawReadDb"),
    );
    const sharedReadGuards = timeoutSource.slice(
      timeoutSource.indexOf("export const setSharedReadTransactionGuards"),
      timeoutSource.indexOf("const readCurrentStatementTimeoutMs"),
    );

    expect(source).toContain(
      "connectionTimeout: EXTERNAL_PUBLIC_LAW_CONNECTION_TIMEOUT_SECONDS",
    );
    expect(validation).toContain('withPublicReadIo("database", async (io) =>');
    expect(validation).toContain(
      "openPublicReadDatabase(external.database, io.signal)",
    );
    expect(validation).toContain(
      "await io.readTransaction(resource.database, async (tx) =>",
    );
    expect(validation).toContain("await resource.close()");
    expect(guards).toContain('["statement_timeout", "30s"]');
    expect(guards).toContain('["lock_timeout", "1s"]');
    expect(guards).toContain('["idle_in_transaction_session_timeout", "30s"]');
    expect(readConfiguration).toContain(
      "await setSharedReadTransactionGuards(tx, {",
    );
    expect(readConfiguration).toContain(
      "if (!readOnly || statementTimeoutMs === undefined)",
    );
    expect(sharedReadGuards).toContain("await tx.execute(sql`");
    expect(sharedReadGuards).toContain(
      "set_config('transaction_read_only', 'on', true)",
    );
    expect(sharedReadGuards).toContain("set_config('statement_timeout',");
    // The reader role is taken in the guard statement, transaction-local; a
    // second spelling of the downgrade would be a path the guards skip.
    expect(sharedReadGuards).toContain("set_config('role', ");
    expect(guards).toContain("export const PUBLIC_LAW_READER_ROLE_GUARD = [");
    expect(guards).toContain("stellaPublicLawReader.name,");
    expect(source).not.toMatch(/SET\s+(?:LOCAL\s+)?ROLE/iu);
    expect(publicRead).toContain("publicLawReadGuards(),");
    expect(sharedReadGuards).toContain("set_config('lock_timeout',");
    expect(sharedReadGuards).toContain(
      "set_config('idle_in_transaction_session_timeout',",
    );
    // Inside a request latency scope the transaction ends at its deadline.
    expect(sharedReadGuards).toContain("set_config('transaction_timeout',");
    expect(readConfiguration).toContain("transactionTimeoutMs:");
    expect(validation).toContain("configureReadTransaction(");
    expect(validation).toContain(
      "const observedTransaction = observePublicLawReadTransaction(tx)",
    );
    expect(validation).toContain(
      'observedTransaction,\n          "read-committed",\n          EXTERNAL_PUBLIC_LAW_READ_GUARDS,',
    );
    expect(validation).toContain(
      "validateExternalPublicLawDatabase(observedTransaction)",
    );
    expect(validation.indexOf("configureReadTransaction(")).toBeLessThan(
      validation.indexOf(
        "validateExternalPublicLawDatabase(observedTransaction)",
      ),
    );
    expect(publicRead).toContain("configureReadTransaction(");
    expect(publicRead).toContain("return await fn(tx)");
    expect(publicRead.indexOf("configureReadTransaction(")).toBeLessThan(
      publicRead.indexOf("return await fn(tx)"),
    );
    // Only a validation that succeeded is kept, and only once it settled:
    // a failed one leaves the state unvalidated, so the next caller retries.
    const validated = 'external.roleValidation = { status: "validated" }';
    expect(validation.indexOf(validated)).toBeGreaterThan(
      validation.indexOf('await withPublicReadIo("database"'),
    );
    expect(source).toContain(
      'roleValidation: { status: "unvalidated" } | { status: "validated" };',
    );
  });

  test("shared-corpus and anonymous reads leave no request with the ingestion queue", async () => {
    // oxlint-disable-next-line no-source-text-assertion/no-source-text-assertion -- an older check, still to be replaced by a read of a decision without text, on a shared corpus and without an account, that leaves the queue empty
    const source = await readSource(DEFERRED_DOCUMENT_FILE);
    const condition =
      'caller === "attributed" &&\n    !readsSharedPublicLawCorpus() &&';

    expect(source).toContain("envBase.PUBLIC_LAW_DATABASE_URL !== undefined");
    expect(source.match(/\brequestDocument\(\{/gu)).toHaveLength(1);
    expect(source.indexOf(condition)).toBeGreaterThan(0);
    expect(source.indexOf("requestDocument({")).toBeGreaterThan(
      source.indexOf(condition),
    );
  });

  test("public read transactions have no base-table relational query surface", () => {
    type PublicReadCanQuery = "query" extends keyof CaseLawPublicReadTransaction
      ? true
      : false;
    const publicReadCanQuery: PublicReadCanQuery = false;
    expect(publicReadCanQuery).toBe(false);
  });

  test("every public read is open to a caller without an account", () => {
    // Who may call a route is its definition's own decision: every public
    // read is answered without resolving a caller.
    expect(
      publicCaseLawRoute
        .filter((route) => route.definition.access !== "public")
        .map((route) => `${route.method} ${route.path}`),
    ).toEqual([]);
  });

  test("public read handlers use the budgeted public-safe handler factory", () => {
    // Was a grep for nine `const x = createSafePublicHandler` lines, which
    // could not see a tenth route or a handler renamed around it. The factory
    // now stamps what it produces, so the census covers every mounted route
    // and cannot be satisfied by naming. The path census that follows pins
    // the routes the stamp check saw, so a route that quietly disappeared
    // fails here rather than passing an empty check.
    const ungoverned = publicCaseLawRoute
      .filter(
        (route) => !isPublicReadBudgetHandler(handlerOf(route.definition)),
      )
      .map((route) => `${route.method} ${route.path}`);

    expect(ungoverned).toEqual([]);
    expect(
      publicCaseLawRoute
        .map((route) => `${route.method} ${route.path}`)
        .toSorted(),
    ).toEqual([...PUBLIC_CASE_LAW_ROUTES]);
  });

  test("only the launch switch runs before a public read", () => {
    // A stage in front of a route can refuse a caller whatever the route's own
    // access says. The switch is the one stage its deployment adds.
    expect(
      publicCaseLawRoute
        .filter(
          ({ deployment, middleware }) =>
            deployment?.type !== "flag" ||
            deployment.flag !== "FEATURE_PUBLIC_LAW" ||
            middleware.length !== 1,
        )
        .map((route) => `${route.method} ${route.path}`),
    ).toEqual([]);
  });

  // The core answers with what the schema declares, so a field no schema
  // declares leaves the server only through one of the open places below.
  test("every public answer declares its fields, none of private data or of how ingestion runs, and only the listed places take fields it does not name", () => {
    expect(
      publicCaseLawRoute
        .filter(({ definition }) => successSchemas(definition).length === 0)
        .map((route) => `${route.method} ${route.path}`),
    ).toEqual([]);

    const declared = publicCaseLawRoute.flatMap(
      ({ method, path, definition }) =>
        successSchemas(definition).map(([status, schema]) => ({
          answer: `${method} ${path} ${status}`,
          ...declaredShape(schema),
        })),
    );

    expect(
      declared.flatMap(({ answer, fields }) =>
        fields
          .filter((field) => PRIVATE_FIELD.test(field))
          .map((field) => `${answer}: ${field}`),
      ),
    ).toEqual([]);
    expect(
      declared
        .flatMap(({ answer, open }) =>
          open.map((place) => `${answer}: ${place}`),
        )
        .toSorted(),
    ).toEqual([
      // The decision's text as a document, and what its publisher says of it.
      "GET /case/decisions/:decisionId 200: documentAst unknown",
      "GET /case/decisions/:decisionId 200: metadata record",
      "GET /case/decisions/by-slug/:slug 200: documentAst unknown",
      "GET /case/decisions/by-slug/:slug 200: metadata record",
      // An image.
      "GET /case/judges/:judgeId/portrait 200: blob",
    ]);

    // Names that are private only where they stand; the field beside each
    // shows the place was read.
    const answerFields = declared.flatMap(({ answer, fields }) =>
      fields.map((field) => `${answer}: ${field}`),
    );
    expect(answerFields).toContain(
      "GET /case/coverage 200: countries[].sources[].adapterKey",
    );
    expect(answerFields).not.toContain(
      "GET /case/coverage 200: countries[].sources[].id",
    );
    expect(answerFields).toContain(
      "POST /case/decisions/search 200: hits[].identifiers",
    );
    expect(answerFields).not.toContain(
      "POST /case/decisions/search 200: hits[].languageAlternateCount",
    );
  });

  test("the answer check sees a private name anywhere in a field, and an open object deep inside", () => {
    const { fields, open } = declaredShape(
      v.object({
        lastWalkError: v.nullable(v.string()),
        rows: v.optional(v.array(v.lazy(() => v.looseObject({})))),
      }),
    );
    expect(fields.filter((field) => PRIVATE_FIELD.test(field))).toEqual([
      "lastWalkError",
    ]);
    expect(open).toEqual(["rows[] loose_object"]);
  });

  test("the facets of the current index read the decision year", () => {
    expect(
      corpusIndexReadContract("case_law", "case_law_v5").yearFacetField,
    ).toBe("decision_year");
  });

  test("public search validates source IDs before SQL filters", () => {
    const sourceIdIssues = (sourceId: string) =>
      (
        v.safeParse(searchDecisionsBodySchema, {
          country: "CZE",
          query: "test",
          sourceId,
        }).issues ?? []
      ).filter((issue) =>
        (issue.path ?? []).some((item) => item.key === "sourceId"),
      );

    expect(sourceIdIssues("' OR 1=1 --").length).toBeGreaterThan(0);
    expect(sourceIdIssues("not-a-uuid").length).toBeGreaterThan(0);
    expect(sourceIdIssues("00000000-0000-4000-8000-000000000004")).toEqual([]);
  });

  test("every public pagination cursor route has a behavioural guard", async () => {
    const enumerated = publicCursorRoutes.map(({ key }) => key).toSorted();
    const covered = Object.keys(publicCursorRouteRequests).toSorted();

    expect(covered).toEqual(enumerated);

    for (const { key, field, location, schema } of publicCursorRoutes) {
      const requestForRoute = publicCursorRouteRequests[key];
      if (requestForRoute === undefined) {
        throw new Error(`Missing public cursor route guard for ${key}`);
      }
      const schemaRefuses = await schemaRefusesCursor(
        schema,
        location,
        field,
        requestForRoute(),
      );
      const response = await publicLawServer.fetch(requestForRoute());
      const body: unknown = await response.json();

      // Either way the cursor alone is refused, before any read: the core
      // names it as the one invalid field (422), or the handler's decoder
      // answers it (400).
      expect({ key, status: response.status, body }).toEqual(
        schemaRefuses
          ? {
              key,
              status: 422,
              body: {
                code: "validation",
                message: "Invalid request",
                issues: [{ field, constraint: "invalid" }],
              },
            }
          : { key, status: 400, body: { message: "Invalid cursor" } },
      );
    }
  });

  test("public cursor decoders reject invalid IDs and round-trip issued cursors", async () => {
    const invalidId = fc.constantFrom(
      "",
      "' OR 1=1 --",
      "x".repeat(513),
      "v2:00000000-0000-4000-8000-000000000001",
    );

    await assertProperty(
      "public cursor decoders reject invalid IDs and round-trip issued cursors",
      fc.property(invalidId, (id) => {
        const invalidCursors = [
          ...DECISION_LIST_SORTS.map(
            (sort) =>
              [
                (cursor: string) => decodeDecisionDateCursor(cursor, sort),
                encodePaginationCursor([sort, "2026-01-01", id]),
              ] as const,
          ),
          [
            (cursor: string) => decodeCitationCursor(cursor, CITATION_QUERY),
            encodePaginationCursor([id, CITATION_QUERY.direction, null, null]),
          ],
          [
            decodeCitingDecisionsCursor,
            encodePaginationCursor([TEST_CONTEXT, "2026-01-01", id]),
          ],
          [
            decodeListCursor,
            encodePaginationCursor(["recent-v1", "2026-01-01", id]),
          ],
          [decodeVersionCursor, encodePaginationCursor(["2026-01-01", id])],
          [
            decodeProvisionHistoryCursor,
            encodePaginationCursor(["2026-01-01", id]),
          ],
          [
            (cursor: string) => decodeDecisionSearchCursor(cursor, "relevance"),
            encodeCursor(1, `relevance:${id}`),
          ],
          [
            (cursor: string) => decodeDecisionSearchCursor(cursor, "newest"),
            encodePaginationCursor(["newest", "2026-01-01", id]),
          ],
          [decodeCorpusSearchCursor, encodeCursor(1, `0:none:relevance:${id}`)],
        ] as const;

        for (const [index, [decode, cursor]] of invalidCursors.entries()) {
          const value = decode(cursor);
          if (value !== null) {
            throw new Error(`decoder ${index} accepted ${JSON.stringify(id)}`);
          }
        }

        // A citation page cursor decodes to the citation id alone.
        expect(
          decodeCitationCursor(
            encodeCitationPageCursor({
              id: TEST_CITATION_ID,
              query: CITATION_QUERY,
            }),
            CITATION_QUERY,
          ),
        ).toBe(TEST_CITATION_ID);

        const roundTrips = [
          ...DECISION_LIST_SORTS.flatMap((sort) =>
            [
              {
                band: "dated",
                decisionDate: "2026-01-01",
                id: TEST_DECISION_ID,
              } as const,
              { band: "undated", id: TEST_DECISION_ID } as const,
            ].map((position) => ({
              decoded: decodeDecisionDateCursor(
                encodeDecisionDateCursor(sort, position),
                sort,
              ),
              expected: position,
            })),
          ),
          {
            decoded: decodeDecisionCitationCursor(
              encodeDecisionCitationCursor({
                from: {
                  after: encodeCitationCursor(TEST_CITATION_ID),
                  status: "continue",
                },
                to: {
                  after: encodeCitationCursor(TEST_CITATION_ID),
                  status: "continue",
                },
              }),
            ),
            expected: {
              from: {
                after: encodeCitationCursor(TEST_CITATION_ID),
                status: "continue",
              },
              to: {
                after: encodeCitationCursor(TEST_CITATION_ID),
                status: "continue",
              },
            },
          },
          {
            decoded: decodeProvisionCursor(
              encodeProvisionCursor({
                generation: "1",
                spanStart: 0,
                anchor: "p-1",
              }),
            ),
            expected: {
              generation: "1",
              spanStart: 0,
              anchor: "p-1",
            },
          },
          {
            decoded: decodeCitingDecisionsCursor(
              encodeCitingDecisionsCursor({
                context: TEST_CONTEXT,
                decisionDate: "2026-01-01",
                decisionId: TEST_DECISION_ID,
              }),
            ),
            expected: {
              context: TEST_CONTEXT,
              decisionDate: "2026-01-01",
              decisionId: TEST_DECISION_ID,
            },
          },
          {
            decoded: decodeListCursor(
              encodeListCursor({
                type: "recent-v1",
                validFrom: "2026-01-01",
                id: TEST_DOCUMENT_ID,
              }),
            ),
            expected: {
              type: "recent-v1",
              validFrom: "2026-01-01",
              id: TEST_DOCUMENT_ID,
            },
          },
          {
            decoded: decodeVersionCursor(
              encodeVersionCursor({
                validFrom: "2026-01-01",
                id: TEST_DOCUMENT_ID,
              }),
            ),
            expected: {
              validFrom: "2026-01-01",
              id: TEST_DOCUMENT_ID,
            },
          },
          {
            decoded: decodeProvisionHistoryCursor(
              encodeProvisionHistoryCursor({
                validFrom: "2026-01-01",
                id: TEST_DOCUMENT_ID,
              }),
            ),
            expected: {
              validFrom: "2026-01-01",
              id: TEST_DOCUMENT_ID,
            },
          },
          {
            decoded: decodeDecisionSearchCursor(
              encodeDecisionSearchCursor({
                id: TEST_DECISION_ID,
                sort: "relevance",
                sortKey: 1,
              }),
              "relevance",
            ),
            expected: {
              id: TEST_DECISION_ID,
              sort: "relevance",
              sortKey: 1,
            },
          },
          {
            decoded: decodeCorpusSearchCursor(
              encodeCorpusSearchCursor({
                dictionary: NO_EXPANSION_DICTIONARY_IDENTITY,
                id: TEST_DECISION_ID,
                score: 1,
                sort: "relevance",
                target: null,
                windowStart: 0,
              }),
            ),
            expected: {
              dictionary: NO_EXPANSION_DICTIONARY_IDENTITY,
              id: TEST_DECISION_ID,
              score: 1,
              sort: "relevance",
              target: null,
              windowStart: 0,
            },
          },
        ];
        for (const { decoded, expected } of roundTrips) {
          expect(decoded).toMatchObject(expected);
        }
      }),
      { numRuns: 40 },
    );
  });

  test.each([
    { country: "eu", accepted: true },
    { country: "cze", accepted: true },
    { country: "CZE", accepted: false },
    { country: "c", accepted: false },
    { country: "czech", accepted: false },
  ])(
    "a sitemap shard request for country $country is accepted: $accepted",
    ({ country, accepted }) => {
      expect(
        v.safeParse(sitemapShardDecisionsQuerySchema, {
          country,
          month: "03",
          year: "2020",
        }).success,
      ).toBe(accepted);
    },
  );

  // The table is the contract's two lists, pages a superset of search. What a
  // decision public only on its page answers on both surfaces is proven in
  // citation-graph-surface.db.test.ts, and what each search route answers for
  // a country not yet launched in public-routes.test.ts.
  test("every country open to search also has public decision pages", () => {
    expect(CASE_LAW_SURFACE_COUNTRIES.pages).toEqual(
      PUBLIC_CASE_LAW_PAGE_COUNTRIES,
    );
    expect(CASE_LAW_SURFACE_COUNTRIES.search).toEqual(
      PUBLIC_CASE_LAW_COUNTRIES,
    );
    for (const country of PUBLIC_COUNTRIES) {
      if (CASE_LAW_SURFACE_COUNTRIES.search.includes(country)) {
        expect(CASE_LAW_SURFACE_COUNTRIES.pages).toContain(country);
      }
    }
  });

  test("the publication predicate has one owner", () => {
    const rendered = [
      new PgDialect().sqlToQuery(publishedCaseLawDecisionFor(caseLawDecisions))
        .sql,
      publishedCaseLawDecisionSqlFor("decision"),
    ];

    for (const predicate of rendered) {
      expect(predicate).toContain("IS NULL AND");
      expect(predicate).toContain("jsonb_extract_path_text");
      expect(predicate).toContain(PARTIAL_OBSERVATION_KEY);
      expect(predicate).toContain(PARTIAL_OBSERVATION_FIELD.IS_LISTING_ONLY);
      expect(predicate).toContain("is distinct from 'true'");
    }
  });

  test("the live citation score and its materialized twin gate the citing side alike", async () => {
    // Two statements over the same citing rows: the lateral that scores a
    // search page now, and the sweep that writes `citation_count` and
    // `citation_authority` for every other public read. A gate on one and not
    // the other is the drift that lets a row the corpus hides still rank the
    // rows it shows.
    const [searchSource, authoritySource] = await Promise.all([
      // oxlint-disable-next-line no-source-text-assertion/no-source-text-assertion -- an older check, still to be replaced by a database test that scores one decision both ways beside a citing source that withholds its decisions
      readSource(SEARCH_DECISIONS_FILE),
      // oxlint-disable-next-line no-source-text-assertion/no-source-text-assertion -- an older check, still to be replaced by a database test that scores one decision both ways beside a citing source that withholds its decisions
      readSource(CITATION_AUTHORITY_FILE),
    ]);

    for (const source of [searchSource, authoritySource]) {
      expect(source).toContain(
        'redistributableCaseLawSourceSqlFor("citing_src")',
      );
      expect(source).toContain("case_law_published_decisions citing_d");
    }
  });

  test("the question suggestion grounds only in what the public gate returns", async () => {
    // oxlint-disable-next-line no-source-text-assertion/no-source-text-assertion -- an older check, still to be replaced by a run of the suggestion that shows which decisions reach the prompt
    const suggestSource = await readSource(RESEARCH_SUGGEST_PROMPT_FILE);

    // The grounding is read here, never accepted from the client: the summaries
    // reader is the same redistribution-gated read the answer runner uses, and
    // a decision it withholds simply never reaches the prompt.
    expect(suggestSource).toContain("readPublicDecisionSummaries({");
    expect(suggestSource).toContain("caseLawDb: caseLawPublicReadDb");
    // Only the published headnote, never the decision's own text.
    expect(suggestSource).not.toContain("readDecisionText");
    expect(suggestSource).not.toContain("body.samples");
  });
});
