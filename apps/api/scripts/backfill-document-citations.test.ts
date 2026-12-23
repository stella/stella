import { expect, test } from "bun:test";
import * as v from "valibot";

import { rejectionOf } from "@stll/property-testing/rejection";

import { createSafeId, type SafeId } from "@/api/lib/branded-types";

import { backfillDocumentCitations } from "./backfill-document-citations";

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
  const preview = await backfillDocumentCitations([], read, refresh);
  expect(preview).toEqual({
    dryRun: true,
    scanned: 100,
    nextCursor: String(ids[99]),
  });
  expect(processed).toEqual([]);
  const first = await backfillDocumentCitations(["--write"], read, refresh);
  expect(first).toEqual({ ...preview, dryRun: false });
  expect(processed).toEqual(ids.slice(0, 100));
  const last = await backfillDocumentCitations(
    ["--write", "--after", String(first.nextCursor)],
    read,
    refresh,
  );
  expect(last).toEqual({ dryRun: false, scanned: 1, nextCursor: null });
  expect(processed).toEqual(ids);
});

test("an invalid resume cursor cannot restart the scan", async () => {
  let reads = 0;
  const error = await rejectionOf(
    backfillDocumentCitations(["--write", "--after", "bad"], async () => {
      reads++;
      return [];
    }),
  );
  expect(error).toBeInstanceOf(v.ValiError);
  expect(reads).toBe(0);
});
