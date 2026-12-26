import { expect, test } from "bun:test";

import { lintSingleRule } from "./lint-single-rule.ts";

const RULE = "require-finally-flag-reset";

test("rejects a flag lowered after work that can throw", async () => {
  expect(
    await lintSingleRule(
      RULE,
      [
        "let busy = false;",
        "const a = () => { busy = true; work(); busy = false; };",
        "const b = async () => { ref.current = true; const r = await save(); ref.current = false; return r; };",
        "class C { run() { this.busy = true; new Job(this); this.busy = false; } }",
        "const c = () => { busy = true; while (more()) { step(); } busy = false; };",
        "const d = async () => { busy = true; await Result.tryPromise(save); after(); busy = false; };",
        "const e = async () => { busy = true; await Result.tryPromise(make()); busy = false; };",
        "const f = () => { busy = true; try { work(); } finally { log(); } busy = false; };",
        "const h = () => { busy = true; setCount(count()); busy = false; };",
        "const g = (k) => { switch (k) { case 1: busy = true; work(); busy = false; } };",
        "const i = () => { busy = true; try { work(); } catch (error) { throw error; } busy = false; };",
        "const j = (k) => { busy = true; if (k) { throw k; } busy = false; };",
        "const l = () => { try { busy = true; work(); busy = false; } finally { other = false; } };",
        "const m = () => { try { busy = true; work(); busy = false; } finally { if (other) { busy = false; } } };",
        "const n = () => { try { on(() => { busy = true; work(); busy = false; }); } finally { busy = false; } };",
        "const o = () => { try { log(); } finally { busy = true; work(); busy = false; } };",
      ].join("\n"),
    ),
  ).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]);
});

test("allows a guarded reset, captured work, a local flag and no work", async () => {
  expect(
    await lintSingleRule(
      RULE,
      [
        "let busy = false;",
        "const a = () => { busy = true; try { work(); } finally { busy = false; } };",
        "const b = async () => { busy = true; const r = await Result.tryPromise(async () => save()); busy = false; return r; };",
        "const c = () => { busy = true; try { work(); } catch { failed = 1; } busy = false; };",
        "const d = () => { let local = false; local = true; work(); local = false; return local; };",
        "const e = () => { busy = true; const next = () => work(); busy = false; return next; };",
        "const f = () => { busy = true; work(); };",
        "const h = async () => { ref.current = true; setSaving(true); await Result.tryPromise(save); ref.current = false; };",
        "const i = () => { busy = true; Result.try(() => log()).unwrapOr(undefined); busy = false; };",
        "const g = () => { busy = true; work(); other = false; };",
        "const j = () => { try { busy = true; work(); busy = false; } finally { busy = false; } };",
        "const k = () => { try { log(); } catch { if (other) { busy = true; work(); busy = false; } } finally { busy = false; } };",
      ].join("\n"),
    ),
  ).toEqual([]);
});
