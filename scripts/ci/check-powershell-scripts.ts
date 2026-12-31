import { panic } from "better-result";
import { execFileSync } from "node:child_process";
import path from "node:path";

import { trackedPaths } from "../../packages/scripts/src/git-tracked-paths.ts";
import { guardEnforcesLine } from "../guard-rollouts.ts";

const ROOT = path.resolve(import.meta.dirname, "../..");
const GUARD = "psscriptanalyzer";
const POWERSHELL_SCRIPT = path.join(
  ROOT,
  "scripts/ci/check-powershell-scripts.ps1",
);
/** The step's retry passes it through: a finding is an answer, not an outage. */
const FINDINGS_EXIT_CODE = 3;

type Finding = {
  /** Relative to the repository, as git lists it. */
  Path: string;
  Line: number;
  RuleName: string;
  Severity: string;
  Message: string;
};

const isFinding = (value: unknown): value is Finding =>
  typeof value === "object" &&
  value !== null &&
  "Path" in value &&
  typeof value.Path === "string" &&
  "Line" in value &&
  typeof value.Line === "number" &&
  Number.isInteger(value.Line) &&
  "RuleName" in value &&
  typeof value.RuleName === "string" &&
  "Severity" in value &&
  typeof value.Severity === "string" &&
  "Message" in value &&
  typeof value.Message === "string";

type ReadFindingsOptions = {
  /** What the PowerShell script prints. */
  output: string;
  trackedScripts: readonly string[];
};

export const readFindings = ({
  output,
  trackedScripts,
}: ReadFindingsOptions): Finding[] => {
  const parsed: unknown = JSON.parse(output);
  const values: unknown[] = Array.isArray(parsed)
    ? parsed
    : panic("PSScriptAnalyzer did not return a JSON array of findings.");
  return values.map((value) => {
    if (!isFinding(value)) {
      return panic(
        `PSScriptAnalyzer returned an invalid finding: ${JSON.stringify(value)}`,
      );
    }
    // The rollout reads an unknown path as a new file, so it would enforce
    // every line of it.
    if (!trackedScripts.includes(value.Path)) {
      return panic(
        `PSScriptAnalyzer reported a script git does not track: ${value.Path}`,
      );
    }
    return value;
  });
};

export const describeFinding = ({
  Path,
  Line,
  Severity,
  RuleName,
  Message,
}: Finding): string => `${Path}:${Line}: ${Severity} ${RuleName}: ${Message}`;

if (import.meta.main) {
  const trackedScripts = trackedPaths(ROOT, { pathspecs: ["*.ps1"] });
  if (trackedScripts.length === 0) {
    panic("No tracked PowerShell scripts were found.");
  }
  const findings = readFindings({
    output: execFileSync("pwsh", ["-NoProfile", "-File", POWERSHELL_SCRIPT], {
      cwd: ROOT,
      encoding: "utf-8",
      maxBuffer: 32 * 1024 * 1024,
    }),
    trackedScripts,
  });
  const enforced = findings.filter(({ Path, Line }) =>
    guardEnforcesLine({ guard: GUARD, file: Path, line: Line }),
  );
  for (const finding of enforced) {
    process.stderr.write(`${describeFinding(finding)}\n`);
  }
  if (enforced.length > 0) {
    process.exitCode = FINDINGS_EXIT_CODE;
  } else {
    process.stdout.write(
      `PSScriptAnalyzer passed on ${trackedScripts.length} tracked scripts; ${findings.length} unchanged-line finding(s) were outside this rollout's enforcement scope.\n`,
    );
  }
}
