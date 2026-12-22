import { expect, test } from "bun:test";

import { maxOf, minOf, pushEach } from "./index";

/** Past the argument limit of the engine, where a spread call throws. */
const LONG = 1_000_000;

test("pushEach appends a list longer than a call takes, in order", () => {
  const items = Array.from({ length: LONG }, (_, index) => index);
  const target = [-1];
  pushEach(target, items);
  expect(target.length).toBe(LONG + 1);
  expect(target.at(0)).toBe(-1);
  expect(items.every((item, index) => target[index + 1] === item)).toBe(true);
});

test("pushEach appends the original contents once for a shared array", () => {
  const values = [1, 2];
  pushEach(values, values);
  expect(values).toEqual([1, 2, 1, 2]);
});

test("minOf and maxOf read a list longer than a call takes", () => {
  const values = Array.from({ length: LONG }, (_, index) => index - 7);
  expect(minOf(values)).toBe(-7);
  expect(maxOf(values)).toBe(LONG - 8);
});

test("minOf and maxOf give what Math.min and Math.max give", () => {
  for (const values of [
    [],
    [3],
    [2, -5, 9],
    [0, -0],
    [-0, 0],
    [1, Number.NaN, 2],
    [Infinity, -Infinity],
  ]) {
    expect(Object.is(minOf(values), Math.min(...values))).toBe(true);
    expect(Object.is(maxOf(values), Math.max(...values))).toBe(true);
  }
});

test("iterators are consumed before appending to their source", () => {
  const values = [3, 1, 2];
  pushEach(values, values.values());
  expect(values).toEqual([3, 1, 2, 3, 1, 2]);
  expect(minOf(values.values())).toBe(1);
  expect(maxOf(values.values())).toBe(3);
});
