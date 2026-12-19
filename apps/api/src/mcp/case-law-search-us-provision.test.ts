import { describe, expect, test } from "bun:test";

import { createCaseLawSearchCallScope } from "@/api/handlers/case-law/decisions/search-call-scope";
import { provisionFilterUnavailable } from "@/api/handlers/case-law/decisions/search-provision-key";
import {
  readSearchProvision,
  settleCaseLawQueryPages,
} from "@/api/mcp/stella-tools-case-law-helpers";
import type { AuthorizedMcpRequestContext } from "@/api/mcp/write-tool-authority";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

type ReadOptions = { provision: string; queries?: readonly string[] };

/** The text alone decides the key, so the context holds nothing to read. */
const read = async ({ provision, queries }: ReadOptions) =>
  await readSearchProvision({
    args: {
      country: "USA",
      facets: [],
      provision,
      sort: "relevance",
      strict: false,
      ...(queries === undefined ? {} : { queries: [...queries] }),
    },
    callScope: createCaseLawSearchCallScope(),
    context: asTestRaw<AuthorizedMcpRequestContext>({}),
    country: "USA",
  });

describe("a United States provision in search_case_law", () => {
  test("narrows the queries by its index key", async () => {
    expect(
      await read({
        provision: "42 U.S.C. § 2000e-2(a)(1)",
        queries: ["disparate treatment"],
      }),
    ).toEqual({
      type: "read",
      body: { provisionKey: "42 U.S.C. 2000e-2|s2000e-2/a/1" },
      warnings: [],
    });
  });

  test("without queries says to add them", async () => {
    expect(await read({ provision: "17 U.S.C. 107" })).toMatchObject({
      type: "refused",
      result: {
        error: {
          code: "validation_error",
          hint: "Add queries with the question.",
          issues: [{ path: "provision" }],
        },
      },
    });
  });

  test.each([
    ["§ 1983", "title, code and section"],
    ["42 U.S.C. §§ 1981-1983", "one section or paragraph"],
    ["28 U.S.C. §§ 1331, 1332", "one provision per search"],
    ["28 U.S.C. § 1331 (2018)", "alone"],
    ["5 U.S.C. § 3598", "its subject in queries"],
    ["29 C.F.R. § 1604.11", "regulation in queries"],
  ])("refuses %s and says what to write instead", async (provision, hint) => {
    expect(await read({ provision, queries: ["question"] })).toMatchObject({
      type: "refused",
      result: {
        error: {
          code: "validation_error",
          hint: expect.stringContaining(hint),
          issues: [{ path: "provision" }],
        },
      },
    });
  });

  test("an index that holds no keys is a refusal that names the next call", async () => {
    const settled = await settleCaseLawQueryPages(
      [
        {
          type: "answered",
          subCursor: undefined,
          result: provisionFilterUnavailable("USA"),
        },
      ],
      undefined,
    );
    expect(settled).toMatchObject({
      type: "failed",
      result: {
        error: {
          code: "validation_error",
          message:
            "This search cannot filter decisions of USA by the provision they cite",
          hint: "Omit provision and name the provision in the query text instead.",
          issues: [{ path: "provision" }],
        },
      },
    });
  });
});
