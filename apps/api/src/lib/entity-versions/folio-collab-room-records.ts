import { Result } from "better-result";
import { and, desc, eq, gte, lte, sql } from "drizzle-orm";

import { FOLIO_COLLAB_RECORD_REFUSAL } from "@stll/api-contract/folio-collab";
import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import {
  workspaceAcceptsWrites,
  type WorkspaceStatus,
} from "@stll/api-contract/workspace-status";
import { decodeRoomRecord } from "@stll/folio-core/controller/canonicalRoomAuthority";

import { resultTx, safeDbFromScoped } from "@/api/db/safe-db";
import {
  folioCollabRoomRecords,
  folioCollabRooms,
  workspaces,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { withAggregateRowQuery } from "@/api/lib/db/aggregate-lock";
import { readBounded } from "@/api/lib/db/read-bounded";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import type { FileKey } from "@/api/lib/file-key";
import { readStoredFile } from "@/api/lib/file-scan/stored-file";
import { FOLIO_COLLAB_CHECKPOINT_MAX_BYTES } from "@/api/lib/folio-collab-room-contract";
import {
  type FolioCollabSnapshotTarget,
  readFolioCollabSeedDocxKey,
} from "@/api/lib/folio-collab-rooms";
import { isMissingS3ObjectError } from "@/api/lib/s3";

export const FOLIO_COLLAB_RECORDS_MAX_BATCH = 256;
export const FOLIO_COLLAB_RECORDS_MAX_REQUEST_BYTES = 2 * 1024 * 1024;
export const FOLIO_COLLAB_RECORDS_MAX_INTEGER = 2_147_483_647;
/** The most records one takeover or materialization reads back. */
const FOLIO_COLLAB_RECORDS_MAX_LOG = 65_536;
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

const workspaceLock = (tx: Transaction, value: FolioCollabSnapshotTarget) =>
  ({
    id: { id: value.workspaceId, organizationId: value.organizationId },
    // Follow snapshot-store's workspace-before-room lock order. A matter stops
    // accepting writes only under its row's UPDATE lock, so KEY SHARE holds
    // its status. SHARE would also wait for a version writer that holds the
    // room and records the matter's last activity.
    mode: "key share",
    tx,
    select: (lockTx: Transaction) =>
      lockTx
        .select({
          id: workspaces.id,
          organizationId: workspaces.organizationId,
          status: workspaces.status,
        })
        .from(workspaces),
  }) as const;

const roomLock = (
  tx: Transaction,
  value: FolioCollabSnapshotTarget,
  mode: "share" | "update",
) =>
  ({
    id: { id: value.roomId, workspaceId: value.workspaceId },
    mode,
    tx,
    select: (lockTx: Transaction) =>
      lockTx
        .select({
          id: folioCollabRooms.id,
          workspaceId: folioCollabRooms.workspaceId,
          authorityTerm: folioCollabRooms.authorityTerm,
          propertyId: folioCollabRooms.propertyId,
          sourceVersionId: folioCollabRooms.sourceVersionId,
        })
        .from(folioCollabRooms),
  }) as const;

const roomNotFound = () =>
  new HandlerError({
    status: 404,
    code: "not_found",
    message: "Collaborative editing room not found.",
  });

/** The locked room, once its workspace still accepts collaborative writes. */
const lockedRoom = <TRoom>(
  workspace: { rows: readonly { status: WorkspaceStatus }[] },
  room: { rows: readonly TRoom[] },
) => {
  const scope = workspace.rows.at(0);
  if (!scope) {
    return Result.err(roomNotFound());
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
  const locked = room.rows.at(0);
  return locked === undefined ? Result.err(roomNotFound()) : Result.ok(locked);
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
            code: "upstream_unavailable",
            message: "Collaborative room source file could not be read.",
            hint: "Retry with a fresh takeover before serving the room.",
            cause,
          }),
  });

const roomUnreadable = (message: string) =>
  new HandlerError({
    status: 409,
    code: "folio_collab_room_unreadable",
    message,
    hint: "Stop serving the room and have the stored records inspected.",
  });

/** The stored log in sequence order, each entry exactly as it was appended. */
const loadRecords = async (
  tx: Transaction,
  value: FolioCollabSnapshotTarget,
) => {
  const read = await readBounded(
    tx
      .select({
        seq: folioCollabRoomRecords.seq,
        record: folioCollabRoomRecords.record,
      })
      .from(folioCollabRoomRecords)
      .where(recordScope(value))
      .orderBy(folioCollabRoomRecords.seq),
    FOLIO_COLLAB_RECORDS_MAX_LOG,
  );
  if (read.type === "overflow") {
    return Result.err(
      roomUnreadable(
        "Collaborative room record log exceeds the recovery limit.",
      ),
    );
  }
  const records: unknown[] = [];
  for (const { seq, record } of read.rows) {
    if (seq !== records.length || decodeRoomRecord(record) === undefined) {
      return Result.err(
        roomUnreadable("Collaborative room records could not be loaded."),
      );
    }
    records.push(record);
  }
  return Result.ok(records);
};

/**
 * Load a room's committed log under its room lock. `takeOver` also issues the
 * next holder term; `read` leaves the term unchanged.
 */
export const loadFolioCollabRoomRecords = async (
  value: FolioCollabSnapshotTarget,
  mode: "read" | "takeOver",
) =>
  await resultTx(safeDbFromScoped(value.scopedDb), async (tx) => {
    const workspace = await withAggregateRowQuery({
      aggregate: "workspace",
      ...workspaceLock(tx, value),
    });
    const rooms = await withAggregateRowQuery({
      aggregate: "folioCollabRoom",
      ...roomLock(tx, value, mode === "takeOver" ? "update" : "share"),
    });
    const locked = lockedRoom(workspace, rooms);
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
          roomUnreadable(
            "Collaborative room has exhausted its authority terms.",
          ),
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
  return await resultTx(safeDbFromScoped(value.scopedDb), async (tx) => {
    const workspace = await withAggregateRowQuery({
      aggregate: "workspace",
      ...workspaceLock(tx, value),
    });
    const rooms = await withAggregateRowQuery({
      aggregate: "folioCollabRoom",
      ...roomLock(tx, value, "update"),
    });
    const locked = lockedRoom(workspace, rooms);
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
