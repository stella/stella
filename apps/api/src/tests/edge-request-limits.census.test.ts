/**
 * Census: every route's longest valid URL passes the edge in front of the
 * API.
 *
 * The edge refuses a URI path or query string over `EDGE_REQUEST_LIMITS`
 * before the API sees it, so a route whose own schema admits a longer value
 * answers some valid requests with the edge's refusal instead of its own.
 * The walk reads the live route table: each path parameter and query field
 * must have a bounded schema (`edge-request-bounds.ts` says which), the
 * route's worst-case encoded path, behind the longest mount prefix, must fit,
 * and so must its worst-case query string. A new route, or a widened
 * parameter or field, fails here until it is bounded; input that cannot fit
 * a URL travels in a request body.
 */

import { describe, expect, test } from "bun:test";
import * as v from "valibot";

import "@/api/tests/setup-env";

import {
  EDGE_REQUEST_LIMITS,
  LONGEST_API_MOUNT_PREFIX,
} from "@stll/api-contract/edge-request-limits";
import {
  arrayFromQuery,
  numberFromString,
} from "@stll/api-contract/http-input";

import { apiRoutes } from "@/api/api-routes";
import type { RouteEntry } from "@/api/http/route";
import { workspaceSegmentSchema } from "@/api/lib/custom-schema";
import { deliveryGrantParam } from "@/api/lib/file-delivery/grant";
import {
  objectEntries,
  type PathCensusRow,
  queryValueBound,
  type RouteLike,
  routePathBound,
  routeQueryBound,
  valueBound,
} from "@/api/tests/edge-request-bounds";

/**
 * Paths the API hands to a library that owns everything under them. Their
 * clients call the library's fixed endpoints, which the library routes; the
 * library, not a route schema, reads their path and query, so both stay out
 * of the census. A route without a query schema is not read for its query.
 */
const DELEGATED_WILDCARDS = new Set([
  // Better Auth's handler: sign-in, session and OAuth endpoints.
  "GET /api/auth/*",
  "POST /api/auth/*",
  // Better Auth's SCIM plugin: identity providers call fixed SCIM v2 paths.
  "GET /api/auth/scim/v2/*",
  "POST /api/auth/scim/v2/*",
  "PUT /api/auth/scim/v2/*",
  "PATCH /api/auth/scim/v2/*",
  "DELETE /api/auth/scim/v2/*",
]);

/** A route as the census reads it: a matter route's framework segment included. */
const censusRoute = (route: RouteEntry): RouteLike => {
  const { params, query } = route.definition.config;
  if (route.definition.access !== "workspace") {
    return route;
  }
  return {
    method: route.method,
    path: route.path,
    definition: {
      config: {
        params: v.looseObject({
          ...objectEntries(params),
          ...workspaceSegmentSchema.entries,
        }),
        query,
      },
    },
  };
};

const routeId = (route: RouteLike) => `${route.method} ${route.path}`;

/** Every route whose worst-case path the edge would refuse, with why. */
const pathOffenders = (routes: readonly RouteLike[]): string[] =>
  routes
    .filter((route) => !DELEGATED_WILDCARDS.has(routeId(route)))
    .map((route) => routePathBound(route, LONGEST_API_MOUNT_PREFIX))
    .filter(
      (row: PathCensusRow) =>
        !row.bounded || row.maxBytes > EDGE_REQUEST_LIMITS.uriPathBytes,
    )
    .map((row) =>
      row.bounded
        ? `${row.route}: ${String(row.maxBytes)} bytes`
        : `${row.route}: ${row.reason}`,
    );

/** Every route whose worst-case query string the edge would refuse, with why. */
const queryOffenders = (routes: readonly RouteLike[]): string[] =>
  routes
    .map(routeQueryBound)
    .filter((row) => row !== null)
    .filter(
      (row) =>
        !row.bounded || row.maxBytes > EDGE_REQUEST_LIMITS.queryStringBytes,
    )
    .map((row) =>
      row.bounded
        ? `${row.route}: ${String(row.maxBytes)} bytes`
        : `${row.route}: ${row.fields.toSorted().join(", ")}`,
    );

const fixtureRoute = (
  routePath: string,
  config: RouteLike["definition"]["config"],
): RouteLike => ({ method: "GET", path: routePath, definition: { config } });

describe("edge request limits", () => {
  test("the census refuses an unbounded or over-long parameter and passes a bounded one", () => {
    const sealedGrant = v.pipe(
      v.string(),
      v.maxLength(8192),
      v.regex(/^[A-Za-z0-9_-]+$/u),
    );
    const route = "/v1/file-content/delivery/:grant";
    expect(
      pathOffenders([
        fixtureRoute(route, { params: v.object({ grant: sealedGrant }) }),
        fixtureRoute(route, { params: v.object({ grant: v.string() }) }),
        fixtureRoute("/v1/widgets/:widgetId", {}),
        fixtureRoute(route, {
          params: v.object({ grant: v.pipe(v.string(), v.maxLength(200)) }),
        }),
        fixtureRoute(route, {
          params: v.object({ grant: deliveryGrantParam }),
        }),
      ]),
    ).toEqual([
      "GET /v1/file-content/delivery/:grant: 8222 bytes",
      "GET /v1/file-content/delivery/:grant: :grant: string without a length bound",
      "GET /v1/widgets/:widgetId: :widgetId: no schema",
      // 200 characters of any text may percent-encode to 1800 bytes.
      "GET /v1/file-content/delivery/:grant: 1830 bytes",
    ]);
  });

  test("a value is read at its longest encoded form, and unknown shapes stay unbounded", () => {
    const bound = (schema: v.GenericSchema) => valueBound(schema);
    expect(bound(v.pipe(v.string(), v.regex(/^\d{4}-\d{2}$/u)))).toEqual({
      bounded: true,
      maxBytes: 7,
    });
    // Unanchored, open-ended or back-referencing patterns bound nothing.
    for (const pattern of [
      /\d{4}/u,
      /^\d+$/u,
      /^(a{2})\1$/u,
      /^draft|sent$/u,
      /^[a-z]{3}$/mu,
    ]) {
      expect(bound(v.pipe(v.string(), v.regex(pattern))).bounded).toBe(false);
    }
    // Case folding admits non-ASCII letters, each percent-encoded.
    expect(
      bound(v.pipe(v.string(), v.maxLength(10), v.regex(/^[a-z]+$/iu))),
    ).toEqual({ bounded: true, maxBytes: 90 });
    expect(
      bound(v.pipe(v.string(), v.maxLength(10), v.regex(/^[a-z]+$/u))),
    ).toEqual({ bounded: true, maxBytes: 10 });
    // A range across punctuation (`A-z` spans `[\]^_\``) is ASCII, not
    // unreserved: each character may percent-encode to three bytes.
    expect(
      bound(v.pipe(v.string(), v.maxLength(10), v.regex(/^[A-z]+$/u))),
    ).toEqual({ bounded: true, maxBytes: 30 });
    // A negated class, `\s` or `.` admits any character.
    for (const pattern of [/^[^/]+$/u, /^[\s!-~]+$/u, /^a.+$/u]) {
      expect(
        bound(v.pipe(v.string(), v.maxLength(10), v.regex(pattern))),
      ).toEqual({ bounded: true, maxBytes: 90 });
    }
    // A UTF-8 byte bound holds whatever the characters.
    expect(bound(v.pipe(v.string(), v.maxBytes(10)))).toEqual({
      bounded: true,
      maxBytes: 30,
    });
    // A regex length counts code points, which may be astral.
    expect(bound(v.pipe(v.string(), v.regex(/^.{2}$/u)))).toEqual({
      bounded: true,
      maxBytes: 24,
    });
    // A bound after a transform does not bound the wire string.
    expect(bound(v.pipe(v.string(), v.trim(), v.maxLength(10))).bounded).toBe(
      false,
    );
    expect(bound(v.picklist(["draft", "sent"]))).toEqual({
      bounded: true,
      maxBytes: 5,
    });
  });

  test("a pattern that does not span the value, or a loose query, bounds nothing it skips", () => {
    // Unanchored or alternating patterns check only part of the value.
    for (const pattern of [/[a-z]/u, /^a|b$/u, /^[a-z]+/u]) {
      expect(
        valueBound(v.pipe(v.string(), v.maxLength(10), v.regex(pattern))),
      ).toEqual({ bounded: true, maxBytes: 90 });
    }
    // A decimal's wire string is bounded by its own length, not its value.
    expect(valueBound(numberFromString(v.number()))).toEqual({
      bounded: true,
      maxBytes: 32,
    });
    // A list bound after a later transform does not bound the wire list.
    const tag = v.pipe(v.string(), v.maxLength(8), v.regex(/^[a-z]+$/u));
    expect(
      queryValueBound(v.pipe(arrayFromQuery(tag), v.maxLength(5))),
    ).toEqual({ bounded: true, maxBytes: 8, maxItems: 5 });
    expect(
      queryValueBound(
        v.pipe(
          arrayFromQuery(tag),
          v.transform((tags) => [...new Set(tags)]),
          v.maxLength(5),
        ),
      ).bounded,
    ).toBe(false);
    expect(
      routeQueryBound(
        fixtureRoute("/v1/widgets", { query: v.looseObject({ tag }) }),
      ),
    ).toEqual({
      route: "GET /v1/widgets",
      bounded: false,
      fields: ["(loose_object query)"],
    });
  });

  test("a query union is as long as its longest option, and open if any option is", () => {
    const id = v.pipe(v.string(), v.maxLength(10), v.regex(/^[a-z]+$/u));
    expect(
      routeQueryBound(
        fixtureRoute("/v1/widgets", {
          query: v.union([v.object({ id }), v.object({ id, tag: id })]),
        }),
      ),
    ).toEqual({ route: "GET /v1/widgets", bounded: true, maxBytes: 28 });
    expect(
      routeQueryBound(
        fixtureRoute("/v1/widgets", {
          query: v.union([v.object({ id }), v.object({ note: v.string() })]),
        }),
      ),
    ).toEqual({
      route: "GET /v1/widgets",
      bounded: false,
      fields: ["note: string without a length bound"],
    });
    expect(
      queryOffenders([
        fixtureRoute("/v1/widgets", {
          query: v.object({ note: v.pipe(v.string(), v.maxLength(300)) }),
        }),
      ]),
    ).toEqual(["GET /v1/widgets: 2705 bytes"]);
  });

  test("every route's longest valid path fits the edge", () => {
    expect(pathOffenders(apiRoutes.map(censusRoute))).toEqual([]);
  });

  test("every delegated wildcard is still a route", () => {
    const ids = new Set(apiRoutes.map(routeId));
    expect([...DELEGATED_WILDCARDS].filter((id) => !ids.has(id))).toEqual([]);
  });

  test("every route's longest valid query string fits the edge", () => {
    expect(queryOffenders(apiRoutes.map(censusRoute))).toEqual([]);
  });
});
