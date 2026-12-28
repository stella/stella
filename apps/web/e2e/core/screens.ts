import { readdirSync } from "node:fs";
import nodePath from "node:path";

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

export const webScreens = () =>
  screensOf(
    readdirSync(ROUTES_DIRECTORY, { recursive: true, encoding: "utf-8" }).map(
      (file) => file.replaceAll("\\", "/"),
    ),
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
