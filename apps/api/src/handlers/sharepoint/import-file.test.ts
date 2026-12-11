import { describe, expect, test } from "bun:test";

import type { SharepointLinkedCopy } from "@/api/handlers/sharepoint/file-links";
import { planSharepointImport } from "@/api/handlers/sharepoint/import-file";
import { toSafeId } from "@/api/lib/branded-types";

const entityId = toSafeId<"entity">("019e7000-0000-7000-8000-000000000001");
const linkId = toSafeId<"sharepointFileLink">(
  "019e7000-0000-7000-8000-000000000002",
);

/** One value per link state; a new state fails to compile until it is here. */
const LINKED_STATES = {
  none: { type: "none" },
  copy: {
    type: "copy",
    linkId,
    entityId,
    contentHash: "a".repeat(64),
    generation: 1,
  },
  "copy-deleted": { type: "copy-deleted", linkId, entityId, generation: 1 },
} as const satisfies {
  [State in SharepointLinkedCopy["type"]]: Extract<
    SharepointLinkedCopy,
    { type: State }
  >;
};

describe("planning a SharePoint import", () => {
  test("an item the matter has never imported becomes a new document", () => {
    expect(
      planSharepointImport({
        linked: LINKED_STATES.none,
        contentHash: "a".repeat(64),
      }),
    ).toEqual({ type: "create" });
  });

  test("re-importing at the same content is a no-op on the same document", () => {
    expect(
      planSharepointImport({
        linked: LINKED_STATES.copy,
        contentHash: "a".repeat(64),
      }),
    ).toEqual({ type: "unchanged", entityId });
  });

  test("changed content adds a version to the document imported before", () => {
    expect(
      planSharepointImport({
        linked: LINKED_STATES.copy,
        contentHash: "b".repeat(64),
      }),
    ).toEqual({ type: "version", linkId, entityId, generation: 1 });
  });

  test("once the copied version is deleted, the copy returns as a version of the same document", () => {
    for (const contentHash of ["a".repeat(64), "b".repeat(64)]) {
      expect(
        planSharepointImport({
          linked: LINKED_STATES["copy-deleted"],
          contentHash,
        }),
      ).toEqual({ type: "version", linkId, entityId, generation: 1 });
    }
  });

  test("applying the plan's outcome makes the next plan a no-op, from every link state", () => {
    const contentHash = "c".repeat(64);
    for (const linked of Object.values(LINKED_STATES)) {
      const plan = planSharepointImport({ linked, contentHash });
      const after = {
        type: "copy",
        linkId,
        entityId: plan.type === "create" ? entityId : plan.entityId,
        contentHash,
        generation: 2,
      } as const;
      expect(planSharepointImport({ linked: after, contentHash })).toEqual({
        type: "unchanged",
        entityId,
      });
    }
  });
});
