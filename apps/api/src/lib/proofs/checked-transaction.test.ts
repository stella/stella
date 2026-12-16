import { expect, test } from "bun:test";

import {
  cloneOperationInput,
  snapshotOperationInput,
} from "@/api/lib/proofs/checked-transaction";

test("checked snapshots and execution copies own their file bytes", () => {
  const buffer = Buffer.from([1, 2, 3]);
  const bytes = new Uint8Array([4, 5, 6]);
  const input = { buffer, bytes, again: buffer };

  const snapshot = snapshotOperationInput(input);
  const execution = cloneOperationInput(snapshot);
  buffer[0] = 9;
  bytes[0] = 9;
  execution.buffer[1] = 8;

  expect(Buffer.isBuffer(snapshot.buffer)).toBe(true);
  expect([...snapshot.buffer]).toEqual([1, 2, 3]);
  expect([...snapshot.bytes]).toEqual([4, 5, 6]);
  expect(snapshot.again).toBe(snapshot.buffer);
  expect(Buffer.isBuffer(execution.buffer)).toBe(true);
  expect([...execution.buffer]).toEqual([1, 8, 3]);
});

test("copies keep the prototype of every plain object and array", () => {
  class Rows extends Array<unknown> {}
  const rows = new Rows();
  rows.push({ id: "a" });
  const bare: Record<string, unknown> = Object.create(null);
  bare["id"] = "b";
  const parsed: unknown = JSON.parse('{"__proto__":{"admin":true},"id":"c"}');
  const input = { rows, bare, parsed, list: [1, 2] };

  for (const copy of [
    snapshotOperationInput(input),
    cloneOperationInput(input),
  ]) {
    expect(copy).not.toBe(input);
    expect(Reflect.getPrototypeOf(copy)).toBe(Object.prototype);
    expect(Array.isArray(copy.rows)).toBe(true);
    expect(Reflect.getPrototypeOf(copy.rows)).toBe(Rows.prototype);
    expect(copy.rows.length).toBe(1);
    expect(copy.rows[0]).toEqual({ id: "a" });
    expect(Reflect.getPrototypeOf(copy.bare)).toBeNull();
    expect(Reflect.getPrototypeOf(copy.list)).toBe(Array.prototype);
    expect(JSON.stringify(copy.parsed)).toBe(JSON.stringify(parsed));
  }
  expect(Reflect.getPrototypeOf(snapshotOperationInput(rows))).toBe(
    Rows.prototype,
  );
  const top = snapshotOperationInput(parsed);
  expect(JSON.stringify(top)).toBe(JSON.stringify(parsed));
  expect(top).not.toHaveProperty("admin");
});
