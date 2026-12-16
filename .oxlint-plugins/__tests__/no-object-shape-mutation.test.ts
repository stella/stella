import { expect, test } from "bun:test";

import { lintSingleRule } from "./lint-single-rule.ts";

const PROD_PATH = "apps/api/src/example.ts";

test("flags Object.assign on an existing object target", async () => {
  expect(
    await lintSingleRule(
      "no-object-shape-mutation",
      [
        "const mark = (db: { id: string }) =>",
        "  Object.assign(db, { tagged: true });",
      ].join("\n"),
      { sourcePath: PROD_PATH },
    ),
  ).toEqual([2]);
});

test("flags Object.assign on a named function or a call result", async () => {
  expect(
    await lintSingleRule(
      "no-object-shape-mutation",
      [
        "const read = () => 1;",
        "export const named = Object.assign(read, { clear: () => undefined });",
        "const create = () => () => 1;",
        "export const called = Object.assign(create(), { clear: () => undefined });",
      ].join("\n"),
      { sourcePath: PROD_PATH },
    ),
  ).toEqual([2, 4]);
});

test("allows a function literal created in the call", async () => {
  expect(
    await lintSingleRule(
      "no-object-shape-mutation",
      [
        "export const arrow = Object.assign(() => 1, { clear: () => undefined });",
        "export const named = Object.assign(function read() { return 1; }, { clear: () => undefined });",
      ].join("\n"),
      { sourcePath: PROD_PATH },
    ),
  ).toEqual([]);
});

test("flags Object.setPrototypeOf and static property delete", async () => {
  expect(
    await lintSingleRule(
      "no-object-shape-mutation",
      [
        "const mutate = (obj: { token?: string }, proto: object) => {",
        "  Object.setPrototypeOf(obj, proto);",
        "  delete obj.token;",
        "};",
      ].join("\n"),
      { sourcePath: PROD_PATH },
    ),
  ).toEqual([2, 3]);
});

test("allows fresh targets, host maps, and assigning undefined", async () => {
  expect(
    await lintSingleRule(
      "no-object-shape-mutation",
      [
        "const copy = (source: { id: string }) => Object.assign({}, source);",
        "const nullProto = (source: { id: string }) => Object.assign(Object.create(null), source);",
        "const setDataset = (el: HTMLElement) => {",
        '  Object.assign(el.dataset, { open: "true" });',
        '  Object.assign(el.style, { color: "red" });',
        '  delete el.dataset["open"];',
        '  delete process.env["TMP_FLAG"];',
        "};",
        "const clearField = (obj: { token?: string | undefined }) => {",
        "  obj.token = undefined;",
        "};",
      ].join("\n"),
      { sourcePath: PROD_PATH },
    ),
  ).toEqual([]);
});

test("skips test files", async () => {
  expect(
    await lintSingleRule(
      "no-object-shape-mutation",
      "const mutate = (obj: { a?: number }) => { Object.assign(obj, { b: 1 }); delete obj.a; };",
      { sourcePath: "apps/api/src/example.test.ts" },
    ),
  ).toEqual([]);
});
