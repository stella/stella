// Every way a person changes something in stella, every screen and every queue
// is covered by a core journey (`apps/web/e2e/core`), is a known gap, or has a
// dated exception.
//
//   bun scripts/journey-coverage.ts --write       drop gaps a journey now covers
//   bun scripts/journey-coverage.ts --open <id>   fail while an exception is needed
//
// `workflow-evidence.ts` runs the check. A journey states which screens and
// queues it covers. The resources it writes are read from its required
// evidence, so a journey cannot claim a write it never proves. What no browser
// journey can cover counts as covered while `journey-free-surfaces.ts` finds
// it so in the sources.

import { panic } from "better-result";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";

import { BULLMQ_QUEUE_HOSTS } from "../apps/api/src/bullmq-queue-hosts";
import type { WriteKinds } from "../apps/web/e2e/core/areas/area";
import { WRITE_KINDS } from "../apps/web/e2e/core/evidence";
import { screensOf, webScreens } from "../apps/web/e2e/core/screens";
import {
  CORE_WORKFLOW,
  JOURNEY_COVERS,
  REQUIRED_EVIDENCE,
} from "../apps/web/e2e/core/workflows";
import {
  listCommitBlobs,
  readRevisionFiles,
} from "../packages/scripts/src/git-objects";
import { BASELINE_PATHS } from "./baseline-paths";
import { writeCapabilities } from "./capability-document";
import { DAY_MS } from "./flaky-test-quarantine";
import {
  isArea,
  isJourneyExceptionSource,
  JOURNEY_EXCEPTION_DIRECTORY as EXCEPTIONS,
  type JourneyException,
  journeyExceptionSource,
  type JourneyGaps,
  parseJourneyException,
  parseJourneyGaps,
} from "./journey-exceptions";
import { journeyFreeSurfaces } from "./journey-free-surfaces";

/** Stands for a path parameter; some kinds accept only a stored identifier. */
const SAMPLE_ID = "00000000-0000-0000-0000-000000000000";

const CATALOG = "docs/capability-coverage.md";
const ROUTES = "apps/web/src/routes/";
export const QUEUES = "apps/api/src/bullmq-queue-hosts.ts";
const GAPS = BASELINE_PATHS.journeyGaps;
export const MAX_EXCEPTION_DAYS = 30;

const resourceOf = (capability: string) =>
  capability.split(".").slice(0, -1).join(".");

/** Each documented write route, as `METHOD /path`, with the resource it saves. */
export const writeRoutes = (markdown: string) => {
  const writes = new Set(writeCapabilities(markdown));
  const routes = new Map<string, string>();
  for (const line of markdown.split("\n")) {
    const id = /^\| `([^`]+)` \|/u.exec(line)?.at(1);
    if (id === undefined || !writes.has(id)) {
      continue;
    }
    const cell = line.split("|").at(-2) ?? "";
    for (const [, route] of cell.matchAll(/`([A-Z]+ \/[^`]+)`/gu)) {
      if (route !== undefined) {
        routes.set(route, resourceOf(id));
      }
    }
  }
  return routes;
};

const parameterCount = (route: string) => route.split("/:").length - 1;

/**
 * The resource a write kind saves. A pattern whose parameter also accepts a
 * fixed segment matches several routes; the one with the most parameters is
 * the route it was written for.
 */
export const resourceOfPattern = (
  pattern: RegExp,
  routes: ReadonlyMap<string, string>,
) => {
  let owner: { parameters: number; resource: string } | undefined;
  for (const [route, resource] of routes) {
    const parameters = parameterCount(route);
    if (
      pattern.test(route.replaceAll(/:[^/]+/gu, () => SAMPLE_ID)) &&
      (owner === undefined || parameters > owner.parameters)
    ) {
      owner = { parameters, resource };
    }
  }
  return owner?.resource;
};

type Journey = {
  evidence: readonly string[];
  screens: readonly string[];
  queues: readonly string[];
};

type CoveredOptions = {
  journeys: readonly Journey[];
  kinds: WriteKinds;
  routes: ReadonlyMap<string, string>;
};

/** Everything the registered journeys cover. */
export const coveredSurfaces = ({ journeys, kinds, routes }: CoveredOptions) =>
  new Set(
    journeys.flatMap(({ evidence, screens, queues }) => [
      ...evidence
        .map((name) => kinds[name])
        .filter((kind) => kind !== undefined)
        .map(({ pattern }) => resourceOfPattern(pattern, routes))
        .filter((resource) => resource !== undefined)
        .map((resource) => `write:${resource}`),
      ...screens.map((screen) => `screen:${screen}`),
      ...queues.map((queue) => `queue:${queue}`),
    ]),
  );

type SurfaceSources = {
  catalog: string;
  screens: Iterable<string>;
  queues: Iterable<string>;
};

export const surfacesOf = ({ catalog, screens, queues }: SurfaceSources) =>
  new Set([
    ...writeCapabilities(catalog).map((id) => `write:${resourceOf(id)}`),
    ...[...screens].map((screen) => `screen:${screen}`),
    ...[...queues].map((queue) => `queue:${queue}`),
  ]);

export type CoverageState = {
  surfaces: ReadonlySet<string>;
  gaps: JourneyGaps;
  exceptions: readonly JourneyException[];
};

type CoverageFailuresOptions = {
  current: CoverageState & { covered: ReadonlySet<string> };
  /** Undefined until the gap list exists on the base revision. */
  base: CoverageState | undefined;
  now: Date;
};

const exceptedBy = (exceptions: readonly JourneyException[]) =>
  new Set(exceptions.flatMap(({ covers }) => covers));

export const coverageFailures = ({
  current: { surfaces, covered, gaps, exceptions },
  base,
  now,
}: CoverageFailuresOptions) => {
  const excepted = exceptedBy(exceptions);
  const areas = new Set(Object.values(gaps).map((area) => `area:${area}`));
  const wasCovered = (surface: string) =>
    base !== undefined &&
    base.surfaces.has(surface) &&
    !Object.hasOwn(base.gaps, surface) &&
    !exceptedBy(base.exceptions).has(surface);
  const failures: string[] = [];

  for (const surface of surfaces) {
    if (covered.has(surface)) {
      if (Object.hasOwn(gaps, surface)) {
        failures.push(
          `${surface} is covered: run bun scripts/journey-coverage.ts --write`,
        );
      }
      if (excepted.has(surface)) {
        failures.push(
          `${surface} is covered: remove it from its exception in ${EXCEPTIONS}`,
        );
      }
    } else if (wasCovered(surface)) {
      failures.push(
        `${surface} was covered: restore its journey, or add one now that it needs one`,
      );
    } else if (Object.hasOwn(gaps, surface)) {
      if (base !== undefined && base.gaps[surface] !== gaps[surface]) {
        failures.push(
          `${GAPS} only shrinks: add a journey that covers ${surface}, or an exception with a date in ${EXCEPTIONS}`,
        );
      }
    } else if (!excepted.has(surface)) {
      failures.push(
        `Add a journey that covers ${surface}, or an exception with a date in ${EXCEPTIONS}`,
      );
    }
  }
  for (const surface of Object.keys(gaps)) {
    if (!surfaces.has(surface)) {
      failures.push(
        `${surface} no longer exists: run bun scripts/journey-coverage.ts --write`,
      );
    }
  }
  // Two changes can close the last gaps of an area in one queue build, so its
  // exception may stay; without a gap it excuses nothing and has no deadline.
  const known = new Set([
    ...surfaces,
    ...areas,
    ...[...exceptedBy(base?.exceptions ?? [])].filter(isArea),
  ]);
  for (const claim of [...covered, ...excepted]) {
    if (!known.has(claim)) {
      failures.push(
        `${claim} does not exist: correct or remove it in the journey or the exception that names it`,
      );
    }
  }
  for (const area of areas) {
    if (!excepted.has(area)) {
      failures.push(`The gaps of ${area} need an exception with a date`);
    }
  }
  if (base !== undefined) {
    const earlier = new Map(base.exceptions.map((item) => [item.id, item]));
    const latest = now.getTime() + MAX_EXCEPTION_DAYS * DAY_MS;
    for (const { id, expiresAt } of exceptions) {
      if (
        earlier.get(id)?.expiresAt !== expiresAt &&
        Date.parse(expiresAt) > latest
      ) {
        failures.push(
          `The exception ${id} may last at most ${MAX_EXCEPTION_DAYS} days`,
        );
      }
    }
  }
  return failures;
};

/** The gaps that are still gaps. */
export const remainingGaps = (
  gaps: JourneyGaps,
  {
    surfaces,
    covered,
  }: Pick<CoverageFailuresOptions["current"], "surfaces" | "covered">,
) =>
  Object.fromEntries(
    Object.entries(gaps).filter(
      ([surface]) => surfaces.has(surface) && !covered.has(surface),
    ),
  );

const readJourneyExceptions = () =>
  readdirSync(EXCEPTIONS)
    .toSorted()
    .map((name) => {
      const file = `${EXCEPTIONS}/${name}`;
      return parseJourneyException(file, readFileSync(file, "utf-8"));
    });

const readGaps = () => parseJourneyGaps(readFileSync(GAPS, "utf-8"));

const currentState = () => {
  const catalog = readFileSync(CATALOG, "utf-8");
  return {
    surfaces: surfacesOf({
      catalog,
      screens: webScreens(),
      queues: Object.keys(BULLMQ_QUEUE_HOSTS),
    }),
    covered: coveredSurfaces({
      journeys: Object.values(CORE_WORKFLOW).map((tag) => ({
        evidence: REQUIRED_EVIDENCE[tag],
        screens: JOURNEY_COVERS.get(tag)?.screens ?? [],
        queues: JOURNEY_COVERS.get(tag)?.queues ?? [],
      })),
      kinds: WRITE_KINDS,
      routes: writeRoutes(catalog),
    }).union(new Set(journeyFreeSurfaces())),
    gaps: readGaps(),
    exceptions: readJourneyExceptions(),
  };
};

/** Queue names as the source of an earlier revision lists them. A test holds
 *  the present source to the names its module exports. */
export const queueNames = (source: string) =>
  [...source.matchAll(/^ {2}"?([a-z0-9-]+)"?:/gmu)].map(
    ([, name]) => name ?? panic("Unnamed queue"),
  );

const baseState = (
  repository: string,
  revision: string,
): CoverageState | undefined => {
  const listed = listCommitBlobs({
    repository,
    revision,
    paths: [ROUTES, EXCEPTIONS, GAPS],
  });
  if (listed.type === "failed") {
    return panic(listed.detail);
  }
  const files = listed.blobs.map(({ file }) => file);
  if (!files.includes(GAPS)) {
    return undefined;
  }
  const exceptions = files.filter(isJourneyExceptionSource);
  const read = readRevisionFiles({
    repository,
    revision,
    files: [CATALOG, QUEUES, GAPS, ...exceptions],
    missingObjects: "fetch",
  });
  if (read.type === "failed") {
    return panic(read.detail);
  }
  const text = (file: string) =>
    new TextDecoder().decode(
      read.contents.get(file) ?? panic(`Missing ${file} on the base revision`),
    );
  return {
    surfaces: surfacesOf({
      catalog: text(CATALOG),
      screens: screensOf(
        files
          .filter((file) => file.startsWith(ROUTES))
          .map((file) => file.slice(ROUTES.length)),
      ),
      queues: queueNames(text(QUEUES)),
    }),
    gaps: parseJourneyGaps(text(GAPS)),
    exceptions: exceptions.map((file) =>
      parseJourneyException(file, text(file)),
    ),
  };
};

export const journeyCoverageFailures = (repository: string, base: string) =>
  coverageFailures({
    current: currentState(),
    base: baseState(repository, base),
    now: new Date(),
  });

/** What one exception still excuses; empty once journeys cover all of it. */
export const openSurfaces = (
  { covers }: Pick<JourneyException, "covers">,
  { gaps, covered }: { gaps: JourneyGaps; covered: ReadonlySet<string> },
) => [
  ...covers.filter((surface) => !isArea(surface) && !covered.has(surface)),
  ...Object.entries(gaps)
    .filter(
      ([surface, area]) =>
        covers.includes(`area:${area}`) && !covered.has(surface),
    )
    .map(([surface]) => surface),
];

if (import.meta.main) {
  const [mode = "", id] = process.argv.slice(2);
  const state = currentState();
  switch (mode) {
    case "--write":
      writeFileSync(
        GAPS,
        `${JSON.stringify(remainingGaps(state.gaps, state), null, 2)}\n`,
      );
      break;
    case "--open": {
      const exception =
        state.exceptions.find((item) => item.id === id) ??
        panic(`Unknown journey exception ${String(id)}`);
      const open = openSurfaces(exception, state);
      if (open.length > 0) {
        panic(`No journey covers yet:\n${open.join("\n")}`);
      }
      console.log(
        `Journeys cover all of it: remove ${journeyExceptionSource(exception.id)}`,
      );
      break;
    }
    default:
      panic("Usage: bun scripts/journey-coverage.ts --write | --open <id>");
  }
}
