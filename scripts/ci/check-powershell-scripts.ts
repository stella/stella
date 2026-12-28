import { execFileSync } from "node:child_process";
import path from "node:path";

import { panic } from "better-result";
import { repoRelativePath } from "../../packages/portable-path/src/index.ts";
import { trackedPaths } from "../../packages/scripts/src/git-tracked-paths.ts";
import { guardEnforcesLine } from "../guard-rollouts.ts";

const ROOT = path.resolve(import.meta.dirname, "../..");
const GUARD = "psscriptanalyzer";
const POWERSHELL_SCRIPT = path.join(
  ROOT,
  "scripts/ci/check-powershell-scripts.ps1",
);

type Finding = {
  ScriptName: string;
  Line: number;
  RuleName: string;
  Severity: string;
  Message: string;
};

const isFinding = (value: unknown): value is Finding =>
  typeof value === "object" &&
  value !== null &&
  "ScriptName" in value &&
  typeof value.ScriptName === "string" &&
  "Line" in value &&
  typeof value.Line === "number" &&
  Number.isInteger(value.Line) &&
  "RuleName" in value &&
  typeof value.RuleName === "string" &&
  "Severity" in value &&
  typeof value.Severity === "string" &&
  "Message" in value &&
  typeof value.Message === "string";

const trackedScripts = trackedPaths(ROOT, { pathspecs: ["*.ps1"] });
if (trackedScripts.length === 0) {
  panic("No tracked PowerShell scripts were found.");
}

const output = execFileSync(
  "pwsh",
  ["-NoProfile", "-File", POWERSHELL_SCRIPT],
  {
    cwd: ROOT,
    encoding: "utf-8",
    maxBuffer: 32 * 1024 * 1024,
  },
).trim();
const parsed: unknown = JSON.parse(output);
const values: unknown[] = Array.isArray(parsed)
  ? parsed
  : panic("PSScriptAnalyzer did not return a JSON array of findings.");
if (!values.every(isFinding)) {
  panic("PSScriptAnalyzer returned an invalid finding.");
}
const findings = values.filter(isFinding);
const enforced = findings.filter((finding) => {
  const file = repoRelativePath(ROOT, path.resolve(ROOT, finding.ScriptName));
  return guardEnforcesLine({ guard: GUARD, file, line: finding.Line });
});

for (const finding of enforced) {
  const file = repoRelativePath(ROOT, path.resolve(ROOT, finding.ScriptName));
  process.stderr.write(
    `${file}:${finding.Line}: ${finding.RuleName}: ${finding.Message}\n`,
  );
}

if (enforced.length > 0) {
  process.exitCode = 1;
} else {
  process.stdout.write(
    `PSScriptAnalyzer passed on ${trackedScripts.length} tracked scripts; ${findings.length} unchanged-line finding(s) were outside this rollout's enforcement scope.\n`,
  );
}
