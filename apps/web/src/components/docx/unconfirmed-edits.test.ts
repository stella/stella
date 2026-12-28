import { expect, test } from "bun:test";

import { rejectionOf } from "@stll/property-testing/rejection";

import { createUnconfirmedEdits } from "./unconfirmed-edits";

const ROOM_ENDED = "The room ended before it confirmed this editor's edits.";

test("edits are confirmed once the room holds all of them", async () => {
  const edits = createUnconfirmedEdits();
  await edits.confirmed();
  edits.report(2);
  const confirmed = edits.confirmed();
  edits.report(1);
  expect(edits.isAny()).toBe(true);
  edits.report(0);
  await confirmed;
  expect(edits.isAny()).toBe(false);
});

test.each([0, 1])(
  "a room that is gone confirms nothing, with %i batches left",
  async (left) => {
    const edits = createUnconfirmedEdits();
    edits.report(left);
    edits.abandon();
    expect(edits.isAny()).toBe(true);
    expect(await rejectionOf(edits.confirmed())).toMatchObject({
      message: ROOM_ENDED,
    });

    edits.report(0);
    expect(edits.isAny()).toBe(true);
    expect(await rejectionOf(edits.confirmed())).toMatchObject({
      message: ROOM_ENDED,
    });
  },
);

test("whoever waits for a room that goes is told at once", async () => {
  const edits = createUnconfirmedEdits();
  edits.report(1);
  const confirmed = edits.confirmed();
  edits.abandon();
  expect(await rejectionOf(confirmed)).toMatchObject({ message: ROOM_ENDED });
});
