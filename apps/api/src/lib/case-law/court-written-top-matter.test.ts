import { expect, test } from "bun:test";

import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";
import { COURT_WRITTEN_TOP_MATTER } from "@stll/decision-reader/headnote-origin.logic";

// The reader knows a source by the key the read serves; a renamed adapter
// would otherwise lose its court's authorship without a sound.
test("every source the reader names a court's authorship for exists", () => {
  const keys = new Set<string>(Object.values(ADAPTER_KEYS));
  expect(
    [...COURT_WRITTEN_TOP_MATTER.keys()].filter((key) => !keys.has(key)),
  ).toEqual([]);
});
