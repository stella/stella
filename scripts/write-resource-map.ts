// What each resource mutation of the web app names, against what the routes it
// writes announce to every other open tab.
//
// Both sides are the loaded values: `RESOURCE_MUTATION_CONTRACTS` and
// `RESOURCE_MUTATION_WRITES` of the web app, and the `realtime` declaration of
// each handler in the API's route table. A difference is a gap; the ones that
// have a reason sit in a baseline that only shrinks.

import { panic } from "better-result";

/** What a served route declares about the resource sets it changes. */
export type RouteAnnouncement =
  | { type: "silent" }
  | { type: "none" }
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
};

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
    const gap = (what: string, problem: string): WriteResourceGap => ({
      mutation,
      id: `${mutation} ${what}`,
      problem,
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

type GapReasons = Readonly<Record<string, string>>;

type CheckWriteResourceGapsOptions = {
  gaps: readonly WriteResourceGap[];
  /** By gap id, why the difference stands. */
  recorded: GapReasons;
  /** The merge base's record; null when this change introduces it. */
  committed: GapReasons | null;
  /** Whether a new gap of the mutation fails this change. */
  enforces: (mutation: string) => boolean;
};

export const checkWriteResourceGaps = ({
  gaps,
  recorded,
  committed,
  enforces,
}: CheckWriteResourceGapsOptions): { errors: string[]; notes: string[] } => {
  const errors: string[] = [];
  const notes: string[] = [];
  for (const { id, mutation, problem } of gaps) {
    if (!Object.hasOwn(recorded, id)) {
      const finding = `${mutation}: ${problem}. Next: declare in the handler's \`realtime\` what the write changes, and name the same resources in RESOURCE_MUTATION_CONTRACTS.`;
      (enforces(mutation) ? errors : notes).push(finding);
    }
  }
  const observed = new Set(gaps.map(({ id }) => id));
  for (const id of Object.keys(recorded)) {
    if (!observed.has(id)) {
      errors.push(`Stale resource gap, drop it with --write: ${id}`);
    }
    if (committed !== null && !Object.hasOwn(committed, id)) {
      errors.push(`The resource gaps only shrink, but this one is new: ${id}`);
    }
  }
  return { errors, notes };
};
