import { panic } from "better-result";

export type RouteNotFoundCensusEntry = {
  file: string;
  path: string;
  source: string;
  hasChildren: boolean;
  /** Its component draws a page shell, which owns the main landmark. */
  rendersShell: boolean;
};

export type RouteParamExemption = {
  path: string;
  reason: string;
};

/** A child-bearing layout that keeps its own not-found answer, and why. */
export type LayoutNotFoundExemption = {
  path: string;
  reason: string;
};

type AssertRouteNotFoundCensusOptions = {
  routes: readonly RouteNotFoundCensusEntry[];
  resourcePaths: ReadonlySet<string>;
  exemptions: readonly RouteParamExemption[];
  layoutExemptions: readonly LayoutNotFoundExemption[];
  routerSource: string;
};

/** A layout below one of these scopes renders inside the app frame's `<main>`. */
const FRAMED_LAYOUT = /\bappFrame:\s*APP_FRAME_SCOPE\.(?:member|knowledge)\b/u;
const FRAMED_NOT_FOUND = /\bnotFoundComponent:\s*PageNotFound\b/u;

/** Thrown by a layout itself, this shows the layout's page without its shell. */
const UNPLACED_NOT_FOUND = /\bnotFound\(\s*\)/u;

const PAGE_SHELL = "WorkspaceShell";
const EXPORTED_COMPONENT = /^export (?:const|function) ([A-Z]\w*)/gmu;

const rendersOneOf = (source: string, components: ReadonlySet<string>) =>
  [...source.matchAll(/<([A-Z]\w*)/gu)].some(([, name]) =>
    components.has(name ?? ""),
  );

/**
 * Which of `sources` (by file) draw the page shell, themselves or through a
 * component another of them exports.
 */
export const filesRenderingShell = (
  sources: ReadonlyMap<string, string>,
): ReadonlySet<string> => {
  const shells = new Set([PAGE_SHELL]);
  const files = new Set<string>();
  let before = -1;
  while (files.size !== before) {
    before = files.size;
    for (const [file, source] of sources) {
      if (files.has(file) || !rendersOneOf(source, shells)) {
        continue;
      }
      files.add(file);
      for (const [, name] of source.matchAll(EXPORTED_COMPONENT)) {
        shells.add(name ?? PAGE_SHELL);
      }
    }
  }
  return files;
};

/** Enforces the route-level half of the shared not-found contract. */
export const assertRouteNotFoundCensus = ({
  routes,
  resourcePaths,
  exemptions,
  layoutExemptions,
  routerSource,
}: AssertRouteNotFoundCensusOptions): void => {
  if (
    !routerSource.includes("defaultNotFoundComponent: DefaultNotFoundComponent")
  ) {
    panic("The router must install the shared default not-found component");
  }

  const exemptPaths = new Set(exemptions.map(({ path }) => path));
  for (const { path, reason } of exemptions) {
    if (reason.trim() === "") {
      panic(`The route exemption ${path} must include a reason`);
    }
  }

  const exemptLayouts = new Set(layoutExemptions.map(({ path }) => path));
  for (const { path, reason } of layoutExemptions) {
    if (reason.trim() === "") {
      panic(`The layout exemption ${path} must include a reason`);
    }
    const layout = routes.find((route) => route.path === path);
    if (
      layout === undefined ||
      !layout.hasChildren ||
      !layout.source.includes("notFoundComponent:")
    ) {
      panic(
        `The layout exemption ${path} no longer names a layout with its own not-found component`,
      );
    }
  }

  for (const route of routes) {
    const framed =
      route.hasChildren &&
      (route.rendersShell || FRAMED_LAYOUT.test(route.source));
    if (framed && !FRAMED_NOT_FOUND.test(route.source)) {
      panic(`${route.file} opens a page shell and must declare PageNotFound`);
    }
    if (route.rendersShell && UNPLACED_NOT_FOUND.test(route.source)) {
      panic(
        `${route.file} refuses before its shell draws and must name the root: notFound({ routeId: rootRouteId })`,
      );
    }
    if (
      !framed &&
      route.hasChildren &&
      route.source.includes("notFoundComponent:") &&
      !exemptLayouts.has(route.path)
    ) {
      panic(
        `${route.file} has children and must inherit the shared not-found component`,
      );
    }

    const hasParam = route.path.split("/").some((part) => part.startsWith("$"));
    if (!hasParam) {
      continue;
    }
    if (resourcePaths.has(route.path)) {
      if (!route.source.includes("loadRouteResource")) {
        panic(`${route.file} must load resources through loadRouteResource`);
      }
      continue;
    }
    if (!exemptPaths.has(route.path)) {
      panic(`${route.file} has an unclassified route parameter`);
    }
  }
};
