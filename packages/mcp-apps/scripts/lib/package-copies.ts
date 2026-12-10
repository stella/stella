const NODE_MODULES = "/node_modules/";

/** The installed package a bundled file belongs to, and where that copy lives. */
const installedPackage = (
  file: string,
): { name: string; root: string } | undefined => {
  const normalized = file.replaceAll("\\", "/");
  const marker = normalized.lastIndexOf(NODE_MODULES);
  if (marker === -1) {
    return undefined;
  }
  const start = marker + NODE_MODULES.length;
  const segments = normalized.slice(start).split("/");
  const [first, second] = segments;
  if (first === undefined || second === undefined) {
    return undefined;
  }
  const name = first.startsWith("@") ? `${first}/${second}` : first;
  return { name, root: normalized.slice(0, start + name.length) };
};

/**
 * Packages a bundle takes from more than one installed copy, with each copy's
 * directory. Two copies are two versions shipped to the browser: a dependency
 * pinning an older version than the rest of the graph doubles its weight.
 */
export const duplicatePackageCopies = (
  files: Iterable<string>,
): ReadonlyMap<string, readonly string[]> => {
  const copies = new Map<string, Set<string>>();
  for (const file of files) {
    const installed = installedPackage(file);
    if (installed === undefined) {
      continue;
    }
    const roots = copies.get(installed.name) ?? new Set<string>();
    roots.add(installed.root);
    copies.set(installed.name, roots);
  }
  return new Map(
    [...copies]
      .filter(([, roots]) => roots.size > 1)
      .map(([name, roots]) => [name, [...roots].toSorted()] as const),
  );
};
