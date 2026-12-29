import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import {
  formatRetiredBookkeepingKeyset,
  formatRetiredEntityKeyset,
  parseRetiredBookkeepingKeyset,
  parseRetiredEntityKeyset,
} from "@/api/lib/legal-search/corpus-index-retired-history-store";

const uuid = fc.uuid().map((value) => value.toLowerCase());
/** A creation time to the microsecond, as the revision window prints it. */
const createdAt = fc
  .tuple(
    fc.date({
      min: new Date("2000-01-01T00:00:00.000Z"),
      max: new Date("2999-12-31T23:59:59.999Z"),
      noInvalidDate: true,
    }),
    fc.integer({ min: 0, max: 999 }),
  )
  .map(
    ([date, micros]) =>
      `${date.toISOString().slice(0, 23)}${String(micros).padStart(3, "0")}Z`,
  );
const opstamp = fc
  .bigInt({ min: 0n, max: 9_223_372_036_854_775_807n })
  .map(String);

const entityKeyset = fc.record({
  state: fc.option(uuid, { nil: null }),
  intent: fc.option(fc.record({ entityId: uuid, createdAt }), {
    nil: null,
  }),
});
const bookkeepingKeyset = fc.record({
  task: fc.option(
    fc.record({
      indexId: fc.string({ minLength: 1, maxLength: 64 }),
      deleteOpstamp: opstamp,
    }),
    { nil: null },
  ),
  revision: fc.option(opstamp, { nil: null }),
});

describe("retired history keysets", () => {
  test("a stored entity keyset reads back as the keyset the page returned", async () => {
    await assertProperty(
      "a stored entity keyset reads back as the keyset the page returned",
      fc.property(entityKeyset, (keyset) => {
        expect(
          parseRetiredEntityKeyset(formatRetiredEntityKeyset(keyset)),
        ).toEqual(keyset);
      }),
    );
  });

  test("a stored bookkeeping keyset reads back as the keyset the page returned", async () => {
    await assertProperty(
      "a stored bookkeeping keyset reads back as the keyset the page returned",
      fc.property(bookkeepingKeyset, (keyset) => {
        expect(
          parseRetiredBookkeepingKeyset(formatRetiredBookkeepingKeyset(keyset)),
        ).toEqual(keyset);
      }),
    );
  });

  test("an entity cursor from the entity-bounded pages resumes after every row of that entity", async () => {
    await assertProperty(
      "an entity cursor from the entity-bounded pages resumes after every row of that entity",
      fc.property(uuid, (entity) => {
        expect(parseRetiredEntityKeyset(entity)).toEqual({
          state: entity,
          intent: { entityId: entity, createdAt: "infinity" },
        });
      }),
    );
  });

  test("no cursor starts both walks from the start", () => {
    expect(parseRetiredEntityKeyset(null)).toEqual({
      state: null,
      intent: null,
    });
    expect(parseRetiredBookkeepingKeyset(null)).toEqual({
      task: null,
      revision: null,
    });
  });

  test("a malformed cursor stops the page instead of restarting the walk", () => {
    for (const [cursor, refusal] of [
      ["not json", "Retired entity keyset is not JSON"],
      ["{}", "Retired entity keyset revision is malformed"],
      [
        '{"state":"x","intent":null}',
        "Retired history keyset state is malformed",
      ],
      [
        '{"state":null,"intent":{"entityId":"0198e331-e578-7000-8000-000000000b01","createdAt":"2026-01-01"}}',
        "Retired entity keyset revision time is malformed",
      ],
      // Uppercase is not how the pages store an entity.
      [
        "0198E331-E578-7000-8000-000000000B01",
        "Retired entity keyset is not JSON",
      ],
    ] as const) {
      expect(() => parseRetiredEntityKeyset(cursor)).toThrow(refusal);
    }
    for (const [cursor, refusal] of [
      ["not json", "Retired bookkeeping keyset is not JSON"],
      ["{}", "Retired bookkeeping keyset task is malformed"],
      [
        '{"task":null,"revision":"1.5"}',
        "Retired bookkeeping keyset revision is malformed",
      ],
      [
        '{"task":{"indexId":"","deleteOpstamp":"1"},"revision":null}',
        "Retired bookkeeping keyset task index is malformed",
      ],
    ] as const) {
      expect(() => parseRetiredBookkeepingKeyset(cursor)).toThrow(refusal);
    }
  });
});
