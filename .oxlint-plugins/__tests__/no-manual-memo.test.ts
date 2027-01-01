import { describe, expect, test } from "bun:test";

import { lintSingleRule } from "./lint-single-rule.ts";

const lint = async (source: string) =>
  await lintSingleRule("no-manual-memo", source);

describe("manual memoization in compiled files", () => {
  test("rejects React's memo hooks through every import form", async () => {
    expect(
      await lint(
        [
          'import React, { useMemo, useCallback as stable } from "react";',
          'import * as R from "react";',
          "const a = useMemo(() => 1, []);",
          "const b = stable(() => 1, []);",
          "const c = React.useMemo(() => 1, []);",
          "const d = R.useCallback(() => 1, []);",
        ].join("\n"),
      ),
    ).toEqual([3, 4, 5, 6]);
  });

  test("direct dependencies of sync effects and imperative handles keep a visible memo", async () => {
    expect(
      await lint(
        [
          'import { useMemo, useCallback, useImperativeHandle } from "react";',
          'import { useExternalSyncEffect as sync, useLayoutSyncEffect } from "@stll/ui/effects";',
          'import { useExternalSyncEffect } from "./other";',
          "const save = useCallback(() => persist(), []);",
          "const data = useMemo(() => compute(), []);",
          "sync(() => save(), [save]);",
          "useLayoutSyncEffect(() => draw(data), [data]);",
          "const other = useMemo(() => compute(), []);",
          "useExternalSyncEffect(() => draw(other), [other]);",
          "const shadowed = useMemo(() => compute(), []);",
          "function local(sync) { sync(() => draw(shadowed), [shadowed]); }",
          "const unrelated = useCallback(() => persist(), []);",
          "function nested(unrelated) { sync(() => unrelated(), [unrelated]); }",
          "const nestedValue = useMemo(() => compute(), []);",
          "sync(() => draw(nestedValue.id), [nestedValue.id]);",
          "const memoOnly = useMemo(() => compute(), []);",
          "const derived = useMemo(() => transform(memoOnly), [memoOnly]);",
          "sync(() => draw(derived), [derived]);",
          "const focus = useCallback(() => select(), []);",
          "useImperativeHandle(ref, () => ({focus}), [focus]);",
          "const stray = useCallback(() => select(), []);",
          "useImperativeHandle(ref, [stray]);",
        ].join("\n"),
      ),
    ).toEqual([8, 10, 12, 14, 16, 21]);
  });

  test("recognizes wrapped memos and direct namespace consumers without following aliases", async () => {
    expect(
      await lint(
        [
          'import React, { useCallback } from "react";',
          'import * as R from "react";',
          'import * as Effects from "@stll/ui/effects";',
          "const focus = useCallback(() => select(), []) satisfies Handler;",
          "React.useImperativeHandle(ref, () => ({focus}), [focus]);",
          "const save = useCallback(() => persist(), []);",
          "R.useImperativeHandle(ref, () => ({save}), [save] as const);",
          "const draw = useCallback(() => paint(), []);",
          "Effects.useLayoutSyncEffect(() => draw(), [draw]);",
          "const local = useCallback(() => select(), []);",
          "function shadow(React) { React.useImperativeHandle(ref, () => ({local}), [local]); }",
          "const indirect = useCallback(() => select(), []);",
          "const alias = R;",
          "alias.useImperativeHandle(ref, () => ({indirect}), [indirect]);",
        ].join("\n"),
      ),
    ).toEqual([10, 12]);
  });

  test("rejects memo directives in functions and modules", async () => {
    expect(
      await lint(
        [
          '"use no forget";',
          "export function A() {",
          '  "use memo";',
          "  return null;",
          "}",
          "export const B = () => {",
          '  "use no memo";',
          "  return null;",
          "};",
        ].join("\n"),
      ),
    ).toEqual([1, 3, 7]);
  });

  test("accepts plain values, other modules' hooks, and directive-like strings", async () => {
    expect(
      await lint(
        [
          'import { useMemo } from "./local-memo";',
          "const useCallback = (fn: () => void) => fn;",
          "const a = useMemo(() => 1, []);",
          "const b = useCallback(() => undefined);",
          "const c = [1, 2].toSorted();",
          'const label = "use memo";',
          "export function C() {",
          '  consume("use no memo");',
          "  return null;",
          "}",
          "declare const consume: (value: unknown) => void;",
        ].join("\n"),
      ),
    ).toEqual([]);
  });
});
