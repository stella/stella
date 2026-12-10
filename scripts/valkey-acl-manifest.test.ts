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
  assertChannelUse,
  renderValkeyAclManifest,
  VALKEY_ACL_MANIFEST_PATH,
} from "./valkey-acl-manifest.ts";

type ManifestEntry = { keys: string[]; channels: string[]; commands: string[] };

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
        !isStringArray(entry["channels"]) ||
        !isStringArray(entry["commands"])
      ) {
        return panic(`manifest entry ${identity} is malformed`);
      }
      return [
        identity,
        {
          keys: entry["keys"],
          channels: entry["channels"],
          commands: entry["commands"],
        },
      ];
    }),
  );
};

// Rendering reads every module the identities load, so it runs once, before
// the tests.
const rendered = renderValkeyAclManifest();

test("the committed manifest is the rendered one", () => {
  expect(
    readFileSync(
      path.join(import.meta.dirname, "..", VALKEY_ACL_MANIFEST_PATH),
      "utf-8",
    ),
  ).toBe(rendered);
});

test("each identity's commands are sorted, unique ACL command names", () => {
  for (const [identity, { commands }] of Object.entries(committed())) {
    expect(commands.length).toBeGreaterThan(0);
    expect({ identity, commands }).toEqual({
      identity,
      commands: [...new Set(commands)].toSorted(compareCodeUnit),
    });
    for (const command of commands) {
      expect(command).toMatch(/^[A-Z][A-Z-]*(?:\|[A-Z][A-Z-]*)?$/u);
    }
  }
});

test("only publishing and subscribing need a channel grant", () => {
  // Introspection and unsubscribing name no channel Valkey checks.
  for (const command of [
    "PUBSUB|NUMSUB",
    "PUBSUB|CHANNELS",
    "PUBSUB|SHARDNUMSUB",
    "UNSUBSCRIBE",
    "PUNSUBSCRIBE",
    "SUNSUBSCRIBE",
  ]) {
    expect(() => assertChannelUse("api", ["GET", command], [])).not.toThrow();
    expect(() => assertChannelUse("api", ["GET", command], ["sse:*"])).toThrow(
      'Valkey identity "api" sends no command that needs a channel grant but is granted 1 channels',
    );
  }
  for (const command of [
    "PUBLISH",
    "SPUBLISH",
    "SUBSCRIBE",
    "PSUBSCRIBE",
    "SSUBSCRIBE",
  ]) {
    expect(() =>
      assertChannelUse("api", ["PUBSUB|NUMSUB", command], ["sse:*"]),
    ).not.toThrow();
    expect(() =>
      assertChannelUse("api", ["PUBSUB|NUMSUB", command], []),
    ).toThrow(
      `Valkey identity "api" sends ${command} but is granted 0 channels`,
    );
  }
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
  expect({ keys: plane.keys, channels: plane.channels }).toEqual({
    keys: FIXED_LAYOUT_KEY_FAMILIES[
      "case-law-publisher-pacing"
    ].patterns.toSorted(compareCodeUnit),
    channels: [],
  });
  // The connection handshake, the store's memory policy check, and the
  // gate's scripts, which read the server clock and pace with PSETEX.
  expect(plane.commands).toEqual([
    "AUTH",
    "EVAL",
    "GET",
    "HELLO",
    "INFO",
    "PSETEX",
    "SELECT",
    "TIME",
  ]);
  for (const slot of ["ris-bka", "cz-ns", "a:b", "*"]) {
    for (const key of Object.values(publisherGateKeys(slot))) {
      expect({
        key,
        granted: plane.keys.some((pattern) => matchesValkeyGlob(pattern, key)),
      }).toEqual({ key, granted: true });
    }
  }
});
