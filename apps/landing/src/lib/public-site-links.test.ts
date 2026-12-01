import { panic } from "better-result";
// Proves every public-site address product code links to
// (`@stll/api-contract/public-site`) is a page or file this site builds.
// The built set is derived from the sources the way the build derives it:
// file routes under `src/pages` with their dynamic parameters read from the
// data each `getStaticPaths` reads, the Starlight docs collection, and
// `public/`. No build and no network.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

import { PUBLIC_SITE_PATHS } from "@stll/api-contract/public-site";

import { products } from "../data/products/registry";
import { defaultLocale, localeCodes, locales } from "../i18n/config";
import { getChangelogReleaseEntries } from "./changelog";
import { resolveBuiltPath } from "./internal-links";

const LANDING = path.resolve(import.meta.dir, "../..");
const PAGES = path.join(LANDING, "src/pages");
const BLOG = path.join(LANDING, "src/content/blog");
// Starlight's collection root; entries under its `docs/` folder route to /docs.
const DOCS = path.join(LANDING, "src/content/docs");
const PUBLIC = path.join(LANDING, "public");

const PAGE_EXTENSIONS = new Set([".astro", ".md", ".mdx", ".html"]);
const ENDPOINT_EXTENSIONS = new Set([".ts", ".js"]);
const DYNAMIC_SEGMENT = /\[(?:\.\.\.)?([^\]]+)\]/gu;
const isDynamic = (route: string): boolean => /\[[^\]]+\]/u.test(route);

const filesUnder = (root: string, pattern: string): string[] =>
  Array.from(
    new Bun.Glob(pattern).scanSync({ cwd: root, onlyFiles: true }),
    (file) => file.replaceAll("\\", "/"),
  ).toSorted();

type Frontmatter = { slug: string | undefined; draft: boolean };

const frontmatter = (file: string): Frontmatter => {
  const block = /^---\n([\s\S]*?)\n---/u.exec(readFileSync(file, "utf-8"))?.[1];
  return {
    slug: block?.match(/^slug:\s*["']?([^"'\n]+)["']?\s*$/mu)?.[1],
    draft: block === undefined ? false : /^draft:\s*true\s*$/mu.test(block),
  };
};

// The id a glob-loaded collection entry routes under: its `slug`, or its
// path without the extension. A path the content slugger would rewrite has
// to be taught here before it can be linked.
const collectionIds = (root: string): string[] =>
  filesUnder(root, "**/*.{md,mdx}").flatMap((file) => {
    const { slug, draft } = frontmatter(path.join(root, file));
    if (draft) {
      return [];
    }
    const id = slug ?? file.replace(/\.mdx?$/u, "");
    if (!/^[a-z0-9][a-z0-9/-]*$/u.test(id)) {
      return panic(`content entry ${file} has an id the slugger rewrites`);
    }
    return [id];
  });

const nonDefaultLocalePaths = localeCodes
  .filter((code) => code !== defaultLocale)
  .map((code) => locales[code].path);
const releaseSlugs = getChangelogReleaseEntries()
  .flatMap((entry) =>
    entry.type === "maintenance" ? entry.releases : [entry.release],
  )
  .map((release) => ({ release: release.slug }));

type RouteParams = Readonly<Record<string, string>>;

// Each dynamic route file and the parameters its getStaticPaths emits.
const DYNAMIC_ROUTE_PARAMS: ReadonlyMap<string, () => RouteParams[]> = new Map([
  [
    "[locale]/index.astro",
    () => nonDefaultLocalePaths.map((locale) => ({ locale })),
  ],
  [
    "[locale]/product/[slug].astro",
    () =>
      nonDefaultLocalePaths.flatMap((locale) =>
        products.map(({ slug }) => ({ locale, slug })),
      ),
  ],
  ["product/[slug].astro", () => products.map(({ slug }) => ({ slug }))],
  ["blog/[...slug].astro", () => collectionIds(BLOG).map((slug) => ({ slug }))],
  ["changelog/[release].astro", () => releaseSlugs],
  ["images/changelog/[release].png.ts", () => releaseSlugs],
]);

const outputFile = (route: string): string => {
  const extension = path.extname(route);
  const stem = route.slice(0, -extension.length);
  if (ENDPOINT_EXTENSIONS.has(extension)) {
    return stem;
  }
  if (stem === "404") {
    return "404.html";
  }
  const directory = stem === "index" ? "" : stem.replace(/(^|\/)index$/u, "");
  return directory === "" ? "index.html" : `${directory}/index.html`;
};

const routeFiles = (route: string): string[] => {
  const extension = path.extname(route);
  if (!PAGE_EXTENSIONS.has(extension) && !ENDPOINT_EXTENSIONS.has(extension)) {
    return [];
  }
  if (!isDynamic(route)) {
    return [outputFile(route)];
  }
  const params = DYNAMIC_ROUTE_PARAMS.get(route);
  if (params === undefined) {
    return panic(
      `dynamic route src/pages/${route} has no parameter source in this test`,
    );
  }
  return params().map((values) =>
    outputFile(
      route.replaceAll(
        DYNAMIC_SEGMENT,
        (_, name: string) =>
          values[name] ?? panic(`src/pages/${route} has no value for ${name}`),
      ),
    ),
  );
};

const pageRoutes = filesUnder(PAGES, "**/*").filter(
  (route) => !route.split("/").some((segment) => segment.startsWith("_")),
);

const builtFiles: ReadonlySet<string> = new Set([
  ...pageRoutes.flatMap(routeFiles),
  ...collectionIds(DOCS).map((id) => outputFile(`${id}.md`)),
  ...filesUnder(PUBLIC, "**/*"),
]);

describe("public-site links", () => {
  test("every dynamic route has a parameter source and every source a route", () => {
    expect(pageRoutes.filter(isDynamic).toSorted()).toEqual(
      [...DYNAMIC_ROUTE_PARAMS.keys()].toSorted(),
    );
  });

  test("the derived set holds the pages each kind of source builds", () => {
    for (const file of [
      "index.html",
      "terms/index.html",
      "docs/index.html",
      "product/agent/index.html",
      "llms.txt",
      "llms-full.txt",
    ]) {
      expect([...builtFiles]).toContain(file);
    }
  });

  test.each(Object.entries(PUBLIC_SITE_PATHS))(
    "%s resolves to a page or file the site builds",
    (key, pathname) => {
      expect({
        key,
        resolution: resolveBuiltPath(builtFiles, pathname),
      }).toEqual({ key, resolution: "built" });
    },
  );
});
