import { Result } from "better-result";
import * as v from "valibot";

import type { Middleware } from "@/api/http/route";
import type { VerifyCaller } from "@/api/lib/api-handlers";
import { ACCOUNT_ACCESS, createSafeTokenHandler } from "@/api/lib/api-handlers";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import {
  appendFolioCollabRoomRecords,
  emptyFolioCollabRecordBatchError,
  FOLIO_COLLAB_RECORDS_MAX_BATCH,
  FOLIO_COLLAB_RECORDS_MAX_INTEGER,
  FOLIO_COLLAB_RECORDS_MAX_REQUEST_BYTES,
  loadFolioCollabRoomRecords,
  readFolioCollabRecordsSeed,
} from "@/api/lib/entity-versions/folio-collab-room-records";
import { resolveFolioCollabServiceRoom } from "@/api/lib/folio-collab-service-room";
import {
  actionSizeErrorResponse,
  boundActionRequest,
} from "@/api/lib/rate-limit/action-size-limits";
import { isRecord } from "@/api/lib/type-guards";

import { verifyFolioCollabServiceCaller } from "./service-credentials";

const roomId = resourceIdSchema("folioCollabRoom");
export const boundFolioCollabRecordsRequest: Middleware = async (
  ctx,
  inner,
) => {
  const bounded = await boundActionRequest(
    ctx.request,
    FOLIO_COLLAB_RECORDS_MAX_REQUEST_BYTES,
  );
  return bounded.isErr()
    ? actionSizeErrorResponse(bounded.error)
    : await inner({ ...ctx, request: bounded.value.request });
};

export const takeOverFolioCollabRoomHandler = createSafeTokenHandler(
  {
    effect: "write",
    contract: "patch",
    accountAccess: ACCOUNT_ACCESS.sandbox,
    mcp: { type: "internal", reason: "session_token_exchange" },
    aggregateMutation: {
      type: "aggregate",
      aggregates: ["workspace", "folioCollabRoom"],
    },
    contentDelivery: {
      type: "none",
      reason:
        "Returns the revision-zero protocol base to the authorized collaboration service.",
    },
    body: v.strictObject({ roomId }),
  },
  verifyFolioCollabServiceCaller,
  async function* ({ body }) {
    const value = yield* Result.await(
      resolveFolioCollabServiceRoom(body.roomId),
    );
    const { term, records, seedKey } = yield* Result.await(
      loadFolioCollabRoomRecords(value, "takeOver"),
    );
    // The transaction has committed before object I/O. If the read fails,
    // a fresh takeover is required and the issued term is never reused.
    const seed = yield* Result.await(readFolioCollabRecordsSeed(seedKey));
    return Result.ok({
      term,
      records,
      seedDocxBase64: Buffer.from(seed.bytes).toBase64(),
    });
  },
);

const verifyRoomAppendCaller: VerifyCaller<void> = async (input) => {
  const caller = await verifyFolioCollabServiceCaller(input);
  if (caller.isErr()) {
    return caller;
  }
  const { body } = input;
  // The token handler checks credentials before its schema emits generic 422s.
  if (
    isRecord(body) &&
    Array.isArray(body["records"]) &&
    body["records"].length === 0
  ) {
    return Result.err(emptyFolioCollabRecordBatchError());
  }
  return caller;
};

export const appendFolioCollabRoomRecordsHandler = createSafeTokenHandler(
  {
    effect: "write",
    contract: "patch",
    accountAccess: ACCOUNT_ACCESS.sandbox,
    mcp: { type: "internal", reason: "session_token_exchange" },
    aggregateMutation: {
      type: "aggregate",
      aggregates: ["workspace", "folioCollabRoom"],
    },
    contentDelivery: {
      type: "none",
      reason:
        "Appends collaboration protocol records without delivering stored file bytes.",
    },
    body: v.strictObject({
      roomId,
      term: v.pipe(
        v.number(),
        v.integer(),
        v.minValue(0),
        v.maxValue(FOLIO_COLLAB_RECORDS_MAX_INTEGER),
      ),
      fromSeq: v.pipe(
        v.number(),
        v.integer(),
        v.minValue(0),
        v.maxValue(FOLIO_COLLAB_RECORDS_MAX_INTEGER),
      ),
      records: v.pipe(
        v.array(v.unknown()),
        v.nonEmpty(),
        v.maxLength(FOLIO_COLLAB_RECORDS_MAX_BATCH),
      ),
    }),
  },
  verifyRoomAppendCaller,
  async function* ({ body }) {
    const value = yield* Result.await(
      resolveFolioCollabServiceRoom(body.roomId),
    );
    return await appendFolioCollabRoomRecords({ ...body, value });
  },
);
