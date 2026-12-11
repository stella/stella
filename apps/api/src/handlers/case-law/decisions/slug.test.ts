import { describe, expect, test } from "bun:test";

import {
  caseLawDecisionSlugNeedsRefresh,
  createCaseLawDecisionSlugCandidate,
} from "@/api/handlers/case-law/decisions/slug";

describe("case-law public slugs", () => {
  test.each([
    ["4 C 71/2020", "4c-17-2020", true],
    ["4 C 71/2020", "4c-17-2020-0123456789abcdef", true],
    ["4 C 71/2020", null, false],
    ["4C/71/2020", "4c-71-2020", false],
    ["4C/71/2020", "4c-71-2020-0123456789abcdef", false],
    ["III SA/Łd 223/21", "iii-sa-d-223-21", false],
    ["III SA/Łd 223/21", "iii-sa-ld-223-21", false],
    ["A".repeat(256), `${"a".repeat(239)}-0123456789abcdef`, false],
  ] as const)("checks docket %s against slug %s", (caseNumber, slug, stale) => {
    expect(caseLawDecisionSlugNeedsRefresh({ caseNumber, slug })).toBe(stale);
  });

  test("keeps the base first, then derives stable collision candidates", () => {
    const baseSlug = "nao-66-2026";
    const identity = "source-id\u0000document\u0000publisher-id";

    expect(
      createCaseLawDecisionSlugCandidate({
        baseSlug,
        identity,
        attempt: 0,
      }),
    ).toBe(baseSlug);
    expect(
      createCaseLawDecisionSlugCandidate({
        baseSlug,
        identity,
        attempt: 1,
      }),
    ).toBe(
      createCaseLawDecisionSlugCandidate({
        baseSlug,
        identity,
        attempt: 1,
      }),
    );
    expect(
      createCaseLawDecisionSlugCandidate({
        baseSlug,
        identity,
        attempt: 1,
      }),
    ).not.toBe(
      createCaseLawDecisionSlugCandidate({
        baseSlug,
        identity: `${identity}-other`,
        attempt: 1,
      }),
    );
  });

  test("keeps deterministic collision candidates within the database column limit", () => {
    const baseSlug = "a".repeat(256);
    const candidate = createCaseLawDecisionSlugCandidate({
      baseSlug,
      identity: "source-id\u0000document\u0000publisher-id",
      attempt: 1,
    });

    expect(candidate).toHaveLength(256);
    expect(candidate).toMatch(/-[a-f0-9]{16}$/u);
  });

  test("keeps slug allocation free of database scans", async () => {
    const source = await Bun.file(new URL("slug.ts", import.meta.url)).text();

    expect(source).not.toContain("drizzle-orm");
    expect(source).not.toContain("caseLawDecisions");
    expect(source).not.toContain(".select(");
  });
});
