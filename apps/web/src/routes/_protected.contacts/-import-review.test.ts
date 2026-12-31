import { Result } from "better-result";
import { expect, test } from "bun:test";

import { toSafeId } from "@/lib/safe-id";
import {
  acceptContactReceipt,
  editedContactIssues,
  reviewValidation,
  toImportReviewSeedRows,
} from "@/routes/_protected.contacts/-import-review";

test("keeps possible-duplicate warnings when validated candidates seed review", () => {
  const rows = toImportReviewSeedRows([
    {
      contact: { displayName: "John Smith", type: "person" },
      issues: [],
      rowNumber: 1,
      warnings: [],
    },
    {
      contact: { displayName: "John Smith", type: "person" },
      issues: [],
      rowNumber: 2,
      warnings: [
        {
          code: "possible_in_file_duplicate",
          duplicateOfRowNumber: 1,
          rowNumber: 2,
        },
      ],
    },
  ]);

  expect(rows.at(1)?.warnings).toEqual([
    {
      code: "possible_in_file_duplicate",
      duplicateOfRowNumber: 1,
      rowNumber: 2,
    },
  ]);
});

const first = {
  contact: { displayName: "Jane Jones", type: "person" },
  issues: [],
  rowNumber: 3,
  warnings: [],
} satisfies Parameters<typeof toImportReviewSeedRows>[0][number];
const second = {
  ...first,
  contact: { ...first.contact, displayName: "Adam Lee" },
  rowNumber: 8,
};

test("validation follows source positions and refreshes only duplicate findings", () => {
  const fileWarning = {
    code: "ignored_populated_column",
    rowNumber: 3,
    column: "Other",
  } as const;
  const previous = toImportReviewSeedRows([
    {
      ...first,
      issues: [
        {
          code: "in_file_duplicate",
          field: null,
          rowNumber: 3,
          duplicateOfRowNumber: 2,
        },
      ],
      warnings: [
        fileWarning,
        {
          code: "possible_in_file_duplicate",
          rowNumber: 3,
          duplicateOfRowNumber: 2,
        },
      ],
    },
    second,
    {
      ...second,
      rowNumber: 12,
      issues: [
        {
          code: "invalid_date_of_birth",
          field: "date_of_birth",
          rowNumber: 12,
        },
      ],
    },
  ]);
  const duplicate = {
    code: "possible_in_file_duplicate",
    rowNumber: 8,
    duplicateOfRowNumber: 3,
  } as const;
  const validation = reviewValidation(previous, [
    { ...second, warnings: [duplicate] },
    first,
  ]).unwrap("Expected aligned validation");
  expect(validation.map(({ rowNumber }) => rowNumber)).toEqual([3, 8, 12]);
  expect(validation.at(0)?.issues).toEqual([]);
  expect(validation.at(0)?.warnings).toEqual([fileWarning]);
  expect(validation.at(1)?.warnings).toEqual([duplicate]);
  expect(validation.at(2)?.issues).toEqual([
    { code: "invalid_date_of_birth", field: "date_of_birth", rowNumber: 12 },
  ]);
  for (const results of [
    [first],
    [first, first],
    [first, { ...second, rowNumber: 12 }],
  ]) {
    expect(Result.isError(reviewValidation(previous, results))).toBe(true);
  }
});

test("only a complete receipt for the valid subset clears its retry identity", () => {
  const inputs = toImportReviewSeedRows([first, second]);
  const pending = new Map([["batch", "pending"]]);
  const request = {
    storageKey: "batch",
    storage: {
      getItem: (key: string) => pending.get(key) ?? null,
      setItem: (key: string, value: string) => {
        pending.set(key, value);
      },
      removeItem: (key: string) => {
        pending.delete(key);
      },
    },
  };
  const contactId = toSafeId<"contact">("00000000-0000-4000-8000-000000000001");
  const created = { index: 0, status: "created", contactId } as const;
  const skipped = {
    index: 1,
    status: "skipped",
    reason: "duplicate_contact_id",
  } as const;
  for (const results of [
    [created],
    [created, created],
    [created, { ...skipped, index: 2 }],
    [created, { ...created, index: 1 }],
  ]) {
    expect(
      Result.isError(acceptContactReceipt({ inputs, results, request })),
    ).toBe(true);
    expect(pending.get("batch")).toBe("pending");
  }
  expect(
    acceptContactReceipt({
      inputs,
      results: [skipped, created],
      request,
    }).unwrap("Expected a complete receipt"),
  ).toEqual([
    { rowNumber: 3, displayName: "Jane Jones", status: "created", contactId },
    {
      rowNumber: 8,
      displayName: "Adam Lee",
      status: "skipped",
      reason: "duplicate_contact_id",
    },
  ]);
  expect(pending.has("batch")).toBe(false);
});

test("file-only issues survive unrelated edits until their source is replaced", () => {
  const previous = {
    candidate: first.contact,
    rowNumber: 3,
    warnings: [],
    issues: [
      { code: "invalid_type", field: "type", rowNumber: 3 },
      { code: "invalid_tags", field: "tags", rowNumber: 3 },
      { code: "too_long", field: "tags", rowNumber: 3 },
      {
        code: "invalid_nationality_codes",
        field: "nationality_codes",
        rowNumber: 3,
      },
      { code: "row_length_mismatch", field: null, rowNumber: 3 },
    ],
  } satisfies Parameters<typeof editedContactIssues>[0];
  expect(
    editedContactIssues(previous, { ...first.contact, displayName: "Updated" }),
  ).toEqual(previous.issues);
  expect(
    editedContactIssues(previous, { ...first.contact, type: "organization" }),
  ).toEqual(previous.issues.slice(1));
  expect(
    editedContactIssues(previous, {
      ...first.contact,
      tags: ["client"],
      nationalityCodes: ["CZ"],
    }),
  ).toEqual([
    { code: "invalid_type", field: "type", rowNumber: 3 },
    { code: "row_length_mismatch", field: null, rowNumber: 3 },
  ]);
});

test("copying the candidate keeps findings for unchanged lists", () => {
  const previous = {
    candidate: { ...first.contact, tags: ["staff"], nationalityCodes: ["CZ"] },
    rowNumber: 3,
    warnings: [],
    issues: [
      { code: "too_long", field: "tags", rowNumber: 3 },
      { code: "too_long", field: "nationality_codes", rowNumber: 3 },
    ],
  } satisfies Parameters<typeof editedContactIssues>[0];
  const copy = structuredClone(previous.candidate);
  expect(editedContactIssues(previous, copy)).toEqual(previous.issues);
  expect(editedContactIssues(previous, { ...copy, tags: ["client"] })).toEqual(
    previous.issues.slice(1),
  );
});

test("clearing the review leaves no findings or eligible rows", () => {
  expect(reviewValidation([], []).unwrap("Expected empty validation")).toEqual(
    [],
  );
  expect(Result.isError(reviewValidation([], [first]))).toBe(true);
});
