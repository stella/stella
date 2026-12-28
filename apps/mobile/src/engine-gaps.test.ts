import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { createContext, runInContext } from "node:vm";
import * as v from "valibot";

const FILE = path.join(import.meta.dir, "engine-gaps.ts");

const HERMES_GAPS = `
  delete Array.prototype.toSorted;
  const matchAll = RegExp.prototype[Symbol.matchAll];
  Object.defineProperty(RegExp.prototype, Symbol.matchAll, {
    configurable: true,
    value(text) {
      return Array.from(matchAll.call(this, text), (match) =>
        Object.assign(match, { groups: undefined }),
      ).values();
    },
  });
`;

/** A fresh engine with the gaps Hermes has, after the script ran. */
const engine = () => {
  const context = createContext({});
  runInContext(HERMES_GAPS, context);
  runInContext(
    new Bun.Transpiler({ loader: "ts" }).transformSync(
      readFileSync(FILE, "utf-8"),
    ),
    context,
  );
  return (code: string): unknown =>
    JSON.parse(String(runInContext(`JSON.stringify(${code})`, context)));
};

describe("the language on the phone's engine", () => {
  test.each([
    ["[3, 1, 2].toSorted()", [1, 2, 3]],
    ["[10, 9, 1].toSorted()", [1, 10, 9]],
    ["[10, 9, 1].toSorted((a, b) => a - b)", [1, 9, 10]],
    ["(() => { const a = [2, 1]; a.toSorted(); return a; })()", [2, 1]],
    ["1 in [3, , 1].toSorted()", true],
    [
      "Array.prototype.toSorted.call({ length: 2, 0: 'b', 1: 'a' })",
      ["a", "b"],
    ],
    ["Object.keys(Array.prototype)", []],
    [
      "(() => { try { [].toSorted(null); } catch (e) { return e.name; } })()",
      "TypeError",
    ],
  ])("%s", (code, expected) => {
    expect(engine()(code)).toEqual(expected);
  });

  test.each([
    [
      `[..."a1b2".matchAll(/(?<digit>\\d)/gu)].map((m) => m.groups.digit)`,
      ["1", "2"],
    ],
    [
      `[..."a1b2".matchAll(/\\d/gu)].map((m) => [m[0], m.index])`,
      [
        ["1", 1],
        ["2", 3],
      ],
    ],
    [`[..."ab".matchAll(/(?:)/g)].map((m) => m.index)`, [0, 1, 2]],
    [`[..."\u{1F600}b".matchAll(/(?:)/gu)].map((m) => m.index)`, [0, 2, 3]],
    [`[..."\u{1F600}b".matchAll(/(?:)/g)].map((m) => m.index)`, [0, 1, 2, 3]],
    [
      `(() => { const p = /a/g; p.lastIndex = 1; return [[..."aaa".matchAll(p)].length, p.lastIndex]; })()`,
      [2, 1],
    ],
    [`[.../a/[Symbol.matchAll]("aaa")].length`, 1],
    [`[..."abc".matchAll(/x/g)]`, []],
    [
      `[...String.prototype.matchAll.call(123, /(?:)/gu)].map((m) => m.index)`,
      [0, 1, 2, 3],
    ],
    [
      `(() => { const all = "aa".matchAll(/a/g); return [all.next().done, all.next().done, all.next().done, all.next().done]; })()`,
      [false, false, true, true],
    ],
    [
      `(() => { let read = 0; const p = /a/g; const exec = RegExp.prototype.exec; RegExp.prototype.exec = function (t) { read += 1; return exec.call(this, t); }; "aaaa".matchAll(p).next(); RegExp.prototype.exec = exec; return read; })()`,
      1,
    ],
  ])("%s", (code, expected) => {
    expect(engine()(code)).toEqual(expected);
  });

  test("runs before every module of the bundle", () => {
    const { serializer } = v.parse(
      v.object({ serializer: v.object({ getPolyfills: v.function() }) }),
      createRequire(import.meta.url)("../metro.config.cjs"),
    );
    for (const platform of ["android", "ios"]) {
      expect(serializer.getPolyfills({ platform })).toEqual(
        expect.arrayContaining([FILE]),
      );
    }
  });
});
