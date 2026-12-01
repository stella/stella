import { describe, expect, test } from "bun:test";

import { parsePersistedDocxOperation } from "./operation-payload";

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
