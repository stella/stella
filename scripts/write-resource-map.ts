// What each resource mutation of the web app names, against what the routes it
// writes announce to every other open tab.
//
// Both sides are the loaded values: `RESOURCE_MUTATION_CONTRACTS` and
// `RESOURCE_MUTATION_WRITES` of the web app, and the `realtime` declaration of
// each handler in the API's route table. A difference is a gap; the ones that
// stand sit in a baseline that only shrinks, each with the kind of gap it is.
// Every kind but a plain reason names what tells the other tabs, and the check
// reads that it does.

import { panic } from "better-result";

import { USER_EVENT_READS } from "@stll/api-contract/realtime-events";

/** What a served route declares about the resource sets it changes. */
export type RouteAnnouncement =
  | { type: "silent" }
  | { type: "none"; reason: string }
  | { type: "resources"; resources: readonly string[] };

export type MutationResources = Readonly<
  Record<string, { resources: readonly string[] }>
>;
export type MutationWrites = Readonly<
  Record<
    string,
    readonly { type: string; method?: string | undefined; route: string }[]
  >
>;

export type WriteResourceGap = {
  mutation: string;
  /** Stable across line moves; the key of its baseline entry. */
  id: string;
  problem: string;
  /** The named resource one route does not announce; null for other gaps. */
  missing: { resource: string; route: string } | null;
};

/** Why a difference stands. */
export type StandingGap =
  /** A later step of the same save announces the resource. */
  | { kind: "step"; announcedBy: string }
  /** An earlier step announced it, and this one changes nothing of it. */
  | { kind: "announced-before"; announcedBy: string; reason: string }
  /** The route writes one kind of item; `of` is the kind with the resource,
   *  which its own route announces. */
  | { kind: "other-kind"; of: string; announcedBy: string }
  /** A user event tells the people concerned; the handler's declaration names
   *  it. */
  | { kind: "user-event"; event: string }
  | { kind: "reason"; reason: string };

const HANDLER_ROUTE = "handler-route";

/** `PUT /contacts/:`, the same for every name of a path parameter. */
export const announcedRouteKey = (method: string, route: string): string =>
  `${method} ${route.replaceAll(/:[^/]+/gu, ":")}`;

type WriteResourceGapsOptions = {
  mutations: MutationResources;
  writes: MutationWrites;
  /** By `announcedRouteKey`, relative to the API version. */
  routes: ReadonlyMap<string, RouteAnnouncement>;
};

export const writeResourceGaps = ({
  mutations,
  writes,
  routes,
}: WriteResourceGapsOptions): WriteResourceGap[] =>
  Object.entries(mutations).flatMap(([mutation, { resources }]) => {
    const gap = (
      what: string,
      problem: string,
      missing: WriteResourceGap["missing"] = null,
    ): WriteResourceGap => ({
      mutation,
      id: `${mutation} ${what}`,
      problem,
      missing,
    });
    const all = writes[mutation] ?? [];
    const handlerWrites = all.filter(({ type }) => type === HANDLER_ROUTE);
    // The auth server announces its own writes; no handler declares them.
    if (all.length > 0 && handlerWrites.length === 0) {
      return [];
    }
    const gaps: WriteResourceGap[] = [];
    const announced = new Set<string>();
    // Each route owes every resource the mutation names, or a recorded reason:
    // what another route announces does not tell whether this one forgot it.
    const reportMissing = (key: string, declared: readonly string[]) => {
      for (const resource of resources) {
        if (!declared.includes(resource)) {
          gaps.push(
            gap(
              `missing ${resource} ${key}`,
              `the mutation names ${resource}, which ${key} does not announce`,
              { resource, route: key },
            ),
          );
        }
      }
    };
    for (const { method = "", route } of handlerWrites) {
      const key = announcedRouteKey(method, route);
      const announcement = routes.get(key);
      switch (announcement?.type) {
        case undefined:
          gaps.push(gap(`unserved ${key}`, `${key} is no route of the API`));
          break;
        case "silent":
          gaps.push(
            gap(
              `silent ${key}`,
              `the handler of ${key} declares no \`realtime\``,
            ),
          );
          break;
        case "none":
          reportMissing(key, []);
          break;
        case "resources":
          for (const resource of announcement.resources) {
            announced.add(resource);
          }
          reportMissing(key, announcement.resources);
          break;
        default:
          announcement satisfies never;
          return panic("Unknown route announcement");
      }
    }
    for (const resource of announced) {
      if (!resources.includes(resource)) {
        gaps.push(
          gap(
            `unnamed ${resource}`,
            `its routes announce ${resource}, which the mutation does not name`,
          ),
        );
      }
    }
    return gaps;
  });

/** The lines of a mutation's member in the object literal of a module. */
export const mutationLines = (
  sourceText: string,
  mutation: string,
): number[] => {
  const lines = sourceText.split("\n");
  const start = lines.findIndex((line) => line.startsWith(`  ${mutation}: `));
  if (start === -1) {
    return [];
  }
  const length = lines
    .slice(start)
    .findIndex((line) => /^ {2}(?:[\]}].*|\w+: .*),$/u.test(line));
  if (length === -1) {
    return panic(`The member "${mutation}" has no closing line`);
  }
  return Array.from({ length: length + 1 }, (_, offset) => start + offset + 1);
};

type StandingGapProblemOptions = {
  gap: WriteResourceGap;
  standing: StandingGap;
  writes: MutationWrites;
  routes: ReadonlyMap<string, RouteAnnouncement>;
};

/** What is untrue about the recorded kind of a gap; null when it holds. */
const standingGapProblem = ({
  gap: { mutation, missing },
  standing,
  writes,
  routes,
}: StandingGapProblemOptions): string | null => {
  if (standing.kind === "reason") {
    return null;
  }
  if (missing === null) {
    return `only a route that lacks a resource can be "${standing.kind}"`;
  }
  if (standing.kind === "user-event") {
    // Only these reach a person's own devices; a matter or organization event
    // tells nobody of a personal change.
    if (!Object.hasOwn(USER_EVENT_READS, standing.event)) {
      return `${standing.event} is no event of a person's own channel`;
    }
    const announcement = routes.get(missing.route);
    return announcement?.type === "none" &&
      announcement.reason.includes(standing.event)
      ? null
      : `the \`realtime\` of ${missing.route} does not name the user event ${standing.event}`;
  }
  const { announcedBy } = standing;
  // In the order the save calls them.
  const steps = (writes[mutation] ?? []).map(({ method = "", route }) =>
    announcedRouteKey(method, route),
  );
  const position = steps.indexOf(announcedBy);
  if (position === -1) {
    return `the mutation does not write ${announcedBy}`;
  }
  const announcement = routes.get(announcedBy);
  if (
    announcement?.type !== "resources" ||
    !announcement.resources.includes(missing.resource)
  ) {
    return `${announcedBy} does not announce ${missing.resource}`;
  }
  const distance = position - steps.indexOf(missing.route);
  switch (standing.kind) {
    case "step":
      return distance > 0
        ? null
        : `${announcedBy} is no later step than ${missing.route}`;
    case "announced-before":
      return distance < 0
        ? null
        : `${announcedBy} is no earlier step than ${missing.route}`;
    case "other-kind":
      return null;
    default:
      standing satisfies never;
      return panic("Unknown kind of resource gap");
  }
};

type StandingGaps = Readonly<Record<string, StandingGap>>;

type CheckWriteResourceGapsOptions = {
  gaps: readonly WriteResourceGap[];
  writes: MutationWrites;
  /** By `announcedRouteKey`, relative to the API version. */
  routes: ReadonlyMap<string, RouteAnnouncement>;
  /** By gap id, why the difference stands. */
  recorded: StandingGaps;
  /** The merge base's record; null when this change introduces it. */
  committed: StandingGaps | null;
  /** Whether a new gap of the mutation fails this change. */
  enforces: (mutation: string) => boolean;
};

export const checkWriteResourceGaps = ({
  gaps,
  writes,
  routes,
  recorded,
  committed,
  enforces,
}: CheckWriteResourceGapsOptions): { errors: string[]; notes: string[] } => {
  const errors: string[] = [];
  const notes: string[] = [];
  for (const gap of gaps) {
    const { id, mutation, problem } = gap;
    const standing = recorded[id];
    if (standing === undefined) {
      const finding = `${mutation}: ${problem}. Next: declare in the handler's \`realtime\` what the write changes, and name the same resources in RESOURCE_MUTATION_CONTRACTS.`;
      (enforces(mutation) ? errors : notes).push(finding);
      continue;
    }
    const untrue = standingGapProblem({ gap, standing, writes, routes });
    if (untrue !== null) {
      errors.push(`The record of "${id}" does not hold: ${untrue}.`);
    }
  }
  const observed = new Set(gaps.map(({ id }) => id));
  for (const [id, { kind }] of Object.entries(recorded)) {
    if (!observed.has(id)) {
      errors.push(`Stale resource gap, drop it with --write: ${id}`);
    }
    if (committed !== null && !Object.hasOwn(committed, id)) {
      errors.push(`The resource gaps only shrink, but this one is new: ${id}`);
    }
    const before = committed?.[id]?.kind ?? "reason";
    if (kind === "reason" && before !== "reason") {
      errors.push(
        `A gap of the checked kind "${before}" takes no plain reason instead: ${id}`,
      );
    }
  }
  return { errors, notes };
};
