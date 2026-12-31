import { expect, test } from "bun:test";

import { describeFinding, readFindings } from "./check-powershell-scripts.ts";

const NESTED = "scripts/ci/test-windows-scripts.ps1";
const finding = {
  Path: NESTED,
  Line: 14,
  RuleName: "PSAvoidUsingWriteHost",
  Severity: "Warning",
  Message: "Avoid Write-Host.",
};

test("a finding names its script from the root of the repository", () => {
  const findings = readFindings({
    output: `${JSON.stringify([finding])}\r\n`,
    trackedScripts: [NESTED],
  });
  expect(findings.map(describeFinding)).toEqual([
    `${NESTED}:14: Warning PSAvoidUsingWriteHost: Avoid Write-Host.`,
  ]);
});

test("no findings is an empty list", () => {
  expect(readFindings({ output: "[]", trackedScripts: [NESTED] })).toEqual([]);
});

test.each([
  ["a bare file name", { ...finding, Path: "test-windows-scripts.ps1" }],
  ["a severity as a number", { ...finding, Severity: 1 }],
])("refuses %s", (_, value) => {
  expect(() =>
    readFindings({
      output: JSON.stringify([value]),
      trackedScripts: [NESTED],
    }),
  ).toThrow("PSScriptAnalyzer");
});
