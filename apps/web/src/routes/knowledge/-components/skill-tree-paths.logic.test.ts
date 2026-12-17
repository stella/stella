import { expect, test } from "bun:test";

import type { FileTreeNode } from "@/components/file-tree/file-tree";
import { skillTreePaths } from "@/routes/knowledge/-components/skill-tree-paths.logic";

const nodes: FileTreeNode[] = [
  {
    id: "a",
    name: "a",
    kind: "folder",
    children: [
      {
        id: "a/sub",
        name: "sub",
        kind: "folder",
        children: [{ id: "one", name: "první.md", kind: "file" }],
      },
      { id: "a/empty", name: "empty", kind: "folder" },
    ],
  },
  {
    id: "ab",
    name: "ab",
    kind: "folder",
    children: [{ id: "two", name: "první.md", kind: "file" }],
  },
  { id: "target", name: "target", kind: "folder" },
];

test("a folder subsumes selected descendants and preserves empty subfolders", () => {
  const selection = skillTreePaths(nodes, ["one", "a", "a/sub"]);
  expect(selection.files).toEqual(["a/sub/první.md"]);
  expect(selection.destinations).toEqual(["ab", "target"]);
  expect(selection.plan({ folder: "target" })).toEqual({
    type: "ok",
    moves: [{ oldPath: "a/sub/první.md", newPath: "target/a/sub/první.md" }],
    directories: [
      { oldPath: "a", newPath: "target/a" },
      { oldPath: "a/sub", newPath: "target/a/sub" },
      { oldPath: "a/empty", newPath: "target/a/empty" },
    ],
  });
  expect(selection.plan({ folder: "a/sub" }).type).toBe("invalidPath");
  expect(selection.plan({ rename: "ab" }).type).toBe("fileExists");
  expect(selection.plan({ rename: "x/y" }).type).toBe("invalidPath");
});

test("root moves preserve names and reject collisions as a unit", () => {
  expect(
    skillTreePaths(nodes, ["one", "two"]).plan({ folder: null }).type,
  ).toBe("fileExists");
  expect(skillTreePaths(nodes, ["one"]).plan({ folder: "ab" }).type).toBe(
    "fileExists",
  );
  expect(skillTreePaths(nodes, ["one"]).plan({ folder: null })).toEqual({
    type: "ok",
    moves: [{ oldPath: "a/sub/první.md", newPath: "první.md" }],
    directories: [],
  });
});

test("pending folders and files use the package's case and Unicode collision rules", () => {
  const tree: FileTreeNode[] = [
    { id: "přílohy", name: "přílohy", kind: "folder" },
    { id: "other", name: "other", kind: "folder" },
  ];
  const selected = skillTreePaths(tree, ["other"]);
  expect(selected.plan({ rename: "PR\u030cI\u0301LOHY" }).type).toBe(
    "fileExists",
  );
  expect(selected.plan({ rename: "Other" }).type).toBe("ok");
});
