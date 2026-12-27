import { expect, test } from "bun:test";

import { toSafeId } from "@stll/api-contract/safe-id";

import { byLastActivity } from "@/hooks/use-workspaces";
import type { WorkspaceSummary } from "@/types";

const matter = (
  name: string,
  lastActivityAt: string | null,
): WorkspaceSummary => ({
  clientName: null,
  color: null,
  id: toSafeId<"workspace">(name),
  lastActivityAt,
  name,
  reference: null,
});

test("lists the matter last worked on first, one never worked on last", () => {
  const listed = [
    matter("never", null),
    matter("older", "2026-11-02T08:00:00.000Z"),
    matter("unreadable", "yesterday"),
    matter("latest", "2026-12-24T16:30:00.000Z"),
  ];
  expect(byLastActivity(listed).map(({ name }) => name)).toEqual([
    "latest",
    "older",
    "never",
    "unreadable",
  ]);
  expect(listed.at(0)?.name).toBe("never");
});
