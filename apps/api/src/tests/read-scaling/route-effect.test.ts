import { panic } from "better-result";
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import * as v from "valibot";

import { treeBaseRevision } from "@stll/scripts/src/tree-base-revision";

import type { RouteEntry } from "@/api/http/route";
import { isRecord } from "@/api/lib/type-guards";
import { PUBLIC_CORPUS_ROUTE_POLICY } from "@/api/public-corpus-policy";
import { apiApp } from "@/api/server";
import { MEASURED_REQUEST_SURFACES } from "@/api/tests/query-perf/request-surface-definition";

import { runLedgerMembershipGuard } from "../../../../../scripts/ledger-membership.ts";
import {
  type OwnerReach,
  reachOwners,
  ROUTE_EFFECT_SOURCE_ROOT,
} from "./route-effect-owners";
import { methodMovedBaseEntries } from "./surface";

/**
 * A route's declared effect is checked, not trusted. A declared read must
 * show no write in its config, reach no write owner, and be proven read
 * only. Everything else is a write, or `unverified` while unproven; a public
 * route may be `unverified` only on the dateless shrink-only baseline.
 */

const repoRoot = path.resolve(import.meta.dir, "../../../../..");
const READ_ONLY_RUNS =
  "apps/api/src/tests/read-scaling/route-effect-read-only-runs.json";
const UNVERIFIED_READS =
  "apps/api/src/tests/read-scaling/unverified-reads.json";

const parseIdList = (text: string, label: string): string[] => {
  const parsed = v.safeParse(v.array(v.string()), JSON.parse(text));
  return parsed.success
    ? parsed.output
    : panic(`${label} must be a list of route ids`);
};

const readIdList = (relative: string) =>
  parseIdList(readFileSync(path.join(repoRoot, relative), "utf-8"), relative);

const routeId = ({ method, path: routePath }: RouteEntry) =>
  `${method} ${routePath}`;

/**
 * Reads proven to write nothing: the declared reads route tests ran with
 * their database read only, and the request work gate's surfaces, whose
 * every statement runs as the public-law reader in a read-only transaction.
 * Every declared read runs read only in each route test that drives it, so
 * a read that writes fails there. CI reports which proofs each run re-proved:
 * every API test shard sets `ROUTE_EFFECT_PROOF_FILE` (see `pglite-test-db.ts`)
 * and uploads its report (`scripts/route-effect-proofs.ts`).
 */
const provenReads = () =>
  new Set([...readIdList(READ_ONLY_RUNS), ...MEASURED_REQUEST_SURFACES.routes]);

/** What a route's config declares that only a write does. */
const configWrites = (config: Record<string, unknown>): string[] => {
  const delivery = config["contentDelivery"];
  const mutation = config["aggregateMutation"];
  return [
    config["access"] === "write" ? "its capability declares a write" : "",
    config["requiresUsage"] === undefined ? "" : "it meters usage",
    config["actionAdmission"] === undefined ? "" : "it admits an action",
    config["idempotency"] === undefined ? "" : "it replays a mutation",
    isRecord(mutation) && mutation["type"] === "aggregate"
      ? "it mutates an aggregate"
      : "",
    isRecord(delivery) && delivery["type"] === "audited"
      ? "it records a delivery audit row"
      : "",
  ].filter((reason) => reason !== "");
};

/** The modules this process has loaded, by absolute path. */
const loadedModules = createRequire(import.meta.url).cache;

const mountedNonWrites = () =>
  apiApp.routes.filter(
    ({ definition }) => definition.config.effect !== "write",
  );

test("a route whose config writes declares a write", () => {
  expect(
    mountedNonWrites().flatMap((entry) =>
      configWrites(entry.definition.config).map(
        (reason) => `${routeId(entry)}: ${reason}`,
      ),
    ),
  ).toEqual([]);
});

/**
 * Each mounted route the owner walk reaches, with the owner kind and the
 * path. Definitions are matched by identity to the exports of modules the
 * server already loaded: importing any other could run its side effects.
 */
const routesReachingOwners = async () => {
  const reach = reachOwners();
  const byDefinition = new Map<object, RouteEntry>(
    apiApp.routes.map((entry) => [entry.definition, entry]),
  );
  const found: { entry: RouteEntry; reached: OwnerReach }[] = [];
  const files = new Set(
    [...reach.keys()].map((key) => key.slice(0, key.indexOf("#"))),
  );
  for (const file of files) {
    const absolute = path.join(ROUTE_EFFECT_SOURCE_ROOT, file);
    if (loadedModules[absolute] === undefined) {
      continue;
    }
    const exports: unknown = await import(absolute);
    if (!isRecord(exports)) {
      continue;
    }
    for (const [name, value] of Object.entries(exports)) {
      const entry = isRecord(value) ? byDefinition.get(value) : undefined;
      const reached = reach.get(`${file}#${name}`);
      if (entry !== undefined && reached !== undefined) {
        found.push({ entry, reached });
      }
    }
  }
  return found;
};

// timeout: parses and walks the whole API source.
test("a route that reaches a metering, admission, model or account-delete owner declares a write", async () => {
  const found = await routesReachingOwners();
  // The walk sees the writers it must, so an empty answer below means none.
  expect(
    found
      .filter(({ entry }) =>
        [
          "POST /v1/me/delete/verify",
          "POST /v1/chat/threads/:threadId/suggested-prompts",
        ].includes(routeId(entry)),
      )
      .map(({ entry, reached }) => `${routeId(entry)}: ${reached.kind}`)
      .toSorted(),
  ).toEqual([
    "POST /v1/chat/threads/:threadId/suggested-prompts: metering",
    "POST /v1/me/delete/verify: delete",
  ]);
  expect(
    found
      .filter(({ entry }) => entry.definition.config.effect !== "write")
      .map(
        ({ entry, reached }) =>
          `${routeId(entry)}: ${reached.kind} via ${reached.path.join(" > ")}`,
      )
      .toSorted(),
  ).toEqual([]);
}, 120_000);

test("every declared read is proven", () => {
  const proven = provenReads();
  expect(
    apiApp.routes
      .filter(({ definition }) => definition.config.effect === "read")
      .map(routeId)
      .filter((id) => !proven.has(id))
      .map(
        (id) =>
          `${id}: prove it read only in a route test, or declare it unverified`,
      ),
  ).toEqual([]);
});

const publicRouteIds = () =>
  new Set(
    Object.keys(PUBLIC_CORPUS_ROUTE_POLICY).map((key) => {
      const space = key.indexOf(" ");
      return `${key.slice(0, space)} /v1${key.slice(space + 1)}`;
    }),
  );

test("the unverified-read baseline holds only unverified routes and only shrinks", () => {
  const effects = new Map(
    apiApp.routes.map((entry) => [
      routeId(entry),
      entry.definition.config.effect,
    ]),
  );
  const baseline = readIdList(UNVERIFIED_READS);
  expect(
    baseline.flatMap((id) => {
      const effect = effects.get(id);
      if (effect === undefined) {
        return [`${id}: no longer mounted; remove it`];
      }
      return effect === "unverified"
        ? []
        : [`${id}: declares ${effect}; remove it from the baseline`];
    }),
  ).toEqual([]);
  // A public route may not be unverified, except while it waits here.
  const waiting = new Set(baseline);
  expect(
    [...publicRouteIds()]
      .filter((id) => effects.get(id) === "unverified" && !waiting.has(id))
      .map((id) => `${id}: a public route may not be unverified`),
  ).toEqual([]);
  expect(
    runLedgerMembershipGuard({
      ledgerRel: UNVERIFIED_READS,
      repoRoot,
      parseLedger: parseIdList,
      normalizeBaseEntries: ({ entries }) =>
        methodMovedBaseEntries({
          base: entries,
          mounted: apiApp.routes.map(routeId),
        }),
      label: "unverified-reads",
      remediation: "prove the route read only in a route test instead",
      args: ["--base", treeBaseRevision({ repoRoot })],
    }),
  ).toBe(0);
});

test("every read-only run names a mounted declared read", () => {
  const reads = new Set(
    apiApp.routes
      .filter(({ definition }) => definition.config.effect === "read")
      .map(routeId),
  );
  expect(
    readIdList(READ_ONLY_RUNS)
      .filter((id) => !reads.has(id))
      .map((id) => `${id}: not a mounted read; collect the runs again`),
  ).toEqual([]);
});
