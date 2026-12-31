import { describe, expect, test } from "bun:test";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import { toSafeId } from "@/api/lib/branded-types";
import {
  collectFolioCollabStoredRoomFiles,
  computeFolioCollabTokenExpiresAt,
  decideFolioCollabSnapshotStore,
  FOLIO_COLLAB_TOKEN_TTL_MS,
  FOLIO_COLLAB_YJS_UPDATE_MIME_TYPE,
} from "@/api/lib/folio-collab-rooms";

const firstUserId = toSafeId<"user">("user_1");
const secondUserId = toSafeId<"user">("user_2");
const yjsSnapshotFileId = toSafeId<"userFile">("file_yjs");
const docxCheckpointFileId = toSafeId<"userFile">("file_docx");

describe("folio collaboration room token lifetime", () => {
  test("refreshes for one hour even after the former eight-hour wall", () => {
    const roomCreatedAt = new Date("2026-01-01T00:00:00.000Z");
    const now = new Date(roomCreatedAt.getTime() + 24 * 60 * 60 * 1000);

    expect(computeFolioCollabTokenExpiresAt(now)).toEqual(
      new Date(now.getTime() + FOLIO_COLLAB_TOKEN_TTL_MS),
    );
  });
});

describe("folio collaboration room snapshot generation", () => {
  test("rejects a store from a stale generation", () => {
    expect(
      decideFolioCollabSnapshotStore({
        actualGeneration: 4,
        actualSnapshotRevision: 2,
        authority: { type: "participant", userId: firstUserId },
        expectedGeneration: 3,
        expectedSnapshotRevision: 2,
        seedClaimedBy: "user_1",
        seedState: "claimed",
      }),
    ).toEqual({ status: "generation-conflict", actualGeneration: 4 });
  });

  test("rejects a store from a stale snapshot revision", () => {
    expect(
      decideFolioCollabSnapshotStore({
        actualGeneration: 4,
        actualSnapshotRevision: 3,
        authority: { type: "collab-service" },
        expectedGeneration: 4,
        expectedSnapshotRevision: 2,
        seedClaimedBy: "user_1",
        seedState: "seeded",
      }),
    ).toEqual({
      status: "snapshot-revision-conflict",
      actualSnapshotRevision: 3,
    });
  });

  test("only the generation claim owner may write the first snapshot", () => {
    expect(
      decideFolioCollabSnapshotStore({
        actualGeneration: 4,
        actualSnapshotRevision: 0,
        authority: { type: "participant", userId: secondUserId },
        expectedGeneration: 4,
        expectedSnapshotRevision: 0,
        seedClaimedBy: "user_1",
        seedState: "claimed",
      }),
    ).toEqual({ status: "seed-owner-conflict" });
  });
});

describe("folio collaboration room stored files", () => {
  test("collects only blobs that were durably written", () => {
    const writtenAt = new Date("2026-01-01T00:00:00.000Z");

    expect(
      collectFolioCollabStoredRoomFiles({
        docxCheckpointFileId,
        docxCheckpointUpdatedAt: null,
        yjsSnapshotFileId,
        yjsSnapshotUpdatedAt: writtenAt,
      }),
    ).toEqual([
      {
        fileId: yjsSnapshotFileId,
        mimeType: FOLIO_COLLAB_YJS_UPDATE_MIME_TYPE,
      },
    ]);

    expect(
      collectFolioCollabStoredRoomFiles({
        docxCheckpointFileId,
        docxCheckpointUpdatedAt: writtenAt,
        yjsSnapshotFileId,
        yjsSnapshotUpdatedAt: writtenAt,
      }),
    ).toEqual([
      {
        fileId: yjsSnapshotFileId,
        mimeType: FOLIO_COLLAB_YJS_UPDATE_MIME_TYPE,
      },
      { fileId: docxCheckpointFileId, mimeType: DOCX_MIME_TYPE },
    ]);
  });
});
