import { normalizeUnicode } from "@stll/text-normalize";

import type { DroppedFileTree } from "@/hooks/external-file-drop.logic";

export type RoomEntry = { file: File; path: string };

export const roomTree = (entries: RoomEntry[]): DroppedFileTree | null => {
  const files: DroppedFileTree["files"] = [];
  const paths = new Set<string>();
  for (const { file, path } of entries) {
    const pathSegments = path.split("/");
    if (
      pathSegments.some((part) =>
        ["__MACOSX", ".DS_Store", "Thumbs.db"].includes(part),
      )
    ) {
      continue;
    }
    if (
      file.name !== pathSegments.at(-1) ||
      path.includes("\\") ||
      path.includes("\0") ||
      pathSegments.length > 128 ||
      pathSegments.some(
        (part) =>
          part.length > 255 || !part.trim() || part === "." || part === "..",
      ) ||
      paths.has(path)
    ) {
      return null;
    }
    paths.add(path);
    files.push({ file, pathSegments });
  }
  // The folder upload planner derives every parent from the file paths.
  return files.length ? { files, directoryPaths: [] } : null;
};

const normalize = (path: string) =>
  normalizeUnicode(
    path
      .trim()
      .replaceAll("\\", "/")
      .replace(/^(\.\/|\/)+/u, ""),
    "NFC",
  ).toLowerCase();

/**
 * An export can add a wrapper folder missing from the index. Accept a
 * relative path only if it identifies one file. A more specific path in
 * the same row wins over a filename in another column.
 */
export const checkRoomIndex = (tree: DroppedFileTree, rows: string[][]) => {
  const { paths, unlisted } = indexPaths(tree);

  const unchecked: string[] = [];
  const repeated: string[] = [];
  let total = 0;
  for (const [position, row] of rows.entries()) {
    const cells = row.map(normalize).filter(Boolean);
    if (!cells.length) {
      continue;
    }
    const candidates = cells.filter((cell) => paths.has(cell));
    if (
      position === 0 &&
      !candidates.length &&
      cells.every((cell) => !/\.[^./\s]+$/u.test(cell))
    ) {
      continue;
    }
    total++;
    const match = matchingPath(cells, candidates, paths);
    if (!match) {
      unchecked.push(row.join(" · "));
    } else if (!unlisted.delete(match)) {
      repeated.push(row.join(" · "));
    }
  }
  return {
    total,
    matched: tree.files.length - unlisted.size,
    unchecked,
    repeated,
    unlisted: [...unlisted],
  };
};

const indexPaths = (tree: DroppedFileTree) => {
  const paths = new Map<string, string | null>();
  const unlisted = new Set<string>();
  for (const { pathSegments } of tree.files) {
    const original = pathSegments.join("/");
    unlisted.add(original);
    // Include the full export path, the path below the export root, and the leaf.
    for (const i of new Set([0, 1, pathSegments.length - 1])) {
      if (i >= pathSegments.length) {
        continue;
      }
      const suffix = normalize(pathSegments.slice(i).join("/"));
      paths.set(suffix, paths.has(suffix) ? null : original);
    }
  }

  return { paths, unlisted };
};

const matchingPath = (
  cells: string[],
  candidates: string[],
  paths: Map<string, string | null>,
) => {
  const specific = cells.filter(
    (cell) =>
      cell.includes("/") && (paths.has(cell) || /\.[^./\s]+$/u.test(cell)),
  );
  const matches = new Set(
    (specific.length ? specific : candidates).map((cell) => paths.get(cell)),
  );
  const [match] = matches;
  return matches.size === 1 ? match : null;
};
