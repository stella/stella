import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import { repoRelativePath } from "@stll/portable-path";

// A placeholder keeps its page's layout only while both draw it with the same
// pieces: one drawn by hand keeps the old look when the page is redesigned.
// So every page has to share at least one component with its placeholder.
// `steady-navigation.spec.ts` then holds the two to the same places.

const REPOSITORY_ROOT = path.resolve(import.meta.dir, "../..");
const WEB_SOURCE = path.join(REPOSITORY_ROOT, "apps/web/src");

type ReadModule = (module: string) => string | undefined;

const readModule: ReadModule = (module) => {
  const file = `${module}.tsx`;
  return existsSync(file) ? readFileSync(file, "utf-8") : undefined;
};

/** Text in place of data and what is cached say nothing about a layout. */
const NO_LAYOUT = /\/pending-(?:text|cache)$/u;
const IMPORT = /import\s+\{([^}]*)\}\s+from\s+"([^"]+)"/gu;
const COMPONENT = /^[A-Z][A-Za-z]*[a-z]/u;

/** The components a module imports from the app, by the module they are in. */
const importedComponents = (module: string, source: string) => {
  const components = new Map<string, string[]>();
  for (const [, names = "", specifier = ""] of source.matchAll(IMPORT)) {
    let target: string | undefined;
    if (specifier.startsWith(".")) {
      target = path.resolve(path.dirname(module), specifier);
    } else if (specifier.startsWith("@/")) {
      target = path.join(WEB_SOURCE, specifier.slice(2));
    }
    if (target !== undefined) {
      components.set(
        target,
        names
          .split(",")
          .map((name) => name.trim().split(" as ")[0] ?? "")
          .filter((name) => COMPONENT.test(name)),
      );
    }
  }
  return components;
};

type Halves = { page: string; pending: string; pendingName: string };

/** The modules of a route's page and placeholder, where it has both. */
const halvesOf = (route: string, source: string): Halves | null => {
  const pageName = /\bcomponent: (\w+)/u.exec(source)?.[1];
  const pendingName = /\bpendingComponent: (\w+)/u.exec(source)?.[1];
  if (pageName === undefined || pendingName === undefined) {
    return null;
  }
  const modules = [...importedComponents(route, source)];
  const moduleOf = (name: string) =>
    modules.find(([, names]) => names.includes(name))?.[0];
  const page = moduleOf(pageName);
  const pending = moduleOf(pendingName);
  return page === undefined || pending === undefined
    ? null
    : { page, pending, pendingName };
};

/** Whether the page, or a part of it, draws a component from the
 *  placeholder's module or from one the placeholder is made of. */
const sharesLayout = (
  { page, pending, pendingName }: Halves,
  read: ReadModule,
) => {
  const pendingModules = new Set([
    pending,
    ...importedComponents(pending, read(pending) ?? "").keys(),
  ]);
  const waiting = [page];
  const seen = new Set<string>();
  for (let module = waiting.pop(); module; module = waiting.pop()) {
    const source = seen.has(module) ? undefined : read(module);
    seen.add(module);
    for (const [target, names] of importedComponents(module, source ?? "")) {
      if (
        pendingModules.has(target) &&
        !NO_LAYOUT.test(target) &&
        names.some((name) => name !== pendingName)
      ) {
        return true;
      }
      if (/\/(?:routes|features)\//u.test(target)) {
        waiting.push(target);
      }
    }
  }
  return false;
};

test("every page shares its layout with its placeholder", () => {
  const routes = [
    ...new Bun.Glob("routes/**/*.tsx").scanSync({ cwd: WEB_SOURCE }),
  ].map((file) => path.join(WEB_SOURCE, file));
  const checked = routes.flatMap((route) => {
    const source = readFileSync(route, "utf-8");
    const halves = source.includes("createFileRoute(")
      ? halvesOf(route, source)
      : null;
    return halves === null ? [] : [{ halves, route }];
  });
  expect(checked.length).toBeGreaterThan(50);
  expect(
    checked
      .filter(({ halves }) => !sharesLayout(halves, readModule))
      .map(({ route }) => repoRelativePath(REPOSITORY_ROOT, route)),
  ).toEqual([]);
});

test("a placeholder drawn by hand shares nothing, even as the page's fallback", () => {
  const page = path.join(WEB_SOURCE, "routes/-books.page");
  const pending = path.join(WEB_SOURCE, "routes/-books.pending");
  const shares = (pageSource: string) =>
    sharesLayout({ page, pending, pendingName: "BooksPending" }, (module) =>
      module === page
        ? pageSource
        : 'import { PendingText } from "@/components/pending-text";',
    );
  expect(shares('import { BooksPending } from "./-books.pending";')).toBe(
    false,
  );
  expect(
    shares('import { PendingText } from "@/components/pending-text";'),
  ).toBe(false);
  expect(
    shares('import { BooksPending, BooksShell } from "./-books.pending";'),
  ).toBe(true);
});
