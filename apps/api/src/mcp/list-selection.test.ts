import { describe, expect, test } from "bun:test";

import { fullReadPage, resolveListSelection } from "@/api/mcp/list-selection";

const STORED_ID = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";

describe("list selection", () => {
  test("an id spelled in uppercase selects, and reads in full, the stored record", () => {
    const selection = resolveListSelection({
      ids: [STORED_ID.toUpperCase()],
      detail: "full",
    });

    expect(selection).toMatchObject({
      ok: true,
      ids: [STORED_ID],
      full: STORED_ID,
    });
    if (!selection.ok || selection.full === undefined) {
      throw new Error("Expected a full read");
    }
    expect(fullReadPage([{ id: STORED_ID }], selection.full)).toEqual([
      { id: STORED_ID },
    ]);
  });

  test("a listing keeps every id it names, in lowercase", () => {
    expect(
      resolveListSelection({ ids: [STORED_ID.toUpperCase(), STORED_ID] }),
    ).toMatchObject({ ok: true, ids: [STORED_ID, STORED_ID] });
  });
});
