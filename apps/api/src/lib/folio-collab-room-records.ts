import { Result } from "better-result";
import { and, desc, eq, gte, lte, sql } from "drizzle-orm";

import { FOLIO_COLLAB_RECORD_REFUSAL } from "@stll/api-contract/folio-collab";
import { workspaceAcceptsWrites } from "@stll/api-contract/workspace-status";
import type { CanonicalRoomRecord } from "@stll/folio-core/controller/canonicalRoomAuthority";
import { decodeRoomRecord } from "@stll/folio-core/controller/canonicalRoomAuthority";

import {
  folioCollabRoomRecords,
  folioCollabRooms,
  workspaces,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { withAggregateRowQuery } from "@/api/lib/db/aggregate-lock";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import type { FileKey } from "@/api/lib/file-key";
import { readStoredFile } from "@/api/lib/file-scan/stored-file";
import { FOLIO_COLLAB_CHECKPOINT_MAX_BYTES } from "@/api/lib/folio-collab-room-contract";
import {
  type FolioCollabSnapshotTarget,
  readFolioCollabSeedDocxKey,
} from "@/api/lib/folio-collab-rooms";
import { isMissingS3ObjectError } from "@/api/lib/s3";
import { DOCX_MIME_TYPE } from "@/api/mime-types";

export const FOLIO_COLLAB_RECORDS_MAX_BATCH = 256;
export const FOLIO_COLLAB_RECORDS_MAX_REQUEST_BYTES = 2 * 1024 * 1024;
export const FOLIO_COLLAB_RECORDS_MAX_INTEGER = 2_147_483_647;
const roomScope = (value: FolioCollabSnapshotTarget) =>
  and(
    eq(folioCollabRooms.id, value.roomId),
    eq(folioCollabRooms.workspaceId, value.workspaceId),
  );

const recordScope = (value: FolioCollabSnapshotTarget) =>
  and(
    eq(folioCollabRoomRecords.roomId, value.roomId),
    eq(folioCollabRoomRecords.workspaceId, value.workspaceId),
  );

const lockRoom = async (
  tx: Transaction,
  value: FolioCollabSnapshotTarget,
  mode: "share" | "update",
) => {
  // Follow snapshot-store's workspace-before-room lock order. Shared workspace
  // locks let unrelated rooms append concurrently while excluding access revocation.
  const workspace = await withAggregateRowQuery({
    aggregate: "workspace",
    id: { id: value.workspaceId, organizationId: value.organizationId },
    mode: "share",
    tx,
    select: (lockTx) =>
      lockTx
        .select({
          id: workspaces.id,
          organizationId: workspaces.organizationId,
          status: workspaces.status,
        })
        .from(workspaces),
  });
  const scope = workspace.rows.at(0);
  if (!scope) {
    return Result.err(
      new HandlerError({
        status: 404,
        code: "not_found",
        message: "Collaborative editing room not found.",
      }),
    );
  }
  if (!workspaceAcceptsWrites(scope.status)) {
    return Result.err(
      new HandlerError({
        status: 403,
        message: "Collaborative edit access revoked.",
        hint: "Stop serving the room.",
      }),
    );
  }

  const rooms = await withAggregateRowQuery({
    aggregate: "folioCollabRoom",
    id: { id: value.roomId, workspaceId: value.workspaceId },
    mode,
    tx,
    select: (lockTx) =>
      lockTx
        .select({
          id: folioCollabRooms.id,
          workspaceId: folioCollabRooms.workspaceId,
          authorityTerm: folioCollabRooms.authorityTerm,
          propertyId: folioCollabRooms.propertyId,
          sourceVersionId: folioCollabRooms.sourceVersionId,
        })
        .from(folioCollabRooms),
  });
  const room = rooms.rows.at(0);
  return room
    ? Result.ok(room)
    : Result.err(
        new HandlerError({
          status: 404,
          code: "not_found",
          message: "Collaborative editing room not found.",
        }),
      );
};

const folioCollabRecordsSeedUnavailable = () =>
  new HandlerError({
    status: 409,
    code: "folio_collab_seed_unavailable",
    message: "Collaborative room source file is no longer available.",
    hint: "Stop serving the room and check its source file before retrying.",
  });

export const readFolioCollabRecordsSeed = async (seedKey: FileKey) =>
  await Result.tryPromise({
    try: async () =>
      await readStoredFile({
        key: seedKey,
        mimeType: DOCX_MIME_TYPE,
        maxBytes: FOLIO_COLLAB_CHECKPOINT_MAX_BYTES,
        signal: AbortSignal.timeout(10_000),
      }),
    catch: (cause) =>
      isMissingS3ObjectError(cause)
        ? folioCollabRecordsSeedUnavailable()
        : new HandlerError({
            status: 503,
            code: "service_unavailable",
            message: "Collaborative room source file could not be read.",
            hint: "Retry with a fresh takeover before serving the room.",
            cause,
          }),
  });

const loadRecords = async (
  tx: Transaction,
  value: FolioCollabSnapshotTarget,
) => {
  const records: CanonicalRoomRecord[] = [];
  while (true) {
    // db-await-in-loop: The restore protocol needs the entire locked room log, read in bounded index ranges.
    const page = await tx
      .select({
        seq: folioCollabRoomRecords.seq,
        record: folioCollabRoomRecords.record,
      })
      .from(folioCollabRoomRecords)
      .where(
        and(
          recordScope(value),
          gte(folioCollabRoomRecords.seq, records.length),
        ),
      )
      .orderBy(folioCollabRoomRecords.seq)
      .limit(FOLIO_COLLAB_RECORDS_MAX_BATCH);

    for (const { seq, record } of page) {
      const decoded = decodeRoomRecord(record);
      if (seq !== records.length || decoded === undefined) {
        return Result.err(
          new HandlerError({
            status: 409,
            code: "folio_collab_room_unreadable",
            message: "Collaborative room records could not be loaded.",
            hint: "Stop serving the room and have the stored records inspected.",
          }),
        );
      }
      records.push(decoded);
    }
    if (
      page.length < FOLIO_COLLAB_RECORDS_MAX_BATCH ||
      records.length > FOLIO_COLLAB_RECORDS_MAX_INTEGER
    ) {
      return Result.ok(records);
    }
  }
};

const loadRoomRecords = async (
  value: FolioCollabSnapshotTarget,
  mode: "read" | "takeOver",
) =>
  await value.scopedDb(async (tx) => {
    const locked = await lockRoom(
      tx,
      value,
      mode === "takeOver" ? "update" : "share",
    );
    if (locked.isErr()) {
      return Result.err(locked.error);
    }
    const room = locked.value;
    const seedKey = await readFolioCollabSeedDocxKey({ room, tx, value });
    if (seedKey === null) {
      return Result.err(folioCollabRecordsSeedUnavailable());
    }
    const loaded = await loadRecords(tx, value);
    if (loaded.isErr()) {
      return Result.err(loaded.error);
    }

    let term = room.authorityTerm;
    if (mode === "takeOver") {
      if (term === FOLIO_COLLAB_RECORDS_MAX_INTEGER) {
        return Result.err(
          new HandlerError({
            status: 409,
            code: "folio_collab_room_unreadable",
            message: "Collaborative room has exhausted its authority terms.",
            hint: "Stop serving the room and have its authority state inspected.",
          }),
        );
      }
      term += 1;
      // audit: skip - Holding a term is internal collaboration protocol bookkeeping.
      await tx
        .update(folioCollabRooms)
        .set({ authorityTerm: term })
        .where(roomScope(value));
    }
    return Result.ok({ term, records: loaded.value, seedKey });
  });

export const takeOverFolioCollabRoom = (value: FolioCollabSnapshotTarget) =>
  loadRoomRecords(value, "takeOver");

export const readFolioCollabRoomRecords = (value: FolioCollabSnapshotTarget) =>
  loadRoomRecords(value, "read");

type AppendFolioCollabRoomRecordsOptions = {
  value: FolioCollabSnapshotTarget;
  term: number;
  fromSeq: number;
  records: readonly unknown[];
};

const sequenceConflict = () =>
  new HandlerError({
    status: 409,
    code: FOLIO_COLLAB_RECORD_REFUSAL.seqConflict,
    message:
      "Collaborative room record sequence conflicts with the stored log.",
    hint: "Stop serving and reload the room log before appending again.",
  });

export const emptyFolioCollabRecordBatchError = () =>
  new HandlerError({
    status: 400,
    code: FOLIO_COLLAB_RECORD_REFUSAL.emptyBatch,
    message: "A collaborative room append requires at least one record.",
    hint: "Skip the append when there are no records, or send a nonempty batch.",
  });

export const appendFolioCollabRoomRecords = async ({
  value,
  term,
  fromSeq,
  records,
}: AppendFolioCollabRoomRecordsOptions) => {
  if (records.length === 0) {
    return Result.err(emptyFolioCollabRecordBatchError());
  }
  return await value.scopedDb(async (tx) => {
    const locked = await lockRoom(tx, value, "update");
    if (locked.isErr()) {
      return Result.err(locked.error);
    }
    if (term === 0 || term !== locked.value.authorityTerm) {
      return Result.err(
        new HandlerError({
          status: 409,
          code: FOLIO_COLLAB_RECORD_REFUSAL.staleTerm,
          message: "Collaborative room authority term is no longer current.",
          hint: "Step down and stop serving the room.",
        }),
      );
    }
    if (records.length > FOLIO_COLLAB_RECORDS_MAX_BATCH) {
      return Result.err(
        new HandlerError({
          status: 422,
          code: FOLIO_COLLAB_RECORD_REFUSAL.invalidRecord,
          message:
            "Collaborative room record count is outside the permitted range.",
          hint: "Send a batch within the append limit.",
        }),
      );
    }
    if (records.some((record) => decodeRoomRecord(record) === undefined)) {
      return Result.err(
        new HandlerError({
          status: 422,
          code: FOLIO_COLLAB_RECORD_REFUSAL.invalidRecord,
          message: "Collaborative room record is invalid.",
          hint: "Stop serving and correct the record before retrying.",
        }),
      );
    }

    const endSeq = fromSeq + records.length;
    const tail = await tx
      .select({ seq: folioCollabRoomRecords.seq })
      .from(folioCollabRoomRecords)
      .where(recordScope(value))
      .orderBy(desc(folioCollabRoomRecords.seq))
      .limit(1);
    const nextSeq = (tail.at(0)?.seq ?? -1) + 1;
    if (fromSeq > nextSeq) {
      return Result.err(sequenceConflict());
    }
    if (fromSeq < nextSeq) {
      if (endSeq > nextSeq) {
        return Result.err(sequenceConflict());
      }
      const previous = await tx
        .select({
          identical: sql<boolean>`
            bool_and(${folioCollabRoomRecords.term} = ${term})
            AND jsonb_agg(${folioCollabRoomRecords.record} ORDER BY ${folioCollabRoomRecords.seq})
              = ${JSON.stringify(records)}::text::jsonb
          `,
        })
        .from(folioCollabRoomRecords)
        .where(
          and(
            recordScope(value),
            gte(folioCollabRoomRecords.seq, fromSeq),
            lte(folioCollabRoomRecords.seq, endSeq - 1),
          ),
        );
      return previous.at(0)?.identical === true
        ? Result.ok({ nextSeq: endSeq })
        : Result.err(sequenceConflict());
    }

    if (endSeq - 1 > FOLIO_COLLAB_RECORDS_MAX_INTEGER) {
      return Result.err(sequenceConflict());
    }
    // audit: skip - The appended records are themselves the durable room journal.
    await tx.insert(folioCollabRoomRecords).values(
      records.map((record, i) => ({
        roomId: value.roomId,
        workspaceId: value.workspaceId,
        seq: fromSeq + i,
        term,
        record,
      })),
    );
    return Result.ok({ nextSeq: endSeq });
  });
};
