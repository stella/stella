import { expect, test } from "bun:test";

import type { FtsConfigRow } from "@/api/lib/case-law/case-law-config-read";

import { createFtsConfigCache } from "./fts-config";

test("invalidation separates old readers from the next search configuration", async () => {
  const started = Promise.withResolvers<undefined>();
  const first = Promise.withResolvers<FtsConfigRow[]>();
  const previous = { language: "en", regconfig: "simple", useUnaccent: false };
  const current = { ...previous, regconfig: "english" };
  let reads = 0;
  const cache = createFtsConfigCache(async () => {
    reads += 1;
    if (reads === 1) {
      started.resolve(undefined);
      return await first.promise;
    }
    return [current];
  });

  const old = cache.resolveFtsConfig("en");
  await started.promise;
  cache.invalidate();
  const next = cache.resolveFtsConfig("en");
  const grouped = cache.loadFtsSearchConfigs();
  expect((await next).regconfig).toBe(current.regconfig);
  expect(await grouped).toContainEqual(
    expect.objectContaining({ regconfig: current.regconfig }),
  );
  first.resolve([previous]);
  expect((await old).regconfig).toBe(previous.regconfig);
  expect((await cache.resolveFtsConfig("en")).regconfig).toBe(
    current.regconfig,
  );
  expect(reads).toBe(3);
});
