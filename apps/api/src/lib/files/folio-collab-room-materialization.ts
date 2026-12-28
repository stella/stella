import { Result } from "better-result";
import * as Y from "yjs";

import { canonicalSnapshotId } from "@stll/folio-core/canonical/canonicalRoomBase";
import type { CanonicalSessionError } from "@stll/folio-core/canonical/canonicalSession";
import { restoreCanonicalRoomAuthority } from "@stll/folio-core/controller/canonicalRoomAuthority";
import {
  type CanonicalYjsRoomError,
  readCanonicalYjsJournal,
} from "@stll/folio-core/controller/canonicalYjsRoom";
import type { FolioRoomJournalError } from "@stll/folio-core/server";

import {
  loadFolioCollabRoomRecords,
  readFolioCollabRecordsSeed,
} from "@/api/lib/entity-versions/folio-collab-room-records";
import {
  openScannedRoomBase,
  replayRoomJournalOverScannedDocx,
} from "@/api/lib/file-scan/document-parsers";
import type { ScannedFile } from "@/api/lib/file-scan/scanned-file";
import type { FolioCollabSnapshotTarget } from "@/api/lib/folio-collab-rooms";

/**
 * A collaboration room saved over the scanned document it was seeded from:
 * the journal its authority sequenced, read from the stored Yjs state and
 * replayed over that document. A room seeded from other bytes, or whose
 * journal does not replay, is refused.
 */
export const materializeRoomOverScannedDocx = async ({
  source,
  yjsUpdate,
}: {
  source: ScannedFile;
  yjsUpdate: Uint8Array;
}): Promise<
  Result<
    ArrayBuffer,
    CanonicalYjsRoomError | FolioRoomJournalError | CanonicalSessionError
  >
> => {
  const room = new Y.Doc();
  Y.applyUpdate(room, yjsUpdate);
  const journal = readCanonicalYjsJournal({
    doc: room,
    snapshot: await canonicalSnapshotId(source.bytes),
  });
  room.destroy();
  if (Result.isError(journal)) {
    return Result.err(journal.error);
  }
  return await replayRoomJournalOverScannedDocx({
    source,
    journal: journal.value,
  });
};

/** Materialize a committed record log over its revision-zero source DOCX. */
export const materializeFolioCollabRoomRecords = async (
  value: FolioCollabSnapshotTarget,
) => {
  const loaded = await loadFolioCollabRoomRecords(value, "read");
  if (loaded.isErr()) {
    return Result.err(loaded.error);
  }
  const { records, seedKey } = loaded.value;
  const source = await readFolioCollabRecordsSeed(seedKey);
  if (source.isErr()) {
    return Result.err(source.error);
  }
  const { document } = await openScannedRoomBase(source.value);
  const restored = restoreCanonicalRoomAuthority({ document, records });
  if (restored.isErr()) {
    return Result.err(restored.error);
  }
  return await replayRoomJournalOverScannedDocx({
    source: source.value,
    journal: restored.value.journal,
  });
};
