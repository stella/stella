import { describe, expect, test } from "bun:test";

import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/case-law-consts";

import {
  REMOVAL_RECONCILIATION_CONFIG_KEY,
  SOURCE_CONTROL_REFUSAL,
  sourceControlRefusal,
} from "@/api/handlers/case-law/ingestion/source-controls";
import type { CorpusSourceDescriptor } from "@/api/lib/legal-search/corpus-source";

const RESTRICTED: CorpusSourceDescriptor = {
  license: "restricted",
  attribution: null,
  allowsRedistribution: false,
  allowsDerivedAi: false,
};
const REDISTRIBUTABLE: CorpusSourceDescriptor = {
  ...RESTRICTED,
  license: "official-open-data",
  allowsRedistribution: true,
};
const REMOVALS_ON = {
  [REMOVAL_RECONCILIATION_CONFIG_KEY]: { status: "enabled" },
};
const check = async () => await Promise.resolve([]);

describe("source controls", () => {
  test("a row created without a descriptor or config is refused", () => {
    expect(
      sourceControlRefusal({
        adapterKey: ADAPTER_KEYS.CZ_ISIR,
        descriptor: null,
        config: {},
        checkPublisherProceedings: check,
      }),
    ).toBe(SOURCE_CONTROL_REFUSAL.REDISTRIBUTABLE);
    expect(
      sourceControlRefusal({
        adapterKey: ADAPTER_KEYS.CZ_ISIR,
        descriptor: REDISTRIBUTABLE,
        config: REMOVALS_ON,
        checkPublisherProceedings: check,
      }),
    ).toBe(SOURCE_CONTROL_REFUSAL.REDISTRIBUTABLE);
  });

  test("a withheld row without removal reconciliation is refused", () => {
    for (const config of [
      {},
      null,
      { [REMOVAL_RECONCILIATION_CONFIG_KEY]: { status: "disabled" } },
      { [REMOVAL_RECONCILIATION_CONFIG_KEY]: "enabled" },
    ]) {
      expect(
        sourceControlRefusal({
          adapterKey: ADAPTER_KEYS.CZ_ISIR,
          descriptor: RESTRICTED,
          config,
          checkPublisherProceedings: check,
        }),
      ).toBe(SOURCE_CONTROL_REFUSAL.REMOVAL_RECONCILIATION_OFF);
    }
  });

  test("a withheld row with removal reconciliation runs", () => {
    expect(
      sourceControlRefusal({
        adapterKey: ADAPTER_KEYS.CZ_ISIR,
        descriptor: RESTRICTED,
        config: { ...REMOVALS_ON, decisionScope: "appellate" },
        checkPublisherProceedings: check,
      }),
    ).toBeNull();
    expect(
      sourceControlRefusal({
        adapterKey: ADAPTER_KEYS.CZ_ISIR,
        descriptor: RESTRICTED,
        config: REMOVALS_ON,
        checkPublisherProceedings: "bound-by-entry",
      }),
    ).toBeNull();
  });

  test("a runner that hands no proceeding check is refused", () => {
    expect(
      sourceControlRefusal({
        adapterKey: ADAPTER_KEYS.CZ_ISIR,
        descriptor: RESTRICTED,
        config: REMOVALS_ON,
        checkPublisherProceedings: undefined,
      }),
    ).toBe(SOURCE_CONTROL_REFUSAL.PROCEEDING_CHECK_MISSING);
  });

  test("an adapter that declares no controls is never refused", () => {
    expect(
      sourceControlRefusal({
        adapterKey: ADAPTER_KEYS.CZ_NS,
        descriptor: null,
        config: null,
        checkPublisherProceedings: undefined,
      }),
    ).toBeNull();
  });
});
