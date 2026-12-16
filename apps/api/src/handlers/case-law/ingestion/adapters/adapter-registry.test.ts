import { Panic } from "better-result";
import { describe, expect, test } from "bun:test";

import { ADAPTER_MANIFESTS } from "@stll/case-law-ingestion-core/adapter-manifest";
import {
  ADAPTER_KEYS,
  ADAPTER_TIMEOUT,
  MAX_CYCLE_MS,
} from "@stll/case-law-ingestion-core/ingestion-constants";
import { rejectionOf } from "@stll/property-testing/rejection";

import {
  listAdapterKeys as listEagerAdapterKeys,
  listAdapters,
} from "@/api/handlers/case-law/ingestion/adapters/adapter-registry";
import {
  ADAPTER_MODULES,
  listAdapterKeys as listLazyAdapterKeys,
  loadAdapterByKey,
} from "@/api/handlers/case-law/ingestion/adapters/adapter-registry-lazy";

describe("case-law adapter capabilities", () => {
  test("every adapter can start a page inside its own cycle budget", () => {
    // The page loop refuses to start a page the remaining cycle budget
    // cannot cover. An adapter whose page timeout is not shorter than its
    // whole cycle could therefore never start one, and would report a
    // timeout on every cycle without fetching anything.
    const starved = listAdapters().flatMap((adapter) => {
      const pageMs = adapter.pageTimeoutMs ?? ADAPTER_TIMEOUT.PAGE;
      const cycleMs = adapter.maxCycleMs ?? MAX_CYCLE_MS;
      return pageMs < cycleMs
        ? []
        : [
            `${adapter.key}: page timeout ${pageMs}ms, cycle budget ${cycleMs}ms`,
          ];
    });
    expect(starved).toEqual([]);
  });

  test("every adapter states a walkable slice order", () => {
    for (const adapter of listAdapters()) {
      const { reconciliation } = adapter;
      // Exercised, not merely present: a capability whose first slice does not
      // sort before its tip has no walk order for the ledger to compare on.
      expect(reconciliation.firstSlice.length).toBeGreaterThan(0);
      expect(
        reconciliation.previousSlice(reconciliation.firstSlice),
      ).toBeNull();
      expect(reconciliation.tipWindowDays).toBeGreaterThan(0);
      expect(
        reconciliation.sliceOf(new Date()) >= reconciliation.firstSlice,
      ).toBe(true);
    }
  });
});

describe("case-law adapter registries", () => {
  test("eager and lazy registries expose the same closed adapter set", () => {
    expect([...listEagerAdapterKeys()].toSorted()).toEqual(
      [...listLazyAdapterKeys()].toSorted(),
    );
    expect(listAdapters().map((adapter) => adapter.key)).toEqual([
      ...listEagerAdapterKeys(),
    ]);
  });

  test("registered adapters take their identity from the manifest", () => {
    for (const adapter of listAdapters()) {
      const manifest = ADAPTER_MANIFESTS[adapter.key];
      expect(adapter.name).toBe(manifest.name);
      expect(adapter.country).toBe(manifest.country);
    }
  });

  test("lazy loading returns the adapter selected by the closed key", async () => {
    const keys = listLazyAdapterKeys();
    const adapters = await Promise.all(keys.map(loadAdapterByKey));
    expect(adapters.map((adapter) => adapter?.key)).toEqual([...keys]);
    expect(await loadAdapterByKey("not-an-adapter")).toBeUndefined();
  });

  test("lazy loading rejects a module registered under the wrong key", async () => {
    const originalLoader = ADAPTER_MODULES[ADAPTER_KEYS.CZ_NS];
    Object.defineProperty(ADAPTER_MODULES, ADAPTER_KEYS.CZ_NS, {
      configurable: true,
      value: ADAPTER_MODULES[ADAPTER_KEYS.CZ_NSS],
    });

    try {
      const rejection: unknown = await rejectionOf(
        loadAdapterByKey(ADAPTER_KEYS.CZ_NS),
      );
      expect(rejection).toBeInstanceOf(Panic);
      expect(rejection).toMatchObject({
        message: "Adapter registry key mismatch for cz-ns",
      });
    } finally {
      Object.defineProperty(ADAPTER_MODULES, ADAPTER_KEYS.CZ_NS, {
        configurable: true,
        value: originalLoader,
      });
    }
  });
});
