import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { nativeDiagnostics, nativeRules } from "./check-bun-lint";

test("the native pass reports exactly the selected rules and parses all source extensions", () => {
  const root = mkdtempSync(path.join(tmpdir(), "bun-lint-"));
  try {
    const source = path.join(root, "example.test.tsx");
    writeFileSync(
      source,
      [
        'import {test, expect} from "bun:test";',
        'import fc from "fast-check";',
        'import {spawn} from "node:child_process";',
        'test.skip("skipped", () => {});',
        "fc.assert(fc.property(fc.integer(), n => n < Math.random()));",
        'const padding = " ".repeat(width - label.length);',
        "const nested = <button><button>hello</button></button>;",
        'const count = text.split(",").length;',
        'const child = spawn("example");',
        'const native = require("./native.node");',
        `expect(text).toMatchInlineSnapshot(\`a \${text}\`);`,
      ].join("\n"),
    );
    const clean = ["ts", "tsx", "js", "jsx", "mjs", "cjs", "mts", "cts"].map(
      (ext) => {
        const file = path.join(root, `clean.${ext}`);
        writeFileSync(
          file,
          'const label = "ok"; label.repeat(Math.max(0, width - label.length));',
        );
        return file;
      },
    );
    const findings = nativeDiagnostics(
      [source, ...clean].map((file) => path.basename(file)),
      root,
    );
    expect(findings.map(({ ruleId }) => ruleId).toSorted()).toEqual(
      nativeRules.toSorted(),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
