import { expect, test } from "bun:test";

import {
  afterDuplicateChoice,
  hasUploadInputItems,
  uploadInputFiles,
} from "@/lib/workspaces/mutations/create-file-entities-input.logic";
import { buildDroppedFolderUploadPlan } from "@/lib/workspaces/mutations/create-file-tree-upload.logic";

import {
  DELIVERY_DETAILS_LIMIT,
  deliveryTree,
  readDelivery,
} from "./delivery.logic";

const details =
  "Szczegóły doręczenia\r\nIdentyfikator:\tWR/D/0000000001\r\nSygnatura: I\u00a0ACa 1/26\r\nData publikacji w PI: 12.01.2026, 10:00:00\r\nData doręczenia: -";

test("copied rows accept labels above their values and keep the original layout", () => {
  const pasted =
    "Identyfikator:\r\nWR/D/0000000001\r\nSygnatura akt:\nI ACa 1/26";
  expect(readDelivery(pasted)).toEqual({
    folder: "I ACa 1-26 · WR-D-0000000001",
    details: pasted,
  });
  expect(readDelivery(`${pasted}\nSygnatura:\nII C 4/25`)).toBeNull();
});

test("one delivery keeps the court originals together with a verbatim copy of details", async () => {
  const receipt = new File(["receipt"], "EPOK.pdf");
  const order = new File(["order"], "Postanowienie.docx");
  const delivery = readDelivery(details);
  expect(delivery).not.toBeNull();
  if (!delivery) {
    return;
  }
  const plan = buildDroppedFolderUploadPlan(
    deliveryTree(delivery, [receipt, order]),
  );
  expect(plan.directories).toMatchObject([
    { name: "I ACa 1-26 · WR-D-0000000001", parentKey: null },
  ]);
  expect(plan.files).toHaveLength(3);
  expect([...new Set(plan.files.map(({ parentKey }) => parentKey))]).toEqual(
    plan.directories.map(({ key }) => key),
  );
  const [copy, first, second] = plan.files;
  expect(await copy?.file.text()).toBe(details);
  expect(first?.file).toBe(receipt);
  expect(second?.file).toBe(order);
});

test("skipping a repeated delivery leaves no empty folder and partial retries keep only new files", () => {
  const delivery = readDelivery(details);
  expect(delivery).not.toBeNull();
  if (!delivery) {
    return;
  }
  const receipt = new File(["receipt"], "EPOK.pdf");
  const input = { tree: deliveryTree(delivery, [receipt]) };
  const duplicateFiles = uploadInputFiles(input);
  const skipped = afterDuplicateChoice({
    input,
    duplicateFiles,
    uploadAnywayFiles: [],
  });
  expect(hasUploadInputItems(skipped)).toBe(false);
  const newFile = new File(["attachment"], "attachment.docx");
  const partial = afterDuplicateChoice({
    input: {
      tree: {
        directoryPaths: input.tree.directoryPaths,
        files: [
          ...input.tree.files,
          { file: newFile, pathSegments: [delivery.folder, newFile.name] },
        ],
      },
    },
    duplicateFiles,
    uploadAnywayFiles: [],
  });
  expect(uploadInputFiles(partial)).toEqual([newFile]);
});

test("refuses ambiguous, incomplete and unsafe folder identifiers", () => {
  for (const invalid of [
    "",
    details.repeat(2),
    `${details}\nSygnatura: II C 2/24`,
    `${details}\nIdentyfikator: unknown`,
    details.replace("WR/D", "../D"),
    details.replace("1/26", "../x"),
    details.replace("1/26", "1/26\u202e"),
    details.padEnd(DELIVERY_DETAILS_LIMIT + 1),
  ]) {
    expect(readDelivery(invalid)).toBeNull();
  }
});
