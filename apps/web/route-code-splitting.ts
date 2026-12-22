import { getConfig, physicalGetRouteNodes } from "@tanstack/router-generator";
import { panic } from "better-result";
import { readFile } from "node:fs/promises";
import path from "node:path";

import {
  identifierKeyName,
  isKeyValueProperty,
  type Node,
  parseSource,
  walk,
} from "@stll/scripts/src/syntax-tree";

import { ROUTE_TREE_OPTIONS, routeTreeOptions } from "./route-tree.config.ts";

const ROUTES_DIRECTORY = path.resolve(
  import.meta.dirname,
  ROUTE_TREE_OPTIONS.srcDirectory,
  ROUTE_TREE_OPTIONS.routesDirectory,
);

const DELEGATED_VIEW = "LeafPendingView";

/** Whether a node names the view: an identifier, a JSX tag or a string key. */
const namesDelegatedView = (node: Node): boolean => {
  if (node.type === "Identifier" || node.type === "JSXIdentifier") {
    return node.name === DELEGATED_VIEW;
  }
  return node.type === "Literal" && node.value === DELEGATED_VIEW;
};

/**
 * The id of `createFileRoute("id")({ …, pendingComponent: LeafPendingView })`
 * when the innermost ancestors of the view's name are exactly that.
 */
const delegatingRouteId = (
  view: Node,
  ancestors: readonly Node[],
): string | undefined => {
  const call = ancestors.at(-3);
  const options = ancestors.at(-2);
  const property = ancestors.at(-1);
  if (
    property === undefined ||
    !isKeyValueProperty(property, options) ||
    identifierKeyName(property) !== "pendingComponent" ||
    property.value !== view ||
    call?.type !== "CallExpression" ||
    call.arguments[0] !== options ||
    call.callee.type !== "CallExpression" ||
    call.callee.callee.type !== "Identifier" ||
    call.callee.callee.name !== "createFileRoute"
  ) {
    return undefined;
  }
  const id = call.callee.arguments.at(0);
  return id?.type === "Literal" && typeof id.value === "string"
    ? id.value
    : undefined;
};

/**
 * The id of the layout a route file defines with `LeafPendingView`, or
 * undefined when the file does not use that view. Any use this cannot read
 * stops the build: taken for a page's own view, it would be split.
 */
export const readDelegatedPendingRouteId = (
  file: string,
  sourceText: string,
): string | undefined => {
  if (!sourceText.includes(DELEGATED_VIEW)) {
    return undefined;
  }
  const { module, program } = parseSource(file, sourceText);
  // The generator leaves a file without a `Route` export out of the tree.
  const isRoute = module.staticExports.some(({ entries }) =>
    entries.some(({ exportName }) => exportName.name === "Route"),
  );
  if (!isRoute) {
    return undefined;
  }
  const ids: (string | undefined)[] = [];
  const mentions = new Set<Node>();
  walk(program, (node, ancestors) => {
    if (
      node.type === "ImportSpecifier" &&
      node.local.name === DELEGATED_VIEW &&
      namesDelegatedView(node.imported)
    ) {
      mentions.add(node);
      return "skip-children";
    }
    if (namesDelegatedView(node)) {
      mentions.add(node);
      ids.push(delegatingRouteId(node, ancestors));
    }
    return undefined;
  });
  if (mentions.size === 0) {
    return undefined;
  }
  const id = ids.length === 1 ? ids[0] : undefined;
  return (
    id ??
    panic(
      `${file} uses ${DELEGATED_VIEW} in a form the build cannot read. Import it by that name and use it once, as createFileRoute("…")({ pendingComponent: ${DELEGATED_VIEW} }).`,
    )
  );
};

type DelegatedPendingRouteIdsOptions = {
  command: "serve" | "build";
  routesDirectory?: string;
};

/** The layouts whose pending view is their page's (`LeafPendingView`). */
export const delegatedPendingRouteIds = async ({
  command,
  routesDirectory = ROUTES_DIRECTORY,
}: DelegatedPendingRouteIdsOptions): Promise<ReadonlySet<string>> => {
  const { routeFileIgnorePattern } = routeTreeOptions(command);
  const config = getConfig(
    { routesDirectory, routeFileIgnorePattern },
    import.meta.dirname,
  );
  // The generator's own walk, so both read the same files. The tokens only
  // shape the paths it derives; the ids here come from the files.
  const { routeNodes } = await physicalGetRouteNodes(
    config,
    import.meta.dirname,
    { indexTokenSegmentRegex: /^index$/u, routeTokenSegmentRegex: /^route$/u },
  );
  const ids = await Promise.all(
    routeNodes.map(async ({ filePath }) =>
      readDelegatedPendingRouteId(
        filePath,
        await readFile(path.join(routesDirectory, filePath), "utf-8"),
      ),
    ),
  );
  return new Set(ids.filter((id) => id !== undefined));
};

const PENDING_KEPT_WITH_ROUTE = [["loader"], ["component"]] satisfies [
  ["loader"],
  ["component"],
];

/**
 * What the build splits out of one route, or undefined for the default.
 *
 * A split component reaches the router as a wrapper that hides which
 * component it is. `LeafPendingView` has to stay recognisable: where no page
 * matches, the layout is the leaf, and a delegation taken for a page's own
 * view would draw itself without end. It is in the entry graph already, so
 * keeping it with its route costs nothing.
 */
export const createRouteSplitBehavior =
  (delegated: ReadonlySet<string>) =>
  ({ routeId }: { routeId: string }) =>
    delegated.has(routeId) ? PENDING_KEPT_WITH_ROUTE : undefined;
