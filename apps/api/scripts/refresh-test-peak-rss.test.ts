import { expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { refreshTestPeakRss } from "./refresh-test-peak-rss";
import {
  readTestRssTable,
  type TestRssShard,
  type TestRssTable,
} from "./test-batch-plan";

const FIRST = "scripts/first.test.ts";
const SECOND = "src/second.test.tsx";
const ENVIRONMENT = {
  os: "linux",
  arch: "x64",
  bunVersion: "1.3.0",
  runnerImage: "ubuntu24:20261001",
};
const SOURCE = { runId: "123", job: "measure-1" };
const MEASURED_AT = "2026-10-04T03:10:00.000Z";
const LATER_MEASURED_AT = "2026-10-04T03:40:00.000Z";
const ONLY_SHARD = { index: 1, count: 1 };
const EARLIER_SOURCE = { runId: "100", job: "measure-1" };
/** The report of a run that measured every file it owned, passing. */
const NOTHING_KEPT = {
  keptFiles: [],
  raisedFiles: [],
  failedFiles: [],
  incompleteShards: [],
};
const EARLIER_MEASURED_AT = "2026-09-27T03:10:00.000Z";
/** The committed table of an earlier run, one row per file and peak. */
const previous = (peaks: Readonly<Record<string, number>>) => ({
  measuredAt: EARLIER_MEASURED_AT,
  files: Object.fromEntries(
    Object.entries(peaks).map(([file, peakMb]) => [
      file,
      { peakMb, baselineMb: 30, source: EARLIER_SOURCE },
    ]),
  ),
});
const measurement = (file = FIRST, peakMb = 42, exitCode = 0) => ({
  file,
  peakMb,
  exitCode,
});
type ArtifactOptions = {
  measurements?: ReturnType<typeof measurement>[];
  baselineMb?: number;
  source?: typeof SOURCE;
  measuredAt?: string;
  shard?: TestRssShard;
  plannedFiles?: number;
};
const artifact = ({
  measurements = [measurement()],
  baselineMb = 30,
  source = SOURCE,
  measuredAt = MEASURED_AT,
  shard = ONLY_SHARD,
  plannedFiles = measurements.length,
}: ArtifactOptions = {}) => ({
  version: 3,
  environment: ENVIRONMENT,
  source,
  measuredAt,
  shard,
  plannedFiles,
  baselineMb,
  measurements,
});
const fixture = () => {
  const directory = mkdtempSync(path.join(tmpdir(), "test-rss-refresh-"));
  const apiRoot = path.join(directory, "api");
  const artifactDirectory = path.join(directory, "artifacts");
  mkdirSync(path.join(apiRoot, "scripts"), { recursive: true });
  mkdirSync(path.join(apiRoot, "src"), { recursive: true });
  mkdirSync(path.join(artifactDirectory, "shard"), { recursive: true });
  writeFileSync(path.join(apiRoot, FIRST), "");
  writeFileSync(path.join(apiRoot, SECOND), "");
  const receipt = (name: string, payload: unknown) =>
    writeFileSync(path.join(artifactDirectory, name), JSON.stringify(payload));
  const refresh = (previousTable?: ReturnType<typeof previous>) =>
    refreshTestPeakRss({
      artifactDirectory,
      apiRoot,
      ...(previousTable === undefined ? {} : { previous: previousTable }),
    });
  const clean = () => rmSync(directory, { recursive: true, force: true });
  return { artifactDirectory, apiRoot, receipt, refresh, clean };
};

test("refresh preserves per-shard baselines and provenance in stable sorted bytes", () => {
  const f = fixture();
  try {
    const secondSource = { runId: "123", job: "measure-2" };
    const firstArtifact = artifact({
      baselineMb: 50,
      shard: { index: 1, count: 2 },
    });
    const secondArtifact = artifact({
      measurements: [measurement(SECOND, 99.5)],
      source: secondSource,
      measuredAt: LATER_MEASURED_AT,
      shard: { index: 2, count: 2 },
    });
    const table = {
      environment: ENVIRONMENT,
      measuredAt: LATER_MEASURED_AT,
      baselineMb: 50,
      files: {
        [FIRST]: { peakMb: 42, baselineMb: 50, source: SOURCE },
        [SECOND]: { peakMb: 99.5, baselineMb: 30, source: secondSource },
      },
    } as const satisfies TestRssTable;
    const expected = `${JSON.stringify(table, null, 2)}\n`;
    f.receipt("z.json", secondArtifact);
    f.receipt("shard/a.json", firstArtifact);
    expect(f.refresh().content).toBe(expected);
    // A peak below its own empty-process baseline is valid measurement noise.
    f.receipt("z.json", firstArtifact);
    f.receipt("shard/a.json", secondArtifact);
    expect(f.refresh().content).toBe(expected);
    expect(f.refresh().changes).toEqual({
      newFiles: [FIRST, SECOND],
      ...NOTHING_KEPT,
      unmeasuredFiles: [],
      removedFiles: [],
      biggestRelativeChange: undefined,
    });
  } finally {
    f.clean();
  }
});

test("a complete run refreshes a tree that moved on since it was measured", () => {
  const f = fixture();
  try {
    writeFileSync(path.join(f.apiRoot, "src/added.test.ts"), "");
    f.receipt(
      "a.json",
      artifact({
        measurements: [
          measurement(FIRST, 42),
          measurement("src/deleted.test.ts", 70),
          measurement(SECOND, 99.5),
        ],
      }),
    );
    const refreshed = f.refresh();
    expect(Object.keys(JSON.parse(refreshed.content).files)).toEqual([
      FIRST,
      SECOND,
    ]);
    expect(refreshed.changes).toEqual({
      newFiles: [FIRST, SECOND],
      ...NOTHING_KEPT,
      unmeasuredFiles: ["src/added.test.ts"],
      removedFiles: ["src/deleted.test.ts"],
      biggestRelativeChange: undefined,
    });
  } finally {
    f.clean();
  }
});

test("refresh reports the largest relative magnitude and identifies new files", () => {
  const f = fixture();
  try {
    f.receipt(
      "a.json",
      artifact({
        measurements: [measurement(FIRST, 42), measurement(SECOND, 99.5)],
      }),
    );
    expect(f.refresh(previous({ [FIRST]: 21, [SECOND]: 199 })).changes).toEqual(
      {
        newFiles: [],
        ...NOTHING_KEPT,
        unmeasuredFiles: [],
        removedFiles: [],
        biggestRelativeChange: {
          file: FIRST,
          previousPeakMb: 21,
          peakMb: 42,
          relativeChange: 1,
        },
      },
    );
    expect(f.refresh(previous({ [FIRST]: 84 })).changes).toEqual({
      newFiles: [SECOND],
      ...NOTHING_KEPT,
      unmeasuredFiles: [],
      removedFiles: [],
      biggestRelativeChange: {
        file: FIRST,
        previousPeakMb: 84,
        peakMb: 42,
        relativeChange: -0.5,
      },
    });
    expect(() => f.refresh(previous({ [FIRST]: 0 }))).toThrow(
      "Invalid previous peak RSS",
    );
  } finally {
    f.clean();
  }
});

test.each(
  [
    null,
    [],
    {},
    { ...artifact(), version: 2 },
    { ...artifact(), measurements: "invalid" },
    { ...artifact(), measurements: [null] },
  ].map((payload) => ({ payload })),
)("invalid or empty receipt %j is refused", ({ payload }) => {
  const f = fixture();
  try {
    f.receipt("a.json", payload);
    expect(() => f.refresh()).toThrow(/Invalid measurement/u);
  } finally {
    f.clean();
  }
});

test.each([
  null,
  {},
  { index: 0, count: 1 },
  { index: 2, count: 1 },
  { index: 1.5, count: 2 },
  { index: "1", count: 1 },
])("invalid shard %j is refused", (shard) => {
  const f = fixture();
  try {
    f.receipt("a.json", { ...artifact(), shard });
    expect(() => f.refresh()).toThrow("Invalid shard");
  } finally {
    f.clean();
  }
});

test.each([0, -1, 1.5, "1", null])(
  "invalid planned file count %s is refused",
  (plannedFiles) => {
    const f = fixture();
    try {
      f.receipt("a.json", { ...artifact(), plannedFiles });
      expect(() => f.refresh()).toThrow("Invalid planned file count");
    } finally {
      f.clean();
    }
  },
);

test.each([0, -1, Number.NaN, Infinity, "42", null])(
  "invalid peak %s is refused",
  (peakMb) => {
    const f = fixture();
    try {
      f.receipt("a.json", {
        ...artifact(),
        measurements: [{ file: FIRST, peakMb, exitCode: 0 }],
      });
      expect(() => f.refresh()).toThrow("Invalid peak RSS");
    } finally {
      f.clean();
    }
  },
);

test.each([0, -1, Number.NaN, Infinity, "30", null])(
  "invalid baseline %s is refused",
  (baselineMb) => {
    const f = fixture();
    try {
      f.receipt("a.json", { ...artifact(), baselineMb });
      expect(() => f.refresh()).toThrow("Invalid baseline RSS");
    } finally {
      f.clean();
    }
  },
);

test.each(["0", null, 1.5])("invalid exit %s is refused", (exitCode) => {
  const f = fixture();
  try {
    f.receipt("a.json", {
      ...artifact(),
      measurements: [{ file: FIRST, peakMb: 42, exitCode }],
    });
    expect(() => f.refresh()).toThrow("Invalid exit code");
  } finally {
    f.clean();
  }
});

test("a failed test keeps its previous peak while every passing file takes its new one", () => {
  const f = fixture();
  try {
    const added = "src/added.test.ts";
    const raised = "src/raised.test.ts";
    for (const file of [added, raised]) {
      writeFileSync(path.join(f.apiRoot, file), "");
    }
    f.receipt(
      "a.json",
      artifact({
        baselineMb: 25,
        measurements: [
          measurement(FIRST, 500, 1),
          measurement(SECOND, 99.5),
          measurement(added, 61, 1),
          // Stopped at its deadline above its old peak: a lower bound.
          measurement(raised, 900, 124),
          measurement("src/deleted.test.ts", 70, 1),
        ],
      }),
    );
    const earlier = previous({
      [FIRST]: 812,
      [SECOND]: 120,
      [raised]: 400,
      "src/gone.test.ts": 300,
    });
    const refreshed = f.refresh(earlier);
    const table = JSON.parse(refreshed.content);
    expect(table).toEqual({
      environment: ENVIRONMENT,
      // Kept rows are that old, so the stale-profile warning still sees them.
      measuredAt: EARLIER_MEASURED_AT,
      // The kept row's baseline still bounds the table's.
      baselineMb: 30,
      files: {
        [FIRST]: earlier.files[FIRST],
        [raised]: { peakMb: 900, baselineMb: 25, source: SOURCE },
        [SECOND]: { peakMb: 99.5, baselineMb: 25, source: SOURCE },
      },
    });
    // The planner reads the written table back without complaint.
    expect(readTestRssTable(table)).toEqual(table);
    expect(refreshed.changes).toEqual({
      newFiles: [],
      keptFiles: [FIRST],
      raisedFiles: [raised],
      unmeasuredFiles: [added],
      failedFiles: [FIRST, added, raised],
      incompleteShards: [],
      removedFiles: ["src/deleted.test.ts", "src/gone.test.ts"],
      biggestRelativeChange: {
        file: SECOND,
        previousPeakMb: 120,
        peakMb: 99.5,
        relativeChange: (99.5 - 120) / 120,
      },
    });
  } finally {
    f.clean();
  }
});

test("a run with no passing measurement writes no table", () => {
  const f = fixture();
  try {
    f.receipt(
      "a.json",
      artifact({
        measurements: [measurement(FIRST, 42, 1), measurement(SECOND, 99, 2)],
      }),
    );
    expect(() => f.refresh(previous({ [FIRST]: 812 }))).toThrow(
      "No passing measurement",
    );
    f.receipt("a.json", artifact({ measurements: [], plannedFiles: 2 }));
    expect(() => f.refresh(previous({ [FIRST]: 812 }))).toThrow(
      "No passing measurement",
    );
  } finally {
    f.clean();
  }
});

test("the command leaves the committed table untouched when no receipt arrived or none passed", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "test-rss-refresh-cli-"));
  try {
    const output = path.join(directory, "test-peak-rss.json");
    const committed = readFileSync(
      path.join(import.meta.dir, "test-peak-rss.json"),
      "utf-8",
    );
    const refreshInto = (artifacts: string) => {
      writeFileSync(output, committed);
      const run = Bun.spawnSync(
        [
          process.execPath,
          path.join(import.meta.dir, "refresh-test-peak-rss.ts"),
          artifacts,
          output,
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      expect(run.exitCode).toBe(1);
      expect(readFileSync(output, "utf-8")).toBe(committed);
      return run.stderr.toString();
    };
    // No measure job uploaded anything, so no artifact directory exists.
    const artifacts = path.join(directory, "artifacts");
    expect(refreshInto(artifacts)).toContain("No JSON measurement receipts");
    mkdirSync(artifacts);
    expect(refreshInto(artifacts)).toContain("No JSON measurement receipts");
    const failing = Object.keys(
      readTestRssTable(JSON.parse(committed)).files,
    ).at(0);
    if (failing === undefined) {
      throw new TypeError("The committed table has no rows");
    }
    writeFileSync(
      path.join(artifacts, "a.json"),
      JSON.stringify(artifact({ measurements: [measurement(failing, 42, 1)] })),
    );
    expect(refreshInto(artifacts)).toContain("No passing measurement");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test.each([
  "../scripts/first.test.ts",
  "/scripts/first.test.ts",
  "C:\\first.test.ts",
  "C:first.test.ts",
  "scripts\\first.test.ts",
  "scripts/./first.test.ts",
  "scripts//first.test.ts",
  "scripts/first\0.test.ts",
])("unsafe path %s is refused", (file) => {
  const f = fixture();
  try {
    f.receipt("a.json", artifact({ measurements: [measurement(file)] }));
    expect(() => f.refresh()).toThrow("Unsafe test path");
  } finally {
    f.clean();
  }
});

test("malformed source and environment snapshots fail closed", () => {
  const f = fixture();
  try {
    for (const source of [
      null,
      {},
      { runId: 123, job: "measure" },
      { runId: "123", job: " " },
    ]) {
      f.receipt("a.json", { ...artifact(), source });
      expect(() => f.refresh()).toThrow(/Invalid (RSS source|run id|job)/u);
    }
    for (const environment of [
      null,
      {},
      { ...ENVIRONMENT, arch: 64 },
      { ...ENVIRONMENT, runnerImage: " " },
    ]) {
      f.receipt("a.json", { ...artifact(), environment });
      expect(() => f.refresh()).toThrow(
        /Invalid (RSS environment|OS|architecture|runner image)/u,
      );
    }
    f.receipt("a.json", artifact({ shard: { index: 1, count: 2 } }));
    for (const field of ["os", "arch", "bunVersion", "runnerImage"]) {
      f.receipt("shard/b.json", {
        ...artifact({
          measurements: [measurement(SECOND)],
          shard: { index: 2, count: 2 },
        }),
        environment: { ...ENVIRONMENT, [field]: "different" },
      });
      expect(() => f.refresh()).toThrow("Mixed measurement environments");
    }
  } finally {
    f.clean();
  }
});

test.each([
  null,
  1_759_547_400_000,
  "",
  "yesterday",
  "2026-10-04",
  "2026-10-04T03:10:00Z",
  "2026-02-30T03:10:00.000Z",
])("invalid measurement time %j is refused", (measuredAt) => {
  const f = fixture();
  try {
    f.receipt("a.json", { ...artifact(), measuredAt });
    expect(() => f.refresh()).toThrow("Invalid measurement time in a.json");
  } finally {
    f.clean();
  }
});

test("a stopped or missing shard refreshes what was measured and keeps the rest", () => {
  const f = fixture();
  try {
    const earlier = previous({ [SECOND]: 120 });
    f.receipt("a.json", artifact({ plannedFiles: 2 }));
    const stopped = f.refresh(earlier);
    expect(JSON.parse(stopped.content).files).toEqual({
      [FIRST]: { peakMb: 42, baselineMb: 30, source: SOURCE },
      [SECOND]: earlier.files[SECOND],
    });
    expect(stopped.changes).toMatchObject({
      keptFiles: [SECOND],
      incompleteShards: ["1/1 measured 1 of 2 files"],
    });
    f.receipt("a.json", artifact({ shard: { index: 1, count: 3 } }));
    expect(f.refresh(earlier).changes).toMatchObject({
      keptFiles: [SECOND],
      incompleteShards: ["2/3 sent no receipt", "3/3 sent no receipt"],
    });
  } finally {
    f.clean();
  }
});

test("overfull shards and duplicates cannot replace the table", () => {
  const f = fixture();
  try {
    f.receipt(
      "a.json",
      artifact({
        measurements: [measurement(FIRST), measurement(SECOND)],
        plannedFiles: 1,
      }),
    );
    expect(() => f.refresh()).toThrow(
      "Shard 1/1 in a.json measured 2 files but planned 1",
    );
    f.receipt("a.json", artifact({ shard: { index: 1, count: 3 } }));
    f.receipt("shard/b.json", artifact({ shard: { index: 1, count: 3 } }));
    expect(() => f.refresh()).toThrow("Duplicate shard 1/3");
    f.receipt("shard/b.json", artifact({ shard: { index: 2, count: 2 } }));
    expect(() => f.refresh()).toThrow(
      "Measurement receipts disagree on the shard count: 3 and 2",
    );
    f.receipt("a.json", artifact({ shard: { index: 1, count: 2 } }));
    expect(() => f.refresh()).toThrow(`Duplicate test measurement: ${FIRST}`);
  } finally {
    f.clean();
  }
});

test("shards from different measurement runs cannot form a census", () => {
  const f = fixture();
  try {
    f.receipt(
      "a.json",
      artifact({ baselineMb: 50, shard: { index: 1, count: 2 } }),
    );
    f.receipt(
      "b.json",
      artifact({
        measurements: [measurement(SECOND, 99.5)],
        source: { runId: "456", job: "measure-2" },
        shard: { index: 2, count: 2 },
      }),
    );
    expect(() => f.refresh()).toThrow(
      "Measurement receipts come from different runs: 123 and 456",
    );
  } finally {
    f.clean();
  }
});

test("missing receipts, malformed JSON and overflowed peaks fail closed", () => {
  const f = fixture();
  try {
    expect(() => f.refresh()).toThrow("No JSON measurement receipts");
    writeFileSync(path.join(f.artifactDirectory, "a.json"), "{");
    expect(() => f.refresh()).toThrow("Invalid JSON receipt");
    const serialized = JSON.stringify(artifact()).replace(
      '"peakMb":42',
      '"peakMb":1e309',
    );
    writeFileSync(path.join(f.artifactDirectory, "a.json"), serialized);
    expect(() => f.refresh()).toThrow("Invalid peak RSS");
    rmSync(path.join(f.apiRoot, FIRST));
    rmSync(path.join(f.apiRoot, SECOND));
    expect(() => f.refresh()).toThrow("API test census is empty");
  } finally {
    f.clean();
  }
});
