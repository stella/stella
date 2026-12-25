// Every API write of the web app refreshes what it changes.
//
//   bun scripts/check-web-write-coverage.ts           check
//   bun scripts/check-web-write-coverage.ts --write   drop entries that are fixed
//
// `web-write-coverage.ts` finds the writes and decides which are covered; the
// route table the API serves (`apiRoutes`) and the auth server's endpoints say
// which routes only read. Open writes sit in a baseline of counts by file,
// enclosing function and route. It only shrinks: against the merge base an
// entry may move with its code, never appear beside the ones already there.
//
// `write-resource-map.ts` then compares what each resource mutation names with
// what the routes it writes announce. Its gaps sit, each with its kind, in a
// second baseline that only shrinks.
import { panic } from "better-result";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import * as v from "valibot";

import { STELLA_API_VERSION_PREFIX } from "@stll/api-contract";
import { REALTIME_EVENT_TYPE } from "@stll/api-contract/realtime-events";
import { compareCodeUnit } from "@stll/collation";

import contractPackage from "../packages/api-contract/package.json" with { type: "json" };
import { failCheck } from "../packages/scripts/src/check-failure";
import { AUTH_ROUTE_EFFECTS } from "./auth-client-routes";
import { BASELINE_PATHS } from "./baseline-paths";
import { canonicalBaseRef } from "./canonical-base";
import { guardEnforcesLine } from "./guard-rollouts";
import { isMutationQueryCensusSource } from "./mutation-query-census";
import {
  inspectWebWrites,
  type ServedRoute,
  type WebWrite,
} from "./web-write-coverage";
import {
  announcedRouteKey,
  checkWriteResourceGaps,
  mutationLines,
  type RouteAnnouncement,
  writeResourceGaps,
} from "./write-resource-map";

const ROOT = path.resolve(import.meta.dir, "..");
const BASELINE = BASELINE_PATHS.webWriteCoverage;
const WEB_SOURCES = "apps/web/src/**/*.{ts,tsx,js,jsx,mts,cts,mjs,cjs}";
const RESOURCE_GAPS = BASELINE_PATHS.writeResourceGaps;
const RESOURCE_MAP_GUARD = "write-resource-map";
const MUTATIONS_MODULE = "apps/web/src/lib/workspace-realtime.ts";
const WRITES_MODULE = "apps/web/src/lib/workspaces/realtime-mutation-writes.ts";
const RERUN = "bun run check:web-write-coverage";

const baselineSchema = v.record(
  v.string(),
  v.pipe(v.number(), v.integer(), v.minValue(1)),
);
type WebWriteBaseline = v.InferOutput<typeof baselineSchema>;

/** Stable across line moves: `file#function PUT /v1/route`. */
export const webWriteId = ({ file, route, scope }: WebWrite): string =>
  `${file}#${scope} ${route}`;

const routeOfId = (id: string): string => id.split(" ").slice(-2).join(" ");

export const webWriteBaseline = (
  writes: readonly WebWrite[],
): WebWriteBaseline => {
  const counts = new Map<string, number>();
  for (const write of writes) {
    if (write.outcome.type === "open") {
      const id = webWriteId(write);
      counts.set(id, (counts.get(id) ?? 0) + 1);
    }
  }
  return Object.fromEntries(
    [...counts].toSorted(([left], [right]) => compareCodeUnit(left, right)),
  );
};

/**
 * Entries `after` adds to `before`. Moved code is no new write: an entry that
 * takes the place of a vanished one for the same route does not count.
 */
const additions = (
  before: WebWriteBaseline,
  after: WebWriteBaseline,
): string[] => {
  const vacated = new Map<string, number>();
  for (const [id, count] of Object.entries(before)) {
    const gone = count - (after[id] ?? 0);
    if (gone > 0) {
      const route = routeOfId(id);
      vacated.set(route, (vacated.get(route) ?? 0) + gone);
    }
  }
  return Object.entries(after).flatMap(([id, count]) => {
    const added = count - (before[id] ?? 0);
    if (added <= 0) {
      return [];
    }
    const route = routeOfId(id);
    const room = vacated.get(route) ?? 0;
    vacated.set(route, Math.max(0, room - added));
    return added > room ? [id] : [];
  });
};

const CLASSIFY = {
  api: 'classify the route on the server: `access: "read"` when it only reads, `realtime: noResourceSetUpdates(reason)` when it changes nothing a client lists',
  auth: "give the route its reason in scripts/auth-client-routes.ts when it only reads or changes nothing a client lists",
} as const satisfies Record<WebWrite["client"], string>;

const nextStep = ({ client, route }: WebWrite): string =>
  route.startsWith("ANY ")
    ? "call the client's method where the write runs, so the check can read its route"
    : `declare it by running it in the \`mutationFn\` of \`useResourceMutation\` or \`resourceMutation\`, or ${CLASSIFY[client]}`;

export const describeWebWrite = (write: WebWrite): string =>
  `${write.route} at ${write.file}:${String(write.line)} (${write.scope}) refreshes nothing: ${
    write.outcome.type === "open" ? write.outcome.reason : write.outcome.type
  }. Next: ${nextStep(write)}.`;

export const checkWebWriteBaseline = ({
  writes,
  recorded,
  committed,
}: {
  writes: readonly WebWrite[];
  recorded: WebWriteBaseline;
  /** The merge base's baseline; null when this change introduces it. */
  committed: WebWriteBaseline | null;
}): string[] => {
  const observed = webWriteBaseline(writes);
  const errors: string[] = [];
  for (const [id, count] of Object.entries(observed)) {
    if (count > (recorded[id] ?? 0)) {
      for (const write of writes) {
        if (write.outcome.type === "open" && webWriteId(write) === id) {
          errors.push(describeWebWrite(write));
        }
      }
    }
  }
  for (const [id, count] of Object.entries(recorded)) {
    if (count > (observed[id] ?? 0)) {
      errors.push(`Stale baseline entry, drop it with --write: ${id}`);
    }
  }
  if (committed !== null) {
    for (const id of additions(committed, recorded)) {
      errors.push(`The baseline only shrinks, but this entry is new: ${id}`);
    }
  }
  return errors;
};

/** The recording `--write` leaves: never one that would grow the merge base's. */
export const rewriteWebWriteBaseline = ({
  writes,
  committed,
}: {
  writes: readonly WebWrite[];
  committed: WebWriteBaseline | null;
}): { baseline: WebWriteBaseline } | { errors: string[] } => {
  const baseline = webWriteBaseline(writes);
  const added = new Set(
    committed === null ? [] : additions(committed, baseline),
  );
  return added.size === 0
    ? { baseline }
    : {
        errors: writes
          .filter(
            (write) =>
              write.outcome.type === "open" && added.has(webWriteId(write)),
          )
          .map(describeWebWrite),
      };
};

const routeConfigSchema = v.looseObject({
  access: v.optional(v.unknown()),
  effect: v.optional(v.unknown()),
  realtime: v.nullish(
    v.looseObject({
      scope: v.optional(v.unknown()),
      reason: v.optional(v.string()),
      resourceTypes: v.optional(v.union([v.string(), v.array(v.string())])),
    }),
  ),
});

const declarationOf = ({
  access,
  effect,
  realtime,
}: v.InferOutput<typeof routeConfigSchema>): ServedRoute["declares"] => {
  if (access === "read" || effect === "read") {
    return "read";
  }
  if (!realtime) {
    return "nothing";
  }
  return realtime.scope === "none" ? "no-resource-updates" : "resource-updates";
};

const announcementOf = ({
  realtime,
}: v.InferOutput<typeof routeConfigSchema>): RouteAnnouncement => {
  if (!realtime) {
    return { type: "silent" };
  }
  return realtime.scope === "none"
    ? { type: "none", reason: realtime.reason ?? "" }
    : { type: "resources", resources: [realtime.resourceTypes ?? []].flat() };
};

/**
 * What the server declares about each route it mounts. The API environment
 * defaults come first: route modules read them when they load.
 */
const servedRoutes = async (): Promise<
  (ServedRoute & { announces: RouteAnnouncement })[]
> => {
  await import("../apps/api/src/tests/setup-env");
  const { apiRoutes } = await import("../apps/api/src/api-routes");
  return apiRoutes.map(({ definition, method, path: route }) => {
    const config = v.parse(routeConfigSchema, definition.config);
    return {
      method,
      path: route,
      declares: declarationOf(config),
      announces: announcementOf(config),
    };
  });
};

const authEndpointSchema = v.object({
  path: v.optional(v.string()),
  options: v.optional(
    v.looseObject({
      method: v.optional(v.union([v.string(), v.array(v.string())])),
      metadata: v.optional(
        v.looseObject({ SERVER_ONLY: v.optional(v.unknown()) }),
      ),
    }),
  ),
});
type AuthEndpoint = v.InferOutput<typeof authEndpointSchema>;

/** A mailed or provider link a browser opens with GET, which then writes. */
const isCallbackPath = (route: string): boolean =>
  route.split("/").includes("callback");

/**
 * The endpoints the auth server answers over HTTP. One that only takes GET
 * reads; any other writes, unless `effects` gives the reason it does not.
 */
export const servedAuthRoutes = ({
  endpoints,
  disabledPaths,
  effects = AUTH_ROUTE_EFFECTS,
}: {
  endpoints: readonly AuthEndpoint[];
  disabledPaths: ReadonlySet<string>;
  effects?: typeof AUTH_ROUTE_EFFECTS;
}): ServedRoute[] =>
  endpoints.flatMap(({ path: route, options }) => {
    if (
      route === undefined ||
      disabledPaths.has(route) ||
      options?.metadata?.SERVER_ONLY
    ) {
      return [];
    }
    const methods = [options?.method ?? []].flat();
    const reads = methods.every((method) => method === "GET");
    const effect = effects[route];
    if (methods.length > 0 && reads && !isCallbackPath(route)) {
      return [{ method: "GET", path: route, declares: "read" }];
    }
    return [
      {
        method: methods.find((method) => method !== "GET") ?? "GET",
        path: route,
        declares: effect?.declares ?? "nothing",
      },
    ];
  });

/** Reasons that excuse nothing: unserved, uncalled, or already proven. */
export const staleAuthReasons = ({
  writes,
  routes,
  effects = AUTH_ROUTE_EFFECTS,
}: {
  writes: readonly WebWrite[];
  routes: readonly ServedRoute[];
  effects?: typeof AUTH_ROUTE_EFFECTS;
}): string[] => {
  const called = new Set(
    writes.filter(({ client }) => client === "auth").map(({ route }) => route),
  );
  return Object.keys(effects)
    .filter(
      (listed) =>
        !routes.some(
          ({ method, path: route }) =>
            route === listed &&
            method !== "GET" &&
            called.has(`${method} ${route}`),
        ),
    )
    .map(
      (listed) =>
        `scripts/auth-client-routes.ts gives a reason for ${listed}, which the auth server does not serve, the web app does not call, or its method already proves to read; drop the entry.`,
    );
};

const authRoutes = async (): Promise<ServedRoute[]> => {
  await import("../apps/api/src/tests/setup-env");
  const { getAuth } = await import("../apps/api/src/lib/auth");
  const { api, options } = getAuth();
  return servedAuthRoutes({
    // An endpoint is a function that carries its path and options.
    endpoints: Object.values(api).map(({ options: declared, path: route }) =>
      v.parse(authEndpointSchema, { path: route, options: declared }),
    ),
    disabledPaths: new Set(options.disabledPaths),
  });
};

/** The contract modules, whose constants name some of the auth routes. */
const contractModules = () =>
  new Map(
    Object.entries(contractPackage.exports).map(([name, source]) => {
      const file = path.posix.join("packages/api-contract", source);
      return [
        path.posix.join(contractPackage.name, name),
        { file, text: readFileSync(path.join(ROOT, file), "utf-8") },
      ];
    }),
  );

const mutationsSchema = v.record(
  v.string(),
  v.looseObject({ resources: v.array(v.string()) }),
);
const writesSchema = v.record(
  v.string(),
  v.array(
    v.looseObject({
      type: v.string(),
      method: v.optional(v.string()),
      route: v.string(),
    }),
  ),
);

/**
 * The web modules are loaded by path: a typed import would pull the web app
 * into the project of these scripts.
 */
const loadExport = async (file: string, name: string): Promise<unknown> => {
  const loaded: unknown = await import(path.join(ROOT, file));
  return v.parse(v.looseObject({ [name]: v.unknown() }), loaded)[name];
};

/** The web app writes routes relative to the API version. */
const withoutVersion = (route: string): string =>
  (route.startsWith(`${STELLA_API_VERSION_PREFIX}/`)
    ? route.slice(STELLA_API_VERSION_PREFIX.length)
    : route
  ).replace(/\/$/u, "");

const loadResourceMap = async (
  served: readonly {
    method: string;
    path: string;
    announces: RouteAnnouncement;
  }[],
) => {
  const mutations = v.parse(
    mutationsSchema,
    await loadExport(MUTATIONS_MODULE, "RESOURCE_MUTATION_CONTRACTS"),
  );
  const writes = v.parse(
    writesSchema,
    await loadExport(WRITES_MODULE, "RESOURCE_MUTATION_WRITES"),
  );
  const routes = new Map(
    served.map(({ method, path: route, announces }) => [
      announcedRouteKey(method, withoutVersion(route)),
      announces,
    ]),
  );
  return {
    writes,
    routes,
    gaps: writeResourceGaps({ mutations, writes, routes }),
  };
};

/** Whether this change touches what the mutation names or where it writes. */
const changesMutation = (mutation: string): boolean =>
  [MUTATIONS_MODULE, WRITES_MODULE].some((file) =>
    mutationLines(readFileSync(path.join(ROOT, file), "utf-8"), mutation).some(
      (line) => guardEnforcesLine({ guard: RESOURCE_MAP_GUARD, file, line }),
    ),
  );

const webWrites = ({
  auth,
  routes,
}: {
  auth: readonly ServedRoute[];
  routes: readonly ServedRoute[];
}): WebWrite[] => {
  const files = [...new Bun.Glob(WEB_SOURCES).scanSync({ cwd: ROOT })].toSorted(
    compareCodeUnit,
  );
  const read = (file: string) => readFileSync(path.join(ROOT, file), "utf-8");
  return inspectWebWrites({
    sources: files
      .filter(isMutationQueryCensusSource)
      .map((file) => ({ file, text: read(file) })),
    fixtures: new Map(
      files
        .filter((file) => !isMutationQueryCensusSource(file))
        .map((file) => [file, () => read(file)]),
    ),
    packages: contractModules(),
    routes,
    authRoutes: auth,
  });
};

const git = (args: readonly string[]): string => {
  const result = Bun.spawnSync(["git", ...args], { cwd: ROOT });
  return result.exitCode === 0
    ? result.stdout.toString()
    : panic(`git ${args.join(" ")} failed: ${result.stderr.toString()}`);
};

const comparisonCommit = (): string => {
  const requested = process.env["BASE_SHA"];
  if (requested !== undefined && requested !== "") {
    return git(["rev-parse", "--verify", `${requested}^{commit}`]).trim();
  }
  const base = canonicalBaseRef(ROOT);
  return base.type === "ok"
    ? git(["merge-base", "HEAD", base.ref]).trim()
    : panic(base.detail);
};

/** A write helper another app imports would run where the scan cannot see. */
const outsideImports = (): string[] => {
  const result = Bun.spawnSync(
    [
      "git",
      "grep",
      "--untracked",
      "-nE",
      String.raw`(from|import\(?) *["'][^"']*web/src/[^"']*["']`,
      "--",
      "apps/**/*.ts",
      "apps/**/*.tsx",
      "packages/**/*.ts",
      "packages/**/*.tsx",
      ":!apps/web/**",
    ],
    { cwd: ROOT },
  );
  // git grep exits 1 when nothing matches.
  if (result.exitCode !== 0 && result.exitCode !== 1) {
    panic(`git grep failed: ${result.stderr.toString()}`);
  }
  return result.stdout
    .toString()
    .split("\n")
    .filter((line) => line !== "" && !/\.json["']/u.test(line))
    .map(
      (line) =>
        `${line.trim()} imports web app code; move what both use to a package.`,
    );
};

/** A baseline at the merge base; null when this change introduces it. */
const committedJson = (file: string): unknown => {
  const commit = comparisonCommit();
  return git(["ls-tree", "--name-only", commit, "--", file]) === ""
    ? null
    : JSON.parse(git(["show", `${commit}:${file}`]));
};

const gapTextSchema = v.pipe(v.string(), v.trim(), v.minLength(1));
const standingGapsSchema = v.record(
  v.string(),
  v.variant("kind", [
    v.strictObject({ kind: v.literal("step"), announcedBy: gapTextSchema }),
    v.strictObject({
      kind: v.literal("announced-before"),
      announcedBy: gapTextSchema,
      reason: gapTextSchema,
    }),
    v.strictObject({
      kind: v.literal("other-kind"),
      of: gapTextSchema,
      announcedBy: gapTextSchema,
    }),
    v.strictObject({
      kind: v.literal("user-event"),
      event: v.picklist(Object.values(REALTIME_EVENT_TYPE)),
    }),
    v.strictObject({ kind: v.literal("reason"), reason: gapTextSchema }),
  ]),
);

const main = async (): Promise<number> => {
  const file = path.join(ROOT, BASELINE);
  const committed = v.parse(
    v.nullable(baselineSchema),
    committedJson(BASELINE),
  );
  const auth = await authRoutes();
  const routes = await servedRoutes();
  const writes = webWrites({ auth, routes });
  const gapsFile = path.join(ROOT, RESOURCE_GAPS);
  const { gaps, ...declared } = await loadResourceMap(routes);
  let standing = v.parse(
    standingGapsSchema,
    JSON.parse(readFileSync(gapsFile, "utf-8")),
  );
  let errors: string[];
  if (process.argv.includes("--write")) {
    const rewritten = rewriteWebWriteBaseline({ writes, committed });
    errors = "errors" in rewritten ? rewritten.errors : [];
    if ("baseline" in rewritten) {
      writeFileSync(file, `${JSON.stringify(rewritten.baseline, null, 2)}\n`);
    }
    const open = new Set(gaps.map(({ id }) => id));
    standing = Object.fromEntries(
      Object.entries(standing).filter(([id]) => open.has(id)),
    );
    writeFileSync(gapsFile, `${JSON.stringify(standing, null, 2)}\n`);
  } else {
    errors = checkWebWriteBaseline({
      writes,
      recorded: existsSync(file)
        ? v.parse(baselineSchema, JSON.parse(readFileSync(file, "utf-8")))
        : {},
      committed,
    });
  }
  const resourceMap = checkWriteResourceGaps({
    ...declared,
    gaps,
    recorded: standing,
    committed: v.parse(
      v.nullable(standingGapsSchema),
      committedJson(RESOURCE_GAPS),
    ),
    enforces: changesMutation,
  });
  process.stdout.write(
    resourceMap.notes.map((note) => `Not enforced yet: ${note}\n`).join(""),
  );
  errors = errors.concat(
    resourceMap.errors,
    staleAuthReasons({ writes, routes: auth }),
    outsideImports(),
  );
  if (errors.length > 0) {
    return failCheck({
      check: "check-web-write-coverage",
      summary: "An API write of the web app does not refresh what it changes.",
      details: errors,
      remediation: `Follow each entry's next step; for fixed entries run \`bun scripts/check-web-write-coverage.ts --write\`. ${BASELINE} and ${RESOURCE_GAPS} take no new entries.`,
      rerunCommand: RERUN,
    });
  }
  const count = (type: WebWrite["outcome"]["type"]) =>
    String(writes.filter(({ outcome }) => outcome.type === type).length);
  process.stdout.write(
    `Web writes: ${count("covered")} in a resource mutation, ${count("server-read")} on read routes, ${count("server-unlisted")} on routes that change nothing listed, ${count("open")} open in the baseline.\nMutation resources: ${String(Object.keys(standing).length)} standing gaps, ${String(Object.values(standing).filter(({ kind }) => kind === "reason").length)} of them on a plain reason.\n`,
  );
  return 0;
};

if (import.meta.main) {
  // The route modules open clients that keep the event loop alive.
  process.exit(await main());
}
