import { describe, expect, test } from "bun:test";

import { CaseLawPayloadDeniedError } from "@/api/lib/case-law/payload-denied-error";
import type { CaseLawPayloadOwner } from "@/api/lib/case-law/payload-read-admission";
import { MissingCorpusObjectError } from "@/api/lib/s3";
import {
  hasNoUsableDocuments,
  readAst,
  readCitationProbePayload,
} from "@/api/scripts/citation-probe-read";

const AST_KEY = "legal-corpus/documents/2022/ast.json.zst";

/**
 * bun-types declares `.rejects.toThrow` as void, so awaiting it trips
 * type-aware lint; capture the rejection explicitly instead.
 */
const rejectionOf = async (promise: Promise<unknown>): Promise<unknown> =>
  await promise.then(
    () => null,
    (error: unknown) => error,
  );

describe("citation probe AST reads", () => {
  test("only a missing AST is unavailable", async () => {
    const missing = new MissingCorpusObjectError({
      message: "s3.get: failed with 404",
      key: AST_KEY,
    });
    const readObject = async (key: string) => {
      expect(key).toBe(AST_KEY);
      throw missing;
    };
    expect(await readAst(AST_KEY, readObject)).toEqual({
      status: "unavailable",
    });
  });

  test.each([
    new Error("s3.get: failed with 503"),
    new Error("AST read timed out"),
    new Error("AST decompression failed"),
  ])(
    "an operational AST failure rejects instead of disappearing",
    async (failure) => {
      const rejection = await rejectionOf(
        readAst(AST_KEY, async () => {
          throw failure;
        }),
      );
      expect(rejection).toBe(failure);
    },
  );
});

test("the probe denies hidden rows and reads both exact pointers after republication", async () => {
  const row = {
    id: "01938e23-0b5c-7c11-9f00-1a2b3c4d5e6f",
    updateToken: "withdrawn-row",
    redactedAt: null,
    textWithdrawnAt: new Date("2026-10-01"),
    textS3Key: "retained/text.zst",
    astS3Key: "retained/ast.json.zst",
  };
  const reads: string[] = [];
  const options = {
    row,
    wantsAst: true,
    readText: async (_owner: CaseLawPayloadOwner, key: string) => {
      reads.push(key);
      return "Rozsudek soudu.";
    },
    readDocumentAst: async (_owner: CaseLawPayloadOwner, key: string) => {
      reads.push(key);
      return null;
    },
  };
  expect(await rejectionOf(readCitationProbePayload(options))).toBeInstanceOf(
    CaseLawPayloadDeniedError,
  );
  expect(reads).toEqual([]);
  await readCitationProbePayload({
    ...options,
    row: {
      ...row,
      updateToken: "republished-row",
      textWithdrawnAt: null,
      textS3Key: "republished/text.zst",
      astS3Key: "republished/decision-ast",
    },
  });
  expect(reads).toEqual(["republished/text.zst", "republished/decision-ast"]);
});

describe("citation probe run", () => {
  test("sampled keys with no fulfilled document reads make the run unusable", () => {
    expect(hasNoUsableDocuments(3, [])).toBe(true);
    expect(hasNoUsableDocuments(0, [])).toBe(false);
    expect(hasNoUsableDocuments(3, [{ empty: true, unread: false }])).toBe(
      true,
    );
    expect(hasNoUsableDocuments(3, [{ empty: false, unread: false }])).toBe(
      false,
    );
  });

  test("a run whose every document went unread is unusable", () => {
    expect(
      hasNoUsableDocuments(2, [
        { empty: false, unread: true },
        { empty: false, unread: true },
      ]),
    ).toBe(true);
    expect(
      hasNoUsableDocuments(2, [
        { empty: false, unread: true },
        { empty: false, unread: false },
      ]),
    ).toBe(false);
  });
});
