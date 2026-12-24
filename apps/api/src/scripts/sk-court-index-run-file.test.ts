import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { rejectionOf } from "@stll/property-testing/rejection";

import {
  SK_COURT_INDEX_VERSION,
  type SkCourtIndexRun,
} from "@/api/lib/legal-search/sk-collection-enrichment";
import {
  loadSkCourtIndexRun,
  openSkCourtIndexRunStore,
  SK_COURT_INDEX_RUN_FILES,
  SkCourtIndexRunError,
  type SkCourtIndexRunObjects,
} from "@/api/scripts/sk-court-index-run-file";
import { skNssIndexEntry } from "@/api/tests/helpers/sk-nss-index-fixture";

const PREFIX = "operator-output/court-index/walk-1/";

const complete: SkCourtIndexRun = {
  status: "complete",
  version: SK_COURT_INDEX_VERSION,
  total: 1,
  entries: [skNssIndexEntry()],
  unknownFields: [],
  completedOn: "2026-01-02",
};

const bucket = (maxBytes = 1024 * 1024) => {
  const held = new Map<string, Uint8Array>();
  const objects: SkCourtIndexRunObjects = {
    read: async ({ key }) => await Promise.resolve(held.get(key) ?? null),
    put: async ({ bytes, key }) => {
      held.set(key, bytes);
      await Promise.resolve();
    },
    maxBytes,
  };
  return { held, objects };
};

describe("court index run store", () => {
  test("a walk kept under a prefix is read by a later task", async () => {
    const { held, objects } = bucket();
    const walking = openSkCourtIndexRunStore({ prefix: PREFIX }, objects);
    expect(await loadSkCourtIndexRun(walking)).toMatchObject({
      status: "not-started",
    });
    await walking.writeJson(SK_COURT_INDEX_RUN_FILES.RUN, complete);
    expect([...held.keys()]).toEqual([`${PREFIX}run.json`]);
    // Nothing but the bucket passes from one task to the next.
    const loading = openSkCourtIndexRunStore({ prefix: PREFIX }, objects);
    expect(await loadSkCourtIndexRun(loading)).toEqual(complete);
  });

  test("a run too large to read back is refused and the saved one stays", async () => {
    const { held, objects } = bucket(200);
    const store = openSkCourtIndexRunStore({ prefix: PREFIX }, objects);
    const started = await loadSkCourtIndexRun(store);
    await store.writeJson(SK_COURT_INDEX_RUN_FILES.RUN, started);
    expect(
      await rejectionOf(
        store.writeJson(SK_COURT_INDEX_RUN_FILES.RUN, complete),
      ),
    ).toMatchObject({ _tag: "SkCourtIndexRunError" });
    expect(held.size).toBe(1);
    expect(await loadSkCourtIndexRun(store)).toEqual(started);
  });

  test("a failed read is an error, never a walk that starts again", async () => {
    const { objects } = bucket();
    const store = openSkCourtIndexRunStore(
      { prefix: PREFIX },
      {
        ...objects,
        read: async () => await Promise.reject(new TypeError("no answer")),
      },
    );
    expect(await rejectionOf(loadSkCourtIndexRun(store))).toMatchObject({
      message: "no answer",
    });
  });

  test("a walk kept in a folder is read again from it", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "court-index-"));
    try {
      const store = openSkCourtIndexRunStore({ dir: directory });
      await store.writeJson(SK_COURT_INDEX_RUN_FILES.RUN, complete);
      expect(
        await loadSkCourtIndexRun(openSkCourtIndexRunStore({ dir: directory })),
      ).toEqual(complete);
    } finally {
      await rm(directory, { recursive: true });
    }
  });

  test("only operator output of the bucket is addressable", () => {
    for (const location of [
      {},
      { dir: "" },
      { dir: "folder", prefix: PREFIX },
      { prefix: "legal-corpus/packs/" },
      { prefix: "operator-output/" },
      { prefix: "operator-output/walk" },
      { prefix: "operator-output/../legal-corpus/" },
    ]) {
      expect(() => openSkCourtIndexRunStore(location)).toThrow(
        SkCourtIndexRunError,
      );
    }
  });
});
