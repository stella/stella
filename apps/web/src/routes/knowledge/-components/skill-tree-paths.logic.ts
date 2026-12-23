import {
  isIgnoredSkillPackagePath,
  isStorableSkillResourcePath,
  resourcePathCollisionKey,
  SKILL_FILE_NAME,
} from "@stll/skills/format";

import type { FileTreeNode } from "@/components/file-tree/file-tree";

export type SkillPathMove = { oldPath: string; newPath: string };

export const fileTreeFolderIds = (nodes: readonly FileTreeNode[]): string[] =>
  nodes.flatMap((node) => {
    if (node.kind === "file") {
      return [];
    }
    return node.children === undefined
      ? [node.id]
      : [node.id, ...fileTreeFolderIds(node.children)];
  });

type TreePath = { path: string; node: FileTreeNode };

// A selected folder owns its entire subtree, including collapsed children.
// Keep only the outermost selected roots so descendants never move twice.
export const skillTreePaths = (nodes: FileTreeNode[], ids: string[]) => {
  const selected = new Set(ids);
  const roots: TreePath[] = [];
  const files: string[] = [];
  const folders: string[] = [];
  const taken = new Set<string>();
  const destinations: string[] = [];
  const visit = (
    siblings: FileTreeNode[],
    prefix: string,
    inherited: boolean,
  ) => {
    for (const node of siblings) {
      const path = prefix + node.name;
      taken.add(resourcePathCollisionKey(path));
      const included = inherited || selected.has(node.id);
      if (included && !inherited) {
        roots.push({ path, node });
      }
      if (node.kind === "folder") {
        if (included) {
          folders.push(path);
        } else {
          destinations.push(path);
        }
        if (node.children) {
          visit(node.children, `${path}/`, included);
        }
      } else if (included) {
        files.push(path);
      }
    }
  };
  visit(nodes, "", false);

  const plan = (target: { folder: string | null } | { rename: string }) => {
    const moves: SkillPathMove[] = [];
    const directories: SkillPathMove[] = [];
    const claimed = new Set<string>();
    for (const { path, node } of roots) {
      const next =
        "rename" in target
          ? path.slice(0, -node.name.length) + target.rename
          : [target.folder, node.name].filter(Boolean).join("/");
      if (next === path) {
        continue;
      }
      if (
        !isStorableSkillResourcePath(next) ||
        next.toLowerCase() === SKILL_FILE_NAME.toLowerCase() ||
        ("rename" in target &&
          (!target.rename || target.rename.includes("/"))) ||
        (node.kind === "folder" && next.startsWith(`${path}/`))
      ) {
        return { type: "invalidPath" } as const;
      }
      const key = resourcePathCollisionKey(next);
      if (
        (taken.has(key) && key !== resourcePathCollisionKey(path)) ||
        claimed.has(key)
      ) {
        return { type: "fileExists" } as const;
      }
      claimed.add(key);
      if (node.kind === "file") {
        moves.push({ oldPath: path, newPath: next });
        continue;
      }
      for (const oldPath of folders) {
        if (oldPath === path || oldPath.startsWith(`${path}/`)) {
          directories.push({
            oldPath,
            newPath: next + oldPath.slice(path.length),
          });
        }
      }
      for (const oldPath of files) {
        if (oldPath.startsWith(`${path}/`)) {
          moves.push({ oldPath, newPath: next + oldPath.slice(path.length) });
        }
      }
    }
    // A folder's new name also decides where each file below it lands. An
    // empty folder is checked by the files it is for.
    if (
      moves.some(({ newPath }) => !isStorableSkillResourcePath(newPath)) ||
      directories.some(({ newPath }) =>
        isIgnoredSkillPackagePath(`${newPath}/`),
      )
    ) {
      return { type: "invalidPath" } as const;
    }
    return { type: "ok", moves, directories } as const;
  };
  return { roots, files, folders, destinations, plan };
};
