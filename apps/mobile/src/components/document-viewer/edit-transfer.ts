import { panic, Result } from "better-result";

import type { CheckpointOutcome } from "@/state/edit-checkpoint-queue";
import type { EditLeaseLoss } from "@/state/edit-lease";

import { chunksOf, decodeChunkInto, encodeChunk } from "./chunks";

export type DocumentMode = "viewing" | "editing" | "suggesting";

export type EditSource =
  | { type: "unchanged" }
  | {
      type: "changed";
      serialize: () => Promise<ArrayBuffer | null | undefined>;
    };

export type EditReceipt =
  | { type: "unchanged" }
  | { type: "failed" }
  | { type: "snapshot"; size: number };

export type WriteEdit = (
  offset: number,
  base64: string,
) => Promise<void> | void;

// Only a clean viewer may signal unchanged. Failed exports and interrupted
// transfers must reach the native save path so Done keeps the editor open.
export const transferDocumentEdit = async (
  edit: EditSource,
  write: WriteEdit,
): Promise<EditReceipt> => {
  if (edit.type === "unchanged") {
    return edit;
  }
  const transfer = await Result.tryPromise(async () => {
    const buffer = await edit.serialize();
    if (buffer === null || buffer === undefined || buffer.byteLength === 0) {
      return null;
    }
    const bytes = new Uint8Array(buffer);
    for (const [offset, length] of chunksOf(bytes.length)) {
      await write(offset, encodeChunk(bytes.subarray(offset, offset + length)));
    }
    return bytes.length;
  });
  return Result.isError(transfer) || transfer.value === null
    ? { type: "failed" }
    : { type: "snapshot", size: transfer.value };
};

// A failed reply does not mean the native side missed the snapshot. Report
// the failure without replaying the upload or publishing it a second time.
export const deliverViewerEdit = async (
  edit: EditSource,
  write: WriteEdit,
  send: (receipt: EditReceipt) => Promise<boolean>,
) => {
  const receipt = await transferDocumentEdit(edit, write);
  const delivered = await Result.tryPromise(async () => await send(receipt));
  if (delivered.isOk()) {
    return delivered.value;
  }
  await send({ type: "failed" });
  return false;
};

// Only the viewer can answer Done until the native side takes over. A fatal
// viewer failure must unblock that wait, including one queued behind autosave.
export const createViewerHandoff = () => {
  let state: "ready" | "waiting" | "unavailable" = "ready";
  return {
    unavailable: () => state === "unavailable",
    request: () => {
      if (state !== "ready") {
        return false;
      }
      state = "waiting";
      return true;
    },
    received: () => {
      if (state === "waiting") {
        state = "ready";
      }
    },
    disconnect: () => {
      const waiting = state === "waiting";
      state = "unavailable";
      return waiting;
    },
  };
};

/** Why text the viewer handed over is not stored. */
export type NotStoredReason = EditLeaseLoss | "storageFull" | "notStored";

const notStoredReason = (
  outcome: Exclude<CheckpointOutcome, "stored">,
): NotStoredReason => (outcome === "failed" ? "notStored" : outcome);

export const storeDocumentEdit = async (
  receipt: EditReceipt,
  slices: readonly (readonly [number, string])[],
  checkpoint: (bytes: Uint8Array) => Promise<CheckpointOutcome>,
): Promise<CheckpointOutcome> => {
  switch (receipt.type) {
    case "failed":
      return "failed";
    case "unchanged":
      return slices.length === 0 ? "stored" : "failed";
    case "snapshot": {
      const decoded = Result.try(() => {
        if (receipt.size <= 0 || !Number.isSafeInteger(receipt.size)) {
          return null;
        }
        const bytes = new Uint8Array(receipt.size);
        let next = 0;
        for (const [offset, base64] of slices) {
          if (offset !== next) {
            return null;
          }
          next += decodeChunkInto(base64, bytes, offset);
        }
        return next === receipt.size ? bytes : null;
      });
      if (Result.isError(decoded) || decoded.value === null) {
        return "failed";
      }
      return await checkpoint(decoded.value);
    }
    default:
      receipt satisfies never;
      return panic("Unknown document transfer receipt");
  }
};

// A positive acknowledgement clears the viewer's dirty flag. A refused
// lease must preserve those bytes even if an older upload succeeded.
export const acknowledgeViewerEdit = async ({
  receipt,
  slices,
  final,
  loss,
  generation,
  dirty,
  saved,
  checkpoint,
  owns,
  fail,
  finish,
}: {
  receipt: EditReceipt;
  slices: Parameters<typeof storeDocumentEdit>[1] | null;
  final: boolean;
  loss: EditLeaseLoss | null;
  generation: number;
  dirty: () => number | null;
  saved: () => void;
  checkpoint: Parameters<typeof storeDocumentEdit>[2];
  owns: () => boolean;
  fail: (reason: NotStoredReason) => void;
  finish: () => Promise<void>;
}) => {
  if (loss !== null) {
    fail(loss);
    return false;
  }
  if (slices === null) {
    return true;
  }
  const outcome = await storeDocumentEdit(receipt, slices, checkpoint);
  if (!owns()) {
    return false;
  }
  if (outcome !== "stored") {
    fail(notStoredReason(outcome));
    return false;
  }
  // An older checkpoint still owns its rotated token, but cannot clear
  // a later draft or publish it as the final version.
  const pending = dirty();
  if (
    pending !== null &&
    (receipt.type !== "snapshot" || pending !== generation)
  ) {
    fail("notStored");
    return false;
  }
  if (receipt.type === "snapshot") {
    saved();
  }
  if (final) {
    await finish();
  }
  return true;
};
