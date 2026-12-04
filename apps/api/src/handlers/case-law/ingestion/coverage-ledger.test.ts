import { describe, expect, test } from "bun:test";

import { documentRequestsLeft } from "@/api/handlers/case-law/ingestion/coverage-ledger";

describe("the document requests left in a UTC day", () => {
  test("counts what the same day reserved, and nothing a previous day did", () => {
    const today = { ceiling: 4000, day: "2026-12-03" };
    expect(
      documentRequestsLeft({ ...today, spentDay: "2026-12-03", spent: 3100 }),
    ).toBe(900);
    expect(
      documentRequestsLeft({ ...today, spentDay: "2026-12-02", spent: 4000 }),
    ).toBe(4000);
    expect(
      documentRequestsLeft({ ...today, spentDay: null, spent: null }),
    ).toBe(4000);
  });

  test("never goes below none, even if the ceiling was lowered after the spend", () => {
    expect(
      documentRequestsLeft({
        ceiling: 1000,
        day: "2026-12-03",
        spentDay: "2026-12-03",
        spent: 4000,
      }),
    ).toBe(0);
  });
});
