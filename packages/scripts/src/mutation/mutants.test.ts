import { expect, test } from "bun:test";

import { applyMutant, mutantsOf } from "./mutants";

const faultsIn = (source: string) =>
  mutantsOf("/subject.ts", source).map((mutant) => applyMutant(source, mutant));

test.each([
  ["a < b;", ["((a) <= (b));"]],
  ["a && b;", ["((a) || (b));"]],
  ["x = !a;", ["x = (a);"]],
  ["x = 5;", ["x = (5 + 1);"]],
  ["x = true;", ["x = false;"]],
  ["if (a) b();", ["if (true) b();", "if (false) b();", "if (a) ;"]],
  ["x = a ? b : c;", ["x = (b);", "x = (c);"]],
  ['x = ["a", "b"];', ['x = ["b"];', 'x = ["a"];']],
  ["x = { ...a, b };", ["x = { b };"]],
  ["await save();", [";"]],
  ["x = { ...a, };", ["x = {  };"]],
  ["x = [a, ];", ["x = [ ];"]],
  ["if (true) x = a;", ["if (false) x = a;"]],
])("%s is changed to each of %j", (source, faults) => {
  expect(faultsIn(source)).toEqual(faults);
});

test.each([
  'import { a } from "./a";',
  "type Limit = 5 | true;",
  "x = { 5: a };",
  "class A { 5 = a; }",
  "interface A { 5: string }",
  'throw new RangeError(a ? "one" : "two");',
  "x = a;",
])("nothing is changed in %s", (source) => {
  expect(faultsIn(source)).toEqual([]);
});
