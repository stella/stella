import { panic } from "better-result";
import { describe, expect, test } from "bun:test";

import { buildDroppedFolderUploadPlan } from "@/lib/workspaces/mutations/create-file-tree-upload.logic";

import { checkRoomIndex, roomTree } from "./data-room-import.logic";

const entry = (path: string) => ({
  file: new File([path], path.split("/").at(-1) ?? ""),
  path,
});

describe("data room import", () => {
  test("uploads the original bytes under each file’s own folder, including repeated names", () => {
    const first = entry("Room/HR/Terms.pdf");
    const second = entry("Room/Sales/Terms.pdf");
    const tree = roomTree([first, second]);
    if (!tree) {
      panic("Missing file tree");
    }

    const plan = buildDroppedFolderUploadPlan(tree);
    expect(plan.directories).toEqual([
      { key: "0", parentKey: null, name: "Room" },
      { key: "1", parentKey: "0", name: "HR" },
      { key: "2", parentKey: "0", name: "Sales" },
    ]);
    expect(plan.files[0]?.file).toBe(first.file);
    expect(plan.files[0]?.parentKey).toBe("1");
    expect(plan.files[1]?.file).toBe(second.file);
    expect(plan.files[1]?.parentKey).toBe("2");
  });

  test("refuses an empty or inconsistent selection before any upload", () => {
    expect(roomTree([])).toBeNull();
    const file = entry("Room/Licence.pdf");
    expect(roomTree([file, file])).toBeNull();
    expect(roomTree([file, { ...file, path: "Room/Other.pdf" }])).toBeNull();
  });

  test("checks paths without silently assigning ambiguous names or filtering the upload", () => {
    const tree = roomTree([
      entry("Room/HR/Terms.pdf"),
      entry("Room/Sales/Terms.pdf"),
      entry("Room/Sales/Café.pdf"),
    ]);
    if (!tree) {
      panic("Missing file tree");
    }

    expect(
      checkRoomIndex(tree, [
        ["No.", "File name", "Path"],
        ["1", "Terms.pdf", "HR\\Terms.pdf"],
        ["2", "Terms.pdf"],
        [],
        ["3", "CAFE\u0301.PDF"],
        ["4", "Missing.pdf"],
        ["5", "Room/Sales/Terms.pdf"],
        ["6", "Café.pdf", "Other/Café.pdf"],
        ["7", "Room/HR/Terms.pdf"],
        ["8", "Room/HR/Terms.pdf"],
      ]),
    ).toEqual({
      matched: 5,
      total: 8,
      repeated: ["7 · Room/HR/Terms.pdf", "8 · Room/HR/Terms.pdf"],
      unlisted: [],
      unchecked: [
        "2 · Terms.pdf",
        "4 · Missing.pdf",
        "6 · Café.pdf · Other/Café.pdf",
      ],
    });
    expect(
      checkRoomIndex(tree, [["File"], ["HR/Terms.pdf"], ["Terms.pdf"]]),
    ).toEqual({
      matched: 1,
      total: 2,
      unchecked: ["Terms.pdf"],
      repeated: [],
      unlisted: ["Room/Sales/Terms.pdf", "Room/Sales/Café.pdf"],
    });
    expect(tree.files).toHaveLength(3);
  });
});
