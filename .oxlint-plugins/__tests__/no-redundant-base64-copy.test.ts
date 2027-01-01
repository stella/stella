import { expect, test } from "bun:test";

import { expectEquivalentFix, runFixerModule } from "./fixer-runtime.ts";
import { lintSingleRule, runSingleRule } from "./lint-single-rule.ts";

const rule = "no-redundant-base64-copy";
const sourcePath = "apps/collab/src/server.ts";

test("encodes fresh byte producers without copying or reevaluating inputs", async () => {
  const source = [
    'import { encodeStateAsUpdate as encode } from "yjs";',
    'import * as Y from "yjs";',
    'import { Buffer as B } from "node:buffer";',
    "const a = Buffer.from(new Uint8Array(32)).toBase64();",
    'const b = Buffer.from(new Uint8Array(data)).toString("base64");',
    "const c = Buffer.from(encode(nextDoc())).toBase64();",
    "const d = Buffer.from(Y.encodeStateAsUpdate(doc)).toBase64();",
    'const e = B.from(B.from("text")).toBase64();',
    "const f = Buffer.from(Buffer.alloc(16)).toBase64();",
    "const g = Buffer.from(new Uint8Array).toBase64();",
    "const h = Buffer.from(new Uint8Array(16)).toHex();",
    'const i = Buffer.from(new Uint8Array(16)).toString("hex");',
  ].join("\n");

  const expected = [
    'import { encodeStateAsUpdate as encode } from "yjs";',
    'import * as Y from "yjs";',
    'import { Buffer as B } from "node:buffer";',
    "const a = new Uint8Array(32).toBase64();",
    "const b = new Uint8Array(data).toBase64();",
    "const c = encode(nextDoc()).toBase64();",
    "const d = Y.encodeStateAsUpdate(doc).toBase64();",
    'const e = B.from("text").toBase64();',
    "const f = Buffer.alloc(16).toBase64();",
    "const g = new Uint8Array().toBase64();",
    "const h = new Uint8Array(16).toHex();",
    "const i = new Uint8Array(16).toHex();",
  ].join("\n");

  const fixed = await runSingleRule(rule, source, {
    sourcePath,
    fix: true,
  });

  expect(fixed.source).toBe(expected);
  expect(fixed.lines).toEqual([]);

  const repeated = await runSingleRule(rule, fixed.source, {
    sourcePath,
    fix: true,
  });

  expect(repeated.source).toBe(expected);
  expect(repeated.lines).toEqual([]);
});

test("recognizes the multiline collaboration snapshot encoding", async () => {
  const source = [
    'import { encodeStateAsUpdate } from "yjs";',
    "const snapshotBase64 = Buffer.from(",
    "  encodeStateAsUpdate(document),",
    ").toBase64();",
  ].join("\n");

  const fixed = await runSingleRule(rule, source, {
    sourcePath,
    fix: true,
  });

  expect(fixed.source).toBe(
    [
      'import { encodeStateAsUpdate } from "yjs";',
      "const snapshotBase64 = encodeStateAsUpdate(document).toBase64();",
    ].join("\n"),
  );
  expect(fixed.lines).toEqual([]);
});

test("leaves uncertain producers and different encoding semantics alone", async () => {
  const source = [
    'Buffer.from("text").toBase64();',
    'Buffer.from(hex, "hex").toBase64();',
    "Buffer.from(new ArrayBuffer(16)).toBase64();",
    "Buffer.from(new Uint16Array(16)).toBase64();",
    "Buffer.from(unknownBytes).toBase64();",
    "Buffer.from(...args).toBase64();",
    "Buffer.from(new Uint8Array(16)).toBase64(options);",
    'Buffer.from(new Uint8Array(16)).toString("base64", 1);',
    'Buffer.from(new Uint8Array(16)).toString("hex", 1);',
    'Buffer.from(new Uint8Array(16)).toString("base64url");',
    "Buffer.from(new Uint8Array(16))?.toBase64();",
    "Buffer.from(new Uint8Array(16)).toBase64?.();",
    'Buffer.from(new Uint8Array(16))["toBase64"]();',
    "Buffer.from(encodeStateAsUpdate(doc)).toBase64();",
    "function a(Buffer) { return Buffer.from(new Uint8Array(8)).toBase64(); }",
    "function b(Uint8Array) { return Buffer.from(new Uint8Array(8)).toBase64(); }",
    "let mutable = new Uint8Array(4);",
    "mutable = other;",
    "Buffer.from(mutable).toBase64();",
  ].join("\n");

  expect(await lintSingleRule(rule, source, { sourcePath })).toEqual([]);
});

test("reports existing byte bindings without rewriting their method dispatch", async () => {
  const source = [
    "function a(bytes: Uint8Array) { return Buffer.from(bytes).toBase64(); }",
    'function b(bytes: Buffer) { return Buffer.from(bytes).toString("base64"); }',
    "const bytes = new Uint8Array(32);",
    "Buffer.from(bytes).toBase64();",
    'const custom = Object.assign(Uint8Array.of(255), { toBase64: () => "custom" });',
    "export default [custom.toBase64(), a(custom)];",
  ].join("\n");

  const result = await runSingleRule(rule, source, {
    sourcePath,
    fix: true,
  });

  expect(result.source).toBe(source);
  expect(result.lines).toEqual([1, 2, 4]);
  expect(await runFixerModule(result.source)).toEqual(["custom", "/w=="]);
});

test("preserves comments inside the copied expression", async () => {
  const source = "Buffer.from(/* snapshot */ new Uint8Array(32)).toBase64();";

  const result = await runSingleRule(rule, source, {
    sourcePath,
    fix: true,
  });

  expect(result.source).toBe(source);
  expect(result.lines).toEqual([1]);
});

test("the emitted encoders read only the selected byte window once per call", async () => {
  await expectEquivalentFix(rule, {
    source: [
      "const data = Uint8Array.of(17, 0, 251, 255, 18);",
      "let reads = 0;",
      "function read() { reads++; return data.buffer; }",
      'const hex = Buffer.from(new Uint8Array(read(), 1, 3)).toString("hex");',
      'const base64 = Buffer.from(new Uint8Array(read(), 1, 3)).toString("base64");',
      "const empty = Buffer.from(new Uint8Array).toHex();",
      "export default { hex, base64, empty, reads };",
    ].join("\n"),
    expected: { hex: "00fbff", base64: "APv/", empty: "", reads: 2 },
    options: { sourcePath },
  });
});
