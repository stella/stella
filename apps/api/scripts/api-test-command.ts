import { mkdirSync } from "node:fs";
import path from "node:path";

import { sha256Hex as hashSha256Hex } from "@stll/sha256/bun";

import type { ApiTestNetwork } from "../src/tests/test-network-policy";
import { API_TEST_TIMEOUT_MS } from "../src/tests/test-timeouts";
import { testRunnerFlagArity } from "./test-path-filters";

let timingSequence = 0;

type BuildApiTestCommandOptions = {
  bunExecutable: string;
  bunRuntimeArguments: readonly string[];
  /** Where the run writes its JUnit report, if it writes one. */
  junitPath?: string;
  /**
   * What the runner's `ciGateTestRunners` entry lets its tests connect to.
   * Without one, `network-guard.ts` allows the test services.
   */
  network?: ApiTestNetwork;
  testArguments: readonly string[];
  testFiles: readonly string[];
  timingsDirectory?: string;
};

const FLAGS_TERMINATOR = "--";
const INTEGER_PATTERN = /^\d+$/u;

/** The index of the `--` that ends the flags, or the length when none does.
 *  A `--` that is a flag's value (`-t --`) ends nothing. */
const flagsEnd = (args: readonly string[]): number => {
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index] ?? "";
    if (argument === FLAGS_TERMINATOR) {
      return index;
    }
    const arity = testRunnerFlagArity(argument);
    const next = args[index + 1];
    if (
      arity === "value" ||
      (arity === "optional-number" &&
        next !== undefined &&
        INTEGER_PATTERN.test(next))
    ) {
      index += 1;
    }
  }
  return args.length;
};

export const buildApiTestCommand = ({
  bunExecutable,
  bunRuntimeArguments,
  junitPath,
  network,
  testArguments,
  testFiles,
  timingsDirectory = process.env["API_TEST_TIMINGS_DIR"] ??
    path.join(import.meta.dirname, "../.cache/test-timings"),
}: BuildApiTestCommandOptions) => {
  mkdirSync(timingsDirectory, { recursive: true });
  const digest = hashSha256Hex(JSON.stringify(testFiles));
  const timingPath = path.join(
    timingsDirectory,
    `${process.pid}-${timingSequence++}-${digest}.json`,
  );
  // The report flags follow the caller's, so Bun's last reporter is JUnit,
  // and precede any `--`, after which Bun reads every argument as a path.
  const flagCount = flagsEnd(testArguments);
  return [
    bunExecutable,
    ...bunRuntimeArguments,
    "test",
    `--timeout=${API_TEST_TIMEOUT_MS}`,
    `--timings=${timingPath}`,
    "--update-timings",
    // On the command line, because a variable would let every shell and
    // workflow switch the guard off, and reach the processes tests start.
    ...(network === undefined
      ? []
      : ["--define", `API_TEST_NETWORK=${JSON.stringify(network)}`]),
    ...testArguments.slice(0, flagCount),
    ...(junitPath === undefined
      ? []
      : ["--reporter=junit", `--reporter-outfile=${junitPath}`]),
    ...testArguments.slice(flagCount),
    ...testFiles,
  ];
};
