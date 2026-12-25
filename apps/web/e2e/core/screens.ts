import { readdirSync, readFileSync } from "node:fs";
import nodePath from "node:path";

import {
  type Node,
  parseSource,
  staticPropertyName,
  walk,
} from "@stll/scripts/src/syntax-tree";

import { createWebRouteTemplateResolver } from "../../src/lib/analytics/web-hang/web-route-template-resolver";

const ROUTES_DIRECTORY = nodePath.resolve(
  import.meta.dirname,
  "../../src/routes",
);

/**
 * The address of the screen a route file draws, such as `/time/approvals` for
 * `_protected.time_.approvals.tsx`. Undefined for a file with no address of
 * its own: a pathless layout, a component, a download or the component gallery.
 */
export const screenOf = (file: string) => {
  if (
    !file.endsWith(".tsx") ||
    file.endsWith(".test.tsx") ||
    file === "dev.tsx"
  ) {
    return undefined;
  }
  const segments = file.slice(0, -".tsx".length).split(/[./]/u);
  const last = segments.at(-1);
  if (
    last === undefined ||
    last.startsWith("_") ||
    segments.some((segment) => segment.startsWith("-"))
  ) {
    return undefined;
  }
  const named =
    last === "index" || last === "route" ? segments.slice(0, -1) : segments;
  return `/${named
    .filter((segment) => !segment.startsWith("_"))
    .map((segment) => segment.replace(/_$/u, ""))
    .join("/")}`;
};

/** Every screen of the web app, from paths relative to its route folder. */
export const screensOf = (files: readonly string[]) =>
  new Set(files.map(screenOf).filter((screen) => screen !== undefined));

const routeFiles = () =>
  readdirSync(ROUTES_DIRECTORY, { recursive: true, encoding: "utf-8" }).map(
    (file) => file.replaceAll("\\", "/"),
  );

export const webScreens = () => screensOf(routeFiles());

/** The options that give a page work of its own: an answer to read, a loader. */
const PAGE_WORK: ReadonlySet<string> = new Set(["loader", "validateSearch"]);

const isCallTo = (node: Node | null | undefined, name: string) =>
  node?.type === "CallExpression" &&
  node.callee.type === "Identifier" &&
  node.callee.name === name;

/**
 * Whether a route file only sends its visitor on: its component is a
 * `redirectRouteComponent`, and it neither reads an answer from its address
 * nor loads anything.
 */
export const isRedirectRoute = (file: string, source: string) => {
  let redirects = false;
  walk(parseSource(file, source).program, (node) => {
    if (
      node.type !== "CallExpression" ||
      !isCallTo(node.callee, "createFileRoute")
    ) {
      return;
    }
    const [options] = node.arguments;
    const properties =
      options?.type === "ObjectExpression" ? options.properties : [];
    redirects =
      properties.length > 0 &&
      properties.every(
        (property) =>
          property.type === "Property" &&
          !PAGE_WORK.has(staticPropertyName(property) ?? "loader"),
      ) &&
      properties.some(
        (property) =>
          property.type === "Property" &&
          staticPropertyName(property) === "component" &&
          isCallTo(property.value, "redirectRouteComponent"),
      );
  });
  return redirects;
};

const isIndex = (file: string) => /(?:^|[./])index\.tsx$/u.test(file);

/**
 * The route file of each screen that only sends its visitor on. An index file
 * draws the page at its address; the layout around it does not count.
 */
export const redirectScreensOf = (
  files: readonly string[],
  read: (file: string) => string,
) => {
  const redirects = new Map<string, string>();
  const byScreen = Map.groupBy(files, screenOf);
  for (const [screen, owners] of byScreen) {
    if (screen === undefined) {
      continue;
    }
    const index = owners.filter(isIndex);
    const pages = index.length > 0 ? index : owners;
    const [page] = pages;
    if (
      page !== undefined &&
      pages.every((file) => isRedirectRoute(file, read(file)))
    ) {
      redirects.set(screen, page);
    }
  }
  return redirects;
};

export const webRedirects = () =>
  redirectScreensOf(routeFiles(), (file) =>
    readFileSync(nodePath.join(ROUTES_DIRECTORY, file), "utf-8"),
  );

/** Names the screen of an address, never the identifiers inside it. */
export const screenResolver = () => {
  const screens = webScreens();
  const resolve = createWebRouteTemplateResolver([...screens]);
  return (pathname: string) => {
    const screen = resolve(pathname);
    return screens.has(screen) ? screen : undefined;
  };
};
