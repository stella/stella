import { compareByLocale } from "@stll/collation";

import type { FileTreeNode } from "@/components/file-tree/file-tree";

/**
 * Files as a nested folder tree: a folder's node id is its path, a file's its
 * own id. Pending folders are empty nodes until their first file.
 */
export const skillFileNodes = (
  resources: readonly { id: string; path: string }[],
  pendingFolders: readonly string[],
  locale: string,
): FileTreeNode[] => {
  const root: FileTreeNode[] = [];
  const folderByPath = new Map<string, FileTreeNode[]>();
  const ensureFolder = (folderPath: string): FileTreeNode[] => {
    if (folderPath === "") {
      return root;
    }
    const existing = folderByPath.get(folderPath);
    if (existing) {
      return existing;
    }
    const segments = folderPath.split("/");
    const name = segments.at(-1) ?? folderPath;
    const parentPath = segments.slice(0, -1).join("/");
    const children: FileTreeNode[] = [];
    folderByPath.set(folderPath, children);
    ensureFolder(parentPath).push({
      id: folderPath,
      name,
      kind: "folder",
      children,
    });
    return children;
  };
  for (const resource of resources) {
    const segments = resource.path.split("/").filter((s) => s.length > 0);
    if (segments.length === 0) {
      continue;
    }
    const fileName = segments.at(-1) ?? resource.path;
    const folderPath = segments.slice(0, -1).join("/");
    ensureFolder(folderPath).push({
      id: resource.id,
      name: fileName,
      kind: "file",
    });
  }
  for (const folder of pendingFolders) {
    ensureFolder(folder);
  }
  const compareName = compareByLocale(locale);
  const sortNodes = (siblings: FileTreeNode[]) => {
    siblings.sort((a, b) => {
      if (a.kind !== b.kind) {
        return a.kind === "folder" ? -1 : 1;
      }
      return compareName(a.name, b.name);
    });
    for (const node of siblings) {
      if (node.children) {
        sortNodes(node.children);
      }
    }
  };
  sortNodes(root);
  return root;
};
