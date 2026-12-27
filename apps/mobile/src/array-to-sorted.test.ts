import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { createContext, runInContext } from "node:vm";
import * as v from "valibot";

const FILE = path.join(import.meta.dir, "array-to-sorted.ts");

/** A fresh engine without the method, as Hermes is, after the script ran. */
const engine = () => {
  const context = createContext({});
  runInContext("delete Array.prototype.toSorted", context);
  runInContext(
    new Bun.Transpiler({ loader: "ts" }).transformSync(
      readFileSync(FILE, "utf-8"),
    ),
    context,
  );
  return (code: string): unknown =>
    JSON.parse(String(runInContext(`JSON.stringify(${code})`, context)));
};

describe("sorting into a new array on the phone's engine", () => {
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
