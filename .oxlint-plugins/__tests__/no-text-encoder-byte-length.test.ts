import { describe, expect, test } from "bun:test";

import { expectEquivalentFix, runFixerModule } from "./fixer-runtime.ts";
import { lintSingleRule, runSingleRule } from "./lint-single-rule.ts";

const rule = "no-text-encoder-byte-length";
const sourcePath = "apps/api/src/lib/chat/run-log.ts";

describe("no-text-encoder-byte-length", () => {
  test("autofixes string-proven calls idempotently", async () => {
    const source = [
      'export const a = new TextEncoder().encode("český").byteLength;',
      "export const b = () => new TextEncoder().encode(`hello world`).byteLength;",
      "export const c = (text: string) => new TextEncoder().encode(text).byteLength;",
      'const label = "fixed";',
      "export const d = new TextEncoder().encode(label).byteLength;",
    ].join("\n");

    const expected = [
      'export const a = Buffer.byteLength("český");',
      "export const b = () => Buffer.byteLength(`hello world`);",
      "export const c = (text: string) => Buffer.byteLength(text);",
      'const label = "fixed";',
      "export const d = Buffer.byteLength(label);",
    ].join("\n");

    expect(await lintSingleRule(rule, source, { sourcePath })).toEqual([
      1, 2, 3, 5,
    ]);
    const fixed = await runSingleRule(rule, source, { sourcePath, fix: true });
    expect(fixed.source).toBe(expected);
    expect(fixed.lines).toEqual([]);

    const repeated = await runSingleRule(rule, fixed.source, {
      sourcePath,
      fix: true,
    });
    expect(repeated.source).toBe(expected);
    expect(repeated.lines).toEqual([]);
  });

  test("reports non-string-proven and comment-bearing calls without unsafe autofix", async () => {
    const source = [
      "export const a = (value: string | undefined) => new TextEncoder().encode(value).byteLength;",
      "export const b = (text: string) => new TextEncoder().encode(/* keep */ text).byteLength;",
      "export const c = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).byteLength;",
    ].join("\n");

    const result = await runSingleRule(rule, source, { sourcePath, fix: true });
    expect(result.source).toBe(source);
    expect(result.lines).toEqual([1, 2, 3]);
  });

  test("never rewrites optional or reassigned values or introduces a shadowed Buffer", async () => {
    const source = [
      "const measure = (value?: string) => new TextEncoder().encode(value).byteLength;",
      'let text: string | undefined = "initial";',
      "text = undefined;",
      "const length = new TextEncoder().encode(text).byteLength;",
      'const local = (Buffer: string) => new TextEncoder().encode("ok").byteLength;',
      'export default [measure(), length, local("shadow")];',
    ].join("\n");
    const refused = await runSingleRule(rule, source, {
      sourcePath,
      fix: true,
    });
    expect(refused).toEqual({ source, lines: [1, 4, 5] });
    expect(await runFixerModule(refused.source)).toEqual([0, 0, 2]);
  });

  test("ignores preferred, empty, reused, and shadowed patterns", async () => {
    const source = [
      "export const a = (text: string) => Buffer.byteLength(text);",
      "export const b = () => new TextEncoder().encode().byteLength;",
      "export const c = (text: string) => {",
      "  const encoder = new TextEncoder();",
      "  const bytes = encoder.encode(text);",
      "  return bytes.byteLength + bytes.length;",
      "};",
      "export const d = (text: string) => {",
      "  class TextEncoder { encode(s: string) { return { byteLength: s.length }; } }",
      "  return new TextEncoder().encode(text).byteLength;",
      "};",
    ].join("\n");

    const result = await runSingleRule(rule, source, { sourcePath });
    expect(result.lines).toEqual([]);
  });

  test("the emitted byte-length expression preserves the UTF-8 corpus and evaluates once", async () => {
    await expectEquivalentFix(rule, {
      source: [
        'const cases = ["", "ascii", "Příliš žluťoučký kůň úpěl ďábelské ódy", "😀🎉👨‍👩‍👧‍👦", "lone-\\uD800-high", "lone-\\uDC00-low", "\\u0000\\u007F\\u0080\\u07FF\\u0800\\uFFFF"];',
        "for (let i = 0; i <= 0xffff; i++) cases.push(String.fromCharCode(i));",
        "for (let i = 0; i < 1024; i++) cases.push(String.fromCharCode(0xd800 + i, 0xdfff - i));",
        "let reads = 0;",
        "function read(text: string) { reads++; return text; }",
        "const encoder = new TextEncoder();",
        "const mismatches = cases.filter(value =>",
        `  new TextEncoder().encode(\`\${read(value)}\`).byteLength !== encoder.encode(value).byteLength`,
        ");",
        "export default { mismatches, reads };",
      ].join("\n"),
      expected: { mismatches: [], reads: 65_536 + 1024 + 7 },
      options: { sourcePath },
    });
  });
});
