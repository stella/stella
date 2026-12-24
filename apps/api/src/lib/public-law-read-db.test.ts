import { Result } from "better-result";
import { describe, expect, test } from "bun:test";

import { runWithPublicReadStatementTimeout } from "@/api/lib/legal-search/public-read-timeout-context";
import {
  assertPublicLawDatabaseRolePermissions,
  type PublicLawDatabaseRolePermissions,
  publicLawReadDb,
} from "@/api/lib/public-law-read-db";
import {
  CASE_LAW_COURT_SENTENCES_COLUMN_GRANTS_BY_RELATION,
  CASE_LAW_DECISION_VIEWS,
  COLLECTION_BODY_COLUMN_GRANTS_BY_RELATION,
  COLLECTION_OBSERVATION_COLUMN_GRANTS_BY_RELATION,
  COLLECTION_PART_COLUMN_GRANTS_BY_RELATION,
  DECISION_TEXT_AVAILABILITY_COLUMN_GRANTS_BY_RELATION,
  PUBLIC_LAW_COLUMN_GRANTS_BY_RELATION,
  publicLawColumnPairs,
} from "@/api/lib/public-law-relations";

const VALID_PERMISSIONS = {
  canAccessOtherDatabase: false,
  canUseOtherRole: false,
  canConnect: true,
  canDelegatePublicLaw: false,
  canReadPublicLaw: true,
  canReadOtherData: false,
  canUseSequence: false,
  canUseSchema: true,
  canWritePublicLaw: false,
  hasPrivilegedRoleAttributes: false,
  hasPublicLawReaderUsage: true,
} as const satisfies PublicLawDatabaseRolePermissions;

describe("external public-law database boundary", () => {
  test("permits every typed collection-part column without exposing attachment metadata", () => {
    const future = publicLawColumnPairs(
      COLLECTION_PART_COLUMN_GRANTS_BY_RELATION,
    );
    const allowed = publicLawColumnPairs(PUBLIC_LAW_COLUMN_GRANTS_BY_RELATION);
    expect(future.length).toBeGreaterThan(0);
    for (const pair of future) {
      expect(pair.grant).toBe("permitted");
      expect(allowed).toContainEqual({ ...pair, grant: "required" });
    }
    expect(
      PUBLIC_LAW_COLUMN_GRANTS_BY_RELATION.case_law_collection_bodies,
    ).not.toHaveProperty("metadata");
    expect(PUBLIC_LAW_COLUMN_GRANTS_BY_RELATION).not.toHaveProperty(
      "case_law_held_decision_attachments",
    );
  });

  test("requires every column of the court sentences view", () => {
    const future = publicLawColumnPairs(
      CASE_LAW_COURT_SENTENCES_COLUMN_GRANTS_BY_RELATION,
    );
    const allowed = publicLawColumnPairs(PUBLIC_LAW_COLUMN_GRANTS_BY_RELATION);
    expect(future.length).toBeGreaterThan(0);
    for (const pair of future) {
      expect(pair.grant).toBe("permitted");
      expect(allowed).toContainEqual({ ...pair, grant: "required" });
    }
  });

  test("permits observed source time only on the published decision projection", () => {
    const future = publicLawColumnPairs(
      COLLECTION_OBSERVATION_COLUMN_GRANTS_BY_RELATION,
    );
    const allowed = publicLawColumnPairs(PUBLIC_LAW_COLUMN_GRANTS_BY_RELATION);
    expect(future.length).toBeGreaterThan(0);
    for (const pair of future) {
      expect(pair.grant).toBe("permitted");
      expect(allowed).toContainEqual({ ...pair, grant: "required" });
    }
    expect(
      PUBLIC_LAW_COLUMN_GRANTS_BY_RELATION.case_law_unredacted_decisions,
    ).not.toHaveProperty("source_observed_at");
  });

  test("permits text availability on both decision views without requiring it", () => {
    const future = publicLawColumnPairs(
      DECISION_TEXT_AVAILABILITY_COLUMN_GRANTS_BY_RELATION,
    );
    const allowed = publicLawColumnPairs(PUBLIC_LAW_COLUMN_GRANTS_BY_RELATION);
    expect(future.map(({ relation }) => relation).toSorted()).toEqual(
      [...CASE_LAW_DECISION_VIEWS].toSorted(),
    );
    for (const pair of future) {
      expect(pair.grant).toBe("permitted");
      expect(allowed).toContainEqual(pair);
    }
  });

  test("requires the narrow collection-body grants without widening attachment access", () => {
    const future = publicLawColumnPairs(
      COLLECTION_BODY_COLUMN_GRANTS_BY_RELATION,
    );
    const allowed = publicLawColumnPairs(PUBLIC_LAW_COLUMN_GRANTS_BY_RELATION);
    expect(future.length).toBeGreaterThan(0);
    for (const pair of future) {
      expect(pair.grant).toBe("permitted");
      expect(allowed).toContainEqual({ ...pair, grant: "required" });
    }
    expect(PUBLIC_LAW_COLUMN_GRANTS_BY_RELATION).not.toHaveProperty(
      "case_law_held_decision_attachments",
    );
    const collection =
      PUBLIC_LAW_COLUMN_GRANTS_BY_RELATION.case_law_collection_bodies;
    expect(collection).not.toHaveProperty("metadata");
    expect(collection).not.toHaveProperty("source_raw_s3_key");
    expect(
      PUBLIC_LAW_COLUMN_GRANTS_BY_RELATION.case_law_published_decisions.id,
    ).toBe("required");
    expect(
      PUBLIC_LAW_COLUMN_GRANTS_BY_RELATION.case_law_unredacted_decisions,
    ).not.toHaveProperty("normalized_s3_key");
  });

  test("excludes tenant and operational relations", () => {
    expect(PUBLIC_LAW_COLUMN_GRANTS_BY_RELATION).not.toHaveProperty(
      "case_law_matter_links",
    );
    expect(
      PUBLIC_LAW_COLUMN_GRANTS_BY_RELATION.case_law_sources,
    ).not.toHaveProperty("config");
    expect(
      PUBLIC_LAW_COLUMN_GRANTS_BY_RELATION.legislation_sources,
    ).not.toHaveProperty("config");
    expect(
      Object.keys(PUBLIC_LAW_COLUMN_GRANTS_BY_RELATION.legislation_documents),
    ).toEqual(expect.arrayContaining(["citation_authority", "content_hash"]));
    expect(
      PUBLIC_LAW_COLUMN_GRANTS_BY_RELATION.legislation_documents,
    ).not.toHaveProperty("metadata");
  });

  test("separates the columns a release reads from the grants it tolerates", () => {
    const pairs = publicLawColumnPairs({
      case_law_decisions: { id: "required", ecli: "permitted" },
      legislation_sources: { id: "required" },
    });

    expect(
      pairs
        .filter(({ grant }) => grant === "required")
        .map(({ relation, column }) => `${relation}.${column}`),
    ).toEqual(["case_law_decisions.id", "legislation_sources.id"]);
    expect(
      pairs.map(({ relation, column }) => `${relation}.${column}`),
    ).toEqual([
      "case_law_decisions.id",
      "case_law_decisions.ecli",
      "legislation_sources.id",
    ]);
  });

  test("accepts the exact public-law reader", () => {
    expect(() =>
      assertPublicLawDatabaseRolePermissions(VALID_PERMISSIONS),
    ).not.toThrow();
  });

  test.each([
    { ...VALID_PERMISSIONS, canAccessOtherDatabase: true },
    { ...VALID_PERMISSIONS, canUseOtherRole: true },
    { ...VALID_PERMISSIONS, canConnect: false },
    { ...VALID_PERMISSIONS, canDelegatePublicLaw: true },
    { ...VALID_PERMISSIONS, canReadPublicLaw: false },
    { ...VALID_PERMISSIONS, canReadOtherData: true },
    { ...VALID_PERMISSIONS, canUseSequence: true },
    { ...VALID_PERMISSIONS, canUseSchema: false },
    { ...VALID_PERMISSIONS, canWritePublicLaw: true },
    { ...VALID_PERMISSIONS, hasPrivilegedRoleAttributes: true },
    { ...VALID_PERMISSIONS, hasPublicLawReaderUsage: false },
  ] satisfies PublicLawDatabaseRolePermissions[])(
    "rejects an over- or under-privileged role",
    (permissions) => {
      expect(() => assertPublicLawDatabaseRolePermissions(permissions)).toThrow(
        "PUBLIC_LAW_DATABASE_URL must use a role that can only read the public-law corpus",
      );
    },
  );
});

test("a cancelled public read stops before opening a transaction", async () => {
  const controller = new AbortController();
  const reason = new DOMException("Read cancelled", "AbortError");
  controller.abort(reason);
  let entered = false;
  const result = await runWithPublicReadStatementTimeout(
    { budgetMs: 1000, signal: controller.signal },
    async () =>
      await Result.tryPromise({
        try: async () =>
          await publicLawReadDb(async () => {
            entered = true;
          }),
        catch: (error: unknown) => error,
      }),
  );
  expect(entered).toBe(false);
  expect(result).toEqual(Result.err(reason));
});
