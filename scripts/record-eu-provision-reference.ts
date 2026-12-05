import { panic } from "better-result";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as v from "valibot";

import { sha256Hex } from "@stll/sha256/node";

const BASELINE_COMMIT = "44ad33d84a1cc851ce1307826e5bafe657cae105";
const BASELINE_MODULE = "packages/legal-atlas/src/eu-provision-citations.ts";
const BASELINE_DATE = "2026-12-02";
const INPUT_PREFIX = "eu-provision-input ";
const packageRoot = fileURLToPath(
  new URL("../packages/legal-atlas/", import.meta.url),
);

const compareCodeUnits = (left: string, right: string): number => {
  if (left < right) {
    return -1;
  }
  return left > right ? 1 : 0;
};

const recordBaseline = async (): Promise<void> => {
  const [baselineModule, sourceCommit] = process.argv.slice(2);
  if (baselineModule === undefined || sourceCommit !== BASELINE_COMMIT) {
    panic(
      `Usage: bun scripts/record-eu-provision-reference.ts <baseline-module-path> ${BASELINE_COMMIT}`,
    );
  }
  const baselinePath = path.resolve(baselineModule);
  const baselineSource = Bun.spawnSync([
    "git",
    "-C",
    packageRoot,
    "show",
    `${sourceCommit}:${BASELINE_MODULE}`,
  ]);
  if (baselineSource.exitCode !== 0) {
    panic(baselineSource.stderr.toString());
  }
  if (
    (await Bun.file(baselinePath).text()) !== baselineSource.stdout.toString()
  ) {
    panic(`Use the original parser source from ${BASELINE_COMMIT}`);
  }

  const baseline: unknown = await import(pathToFileURL(baselinePath).href);
  if (
    typeof baseline !== "object" ||
    baseline === null ||
    !("locateEuProvisionCitations" in baseline) ||
    typeof baseline.locateEuProvisionCitations !== "function" ||
    !("inspectEuProvisionCitations" in baseline) ||
    typeof baseline.inspectEuProvisionCitations !== "function"
  ) {
    panic("The baseline parser must export both legacy readers");
  }
  const { locateEuProvisionCitations, inspectEuProvisionCitations } = baseline;

  const fixtures = Bun.spawnSync(
    [
      process.execPath,
      "test",
      "--preload",
      import.meta.filename,
      "./src/eu-provision-citations.test.ts",
      "./src/eu-provision-citations.matrix.test.ts",
      "./src/instrument-provision-citations.test.ts",
    ],
    {
      cwd: packageRoot,
      env: {
        ...process.env,
        PROPERTY_TEST_SEED: "20260901",
        PROPERTY_TEST_NUM_RUNS_FACTOR: "1",
        PROPERTY_TEST_PATH: "",
        PROPERTY_TEST_TIME_LIMIT_MS: "60000",
      },
      stderr: "pipe",
      stdout: "pipe",
    },
  );
  if (fixtures.exitCode !== 0) {
    panic(fixtures.stderr.toString());
  }

  const inputSchema = v.tuple([v.string(), v.nullable(v.string())]);
  const inputs = new Map<string, { text: string; citedOn: string }>();
  for (const line of fixtures.stdout.toString().split("\n")) {
    if (line.startsWith(INPUT_PREFIX)) {
      const [text, citedOn] = v.parse(
        inputSchema,
        JSON.parse(line.slice(INPUT_PREFIX.length)),
      );
      // The omitted date uses the current year. Pin that year to the source date.
      const date = citedOn ?? BASELINE_DATE;
      inputs.set(JSON.stringify([text, date]), { text, citedOn: date });
    }
  }
  if (inputs.size === 0) {
    panic("The locating tests recorded no baseline inputs");
  }

  const ordered = [...inputs.values()].toSorted(
    (left, right) =>
      compareCodeUnits(left.text, right.text) ||
      compareCodeUnits(left.citedOn, right.citedOn),
  );
  const dateIndices = new Map<string, number>();
  let previousText = "";
  const records = ordered.map(({ text, citedOn }) => {
    const located: unknown = locateEuProvisionCitations(text, { citedOn });
    const inspected: unknown = inspectEuProvisionCitations(text, { citedOn });
    if (!Array.isArray(located) || !Array.isArray(inspected)) {
      panic("Both baseline readers must return arrays");
    }
    const digest = sha256Hex(JSON.stringify([located, inspected]));
    let dateIndex = dateIndices.get(citedOn);
    if (dateIndex === undefined) {
      dateIndex = dateIndices.size;
      dateIndices.set(citedOn, dateIndex);
    }
    let prefixLength = 0;
    const limit = Math.min(previousText.length, text.length);
    while (
      prefixLength < limit &&
      previousText.at(prefixLength) === text.at(prefixLength)
    ) {
      prefixLength++;
    }
    previousText = text;
    return JSON.stringify([
      prefixLength,
      text.slice(prefixLength),
      dateIndex,
      located.length,
      inspected.length,
      digest,
    ]);
  });

  const output = new URL(
    "../packages/legal-atlas/src/__fixtures__/eu-provision-reference.json",
    import.meta.url,
  );
  await Bun.write(
    output,
    `{
  "sourceCommit": ${JSON.stringify(sourceCommit)},
  "dates": ${JSON.stringify([...dateIndices.keys()])},
  "records": [
    ${records.join(",\n    ")}
  ]
}\n`,
  );
  console.log(`Recorded ${records.length} inputs in ${fileURLToPath(output)}`);
};

if (import.meta.main) {
  await recordBaseline();
} else {
  const { setInstrumentAdditivityRecorder } =
    await import("../packages/legal-atlas/src/instrument-provision-additivity.test-support");
  setInstrumentAdditivityRecorder((text, citedOn) => {
    process.stdout.write(`${INPUT_PREFIX}${JSON.stringify([text, citedOn])}\n`);
  });
}
