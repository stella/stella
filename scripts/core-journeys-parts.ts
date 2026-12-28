// bun scripts/core-journeys-parts.ts --jobs <dir> --artifacts <dir> --out <dir>
//
// Picks the reports that count for the verdict of a core journeys run. A
// re-run of the failed jobs leaves the green parts at an earlier attempt, so
// each part counts with the newest attempt it ran in, and with that one only:
// a part whose newest attempt left no report has none.
import { panic } from "better-result";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import nodePath from "node:path";
import { parseArgs } from "node:util";
import * as v from "valibot";

/**
 * The suites that run in parts: how the night lists the job of a part, and how
 * the names of its reports begin. GitHub puts the calling job's name before
 * that of a job in a called workflow.
 */
export const PART_SUITES = {
  journeys: {
    job: /^Journeys \(part (\d+)\)$/u,
    artifact: "core-journeys",
    folder: "first-run",
  },
  localRuns: {
    job: /^Local runs \/ Chats on the member's computer \(part (\d+)\)$/u,
    artifact: "local-run",
    folder: "local-runs",
  },
} as const;
type PartSuite = (typeof PART_SUITES)[keyof typeof PART_SUITES];

const jobsSchema = v.object({
  jobs: v.array(
    v.object({ name: v.string(), started_at: v.nullable(v.string()) }),
  ),
});

const reportPartSchema = v.object({
  part: v.number(),
  attempt: v.number(),
  report: v.picklist(["present", "missing"]),
});
export type ReportPart = v.InferOutput<typeof reportPartSchema>;

export const partsSchema = v.object({
  journeys: v.array(reportPartSchema),
  localRuns: v.array(reportPartSchema),
});
type SelectedParts = v.InferOutput<typeof partsSchema>;

type AttemptJobs = { attempt: number; response: unknown };

/**
 * The newest attempt each part ran in. GitHub may list a job that an attempt
 * did not run again; such a copy keeps the start time of the original.
 */
export const attemptsOfParts = (
  attempts: readonly AttemptJobs[],
  { job: partJob }: Pick<PartSuite, "job">,
) => {
  const parts = new Map<
    number,
    { attempt: number; startedAt: string | null }
  >();
  for (const { attempt, response } of attempts.toSorted(
    (left, right) => left.attempt - right.attempt,
  )) {
    for (const job of v.parse(jobsSchema, response).jobs) {
      const number = partJob.exec(job.name)?.at(1);
      if (number === undefined) {
        continue;
      }
      const part = Number(number);
      const known = parts.get(part);
      const copied =
        known !== undefined &&
        known.startedAt !== null &&
        known.startedAt === job.started_at;
      if (!copied) {
        parts.set(part, { attempt, startedAt: job.started_at });
      }
    }
  }
  return [...parts]
    .map(([part, { attempt }]) => ({ part, attempt }))
    .toSorted((left, right) => left.part - right.part);
};

const reportsIn = (directory: string) =>
  existsSync(directory)
    ? readdirSync(directory).filter((file) => file.endsWith(".zip"))
    : [];

type SelectReportsOptions = {
  attempts: readonly AttemptJobs[];
  artifacts: string;
  out: string;
};

/** Copies the reports that count to `out` and says where each part stands. */
export const selectReports = ({
  attempts,
  artifacts,
  out,
}: SelectReportsOptions): SelectedParts => {
  const copy = (artifact: string, folder: string) => {
    const target = nodePath.join(out, folder);
    mkdirSync(target, { recursive: true });
    const source = nodePath.join(artifacts, artifact);
    const files = reportsIn(source);
    for (const file of files) {
      copyFileSync(nodePath.join(source, file), nodePath.join(target, file));
    }
    return files.length;
  };
  const select = (suite: PartSuite) =>
    attemptsOfParts(attempts, suite).map(({ part, attempt }): ReportPart => {
      const name = `part-${String(part)}-attempt-${String(attempt)}`;
      const files = copy(`${suite.artifact}-${name}`, suite.folder);
      return { part, attempt, report: files === 0 ? "missing" : "present" };
    });
  const journeys = select(PART_SUITES.journeys);
  for (const { part, attempt, report } of journeys) {
    if (report === "present") {
      copy(
        `core-journeys-second-run-part-${String(part)}-attempt-${String(attempt)}`,
        "second-run",
      );
    }
  }
  return { journeys, localRuns: select(PART_SUITES.localRuns) };
};

const readJson = (file: string): unknown =>
  JSON.parse(readFileSync(file, "utf-8"));

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      jobs: { type: "string" },
      artifacts: { type: "string" },
      out: { type: "string" },
    },
  });
  const jobs = values.jobs ?? panic("--jobs <dir> is required");
  const out = values.out ?? panic("--out <dir> is required");
  const attempts = readdirSync(jobs).map((file) => ({
    attempt: Number(nodePath.basename(file, ".json")),
    response: readJson(nodePath.join(jobs, file)),
  }));
  mkdirSync(out, { recursive: true });
  const parts = selectReports({
    attempts,
    artifacts: values.artifacts ?? panic("--artifacts <dir> is required"),
    out,
  });
  writeFileSync(nodePath.join(out, "parts.json"), JSON.stringify(parts));
}
