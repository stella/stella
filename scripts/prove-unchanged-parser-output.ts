/**
 * An unchanged-output marker stands in for a parser version bump only when
 * every source it speaks for parses its fixtures identically at the guard's
 * base and this head, and the same at two clock instants. A marker for a
 * derived output (`derived-output-streams.ts`) stands in for that output's
 * version bump only when every fixture document derives it identically.
 * Anything else takes the bump.
 *
 * The parser-version guard runs before dependencies are installed and names
 * the claims; this proof parses fixtures, so it runs after installation.
 */
import {
  prefetchCommit,
  readParserVersionCheck,
  readParserVersionComparison,
  REPOSITORY_ROOT,
} from "./check-parser-versions";
import { isDerivedOutputStream } from "./derived-output-streams";
import { compareCheckouts } from "./parser-output-diff";

type ProveUnchangedOutputOptions = {
  base: string;
  head: string;
  claims: readonly string[];
};

const proveUnchangedOutput = async ({
  base,
  head,
  claims,
}: ProveUnchangedOutputOptions): Promise<string[]> => {
  if (claims.length === 0) {
    return [];
  }
  for (const ref of [base, head]) {
    const fetched = prefetchCommit(ref);
    if (fetched.type === "failed") {
      return [`cannot check out ${ref}: ${fetched.detail}`];
    }
  }
  return proofFailures(
    await compareCheckouts({
      root: REPOSITORY_ROOT,
      base,
      head,
      adapters: claims,
    }),
  );
};

/**
 * Why each claim the comparison did not prove stands unproven. A derived
 * output is named by its stream: the version to bump is its own, not a
 * parser's, and its fixtures derive rather than parse.
 */
export const proofFailures = (
  results: Awaited<ReturnType<typeof compareCheckouts>>,
): string[] =>
  results.flatMap((result) => {
    const derived = isDerivedOutputStream(result.adapter);
    const version = derived ? "its version" : "its parser version";
    if (result.status === "identical") {
      return [];
    }
    if (result.status === "uncovered") {
      return [
        derived
          ? `${result.adapter}: no fixture document derives this output, so its marker cannot be proven; bump ${version} instead`
          : `${result.adapter}: no parser fixture exercises it, so its marker cannot be proven; bump ${version} instead`,
      ];
    }
    if (result.status === "different") {
      return [
        derived
          ? `${result.adapter}: fixture ${result.fixture} derives different output at ${result.field}; bump ${version} instead of the marker`
          : `${result.adapter}: fixture ${result.fixture} differs at ${result.field}; bump ${version} instead of the marker`,
      ];
    }
    return [
      `${result.adapter}: fixture ${result.fixture} depends on the clock at ${result.field}; ${derived ? "derived" : "parsed"} output must not read the clock`,
    ];
  });

const main = async (): Promise<number> => {
  const read = readParserVersionComparison();
  if (read.type === "failed") {
    console.error(`parser-output-proof: ${read.detail}`);
    return 1;
  }
  const { base, head, before, after } = read.comparison;
  // The guard step reports the guard's own errors; this step proves claims.
  const check = readParserVersionCheck({ base: before, head: after });
  const failures = [
    ...check.unprovableClaims.map(
      (label) =>
        `${label}: no source that kept its version carries this record stream, so its marker cannot be proven; bump it instead`,
    ),
    ...(await proveUnchangedOutput({
      base,
      head,
      claims: check.unchangedClaims,
    })),
  ];
  for (const failure of failures) {
    console.error(`parser-output-proof: ${failure}`);
  }
  if (failures.length === 0) {
    console.log(
      check.unchangedClaims.length === 0
        ? "parser-output-proof: no unchanged-output marker to prove"
        : `parser-output-proof: fixtures parse identically for ${check.unchangedClaims.join(", ")}`,
    );
  }
  return failures.length === 0 ? 0 : 1;
};

if (import.meta.main) {
  process.exitCode = await main();
}
