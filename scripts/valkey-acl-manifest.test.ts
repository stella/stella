import { panic } from "better-result";
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

import { compareCodeUnit } from "@stll/collation";
import {
  FIXED_LAYOUT_KEY_FAMILIES,
  publisherGateKeys,
} from "@stll/redis-config/keys";
import { matchesValkeyGlob } from "@stll/redis-config/valkey-glob.test-support";

import {
  renderValkeyAclManifest,
  VALKEY_ACL_MANIFEST_PATH,
} from "./valkey-acl-manifest.ts";

type ManifestEntry = { keys: string[]; channels: string[] };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

// The committed file, read as data: what a deployment would grant.
const committed = (): Record<string, ManifestEntry> => {
  const parsed: unknown = JSON.parse(
    readFileSync(
      path.join(import.meta.dirname, "..", VALKEY_ACL_MANIFEST_PATH),
      "utf-8",
    ),
  );
  if (!isRecord(parsed)) {
    return panic("manifest is not an object");
  }
  return Object.fromEntries(
    Object.entries(parsed).map(([identity, entry]) => {
      if (
        !isRecord(entry) ||
        !isStringArray(entry["keys"]) ||
        !isStringArray(entry["channels"])
      ) {
        return panic(`manifest entry ${identity} is malformed`);
      }
      return [identity, { keys: entry["keys"], channels: entry["channels"] }];
    }),
  );
};

test("the committed manifest is the rendered one", () => {
  expect(
    readFileSync(
      path.join(import.meta.dirname, "..", VALKEY_ACL_MANIFEST_PATH),
      "utf-8",
    ),
  ).toBe(renderValkeyAclManifest());
});

test("each identity's patterns are sorted, unique and plain globs", () => {
  for (const [identity, { keys, channels }] of Object.entries(committed())) {
    expect(keys.length).toBeGreaterThan(0);
    for (const patterns of [keys, channels]) {
      expect({ identity, patterns }).toEqual({
        identity,
        patterns: [...new Set(patterns)].toSorted(compareCodeUnit),
      });
      for (const pattern of patterns) {
        expect(pattern).toMatch(/^[^\s?[\]\\]+$/u);
      }
    }
  }
});

test("the plane worker is granted the publisher gate's keys and nothing else", () => {
  const plane = committed()["plane-worker"] ?? panic("no plane-worker entry");
  expect(plane).toEqual({
    keys: FIXED_LAYOUT_KEY_FAMILIES[
      "case-law-publisher-pacing"
    ].patterns.toSorted(compareCodeUnit),
    channels: [],
  });
  for (const slot of ["ris-bka", "cz-ns", "a:b", "*"]) {
    for (const key of Object.values(publisherGateKeys(slot))) {
      expect({
        key,
        granted: plane.keys.some((pattern) => matchesValkeyGlob(pattern, key)),
      }).toEqual({ key, granted: true });
    }
  }
});
