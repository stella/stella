import { expect, test } from "bun:test";

import { chunksOf } from "./chunks";
import {
  acknowledgeViewerEdit,
  storeDocumentEdit,
  transferDocumentEdit,
} from "./edit-transfer";
import type { EditSource } from "./edit-transfer";

const roundTrip = async (edit: EditSource) => {
  const slices: [number, string][] = [];
  const receipt = await transferDocumentEdit(edit, (offset, base64) => {
    slices.push([offset, base64]);
  });
  const uploads: Uint8Array[] = [];
  const result = await storeDocumentEdit(receipt, slices, async (bytes) => {
    uploads.push(bytes);
    return "stored";
  });
  return { result, uploads };
};

test.each([false, true])(
  "a later edit survives a delayed checkpoint and Done publishes only the latest bytes (first save final: %s)",
  async (firstFinal) => {
    const started = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    let dirty: number | null = 1;
    const actions: string[] = [];
    const submit = async (generation: number, final: boolean) => {
      const slices: [number, string][] = [];
      const receipt = await transferDocumentEdit(
        {
          type: "changed",
          serialize: async () => Uint8Array.of(80, 75, generation).buffer,
        },
        (offset, encoded) => {
          slices.push([offset, encoded]);
        },
      );
      return await acknowledgeViewerEdit({
        receipt,
        slices,
        final,
        generation,
        dirty: () => dirty,
        loss: null,
        owns: () => true,
        checkpoint: async (bytes) => {
          actions.push(`checkpoint ${String(bytes.at(-1))}`);
          started.resolve(undefined);
          await release.promise;
          return "stored";
        },
        saved: () => {
          dirty = null;
          actions.push("saved");
        },
        fail: (reason) => {
          actions.push(reason);
        },
        finish: async () => {
          actions.push("publish");
        },
      });
    };
    const first = submit(1, firstFinal);
    await started.promise;
    dirty = 2;
    release.resolve(undefined);
    expect(await first).toBe(false);
    expect(dirty).toBe(2);
    expect(actions).toEqual(["checkpoint 1", "notStored"]);
    expect(await submit(2, true)).toBe(true);
    expect(dirty).toBeNull();
    expect(actions).toEqual([
      "checkpoint 1",
      "notStored",
      "checkpoint 2",
      "saved",
      "publish",
    ]);
  },
);

test("only an unchanged viewer can finish without producing a checkpoint", async () => {
  expect(await roundTrip({ type: "unchanged" })).toEqual({
    result: "stored",
    uploads: [],
  });
  for (const serialize of [
    async () => null,
    async () => undefined,
    async () => new ArrayBuffer(0),
    async () => await Promise.reject(new TypeError("export interrupted")),
  ]) {
    expect(await roundTrip({ type: "changed", serialize })).toEqual({
      result: "failed",
      uploads: [],
    });
  }
});

test("incomplete transfers cannot publish an earlier checkpoint and a retry preserves all bytes", async () => {
  const bytes = new Uint8Array(1_000_000);
  bytes.set([80, 75, 3, 4]);
  bytes[bytes.length - 1] = 17;
  expect(chunksOf(bytes.length).length).toBeGreaterThan(1);
  const edit = {
    type: "changed",
    serialize: async () => bytes.buffer,
  } as const;
  const slices: [number, string][] = [];
  const receipt = await transferDocumentEdit(edit, (offset, base64) => {
    slices.push([offset, base64]);
  });
  const uploads: Uint8Array[] = [];
  const checkpoint = async (snapshot: Uint8Array) => {
    uploads.push(snapshot);
    return "stored" as const;
  };
  for (const partial of [
    slices.slice(1),
    slices.slice(0, -1),
    slices.toReversed(),
    [...slices, ...slices],
  ]) {
    expect(await storeDocumentEdit(receipt, partial, checkpoint)).toBe(
      "failed",
    );
  }
  const interrupted = await transferDocumentEdit(
    edit,
    async () => await Promise.reject(new TypeError("bridge interrupted")),
  );
  expect(await storeDocumentEdit(interrupted, [], checkpoint)).toBe("failed");
  expect(uploads).toEqual([]);
  expect(await storeDocumentEdit(receipt, slices, checkpoint)).toBe("stored");
  expect(uploads).toEqual([bytes]);
});
