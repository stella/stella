/**
 * Static import graph of an apps/api module, resolved through the same alias
 * the runtime uses.
 *
 * Boundary tests use it to assert that an entrypoint cannot reach a module it
 * must not require. A dynamic import counts: the scanner reports it, and an
 * environment module validates its settings the first time it evaluates,
 * whenever that is.
 */
import { existsSync, realpathSync, statSync } from "node:fs";
import nodePath from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = fileURLToPath(new URL("../../../..", import.meta.url));

export const apiSourceRoot = nodePath.resolve(repoRoot, "apps/api/src");

const resolveApiModule = (
  importPath: string,
  importer: string,
): string | null => {
  let basePath: string;
  if (importPath.startsWith("@/api/")) {
    basePath = nodePath.resolve(
      apiSourceRoot,
      importPath.slice("@/api/".length),
    );
  } else if (importPath.startsWith(".")) {
    basePath = nodePath.resolve(nodePath.dirname(importer), importPath);
  } else {
    return null;
  }

  const candidates = [
    basePath,
    `${basePath}.ts`,
    `${basePath}.tsx`,
    nodePath.resolve(basePath, "index.ts"),
    nodePath.resolve(basePath, "index.tsx"),
  ];
  return (
    candidates.find(
      (candidate) => existsSync(candidate) && statSync(candidate).isFile(),
    ) ?? null
  );
};

/** The specifiers `module` imports, as written; none for an imported asset. */
export const scanModuleImports = async (module: string): Promise<string[]> => {
  // Imported assets (JSON data) remain graph nodes but do not contain imports.
  if (!/\.(?:[cm]?js|jsx|tsx?)$/u.test(module)) {
    return [];
  }
  const source = await Bun.file(module).text();
  const loader = module.endsWith(".tsx") ? "tsx" : "ts";
  return new Bun.Transpiler({ loader })
    .scan(source)
    .imports.map(({ path }) => path);
};

/** The modules `entrypoint` imports itself, static and dynamic alike. */
export const collectApiImports = async (
  entrypoint: string,
): Promise<string[]> => {
  const imports = await scanModuleImports(entrypoint);
  return imports
    .map((path) => resolveApiModule(path, entrypoint))
    .filter((path): path is string => path !== null);
};

export const collectApiModuleGraph = async (
  entrypoint: string,
  visited = new Set<string>(),
): Promise<Set<string>> => {
  if (visited.has(entrypoint)) {
    return visited;
  }
  visited.add(entrypoint);
  const dependencies = await collectApiImports(entrypoint);
  await Promise.all(
    dependencies.map(
      async (dependency) => await collectApiModuleGraph(dependency, visited),
    ),
  );
  return visited;
};

type WorkspaceImportGraphOptions = {
  entrypoints: readonly string[];
  /** Modules kept in the graph but not followed. */
  leaves: ReadonlySet<string>;
};

/**
 * Every repository module `entrypoints` can load, workspace packages included,
 * each with the module that first imports it (null for an entrypoint).
 *
 * A repository specifier that does not resolve fails: a graph that skips a
 * module proves nothing about what lies behind it.
 */
export const collectWorkspaceImportGraph = async ({
  entrypoints,
  leaves,
}: WorkspaceImportGraphOptions): Promise<Map<string, string | null>> => {
  const importers = new Map<string, string | null>(
    entrypoints.map((entrypoint) => [entrypoint, null]),
  );
  for (const module of importers.keys()) {
    if (leaves.has(module)) {
      continue;
    }
    for (const specifier of await scanModuleImports(module)) {
      const resolved = resolveWorkspaceModule(specifier, module);
      if (resolved !== null && !importers.has(resolved)) {
        importers.set(resolved, module);
      }
    }
  }
  return importers;
};

const REPOSITORY_SPECIFIER = /^(?:\.|@\/api\/|@stll\/)/u;

const resolveWorkspaceModule = (
  specifier: string,
  importer: string,
): string | null => {
  if (!REPOSITORY_SPECIFIER.test(specifier)) {
    return null;
  }
  const resolved = realpathSync(
    Bun.resolveSync(specifier, nodePath.dirname(importer)),
  );
  return resolved.startsWith(repoRoot) && !resolved.includes("/node_modules/")
    ? resolved
    : null;
};

/** The import chain from an entrypoint to `module`, nearest first. */
export const importChainOf = (
  importers: ReadonlyMap<string, string | null>,
  module: string,
): string[] => {
  const chain: string[] = [];
  for (
    let current: string | null = module;
    current !== null;
    current = importers.get(current) ?? null
  ) {
    chain.push(current);
  }
  return chain;
};
