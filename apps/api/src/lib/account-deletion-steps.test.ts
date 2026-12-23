import { describe, expect, test } from "bun:test";

import { recordAccountDeletionRequest } from "@/api/lib/account-deletion-steps";
import { toSafeId } from "@/api/lib/branded-types";
import { pendingUploadS3KeysForDeletion } from "@/api/lib/pending-upload-keys";
import { transactionDouble } from "@/api/tests/helpers/test-transaction";

describe("pendingUploadS3KeysForDeletion", () => {
  const organizationId = toSafeId<"organization">(
    "0198fa3d-fc8d-7000-8000-000000000001",
  );
  const workspaceId = toSafeId<"workspace">(
    "0198fa3d-fc8d-7000-8000-000000000002",
  );
  const id = toSafeId<"pendingUpload">("0198fa3d-fc8d-7000-8000-000000000003");

  test("includes the reserved final object for an abandoned buffer intent", () => {
    expect(
      pendingUploadS3KeysForDeletion({
        declaredMime:
          "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        id,
        organizationId,
        purpose: "entity_version",
        purposeData: {
          type: "entity_version",
          entityId: toSafeId<"entity">("0198fa3d-fc8d-7000-8000-000000000004"),
          reservedFileId: "0198fa3d-fc8d-7000-8000-000000000005",
        },
        workspaceId,
      }),
    ).toContain(
      `${organizationId}/${workspaceId}/0198fa3d-fc8d-7000-8000-000000000005.docx`,
    );
  });

  test("does not invent a final key for ordinary presigned uploads", () => {
    expect(
      pendingUploadS3KeysForDeletion({
        declaredMime: "application/zip",
        id,
        organizationId,
        purpose: "agent_skill",
        purposeData: { type: "agent_skill", scope: "private" },
        workspaceId,
      }),
    ).not.toContainEqual(expect.stringContaining(".zip"));
  });
});

test("storage cleanup keeps its publication deadline on the parent request", async () => {
  const stored: unknown[] = [];
  const tx = transactionDouble({
    insert: () => ({
      values: async (values: unknown) => {
        stored.push(values);
      },
    }),
  });
  const notBefore = new Date("2026-10-10T12:15:30.000Z");
  await recordAccountDeletionRequest({
    tx,
    retainedWorkspaceIds: [],
    deletionRequestId: toSafeId<"accountDeletionRequest">(
      "0198fa3d-fc8d-7000-8000-000000000020",
    ),
    currentUserId: "user-1",
    organizationIds: [],
    workspaceIds: [],
    taskReassignmentCount: 0,
    s3KeysToDelete: ["account-exports/user-1/export/attempt.zip"],
    storageCleanupNotBefore: notBefore,
  });
  expect(stored).toEqual([
    expect.objectContaining({
      storageCleanup: {
        s3Keys: ["account-exports/user-1/export/attempt.zip"],
        notBefore: notBefore.toISOString(),
      },
    }),
    [
      expect.objectContaining({
        s3Keys: ["account-exports/user-1/export/attempt.zip"],
      }),
    ],
  ]);
  // First attempts read the deadline from the parent; chunks keep the shared
  // retry-state invariant, where only failed chunks carry a retry time.
  expect(stored.at(1)).toEqual([
    expect.not.objectContaining({ nextAttemptAt: expect.anything() }),
  ]);
});
