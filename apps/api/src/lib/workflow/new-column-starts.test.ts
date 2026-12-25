import { describe, expect, test } from "bun:test";

import { toSafeId } from "@/api/lib/branded-types";
import type { WaitingStartStore } from "@/api/lib/extraction-runs/waiting-starts";
import { keepStartForNewColumns } from "@/api/lib/workflow/new-column-starts";

const propertyIds = [
  toSafeId<"property">("01931f4a-0000-7000-8000-000000000104"),
];

const keptFor = async (
  ids: typeof propertyIds,
  matter: "idle" | "running",
  answer: "full" | "kept" = "kept",
): Promise<unknown[]> => {
  const kept: unknown[] = [];
  const keep: WaitingStartStore["keep"] = async ({
    entityIds,
    propertyIds: columns,
    serviceTier,
  }) => {
    kept.push({ entityIds, columns, serviceTier });
    return await Promise.resolve(answer);
  };
  await keepStartForNewColumns(
    {
      organizationId: toSafeId<"organization">("org_test"),
      workspaceId: toSafeId<"workspace">(
        "01931f4a-0000-7000-8000-000000000101",
      ),
      userId: toSafeId<"user">("user_test"),
      propertyIds: ids,
      recordAuditEvent: () => undefined,
    },
    {
      isRunning: async () => await Promise.resolve(matter === "running"),
      keep,
    },
  );
  return kept;
};

describe("columns created while a run holds the matter", () => {
  test("get a start of their own, for every document", async () => {
    expect(await keptFor(propertyIds, "running")).toEqual([
      { entityIds: null, columns: propertyIds, serviceTier: "standard" },
    ]);
  });

  test("in an idle matter, or with nothing to compute, none is kept", async () => {
    expect(await keptFor(propertyIds, "idle")).toEqual([]);
    expect(await keptFor([], "running")).toEqual([]);
  });

  test("a full waiting list does not fail the creation", async () => {
    expect(await keptFor(propertyIds, "running", "full")).toHaveLength(1);
  });
});
