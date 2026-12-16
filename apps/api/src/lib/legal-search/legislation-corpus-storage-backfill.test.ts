import { describe, expect, test } from "bun:test";

import {
  advanceLegislationCorpusStorageResume,
  countLegislationCorpusStorageOutcome,
  isLegislationCorpusStorageUnfinished,
  legislationCorpusStorageExitCode,
  NO_LEGISLATION_CORPUS_STORAGE_OUTCOMES,
} from "@/api/lib/legal-search/legislation-corpus-storage-backfill";
import type { LegislationCorpusStorageOutcome } from "@/api/lib/legal-search/legislation-corpus-storage-backfill";

const page = (...rows: [string, boolean][]) =>
  rows.map(([id, unfinished]) => ({ id, unfinished }));

describe("a run's outcomes", () => {
  const run = (...outcomes: LegislationCorpusStorageOutcome[]) => {
    let counts = NO_LEGISLATION_CORPUS_STORAGE_OUTCOMES;
    for (const outcome of outcomes) {
      counts = countLegislationCorpusStorageOutcome(counts, outcome);
    }
    return { counts, exitCode: legislationCorpusStorageExitCode(counts) };
  };

  test("a held address is counted on its own and the run still succeeds", () => {
    expect(
      run(
        { type: "written" },
        { type: "address-held" },
        { type: "skipped" },
        { type: "address-held" },
      ),
    ).toEqual({
      counts: { written: 1, skipped: 1, "address-held": 2, failed: 0 },
      exitCode: 0,
    });
  });

  test("a failure beside a held address still fails the run", () => {
    expect(
      run({ type: "address-held" }, { type: "failed", error: "refused" }),
    ).toEqual({
      counts: { written: 0, skipped: 0, "address-held": 1, failed: 1 },
      exitCode: 1,
    });
  });

  test("a resumed run comes back to held and failed documents only", () => {
    expect(isLegislationCorpusStorageUnfinished({ type: "address-held" })).toBe(
      true,
    );
    expect(
      isLegislationCorpusStorageUnfinished({
        type: "failed",
        error: "refused",
      }),
    ).toBe(true);
    expect(isLegislationCorpusStorageUnfinished({ type: "written" })).toBe(
      false,
    );
    expect(isLegislationCorpusStorageUnfinished({ type: "skipped" })).toBe(
      false,
    );
  });
});

describe("advanceLegislationCorpusStorageResume", () => {
  test("advances to the last id of a page with no failure", () => {
    expect(
      advanceLegislationCorpusStorageResume(
        { after: "a", held: false },
        page(["b", false], ["c", false]),
      ),
    ).toEqual({ after: "c", held: false });
  });

  test("stops before the first failed document and stays there", () => {
    const first = advanceLegislationCorpusStorageResume(
      { after: "a", held: false },
      page(["b", false], ["c", true], ["d", false]),
    );
    expect(first).toEqual({ after: "b", held: true });
    expect(
      advanceLegislationCorpusStorageResume(first, page(["e", false])),
    ).toEqual({ after: "b", held: true });
  });

  test("a failure first in the run keeps the starting cursor, including none", () => {
    expect(
      advanceLegislationCorpusStorageResume(
        { after: null, held: false },
        page(["a", true], ["b", false]),
      ),
    ).toEqual({ after: null, held: true });
    expect(
      advanceLegislationCorpusStorageResume(
        { after: "x", held: false },
        page(["y", true]),
      ),
    ).toEqual({ after: "x", held: true });
  });

  test("resuming after the printed cursor reaches every failed document", () => {
    const ids = ["a", "b", "c", "d", "e", "f"];
    const failed = new Set(["c", "e"]);
    let resume = { after: null as string | null, held: false };
    for (const chunk of [ids.slice(0, 2), ids.slice(2, 4), ids.slice(4)]) {
      resume = advanceLegislationCorpusStorageResume(
        resume,
        chunk.map((id) => ({ id, unfinished: failed.has(id) })),
      );
    }
    const retried = ids.filter(
      (id) => resume.after === null || id > resume.after,
    );
    for (const id of failed) {
      expect(retried).toContain(id);
    }
  });
});
