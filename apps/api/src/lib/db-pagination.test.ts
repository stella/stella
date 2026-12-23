import { describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import { invoices } from "@/api/db/schema";
import {
  createTimestampIdCursorCodec,
  parsePgTimestampCursorValue,
} from "@/api/lib/db-pagination";
import { brandPersistedInvoiceId } from "@/api/lib/safe-id-boundaries";

const cursorTimestamp = (date: Date, microseconds: number): string =>
  `${date.toISOString().slice(0, 19)}.${microseconds.toString().padStart(6, "0")}Z`;

describe("PostgreSQL timestamp cursor values", () => {
  test("INVARIANT: valid microsecond values round-trip without precision loss", () => {
    assertProperty(
      "INVARIANT: valid microsecond values round-trip without precision loss",
      fc.property(
        fc.date({
          min: new Date("2000-01-01T00:00:00.000Z"),
          max: new Date("2099-12-31T23:59:59.999Z"),
          noInvalidDate: true,
        }),
        fc.integer({ min: 0, max: 999_999 }),
        (date, microseconds) => {
          const value = cursorTimestamp(date, microseconds);
          expect(parsePgTimestampCursorValue(value)).toEqual({
            type: "pgTimestampCursor",
            value,
            precision: "microseconds",
          });
        },
      ),
      { numRuns: 500 },
    );
  });

  test("keeps already-issued ISO cursor values readable, tagged millisecond", () => {
    const value = "2026-07-10T08:15:30.123Z";
    expect(parsePgTimestampCursorValue(value)).toEqual({
      type: "pgTimestampCursor",
      value,
      precision: "milliseconds",
    });
  });

  test("keeps Z-less microsecond cursors readable, tagged naive", () => {
    // Issued before the UTC marker was added; the wall-clock was already UTC.
    const value = "2026-07-10T08:15:30.123456";
    expect(parsePgTimestampCursorValue(value)).toEqual({
      type: "pgTimestampCursor",
      value,
      precision: "microseconds-naive",
    });
  });

  test("rejects non-canonical timestamp values", () => {
    for (const value of [
      "2026-07-10T08:15:30.12345",
      "2026-07-10T08:15:30.12345Z",
      "2026-13-10T08:15:30.123456",
      "2026-02-30T08:15:30.123456",
      "2026-07-10T24:15:30.123456",
      "0000-07-10T08:15:30.123456",
      "2026-07-10 08:15:30.123456",
      "not-a-timestamp",
    ]) {
      expect(parsePgTimestampCursorValue(value)).toBeNull();
    }
  });
});

describe("createTimestampIdCursorCodec", () => {
  // `cursorValue`/`boundary` build SQL; encode/decode never touch the column,
  // so a placeholder column is enough to exercise the wire codec.
  const codec = createTimestampIdCursorCodec({
    column: sql`created_at`,
    brandId: brandPersistedInvoiceId,
  });

  test("INVARIANT: decode ∘ encode round-trips any (timestamp, id)", () => {
    assertProperty(
      "INVARIANT: decode ∘ encode round-trips any (timestamp, id)",
      fc.property(
        fc.date({
          min: new Date("2000-01-01T00:00:00.000Z"),
          max: new Date("2099-12-31T23:59:59.999Z"),
          noInvalidDate: true,
        }),
        fc.integer({ min: 0, max: 999_999 }),
        fc.uuid(),
        (date, microseconds, id) => {
          const timestamp = cursorTimestamp(date, microseconds);
          const decoded = codec.decode(codec.encode(timestamp, id));
          expect(decoded).toEqual({
            timestamp: {
              type: "pgTimestampCursor",
              value: timestamp,
              precision: "microseconds",
            },
            id: brandPersistedInvoiceId(id),
          });
        },
      ),
      { numRuns: 500 },
    );
  });

  test("garbage or malformed cursors decode to null (→ first page)", () => {
    assertProperty(
      "garbage or malformed cursors decode to null (→ first page)",
      fc.property(fc.string(), (raw) => {
        const decoded = codec.decode(raw);
        expect(decoded === null || typeof decoded.id === "string").toBe(true);
      }),
      { numRuns: 500 },
    );
    // A well-formed cursor whose id is not a UUID is rejected.
    expect(
      codec.decode(codec.encode("2026-07-10T08:15:30.123456", "nope")),
    ).toBeNull();
    // Wrong arity (single-part payload) is rejected.
    expect(
      codec.decode(
        Buffer.from(JSON.stringify(["only-one"])).toBase64({
          alphabet: "base64url",
          omitPadding: true,
        }),
      ),
    ).toBeNull();
  });

  test("refuses a plain `timestamp|uuid` string", () => {
    expect(
      codec.decode(
        "2026-07-10T08:15:30.123456|6f5b2c1a-1111-4222-8333-444455556666",
      ),
    ).toBeNull();
  });

  test("accepts already-issued millisecond ISO timestamps in the tuple", () => {
    const timestamp = "2026-07-10T08:15:30.123Z";
    const id = "6f5b2c1a-1111-4222-8333-444455556666";
    expect(codec.decode(codec.encode(timestamp, id))).toEqual({
      timestamp: {
        type: "pgTimestampCursor",
        value: timestamp,
        precision: "milliseconds",
      },
      id: brandPersistedInvoiceId(id),
    });
  });
});

describe("createTimestampIdCursorCodec keysetAfter", () => {
  // `keysetAfter` builds the SQL keyset predicate; render it with the Postgres
  // dialect so the class guard asserts on the emitted comparison, not internals.
  const dialect = new PgDialect();
  const codec = createTimestampIdCursorCodec({
    column: invoices.createdAt,
    brandId: brandPersistedInvoiceId,
  });
  const id = "6f5b2c1a-1111-4222-8333-444455556666";

  const renderAfter = (
    rawTimestamp: string,
    direction: "ascending" | "descending",
  ): string => {
    const cursor = codec.decode(codec.encode(rawTimestamp, id));
    if (cursor === null) {
      throw new Error("cursor failed to decode");
    }
    const predicate = codec.keysetAfter({
      cursor,
      idColumn: invoices.id,
      direction,
    });
    if (predicate === undefined) {
      throw new Error("keysetAfter produced no predicate");
    }
    return dialect.sqlToQuery(predicate).sql;
  };

  test("canonical microsecond cursor compares the raw column, UTC-anchored", () => {
    const ascending = renderAfter("2026-07-10T08:15:30.123456Z", "ascending");
    expect(ascending).not.toContain("date_trunc");
    // Forward page: timestamp `>` boundary, id `>` on the tie-break.
    expect(ascending).toContain('"created_at" >');
    expect(ascending).toContain('"id" >');
    // The Z-marked value is explicitly re-anchored, never session-interpreted.
    expect(ascending).toContain("AT TIME ZONE 'UTC'");

    const descending = renderAfter("2026-07-10T08:15:30.123456Z", "descending");
    expect(descending).not.toContain("date_trunc");
    expect(descending).toContain('"created_at" <');
    expect(descending).toContain('"id" <');
  });

  test("a page starts at its boundary, outside the tie-break's OR", () => {
    const timestamp = "2026-07-10T08:15:30.123456Z";
    expect(renderAfter(timestamp, "ascending")).toMatch(
      /^\("invoices"\."created_at" >= \([^)]*\) and \(/u,
    );
    expect(renderAfter(timestamp, "descending")).toMatch(
      /^\("invoices"\."created_at" <= \([^)]*\) and \(/u,
    );
  });

  test("legacy naive microsecond cursor keeps its UTC boundary", () => {
    const rendered = renderAfter("2026-07-10T08:15:30.123456", "ascending");
    expect(rendered).not.toContain("date_trunc");
    expect(rendered).toContain("AT TIME ZONE 'UTC'");
  });

  test("INVARIANT: an unresolved millisecond cursor skips its ambiguous interval", () => {
    const ascending = renderAfter("2026-07-10T08:15:30.123Z", "ascending");
    expect(ascending).toContain('"created_at" >=');
    expect(ascending).toContain("interval '1 millisecond'");
    expect(ascending).not.toContain('"id"');
    expect(ascending).not.toContain("date_trunc");

    const descending = renderAfter("2026-07-10T08:15:30.123Z", "descending");
    expect(descending).toContain('"created_at" <');
    expect(descending).not.toContain('"id"');
    expect(descending).not.toContain("date_trunc");
  });
});
