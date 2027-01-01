import { expect, test } from "bun:test";

import { runFixerModule } from "./fixer-runtime.ts";
import { lintSingleRule, runSingleRule } from "./lint-single-rule";

test("rejects ambient crypto UUIDs and direct UUID package generators", async () => {
  expect(
    await lintSingleRule(
      "no-crypto-random-uuid",
      [
        'import { randomUUID as makeId } from "node:crypto";',
        "makeId();",
        "crypto.randomUUID();",
        "globalThis.crypto.randomUUID();",
        'import * as nodeCrypto from "node:crypto";',
        "nodeCrypto.randomUUID();",
        'import defaultCrypto from "crypto";',
        "defaultCrypto.randomUUID();",
        'import { randomUUID } from "crypto";',
        "randomUUID();",
        'import { v4, v7 as makeV7, v5 } from "uuid";',
        "v4(); makeV7(); v5();",
        'import * as uuid from "uuid";',
        "uuid.v4(); uuid.v7(); uuid.validate(value);",
        'import uuidDefault from "uuid";',
        "uuidDefault.v7();",
      ].join("\n"),
    ),
  ).toEqual([1, 2, 3, 4, 6, 8, 9, 10, 11, 11, 14, 14, 16]);
});

test("rejects UUID methods through browser receivers, aliases, parameters and literal computed names", async () => {
  expect(
    await lintSingleRule(
      "no-crypto-random-uuid",
      [
        "const browserUuid = (browser: Pick<Window, 'crypto'>) => browser.crypto.randomUUID();",
        "const parameterUuid = (source: Crypto) => source.randomUUID();",
        "const alias = browser.crypto; alias.randomUUID();",
        "browser.crypto['randomUUID']();",
        "alias[`randomUUID`]();",
        "source?.randomUUID();",
        "source.randomUUID?.();",
        "const method = 'randomUUID'; source[method]();",
        "source.randomUUIDv7();",
      ].join("\n"),
    ),
  ).toEqual([1, 2, 3, 4, 5, 6, 7]);
});

test("allows ordered Bun identifiers and runtime UUID owners", async () => {
  expect(
    await lintSingleRule(
      "no-crypto-random-uuid",
      [
        "Bun.randomUUIDv7();",
        "crypto.getRandomValues(new Uint8Array(8));",
        'import { randomBytes } from "node:crypto";',
        "randomBytes(8);",
        'import { createRandomValue, createUuid } from "@/lib/uuid";',
        "createUuid(); createRandomValue();",
      ].join("\n"),
    ),
  ).toEqual([]);
});

test("autofixes ambient crypto.randomUUID() only in Bun API runtime files", async () => {
  expect(
    await runSingleRule(
      "no-crypto-random-uuid",
      [
        "const a = crypto.randomUUID();",
        "const b = globalThis.crypto.randomUUID();",
      ].join("\n"),
      { sourcePath: "apps/api/src/example.ts", fix: true },
    ),
  ).toEqual({
    lines: [],
    source: [
      "const a = Bun.randomUUIDv7();",
      "const b = Bun.randomUUIDv7();",
    ].join("\n"),
  });

  const browserSource = "const id = crypto.randomUUID();";
  expect(
    await runSingleRule("no-crypto-random-uuid", browserSource, {
      sourcePath: "apps/web/src/example.ts",
      fix: true,
    }),
  ).toEqual({ lines: [1], source: browserSource });

  const nonAmbient = [
    "const fn = (crypto: Crypto) => crypto.randomUUID();",
    "const opt = crypto?.randomUUID();",
  ].join("\n");
  expect(
    await runSingleRule("no-crypto-random-uuid", nonAmbient, {
      sourcePath: "apps/api/src/example.ts",
      fix: true,
    }),
  ).toEqual({ lines: [1, 2], source: nonAmbient });
});

test("leaves shadowed replacements and interior comments intact", async () => {
  const source = [
    "function id(Bun: string) { return crypto.randomUUID(); }",
    "globalThis.crypto.randomUUID(/* keep */);",
    "crypto./* keep */randomUUID();",
    'export default id("shadow")[14];',
  ].join("\n");
  const refused = await runSingleRule("no-crypto-random-uuid", source, {
    sourcePath: "apps/api/src/example.ts",
    fix: true,
  });
  expect(refused).toEqual({ lines: [1, 2, 3], source });
  expect(await runFixerModule(refused.source)).toBe("4");
});

test("resolves UUID imports and destructuring through lexical bindings", async () => {
  const source = [
    'import { randomUUID as make } from "node:crypto";',
    'import * as ids from "uuid";',
    "make();",
    "function local(make, ids) { make(); ids.v4(); }",
    "const alias = ids;",
    'alias["v7"]();',
    "const { randomUUID: fresh } = crypto;",
    "const { randomUUID } = globalThis.crypto;",
    "function localCrypto(crypto) { const { randomUUID } = crypto; }",
    "const { randomUUID: unrelated } = other;",
    "let another; ({ randomUUID: another } = crypto);",
    'import type { randomUUID as Random } from "node:crypto";',
    'import { type v4 as Legacy } from "uuid";',
    "function localGlobal(globalThis) { const { randomUUID } = globalThis.crypto; }",
  ].join("\n");
  expect(await lintSingleRule("no-crypto-random-uuid", source)).toEqual([
    1, 3, 6, 7, 8, 11,
  ]);
});

test("reports detached crypto methods once at extraction and keeps unrelated reads", async () => {
  const source = [
    'import crypto from "node:crypto";',
    'import * as ns from "crypto";',
    "const { randomUUID: make } = crypto;",
    "make();",
    "const { randomUUID: other } = ns;",
    "other();",
    "const next = ns.randomUUID;",
    "next();",
    'const read = globalThis.crypto["randomUUID"];',
    "const bound = crypto.randomUUID.bind(crypto);",
    "const unrelated = thing.randomUUID;",
    "function local(crypto) { return crypto.randomUUID; }",
    "ns.randomUUID();",
  ].join("\n");
  expect(await lintSingleRule("no-crypto-random-uuid", source)).toEqual([
    3, 5, 7, 9, 10, 13,
  ]);
});

test("allows feature detection while reporting callback transfers", async () => {
  const source = [
    'import { expect as check } from "bun:test";',
    "check(globalThis.crypto.randomUUID).toBeUndefined();",
    'const supported = typeof crypto.randomUUID === "function";',
    "if (crypto.randomUUID) supportedHere();",
    "const absent = crypto.randomUUID === undefined;",
    "register(crypto.randomUUID);",
    "crypto.randomUUID && supportedHere();",
    'import * as bt from "bun:test";',
    "bt.expect(globalThis.crypto.randomUUID).toBeUndefined();",
  ].join("\n");
  expect(await lintSingleRule("no-crypto-random-uuid", source)).toEqual([6]);
});

test("the emitted API call returns a UUIDv7 and preserves the identifier format", async () => {
  const source = "export default crypto.randomUUID();";
  const fixed = await runSingleRule("no-crypto-random-uuid", source, {
    sourcePath: "apps/api/src/example.ts",
    fix: true,
  });
  expect(fixed.lines).toEqual([]);
  expect(fixed.source).not.toBe(source);
  expect(await runFixerModule(source)).toMatch(
    /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/iu,
  );
  expect(await runFixerModule(fixed.source)).toMatch(
    /^[\da-f]{8}-[\da-f]{4}-7[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/iu,
  );
});

test("follows optional chains and logical branches only as far as a feature test", async () => {
  const source = [
    "if (globalThis.crypto?.randomUUID) supported();",
    'if (typeof crypto !== "undefined" && crypto.randomUUID) supported();',
    "const absent = !globalThis.crypto?.randomUUID;",
    "const ok = (other || (available && crypto.randomUUID)) ? 1 : 0;",
    'if (typeof crypto !== "undefined" && crypto.randomUUID()) consumed();',
    "if (globalThis.crypto?.randomUUID?.()) consumed();",
    "const generate = available && globalThis.crypto?.randomUUID;",
    "register(crypto.randomUUID || fallback);",
    "if (register(globalThis.crypto?.randomUUID)) consumed();",
    "if ((available && crypto.randomUUID)()) consumed();",
  ].join("\n");
  expect(await lintSingleRule("no-crypto-random-uuid", source)).toEqual([
    5, 6, 7, 8, 9, 10,
  ]);
});
