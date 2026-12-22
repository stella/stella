import { QueryClient } from "@tanstack/react-query";
import { describe, expect, test } from "bun:test";

import { toSafeId } from "@/lib/safe-id";
import { workspacesKeys } from "@/lib/workspaces/queries";
import { entitiesKeys } from "@/lib/workspaces/queries/entities";

import {
  buildEntityCreatePresignPayload,
  invalidateCreatedEntities,
} from "./create-file-upload-payload.logic";

const baseInput = {
  propertyId: "property_upload",
  name: "message.eml",
  mimeType: "message/rfc822",
  size: 123,
  sha256Hex: "a".repeat(64),
};

describe("entity-create upload payload", () => {
  test("threads the current folder parent into presign", () => {
    const payload = buildEntityCreatePresignPayload({
      ...baseInput,
      parentId: "entity_folder",
    });

    expect(payload).toEqual({
      purpose: "entity_create",
      propertyId: toSafeId<"property">("property_upload"),
      parentId: toSafeId<"entity">("entity_folder"),
      name: "message.eml",
      mimeType: "message/rfc822",
      size: 123,
      sha256Hex: "a".repeat(64),
    });
  });

  test("sends root uploads as an explicit null parent", () => {
    const payload = buildEntityCreatePresignPayload(baseInput);

    expect(payload.parentId).toBeNull();
  });

  test("refreshes the lists and overview after an upload, not the other documents", async () => {
    const workspaceId = "00000000-0000-4000-8000-0000000000a1";
    const refreshed = [
      entitiesKeys.folders(workspaceId),
      entitiesKeys.files(workspaceId),
      workspacesKeys.activityAll(workspaceId),
      workspacesKeys.overviewActivityAll(workspaceId),
    ];
    const kept = entitiesKeys.detail(
      workspaceId,
      "00000000-0000-4000-8000-0000000000e1",
    );
    const queryClient = new QueryClient();
    for (const queryKey of [...refreshed, kept]) {
      queryClient.setQueryData(queryKey, { seeded: true });
    }

    await invalidateCreatedEntities(queryClient, workspaceId);

    expect(
      refreshed.map((key) => queryClient.getQueryState(key)?.isInvalidated),
    ).toEqual(refreshed.map(() => true));
    expect(queryClient.getQueryState(kept)?.isInvalidated).toBe(false);
  });
});
