import { panic } from "better-result";
import nodePath from "node:path";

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
const FRAMED_LAYOUT =
  /\bappFrame:\s*APP_FRAME_SCOPE\.(?:auth|member|knowledge)\b/u;
/** Until such a layout draws its shell, its loading view has the landmark. */
const SHELL_LAYOUT = /\bappFrame:\s*APP_FRAME_SCOPE\.shell\b/u;
const FRAMED_NOT_FOUND = /\bnotFoundComponent:\s*PageNotFound\b/u;

/** Thrown by a layout itself, this shows the layout's page without its shell. */
const UNPLACED_NOT_FOUND = /\bnotFound\((?![^()]*\brouteId:\s*rootRouteId\b)/u;

const DECLARED_EXPORT =
  /^export (?:default )?(?:async )?(?:const|function|class) ([A-Z]\w*)/gmu;
const EXPORT_LIST = /^export \{([^}]*)\}/gmu;
const DEFAULT_EXPORT = /^export default\b|^export \{[^}]*\bas default\b/mu;
const DEFAULT_IMPORT = /^import ([A-Z]\w*)(?:, \{[^}]*\})? from "([^"]+)"/gmu;
const RENAMED = /\b([A-Z]\w*) as ([A-Z]\w*)/gu;

const exportedNames = (source: string): string[] => [
  ...[...source.matchAll(DECLARED_EXPORT)].map(([, name]) => name ?? ""),
  ...[...source.matchAll(EXPORT_LIST)].flatMap(([, list = ""]) =>
    list.split(",").map(
      (entry) =>
        entry
          .trim()
          .split(/\s+as\s+/u)
          .at(-1) ?? "",
    ),
  ),
];

const withoutExtension = (file: string) => file.replace(/\.tsx?$/u, "");

/** The file an import names, by its path below `src`. */
const importedFile = (file: string, specifier: string) =>
  withoutExtension(
    specifier.startsWith("@/")
      ? specifier.slice(2)
      : nodePath.posix.join(nodePath.posix.dirname(file), specifier),
  );

/**
 * Which of `sources` (by file) draw the page shell, themselves or through a
 * component another of them exports.
 */
export const filesRenderingShell = (
  sources: ReadonlyMap<string, string>,
): ReadonlySet<string> => {
  const shells = new Set(["WorkspaceShell", "WorkspaceFrame"]);
  const defaultShells = new Set<string>();
  const rendersShell = (file: string, source: string) => {
    const local = new Set(shells);
    for (const [, name = "", alias = ""] of source.matchAll(RENAMED)) {
      if (shells.has(name)) {
        local.add(alias);
      }
    }
    for (const [, name = "", from = ""] of source.matchAll(DEFAULT_IMPORT)) {
      if (defaultShells.has(importedFile(file, from))) {
        local.add(name);
      }
    }
    return [...source.matchAll(/<([A-Z]\w*)/gu)].some(([, name = ""]) =>
      local.has(name),
    );
  };
  const files = new Set<string>();
  let before = -1;
  while (files.size !== before) {
    before = files.size;
    for (const [file, source] of sources) {
      if (files.has(file) || !rendersShell(file, source)) {
        continue;
      }
      files.add(file);
      for (const name of exportedNames(source)) {
        shells.add(name);
      }
      if (DEFAULT_EXPORT.test(source)) {
        defaultShells.add(withoutExtension(file));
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
    if (
      route.hasChildren &&
      route.rendersShell !== SHELL_LAYOUT.test(route.source)
    ) {
      panic(
        `${route.file} must name the frame scope "shell" exactly when it opens a page shell`,
      );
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
