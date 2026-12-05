import { expect, test } from "bun:test";

import { createTestState } from "@stll/test-state";

import { envBase } from "@/api/env-base";
import { CORPUS_STORAGE_MODES } from "@/api/lib/corpus-storage-mode";
import { CORPUS_MEMBER_LAYOUTS } from "@/api/lib/legal-search/corpus-member-layout";

import { caseLawCorpusDependencies } from "./dependencies";

const state = createTestState({ file: import.meta.path, config: envBase });

test.each(CORPUS_STORAGE_MODES)(
  "ingestion writes under the configured corpus mode: %s",
  (mode) => {
    state.setConfig("CORPUS_STORAGE_MODE", mode);
    expect(caseLawCorpusDependencies().mode).toBe(mode);
  },
);

test.each(CORPUS_MEMBER_LAYOUTS)(
  "ingestion transfers in the configured member layout: %s",
  (layout) => {
    state.setConfig("CORPUS_MEMBER_LAYOUT", layout);
    expect(caseLawCorpusDependencies().transfer.layout).toBe(layout);
  },
);

test("an operation keeps the settings it started with", () => {
  state.patchConfig({
    CORPUS_STORAGE_MODE: "dual-write",
    CORPUS_MEMBER_LAYOUT: "objects",
  });
  const started = caseLawCorpusDependencies();
  state.patchConfig({
    CORPUS_STORAGE_MODE: "off",
    CORPUS_MEMBER_LAYOUT: "packs",
  });
  expect([started.mode, started.transfer.layout]).toEqual([
    "dual-write",
    "objects",
  ]);
});
