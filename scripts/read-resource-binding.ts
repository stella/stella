// What a page read declares, against what the handlers of its routes read.
//
// `TABLE_RESOURCES` says as which resource type a change of each table is
// announced. A read that selects from the table without naming that type stays
// old after somebody else's save. A read that means it says so where it is
// declared:
//
//   // Not refreshed by contact: the list names the client as it was filed.
//
// Naming a type no table stands for is fine; so is one more than needed.
import type { AnnouncedAudiences } from "./announced-audiences";
import type { HandlerReads } from "./handler-table-reads";
import type { TableResource } from "./table-resources";

/** The two lists of a read scoped to one matter or to several. */
export type MatterReads = {
  resources: ReadonlySet<string>;
  organizationReads: ReadonlySet<string>;
};

export type ReadDeclaration = {
  file: string;
  /** The reader's function or key, for the message. */
  name: string;
  /** Resource types every branch of the declaration names. */
  resources: ReadonlySet<string>;
  /** One for each branch whose scope is a matter's. */
  matterReads: readonly MatterReads[];
  /** `METHOD /route` as the web app calls them. */
  routes: readonly string[];
  /** Resource type to the reason written beside the declaration. */
  gaps: ReadonlyMap<string, string>;
};

export type BindingProblem = {
  /** Stable across line moves. */
  key: string;
  message: string;
};

/** A route with the names of its parameters and the API version left out. */
export const routeKey = (method: string, route: string): string =>
  `${method.toUpperCase()} ${
    route
      .replace(/^\/v1(?=\/|$)/u, "")
      .replaceAll(/:[^/]+/gu, ":")
      .replace(/\/$/u, "") || "/"
  }`;

export const NOT_REFRESHED = /\/\/ Not refreshed by (\w+): ([^\n]*\S)/gu;

/** A resource type named in a list the events that carry it never reach. */
const unheardProblems = (
  matterReads: readonly MatterReads[],
  audiences: AnnouncedAudiences,
): BindingProblem[] => {
  const problems = new Map<string, BindingProblem>();
  const unheard = (resource: string, message: string) => {
    const key = `unheard ${resource}`;
    problems.set(key, { key, message });
  };
  for (const { organizationReads, resources } of matterReads) {
    for (const resource of resources.difference(organizationReads)) {
      if (audiences.get(resource)?.has("wider") === true) {
        unheard(
          resource,
          `names ${resource} in \`resources\` alone, but the organization's events carry it too: name it in \`organizationReads\``,
        );
      }
    }
    for (const resource of organizationReads.difference(resources)) {
      if (audiences.get(resource)?.has("matter") === true) {
        unheard(
          resource,
          `names ${resource} in \`organizationReads\` alone, but the matter's events carry it too: name it in \`resources\``,
        );
      }
    }
  }
  return [...problems.values()];
};

type ReadBindingProblemsOptions<THandler> = {
  declaration: ReadDeclaration;
  /** By `routeKey`. */
  handlers: ReadonlyMap<string, THandler>;
  readsOf: (handler: THandler) => HandlerReads;
  audiences: AnnouncedAudiences;
  tables: Readonly<Record<string, TableResource>>;
};

export const readBindingProblems = <THandler>({
  audiences,
  declaration: { gaps, matterReads, resources, routes },
  handlers,
  readsOf,
  tables,
}: ReadBindingProblemsOptions<THandler>): BindingProblem[] => {
  const problems = unheardProblems(matterReads, audiences);
  const lacking = new Map<string, string[]>();
  for (const route of routes) {
    const handler = handlers.get(route);
    if (handler === undefined) {
      problems.push({
        key: `unserved ${route}`,
        message: `reads ${route}, which is no route of the API`,
      });
      continue;
    }
    const { tables: read, unreadable } = readsOf(handler);
    for (const { table, file, line } of read.values()) {
      const entry = tables[table];
      if (entry === undefined) {
        problems.push({
          key: `unmapped ${table}`,
          message: `reads the table ${table}, which TABLE_RESOURCES does not list`,
        });
      } else if (entry.type === "announced" && !resources.has(entry.resource)) {
        lacking.set(entry.resource, [
          ...(lacking.get(entry.resource) ?? []),
          `${table} (${file}:${String(line)}, ${route})`,
        ]);
      }
    }
    for (const { reason, file, line } of unreadable) {
      problems.push({
        key: `unreadable ${file} ${reason}`,
        message: `${route} runs a query this check cannot read: ${reason} (${file}:${String(line)})`,
      });
    }
  }
  for (const [resource, read] of lacking) {
    if (!gaps.has(resource)) {
      problems.push({
        key: `lacks ${resource}`,
        message: `does not name ${resource}, but reads ${read.slice(0, 3).join(", ")}`,
      });
    }
  }
  for (const resource of gaps.keys()) {
    if (!lacking.has(resource)) {
      problems.push({
        key: `stale ${resource}`,
        message: `says it is not refreshed by ${resource}, which it names or does not read; remove that comment`,
      });
    }
  }
  return problems;
};
