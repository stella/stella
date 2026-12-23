import { expect, test } from "bun:test";
import * as v from "valibot";

import { rejectionOf } from "@stll/property-testing/rejection";

import { createSafeId, type SafeId } from "@/api/lib/branded-types";

import { backfillDocumentCitations } from "./backfill-document-citations";

const proceedVerdict = async () => ({
  action: "proceed" as const,
  reasons: [],
  signals: [],
});

const pauseVerdict = async () => ({
  action: "pause" as const,
  reasons: ["autovacuum active on document_citations"],
  signals: [],
});

test("dry run and write use the same exclusive cursor without processing the lookahead", async () => {
  const ids = Array.from({ length: 101 }, () =>
    createSafeId<"entity">(),
  ).toSorted();
  const read = async (after: SafeId<"entity"> | undefined) =>
    ids.filter((id) => !after || id > after).map((entityId) => ({ entityId }));
  const processed: SafeId<"entity">[] = [];
  const refresh = async (id: SafeId<"entity">) => {
    processed.push(id);
  };
  const preview = await backfillDocumentCitations([], {
    read,
    refresh,
    readLoadVerdict: proceedVerdict,
  });
  expect(preview).toEqual({
    dryRun: true,
    held: false,
    scanned: 100,
    nextCursor: String(ids[99]),
  });
  expect(processed).toEqual([]);
  const first = await backfillDocumentCitations(["--write"], {
    read,
    refresh,
    readLoadVerdict: proceedVerdict,
  });
  expect(first).toEqual({ ...preview, dryRun: false });
  expect(processed).toEqual(ids.slice(0, 100));
  const last = await backfillDocumentCitations(
    ["--write", "--after", String(first.nextCursor)],
    { read, refresh, readLoadVerdict: proceedVerdict },
  );
  expect(last).toEqual({
    dryRun: false,
    held: false,
    scanned: 1,
    nextCursor: null,
  });
  expect(processed).toEqual(ids);
});

test("holds writes without advancing cursor when the database load gate pauses", async () => {
  const id = createSafeId<"entity">();
  const processed: SafeId<"entity">[] = [];
  const result = await backfillDocumentCitations(["--write"], {
    read: async () => [{ entityId: id }],
    refresh: async (entityId) => {
      processed.push(entityId);
    },
    readLoadVerdict: pauseVerdict,
  });
  expect(result).toEqual({
    dryRun: false,
    held: true,
    scanned: 0,
    nextCursor: null,
  });
  expect(processed).toEqual([]);
});

test("an invalid resume cursor cannot restart the scan", async () => {
  let reads = 0;
  const error = await rejectionOf(
    backfillDocumentCitations(["--write", "--after", "bad"], {
      read: async () => {
        reads++;
        return [];
      },
      readLoadVerdict: proceedVerdict,
    }),
  );
  expect(error).toBeInstanceOf(v.ValiError);
  expect(reads).toBe(0);
});
