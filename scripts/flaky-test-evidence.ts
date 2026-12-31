/**
 * What CI hands to the flaky-test history (scripts/flaky-test-history.ts): the
 * artifacts it reads, by name and file. Their writers use the same constants,
 * and scripts/flaky-test-evidence.test.ts binds them to the upload steps.
 */
import * as v from "valibot";

import { FULL_TEST_JOB_SHARDS } from "./api-test-shard-plan";
import { DIGEST_ARTIFACT } from "./ci-failure-digest";

export const HISTORY_WINDOW_DAYS = 7;

export const CI_WORKFLOW = "ci.yml";
/** Runs one seventh of the API test files in random order every night. */
export const RANDOM_ORDER_WORKFLOW = "api-test-memory.yml";

export type EvidenceArtifact = {
  /** The workflows that upload it. */
  readonly workflows: readonly string[];
  /** The name the upload step gives it. */
  readonly artifact: string;
  /** The file in it, or the extension of its files. */
  readonly file: string;
};

/** The failed tests and checks of a CI attempt. */
export const DIGEST_EVIDENCE = {
  workflows: [CI_WORKFLOW],
  artifact: DIGEST_ARTIFACT,
  file: `${DIGEST_ARTIFACT}.json`,
} as const satisfies EvidenceArtifact;

/** How often each repeated test failed on one commit. */
export const FLAKE_REPORT_EVIDENCE = {
  workflows: [CI_WORKFLOW, RANDOM_ORDER_WORKFLOW],
  artifact: "flake-gate-report",
  file: "flake-gate-report.json",
} as const satisfies EvidenceArtifact;

export const flakeReportFileSchema = v.object({
  results: v.array(
    v.object({
      file: v.string(),
      runs: v.number(),
      // The runs that say how each test ended; without it, all of them.
      judgedRuns: v.optional(v.number()),
      failedTests: v.record(v.string(), v.number()),
    }),
  ),
});
export type FlakeReportFile = v.InferInput<typeof flakeReportFileSchema>;

const quarantineJobs = [...FULL_TEST_JOB_SHARDS, "api-tear"] as const;

export const quarantineArtifactName = (
  shard: (typeof quarantineJobs)[number],
): string => `flaky-test-quarantine-${shard}`;

/** The outcomes of quarantined tests: one per test shard and one for queue models. */
export const QUARANTINE_EVIDENCE = quarantineJobs.map((shard) => ({
  workflows: [CI_WORKFLOW],
  artifact: quarantineArtifactName(shard),
  file: ".jsonl",
})) satisfies EvidenceArtifact[];

export const EVIDENCE_ARTIFACTS: readonly EvidenceArtifact[] = [
  DIGEST_EVIDENCE,
  FLAKE_REPORT_EVIDENCE,
  ...QUARANTINE_EVIDENCE,
];
