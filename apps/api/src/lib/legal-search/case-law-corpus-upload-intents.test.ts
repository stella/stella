import { describe, expect, test } from "bun:test";
import { getColumns } from "drizzle-orm";

import { caseLawDecisions } from "@/api/db/schema";
import {
  corpusUploadCleanupDelayMs,
  PACK_MEMBER_POINTER,
  planCorpusUploadIntentCleanup,
} from "@/api/lib/legal-search/case-law-corpus-upload-intents";
import { PACK_MEMBER_KINDS } from "@/api/lib/legal-search/corpus-pack";

// What the reservations do in the database is
// `case-law-corpus-upload-intents.db.test.ts`.
describe("case-law corpus upload intents", () => {
  test("every pack member kind has the live row pointer its pack ref derives from", () => {
    expect(Object.keys(PACK_MEMBER_POINTER).toSorted()).toEqual(
      [...PACK_MEMBER_KINDS].toSorted(),
    );
    const decisionColumns = Object.values(getColumns(caseLawDecisions));
    expect(
      Object.fromEntries(
        Object.entries(PACK_MEMBER_POINTER).map(([kind, column]) => [
          kind,
          decisionColumns.includes(column) ? column.name : null,
        ]),
      ),
    ).toEqual({
      text: "text_s3_key",
      sections: "normalized_s3_key",
      ast: "ast_s3_key",
      // Not `parsed_source_raw_s3_key`: that is parse provenance.
      raw: "source_raw_s3_key",
    });
  });

  test("the wait between cleanup attempts doubles from a minute up to a day", () => {
    expect(corpusUploadCleanupDelayMs(0)).toBe(60_000);
    expect(corpusUploadCleanupDelayMs(1)).toBe(120_000);
    expect(corpusUploadCleanupDelayMs(100)).toBe(86_400_000);
  });

  test("never deletes a key owned by a live row or active upload", () => {
    const keys = {
      astKey: "ast",
      sectionsKey: "sections",
      textKey: "text",
      packKey: null,
    };
    const plan = (owned: { row?: string[]; upload?: string[] }) =>
      planCorpusUploadIntentCleanup(keys, {
        currentKeys: new Set(owned.row),
        activeKeys: new Set(owned.upload),
        referencedPackKeys: new Set<string>(),
      });

    for (const { row, addresses } of [
      { row: [], addresses: ["text", "sections", "ast"] },
      { row: ["ast"], addresses: ["text", "sections"] },
      { row: ["sections"], addresses: ["text", "ast"] },
      { row: ["text"], addresses: ["sections", "ast"] },
      { row: ["ast", "sections"], addresses: ["text"] },
      { row: ["ast", "sections", "text"], addresses: [] },
    ]) {
      expect(plan({ row })).toEqual({ type: "release", addresses });
    }
    for (const key of ["ast", "sections", "text"]) {
      expect(plan({ upload: [key] })).toEqual({ type: "defer" });
    }
  });

  test("never releases a reservation inside a pack something still references", () => {
    const packKey = "legal-corpus/packs/jurisdiction=SVK/abc.stlpack";
    const intent = {
      astKey: `pack:${packKey}@0+10#${"a".repeat(64)}`,
      sectionsKey: `pack:${packKey}@10+10#${"b".repeat(64)}`,
      textKey: `pack:${packKey}@20+10#${"c".repeat(64)}`,
      packKey,
    };
    const liveness = {
      currentKeys: new Set<string>(),
      activeKeys: new Set<string>(),
      referencedPackKeys: new Set([packKey]),
    };

    // The reservation's own addresses are claimed by nobody, but another
    // decision of the same batch still reaches into this pack, so the object
    // stays. The row goes either way: a reservation with nothing to reclaim
    // that kept its row would be retried for ever.
    expect(planCorpusUploadIntentCleanup(intent, liveness)).toEqual({
      type: "release",
      addresses: [],
    });
    // Nothing reaches into the pack any more, so the object is this
    // reservation's to delete.
    expect(
      planCorpusUploadIntentCleanup(intent, {
        ...liveness,
        referencedPackKeys: new Set(),
      }),
    ).toEqual({ type: "release", addresses: [packKey] });
  });
});

// Read as text: a second clock agrees with the database's until they drift, so
// no result shows which one a lease was measured by.
test("leases and cleanup times come from the database's clock alone, and cleanups skip each other's rows", async () => {
  const [intents, locks] = await Promise.all([
    // oxlint-disable-next-line no-source-text-assertion/no-source-text-assertion -- an older check, still to be replaced by leases taken while the process clock is hours away from the database's
    Bun.file(
      new URL("case-law-corpus-upload-intents.ts", import.meta.url),
    ).text(),
    // oxlint-disable-next-line no-source-text-assertion/no-source-text-assertion -- an older check, still to be replaced by two cleanups at once on two connections, while the process clock is hours away from the database's
    Bun.file(new URL("../db/aggregate-lock.ts", import.meta.url)).text(),
  ]);
  const claim = locks
    .split("export const claimCaseLawCorpusUploadIntentCleanups")
    .at(1)
    ?.split("\nexport ")
    .at(0);
  const ownClock = /new Date\(|Date\.now\(|Temporal\.Now/u;

  expect(claim).toContain("nextCleanupAt");
  // Two cleanups at once must not wait on each other's rows. Our tests here
  // have one connection, and a second one is what it takes to see that.
  expect(claim).toContain('.for("update", { skipLocked: true })');
  expect(claim).not.toMatch(ownClock);
  expect(intents).not.toMatch(ownClock);
});
