import { expect, test } from "bun:test";

import { createTestState } from "@stll/test-state";

import { envBase } from "@/api/env-base";
import { CORPUS_STORAGE_MODES } from "@/api/lib/corpus-storage-mode";
import { CORPUS_MEMBER_LAYOUTS } from "@/api/lib/legal-search/corpus-member-layout";

import { CASE_LAW_CORPUS_DEPENDENCIES } from "./dependencies";

const state = createTestState({ file: import.meta.path, config: envBase });

test.each(CORPUS_STORAGE_MODES)(
  "ingestion writes under the configured corpus mode: %s",
  (mode) => {
    state.setConfig("CORPUS_STORAGE_MODE", mode);
    expect(CASE_LAW_CORPUS_DEPENDENCIES.mode).toBe(mode);
  },
);

test.each(CORPUS_MEMBER_LAYOUTS)(
  "ingestion transfers in the configured member layout: %s",
  (layout) => {
    state.setConfig("CORPUS_MEMBER_LAYOUT", layout);
    expect(CASE_LAW_CORPUS_DEPENDENCIES.transfer.layout).toBe(layout);
  },
);
