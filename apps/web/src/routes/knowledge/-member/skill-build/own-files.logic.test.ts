import { describe, expect, test } from "bun:test";

import { ZipArchive } from "@stll/docx-core/zip";

import {
  EMPTY_OWN_FILES_FORM,
  readOwnFiles,
  shownFields,
} from "./own-files.logic";

const tree = (files: Record<string, string>) => ({
  directoryPaths: [],
  files: Object.entries(files).map(([path, content]) => ({
    file: new File([content], path.split("/").at(-1) ?? path),
    pathSegments: path.split("/"),
  })),
});

const FOLDER = {
  "Lease review/SKILL.md": "---\nname: lease-review\n---\nRead the lease.",
  "Lease review/.DS_Store": "x",
  "Lease review/references/terms/rent.md": "Rent",
  "Lease review/references/terms/notice.md": "Notice",
  "Lease review/references/index.md": "Index",
};

describe("files an author brings", () => {
  test("a folder is packed with every file as it was", async () => {
    const read = (await readOwnFiles(tree(FOLDER))).unwrap();
    expect(read).toMatchObject({
      name: "Lease review",
      type: "folder",
      fileCount: 4,
      folderCount: 2,
      hasEntryFile: true,
    });
    const zip = await ZipArchive.read(await read.pack.arrayBuffer());
    const packed = Object.fromEntries(
      await Promise.all(
        zip.entries().map(async (entry) => [entry.path, await entry.text()]),
      ),
    );
    const { "Lease review/.DS_Store": _, ...kept } = FOLDER;
    expect(packed).toEqual(kept);
  });

  test("a folder brought again in another order is the same pack", async () => {
    const reversed = Object.fromEntries(Object.entries(FOLDER).toReversed());
    const first = (await readOwnFiles(tree(FOLDER))).unwrap();
    const again = (await readOwnFiles(tree(reversed))).unwrap();
    expect(await again.pack.bytes()).toEqual(await first.pack.bytes());
  });

  test("a pack is described from its own list of files", async () => {
    const folder = (await readOwnFiles(tree(FOLDER))).unwrap();
    const read = (
      await readOwnFiles({
        directoryPaths: [],
        files: [{ file: folder.pack, pathSegments: [folder.pack.name] }],
      })
    ).unwrap();
    expect(read).toMatchObject({
      type: "file",
      fileCount: 4,
      folderCount: 2,
      hasEntryFile: true,
    });
    expect(read.pack).toBe(folder.pack);
  });

  test("a folder without the entry file is read, and says so", async () => {
    const read = await readOwnFiles(tree({ "Notes/rent.md": "Rent" }));
    expect(read.unwrap().hasEntryFile).toBe(false);
  });

  test.each([
    ["a damaged pack", { "skill.zip": "not a zip" }, "unreadable"],
    ["another kind of file", { "scan.png": "x" }, "not_a_skill"],
    ["loose files", { "a.md": "a", "b.md": "b" }, "not_a_skill"],
    ["nothing", {}, "not_a_skill"],
  ])("%s is refused", async (_, files, reason) => {
    const read = await readOwnFiles(tree(files));
    const refusal: string | null = read.isErr() ? read.error.reason : null;
    expect(refusal).toBe(reason);
  });
});

describe("the fields for files an author brings", () => {
  const ready = { type: "ready", country: "CZE", language: "cs" } as const;

  test("show what the server would store until the author changes them", () => {
    expect(shownFields(EMPTY_OWN_FILES_FORM, ready)).toEqual({
      country: "CZE",
      language: "cs",
    });
    expect(shownFields({ country: null, language: "sk" }, ready)).toEqual({
      country: null,
      language: "sk",
    });
  });

  test("are left to the server while its answer is not known", () => {
    expect(shownFields(EMPTY_OWN_FILES_FORM, { type: "pending" })).toEqual({
      country: undefined,
      language: undefined,
    });
  });
});
