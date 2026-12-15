import { describe, expect, test } from "bun:test";
import * as v from "valibot";

import {
  BULK_MEMORY_MAX_IDS,
  bulkMemoryBodySchema,
} from "@/api/handlers/memories/bulk";

const MEMORY_ID = "00000000-0000-4000-8000-000000000001";

describe("bulk memory request boundary", () => {
  test("accepts archive and delete actions with 1 to 100 valid memory ids", () => {
    expect(
      v.is(bulkMemoryBodySchema, {
        action: "archive",
        ids: [MEMORY_ID],
      }),
    ).toBe(true);
    expect(
      v.is(bulkMemoryBodySchema, {
        action: "delete",
        ids: Array.from({ length: BULK_MEMORY_MAX_IDS }, () => MEMORY_ID),
      }),
    ).toBe(true);
  });

  test("rejects empty batches, oversized batches, and unsupported actions", () => {
    expect(
      v.is(bulkMemoryBodySchema, {
        action: "archive",
        ids: [],
      }),
    ).toBe(false);
    expect(
      v.is(bulkMemoryBodySchema, {
        action: "delete",
        ids: Array.from({ length: BULK_MEMORY_MAX_IDS + 1 }, () => MEMORY_ID),
      }),
    ).toBe(false);
    expect(
      v.is(bulkMemoryBodySchema, {
        action: "restore",
        ids: [MEMORY_ID],
      }),
    ).toBe(false);
  });
});
