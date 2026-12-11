import { Result } from "better-result";
import { describe, expect, test } from "bun:test";

import type { ApiRoutePath } from "@/api/http/api-route-types";
import { toSafeId } from "@/api/lib/branded-types";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

import readGroupCounts from "./read-group-counts";

const workspaceId = toSafeId<"workspace">("ws_group_counts");
const organizationId = toSafeId<"organization">("org_group_counts");
const userId = toSafeId<"user">("user_group_counts");
const propertyId = toSafeId<"property">("prop_group_counts");

type GroupCountsCtx = Parameters<typeof readGroupCounts.handler>[0];

const createContext = ({
  body,
  safeDb,
}: {
  body: GroupCountsCtx["body"];
  safeDb: GroupCountsCtx["safeDb"];
}): GroupCountsCtx =>
  asTestRaw<GroupCountsCtx>({
    workspaceId,
    user: { id: userId },
    session: { activeOrganizationId: organizationId },
    memberRole: sessionMemberRole("owner"),
    body,
    safeDb,
    request: new Request("https://example.test/v1/entities/group-counts"),
    route: "/v1/entities/:workspaceId/group-counts" satisfies ApiRoutePath,
  });

// Single-select property path runs one safeDb transaction issuing three queries
// in order: the property type lookup (must be a select type), the grouped value
// counts (LATERAL unnest/scalar union), then the uncategorized NOT EXISTS count.
// Queue the results in that order so the test fails loudly if the order changes.
const createSafeDb = (results: unknown[]): GroupCountsCtx["safeDb"] => {
  const createQuery = (): unknown => {
    const query = Object.assign(Promise.resolve(results.shift() ?? []), {
      from: (): unknown => query,
      where: (): unknown => query,
      groupBy: (): unknown => query,
      limit: (): unknown => query,
    });
    return query;
  };
  const fakeTx = {
    select: () => createQuery(),
    execute: async () => results.shift() ?? [],
  };
  return asTestRaw<GroupCountsCtx["safeDb"]>(
    async (operation: (tx: typeof fakeTx) => Promise<unknown>) =>
      Result.ok(await operation(fakeTx)),
  );
};

describe("readGroupCounts", () => {
  test("single-select property: two values plus a non-zero uncategorized bucket", async () => {
    const result = await readGroupCounts.handler(
      createContext({
        body: { groupByPropertyId: propertyId, filters: [] },
        safeDb: createSafeDb([
          [
            {
              content: {
                type: "single-select",
                options: [{ value: "alpha" }, { value: "beta" }],
              },
            },
          ],
          [
            { value: "alpha", count: 2 },
            { value: "beta", count: 1 },
          ],
          [{ count: 1 }],
        ]),
      }),
    );

    expect("counts" in result).toBe(true);
    if (!("counts" in result)) {
      return;
    }

    expect(result.counts).toEqual([
      { value: "alpha", count: 2 },
      { value: "beta", count: 1 },
      { value: null, count: 1 },
    ]);
  });

  test("zero uncategorized count is omitted", async () => {
    const result = await readGroupCounts.handler(
      createContext({
        body: { groupByPropertyId: propertyId, filters: [] },
        safeDb: createSafeDb([
          [
            {
              content: {
                type: "single-select",
                options: [{ value: "alpha" }, { value: "beta" }],
              },
            },
          ],
          [{ value: "alpha", count: 3 }],
          [{ count: 0 }],
        ]),
      }),
    );

    expect("counts" in result).toBe(true);
    if (!("counts" in result)) {
      return;
    }

    expect(result.counts).toEqual([{ value: "alpha", count: 3 }]);
  });

  test("rejects grouping by a non-select property", async () => {
    const result = await readGroupCounts.handler(
      createContext({
        body: { groupByPropertyId: propertyId, filters: [] },
        safeDb: createSafeDb([[{ content: { type: "text" } }]]),
      }),
    );

    expect("counts" in result).toBe(false);
  });
});
