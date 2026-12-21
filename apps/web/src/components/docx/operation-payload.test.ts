import { describe, expect, test } from "bun:test";

import { REVIEW_REPLACEMENTS } from "@stll/api-contract/review-replacements";

import {
  parsePersistedDocxEdit,
  parsePersistedDocxOperation,
} from "./operation-payload";

describe("parsePersistedDocxOperation", () => {
  test("accepts a Folio operation payload", () => {
    expect(
      parsePersistedDocxOperation({
        id: "op-1",
        type: "replaceInBlock",
        blockId: "block-1",
        find: "old",
        replace: "new",
      }),
    ).toMatchObject({ type: "replaceInBlock", id: "op-1" });
  });

  test("rejects malformed persisted payloads", () => {
    expect(parsePersistedDocxOperation(null)).toBeNull();
    expect(
      parsePersistedDocxOperation({
        id: "op-1",
        type: "replaceInBlock",
        blockId: "block-1",
        find: 7,
        replace: "new",
      }),
    ).toBeNull();
  });

  test("reads a signature table persisted with one signer per party entry", () => {
    expect(
      parsePersistedDocxOperation({
        id: "op-1",
        type: "insertSignatureTable",
        blockId: "block-1",
        parties: [
          { name: "Party A", signatory: "Signer One", title: "Director" },
          { name: "Party B" },
          { name: "party  a", signatory: "Signer Two", title: "Director" },
          { name: "Party A", signatory: "Signer One", title: "Director" },
        ],
      }),
    ).toMatchObject({
      type: "insertSignatureTable",
      parties: [
        {
          name: "Party A",
          signatories: [
            { name: "Signer One", title: "Director" },
            { name: "Signer Two", title: "Director" },
          ],
        },
        { name: "Party B", signatories: [] },
      ],
    });
  });

  test("reads a current signature table unchanged", () => {
    const parties = [
      {
        name: "Party A",
        signatories: [{ name: "Signer One" }, { title: "Attorney" }],
      },
    ];
    expect(
      parsePersistedDocxOperation({
        id: "op-1",
        type: "insertSignatureTable",
        blockId: "block-1",
        parties,
      }),
    ).toMatchObject({ type: "insertSignatureTable", parties });
  });
});

describe("persisted review replacements", () => {
  const first = {
    id: "op-a",
    type: "replaceInBlock",
    blockId: "a",
    find: "30 days",
    replace: "45 days",
  } as const;
  const last = {
    id: "op-b",
    type: "replaceInBlock",
    blockId: "b",
    find: "one year",
    replace: "two years",
  } as const;
  const payload = { type: REVIEW_REPLACEMENTS, operations: [first, last] };

  test("one decision keeps every change in order for preview and dismissal even without the original paragraphs", () => {
    expect(parsePersistedDocxEdit(payload, "review")).toEqual({
      pendingOperation: null,
      reviewBatch: [first, last],
      reviewPreviews: [
        {
          type: "replaceInBlock",
          before: "30 days",
          after: "45 days",
          contextBefore: "",
          contextAfter: "",
        },
        {
          type: "replaceInBlock",
          before: "one year",
          after: "two years",
          contextBefore: "",
          contextAfter: "",
        },
      ],
    });
  });

  test("a malformed second operation cannot leave the first available for acceptance", () => {
    for (const invalid of [
      { ...last, blockId: first.blockId },
      { ...last, id: first.id },
      { ...last, find: " " },
      { ...last, type: "deleteBlock" },
    ]) {
      expect(
        parsePersistedDocxEdit(
          { ...payload, operations: [first, invalid] },
          "review",
        ),
      ).toBeNull();
    }
  });

  test("only reviews can batch operations, single edits keep their original path", () => {
    expect(parsePersistedDocxEdit(payload, "chat")).toBeNull();
    expect(parsePersistedDocxEdit(first, "chat")).toEqual({
      pendingOperation: first,
    });
    expect(parsePersistedDocxEdit(first, "review")).toEqual({
      pendingOperation: first,
    });
  });
});
