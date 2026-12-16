import * as v from "valibot";

import { toSafeId } from "./safe-id";
import type { SafeId } from "./safe-id";

export const FOLIO_COLLAB_FLUSH_REQUEST_TYPE = "snapshot-flush-request";
export const FOLIO_COLLAB_FLUSH_RESPONSE_TYPE = "snapshot-flush-response";
export const FOLIO_COLLAB_REDIS_RETRY_CLOSE_CODE = 4503;
export const FOLIO_COLLAB_GENERATION_RETRY_CLOSE_CODE = 4504;

export const FOLIO_COLLAB_RECORD_REFUSAL = {
  emptyBatch: "emptyBatch",
  invalidRecord: "invalidRecord",
  seqConflict: "seqConflict",
  staleTerm: "staleTerm",
} as const;

export const FOLIO_COLLAB_SNAPSHOT_LOAD_OUTCOME = {
  loaded: "loaded",
  rematerializeFromDocx: "rematerialize-from-docx",
} as const;

export const folioCollabSnapshotCounterSchema = v.pipe(
  v.number(),
  v.integer(),
  v.minValue(0),
);

export const folioCollabSnapshotLoadResponseSchema = v.variant("loadOutcome", [
  v.strictObject({
    loadOutcome: v.literal(FOLIO_COLLAB_SNAPSHOT_LOAD_OUTCOME.loaded),
    generation: folioCollabSnapshotCounterSchema,
    /** The DOCX the room was seeded from: its authority reads revision 0 from it. */
    seedDocxBase64: v.pipe(v.string(), v.minLength(1)),
    snapshotBase64: v.nullable(v.string()),
    snapshotRevision: folioCollabSnapshotCounterSchema,
  }),
  v.strictObject({
    loadOutcome: v.literal(
      FOLIO_COLLAB_SNAPSHOT_LOAD_OUTCOME.rematerializeFromDocx,
    ),
    generation: folioCollabSnapshotCounterSchema,
    resetGeneration: folioCollabSnapshotCounterSchema,
    snapshotBase64: v.null(),
    snapshotRevision: folioCollabSnapshotCounterSchema,
  }),
]);

export type FolioCollabSnapshotLoadResponse = v.InferOutput<
  typeof folioCollabSnapshotLoadResponseSchema
>;

export type FolioCollabFlushRequest = {
  requestId: string;
  type: typeof FOLIO_COLLAB_FLUSH_REQUEST_TYPE;
};

export const folioCollabFlushResponseSchema = v.strictObject({
  requestId: v.pipe(v.string(), v.uuid()),
  snapshotRevision: folioCollabSnapshotCounterSchema,
  type: v.literal(FOLIO_COLLAB_FLUSH_RESPONSE_TYPE),
});

export type FolioCollabFlushResponse = v.InferOutput<
  typeof folioCollabFlushResponseSchema
>;

/**
 * Hocuspocus appends its document name to a static Redis prefix. Keeping the
 * room UUID inside braces gives every room one Redis Cluster slot while the
 * pub/sub channel and Redlock suffix remain colocated.
 */
export const toFolioCollabRoomName = (roomId: SafeId<"folioCollabRoom">) =>
  `{${roomId}}`;

const FOLIO_COLLAB_ROOM_NAME_PATTERN =
  /^\{(?<roomId>[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\}$/u;

export const parseFolioCollabRoomName = (roomName: string) => {
  const roomId =
    FOLIO_COLLAB_ROOM_NAME_PATTERN.exec(roomName)?.groups?.["roomId"];
  return roomId === undefined ? null : toSafeId<"folioCollabRoom">(roomId);
};

export const FOLIO_COLLAB_SEED_PREPARING_CODE = "folio_collab_seed_preparing";
