import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import type { WebBrowserMinimum } from "../apps/web/scripts/browser-range";
import {
  checkBuild,
  readBuiltinCatalog,
  scanChunk,
  scanTargets,
  sourceOrigin,
} from "./web-browser-api-check";

// A fixed range, so the calendar moving the real one cannot change these
// results. Every API asserted below is far enough from this range that a
// compat data correction cannot move it across.
const RANGE: readonly WebBrowserMinimum[] = [
  { browser: "chrome", version: "125" },
  { browser: "edge", version: "125" },
  { browser: "firefox", version: "126" },
  { browser: "safari", version: "17.5" },
  { browser: "safari_ios", version: "17.5" },
];

const targets = scanTargets(
  readBuiltinCatalog(RANGE.map(({ browser }) => browser)),
  RANGE,
);

const apisIn = (code: string) =>
  scanChunk({ code, file: "chunk.js", map: undefined, targets }).map(
    ({ api }) => api,
  );

describe("unsupported built-in uses", () => {
  test("reports a static member newer than the range", () => {
    const findings = scanChunk({
      code: "export const e = (s) => RegExp.escape(s);",
      file: "chunk.js",
      map: undefined,
      targets,
    });
    expect(findings).toHaveLength(1);
    expect(findings[0]?.api).toBe("RegExp.escape");
    expect(findings[0]?.line).toBe(1);
    expect(findings[0]?.column).toBe(25);
    expect(findings[0]?.gaps.map(({ browser }) => browser)).toEqual([
      "chrome",
      "edge",
      "firefox",
      "safari",
      "safari_ios",
    ]);
  });

  test("reports statics through globalThis and destructuring", () => {
    expect(
      apisIn(
        "export const a = globalThis.Promise.try(f); const { escape } = RegExp; export { escape };",
      ),
    ).toEqual(["Promise.try", "RegExp.escape"]);
  });

  test("reports a global newer than the range once per use", () => {
    expect(
      apisIn(
        "export const i = Iterator.from(x); export const d = new Temporal.PlainDate(2026, 1, 1); export const s = new DisposableStack();",
      ),
    ).toEqual(["Iterator.from", "Temporal.PlainDate", "DisposableStack"]);
  });

  test("reports an unambiguous prototype method call and Owner.prototype reads", () => {
    expect(
      apisIn(
        "export const u = a.union(b); export const m = Iterator.prototype.map;",
      ),
    ).toEqual(["Set.prototype.union", "Iterator.prototype.map"]);
  });
});

describe("uses that cannot throw", () => {
  test("feature-detected uses pass", () => {
    expect(
      apisIn(
        [
          "export function a(s) { if (RegExp.escape) { return RegExp.escape(s); } return s; }",
          'export const b = (s) => typeof RegExp.escape === "function" ? RegExp.escape(s) : s;',
          "export const c = (s) => RegExp.escape?.(s) ?? s;",
          'export const d = (s) => "escape" in RegExp && RegExp.escape(s);',
          "export function e(s) { if (!RegExp.escape) return s; return RegExp.escape(s); }",
          "export const f = Promise.try ?? ((fn) => new Promise((r) => r(fn())));",
          'export const g = typeof Iterator < "u" ? Iterator : undefined;',
          'export const h = (a, b) => typeof a.union == "function" ? a.union(b) : b;',
          "RegExp.escape = (s) => s;",
          "export const i = (`toBase64` in Uint8Array.prototype ? (e) => e.toBase64() : void 0) ?? String;",
          'export function j(k) { switch (k) { case 1: if (typeof Float16Array != "function") return 0; return new Float16Array(1); } }',
          "export const T = globalThis.Temporal;",
        ].join("\n"),
      ),
    ).toEqual([]);
  });

  test("a detection guards only the API it detects", () => {
    expect(
      apisIn(
        [
          "export function a(s) { if (Promise.try) { return RegExp.escape(s); } return s; }",
          "export function b(s) { if (!RegExp.escape) { log(s); } return RegExp.escape(s); }",
          "export const c = (s) => s && RegExp.escape(s);",
        ].join("\n"),
      ),
    ).toEqual(["RegExp.escape", "RegExp.escape", "RegExp.escape"]);
  });

  test("in-range APIs pass", () => {
    expect(
      apisIn(
        "export const a = Array.from(x).at(-1); export const b = Object.groupBy(x, f); export const c = x.toSorted(); export const d = x.findLast(f);",
      ),
    ).toEqual([]);
  });

  test("reads Iterator helpers on receivers that are iterators", () => {
    expect(
      apisIn(
        "export const a = m.keys().toArray(); export const b = s.values().filter(f).map(g); export const c = Object.keys(o).map(f); export const d = list.toArray(); export const e = queue.take(1); export const f = Iterator.from(x).drop(1);",
      ),
    ).toEqual([
      "Iterator.prototype.toArray",
      // Outer call first: `.map` on the result of `.filter`.
      "Iterator.prototype.map",
      "Iterator.prototype.filter",
      "Iterator.prototype.drop",
      "Iterator.from",
    ]);
  });

  test("does not read methods whose global is itself out of range or a web API name", () => {
    // DisposableStack#use needs a DisposableStack; WebAssembly.Memory has grow.
    expect(
      apisIn("export const a = app.use(x); export const b = memory.grow(1);"),
    ).toEqual([]);
  });

  test("a method name an in-range builtin shares is not read", () => {
    // Iterator.prototype.map is newer than the range; Array.prototype.map is not.
    expect(apisIn("export const m = it.map(f).filter(g).take;")).toEqual([]);
  });

  test("a local binding that shadows a global is the bundle's own", () => {
    expect(
      apisIn(
        "const RegExp = { escape: (s) => s }; export const e = RegExp.escape(x); export function f(Iterator) { return Iterator.from(x); }",
      ),
    ).toEqual([]);
  });
});

describe("origins", () => {
  test("names the package or the repository path", () => {
    expect(
      sourceOrigin(
        "../../../node_modules/.bun/zod@4.1.0/node_modules/zod/v4/core/api.js",
      ),
    ).toBe("zod");
    expect(
      sourceOrigin(
        "../../../node_modules/.bun/@scope+pkg@1.0.0/node_modules/@scope/pkg/dist/index.js",
      ),
    ).toBe("@scope/pkg");
    expect(sourceOrigin(undefined)).toBe("unknown (no sourcemap)");
  });
});

describe("checkBuild", () => {
  let dir = "";
  beforeAll(() => {
    dir = mkdtempSync(path.join(tmpdir(), "web-browser-api-check-"));
  });
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("fails without a build", () => {
    expect(() =>
      checkBuild({
        clientDir: path.join(dir, "missing"),
        range: RANGE,
        allowlist: [],
      }),
    ).toThrow("build the web app first");
    mkdirSync(path.join(dir, "empty"));
    expect(() =>
      checkBuild({
        clientDir: path.join(dir, "empty"),
        range: RANGE,
        allowlist: [],
      }),
    ).toThrow("has no JavaScript chunks");
  });

  test("fails on a chunk that does not parse", () => {
    const client = path.join(dir, "broken");
    mkdirSync(client);
    writeFileSync(path.join(client, "a.js"), "export const = ;");
    expect(() =>
      checkBuild({ clientDir: client, range: RANGE, allowlist: [] }),
    ).toThrow("does not parse");
  });

  test("applies reviewed entries by API and origin and reports unused ones", () => {
    const client = path.join(dir, "client");
    mkdirSync(path.join(client, "assets"), { recursive: true });
    writeFileSync(
      path.join(client, "assets/vendor.js"),
      "export const a = (s) => RegExp.escape(s); export const b = Promise.try(f);",
    );
    const result = checkBuild({
      clientDir: client,
      range: RANGE,
      allowlist: [
        {
          api: "RegExp.escape",
          origin: "unknown (no sourcemap)",
          reason: "fixture",
        },
        { api: "Math.sumPrecise", origin: "some-package", reason: "fixture" },
      ],
    });
    expect(result.chunkCount).toBe(1);
    expect(result.allowed.map(({ api }) => api)).toEqual(["RegExp.escape"]);
    expect(result.findings.map(({ api, file }) => `${file} ${api}`)).toEqual([
      `${path.join("assets", "vendor.js")} Promise.try`,
    ]);
    expect(result.unusedEntries).toEqual([
      {
        entry: {
          api: "Math.sumPrecise",
          origin: "some-package",
          reason: "fixture",
        },
        inRange: false,
      },
    ]);
  });
});
