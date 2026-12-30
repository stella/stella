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
import { fileURLToPath } from "node:url";

import fixture from "./fixtures/network-baseline-selection/main-history.json" with { type: "json" };
import { HOSTED_SCAN_FACTOR } from "./script-test-timeout";

const selector = fileURLToPath(
  new URL(
    "../.github/actions/prepare-network-baseline/select-recording.sh",
    import.meta.url,
  ),
);

type RecordingRun = {
  event: string;
  head_sha: string;
  conclusion: string | null;
  created_at: string;
};

const RUNS_PER_PAGE = 100;
const RUN_CLOCK_SLACK_SECONDS = 5 * 60;

const committedAt = new Map(Object.entries(fixture.committed));
const commitTime = (sha: string): number =>
  committedAt.get(sha) ?? expect.unreachable(`no commit time for ${sha}`);
// The listing has second precision, like the API.
const listedTime = (epochSeconds: number): string =>
  new Date(epochSeconds * 1000).toISOString().replace(".000Z", "Z");

type ReplayOptions = {
  walk?: string[];
  overrides?: Record<string, unknown>;
  /** Runs that start after page 1 was read and shift every later page. */
  landed?: RecordingRun[];
  failure?: { endpoint: string; reason: string };
  malformed?: string;
  /** Leading listing reads that return no runs. */
  emptyListingReads?: number;
  selectorSource?: string;
  /** The caller found the selection older than this and looks further. */
  tooOldBefore?: number;
  /** The lists later reads of page 1 return; the last one repeats. */
  rereads?: RecordingRun[][];
};

const replay = async ({
  walk = fixture.walk,
  overrides = {},
  landed = [],
  failure,
  malformed,
  emptyListingReads = 0,
  selectorSource = readFileSync(selector, "utf-8"),
  tooOldBefore,
  rereads = [],
}: ReplayOptions = {}) => {
  const runnerPath = process.env["PATH"];
  if (typeof runnerPath !== "string") {
    expect.unreachable("selection replay requires PATH");
  }
  const base =
    walk.at(0) ?? expect.unreachable("a walk starts at the merge base");
  const directory = mkdtempSync(path.join(tmpdir(), "network-selection-"));
  const selectorPath = path.join(directory, "select-recording.sh");
  writeFileSync(selectorPath, selectorSource);
  const bin = path.join(directory, "bin");
  mkdirSync(bin);
  mkdirSync(path.join(directory, "apps/web/e2e"), { recursive: true });
  writeFileSync(
    path.join(directory, "walk"),
    walk.map((sha) => `${commitTime(sha)} ${sha}\n`).join(""),
  );
  writeFileSync(
    path.join(directory, "responses.json"),
    JSON.stringify({ ...fixture.responses, ...overrides }),
  );
  writeFileSync(path.join(directory, "landed.json"), JSON.stringify(landed));
  writeFileSync(path.join(directory, "rereads.json"), JSON.stringify(rereads));
  writeFileSync(path.join(directory, "requests"), "");
  writeFileSync(path.join(directory, "summary"), "");
  const executable = (name: string, source: string) =>
    writeFileSync(path.join(bin, name), source, { mode: 0o755 });
  executable(
    "git",
    `#!/bin/bash
[[ "$*" == "rev-list --topo-order --timestamp $base" ]] || exit 1
cat "$REPLAY_DIR/walk"
`,
  );
  executable("bun", "#!/bin/bash\nexit 0\n");
  executable(
    "sleep",
    '#!/bin/bash\nprintf "pause-%s\\n" "$1" >> "$REPLAY_DIR/requests"\n',
  );
  executable(
    "unzip",
    '#!/bin/bash\nmkdir -p "$4"\nprintf "{}" > "$4/network-baseline.json"\n',
  );
  executable(
    "gh",
    `#!/bin/bash
set -euo pipefail
endpoint=''
key=''
page=''
projection=.
previous=''
for argument in "$@"; do
  [[ "$previous" != --jq ]] || projection=$argument
  previous=$argument
  case "$argument" in
    --paginate|--slurp) echo "read one page per request" >&2; exit 1 ;;
    page=*) page=\${argument#page=} ;;
    status=*) echo "the API status filter is unreliable; select by conclusion" >&2; exit 1 ;;
    name=network-baseline-main-*) endpoint="artifacts-\${argument#name=network-baseline-main-}" ;;
    repos/*/actions/workflows/*/runs) key=record-runs ;;
    repos/*/actions/runs/*) endpoint="run-\${argument##*/}" ;;
    repos/*/actions/artifacts/*/zip) printf 'archive'; exit 0 ;;
  esac
done
[[ "$key" != record-runs ]] || endpoint="record-runs-$page"
printf '%s\n' "$endpoint" >> "$REPLAY_DIR/requests"
if [[ "$endpoint" == "\${REPLAY_FAILURE_ENDPOINT:-}" ]]; then
  printf '%s\\n' "$REPLAY_FAILURE_REASON" >&2
  exit 1
fi
if [[ "$endpoint" == "\${REPLAY_MALFORMED:-}" ]]; then
  printf 'not JSON'
  exit 0
fi
if [[ "$key" == record-runs ]]; then
  if (($(grep -c '^record-runs-' "$REPLAY_DIR/requests") <= REPLAY_EMPTY_LISTING_READS)); then
    jq -nc '{total_count: 0, workflow_runs: []}' | jq -c "$projection"
    exit
  fi
  reads=$(grep -c '^record-runs-1$' "$REPLAY_DIR/requests" || true)
  slice='
    (if $reads > 1 and ($rereads[0] | length) > 0
      then {workflow_runs: $rereads[0][[$reads - 2, ($rereads[0] | length) - 1] | min]}
      else .["record-runs"] end)
    | if (.workflow_runs | type) == "array" then
        .workflow_runs |= ((if $page > 1 then $landed[0] else [] end) + .)[($page - 1) * $size:$page * $size]
      else . end'
  jq -c --argjson page "$page" --argjson reads "$reads" --argjson size ${RUNS_PER_PAGE} --slurpfile rereads "$REPLAY_DIR/rereads.json" --slurpfile landed "$REPLAY_DIR/landed.json" "$slice | ($projection)" "$REPLAY_DIR/responses.json"
  exit
fi
jq -e --arg key "$endpoint" '.[$key] // error("unrecorded API request: " + $key)' "$REPLAY_DIR/responses.json"
`,
  );
  try {
    const child = Bun.spawn(
      [
        "bash",
        "-c",
        'set -euo pipefail; source "$SELECTOR"; [[ -z "$TOO_OLD_BEFORE" ]] || find_unlisted_recording "$TOO_OLD_BEFORE"; printf "selected=%s recorded=%s\\n" "$recorded_source" "$recorded"',
      ],
      {
        cwd: directory,
        stdout: "pipe",
        stderr: "pipe",
        env: {
          ...process.env,
          PATH: `${bin}:${runnerPath}`,
          SELECTOR: selectorPath,
          REPLAY_DIR: directory,
          REPLAY_FAILURE_ENDPOINT: failure?.endpoint ?? "",
          REPLAY_FAILURE_REASON: failure?.reason ?? "",
          REPLAY_MALFORMED: malformed ?? "",
          REPLAY_EMPTY_LISTING_READS: String(emptyListingReads),
          TOO_OLD_BEFORE: tooOldBefore === undefined ? "" : `${tooOldBefore}`,
          REPOSITORY: "stella/stella",
          RUNNER_TEMP: directory,
          EMPTY_LISTING_DELAY_SECONDS: "0",
          GITHUB_STEP_SUMMARY: path.join(directory, "summary"),
          gh_retry_script: path.join(bin, "gh"),
          base,
        },
      },
    );
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      child.stdout.text(),
      child.stderr.text(),
    ]);
    const requests = readFileSync(path.join(directory, "requests"), "utf-8")
      .split("\n")
      .filter(Boolean);
    return {
      requests,
      pages: requests.filter((request) => request.startsWith("record-runs-")),
      code,
      stdout,
      stderr,
      summary: readFileSync(path.join(directory, "summary"), "utf-8"),
    };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
};

test("recorded main history selects the newest delivered ancestor and explains every visited commit", async () => {
  expect(fixture.walk.at(-1)?.startsWith("6502b4e")).toBe(true);
  const result = await replay();
  expect(result.code).toBe(0);
  expect(result.stdout).toContain(`selected=${fixture.expected} recorded=true`);
  for (const sha of fixture.walk.slice(
    0,
    fixture.walk.indexOf(fixture.expected) + 1,
  )) {
    expect(result.stderr).toContain(sha);
    expect(result.summary).toContain(sha);
  }
  expect(result.stderr).toContain("artifact=2016");
});

for (const endpoint of [
  `artifacts-${fixture.base}`,
  "record-runs-1",
  "run-1112",
]) {
  test(`API errors terminate selection with the reason: ${endpoint}`, async () => {
    const result = await replay({
      failure: { endpoint, reason: "GitHub API unavailable (503)" },
    });
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("GitHub API unavailable (503)");
    expect(result.summary).toContain("GitHub API unavailable (503)");
    expect(result.summary).not.toContain("committed bootstrap");
  });
  test(`malformed API responses terminate selection visibly: ${endpoint}`, async () => {
    const result = await replay({ malformed: endpoint });
    expect(result.code).not.toBe(0);
    expect(result.stderr).toMatch(/ERROR|invalid|unparsable/iu);
    expect(result.summary).toMatch(/ERROR|invalid|unparsable/iu);
    expect(result.summary).not.toContain("committed bootstrap");
  });
}

const deliveredRun = fixture.responses["run-1112"];

type RecordingRunOptions = Partial<RecordingRun> & { head_sha: string };

// By default a run starts a minute after the commit it records.
const recordingRun = (run: RecordingRunOptions): RecordingRun => ({
  event: "workflow_dispatch",
  conclusion: "success",
  created_at: listedTime(commitTime(run.head_sha) + 60),
  ...run,
});

const listing = (runs: RecordingRun[]) => ({
  "record-runs": { total_count: runs.length, workflow_runs: runs },
});

const noArtifacts = { total_count: 0, artifacts: [] };

/** The accepted recording of one commit, as the API reports it. */
const delivered = (sha: string) => ({
  [`artifacts-${sha}`]: {
    total_count: 1,
    artifacts: [
      {
        id: 2016,
        name: `network-baseline-main-${sha}`,
        expired: false,
        workflow_run: { id: 1112 },
      },
    ],
  },
});
for (const change of [
  {
    path: ".github/workflows/ci.yml",
    event: "pull_request",
    head_branch: "feature",
  },
  { path: ".github/workflows/ci.yml" },
  { event: "pull_request" },
  { conclusion: "failure" },
  { head_branch: "feature" },
  { head_repository: { full_name: "other/repository" } },
]) {
  test(`untrusted artifact is skipped with a verdict: ${JSON.stringify(change)}`, async () => {
    const result = await replay({
      walk: fixture.walk.slice(0, fixture.walk.indexOf(fixture.expected) + 1),
      overrides: { "run-1112": { ...deliveredRun, ...change } },
    });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("recorded=false");
    expect(result.stderr).toContain("artifact=2016");
    expect(result.stderr).toMatch(/reject|skip|untrusted/iu);
    expect(result.summary).toContain("committed bootstrap");
  });
}

test("an empty recording list retains the committed bootstrap with an explicit message", async () => {
  const result = await replay({
    walk: fixture.walk.slice(0, 3),
    overrides: { "record-runs": { total_count: 0, workflow_runs: [] } },
  });
  expect(result.code).toBe(0);
  expect(result.stdout).toContain("selected= recorded=false");
  expect(result.summary).toContain(
    `committed bootstrap at merge base ${fixture.base} (recording unavailable)`,
  );
  expect(result.pages).toEqual(
    Array.from({ length: 4 }, () => "record-runs-1"),
  );
});

test("an empty first page is read again before the listing counts as empty", async () => {
  for (const emptyListingReads of [1, 3]) {
    const result = await replay({ emptyListingReads });
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain(
      `selected=${fixture.expected} recorded=true`,
    );
    expect(result.pages).toHaveLength(emptyListingReads + 1);
  }
});

for (const [endpoint, response] of [
  [
    `artifacts-${fixture.base}`,
    { total_count: 1, artifacts: [{ id: "wrong type" }] },
  ],
  [
    "record-runs",
    { workflow_runs: [{ event: "schedule", head_sha: "invalid" }] },
  ],
  ["record-runs", { message: "Not found" }],
  ["record-runs", { workflow_runs: {} }],
  [
    "record-runs",
    {
      workflow_runs: [
        {
          event: "schedule",
          head_sha: fixture.expected,
          conclusion: "success",
          created_at: "yesterday",
        },
      ],
    },
  ],
  ["run-1112", { ...deliveredRun, head_repository: null }],
] as const) {
  test(`well-formed JSON with an invalid API shape fails: ${endpoint} ${JSON.stringify(response).slice(0, 80)}`, async () => {
    const result = await replay({ overrides: { [endpoint]: response } });
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("unparsable");
    expect(result.summary).not.toContain("committed bootstrap");
  });
}

for (const event of ["schedule", "workflow_dispatch"]) {
  test(`a successful main ${event} run can publish directly through reusable delivery`, async () => {
    const result = await replay({
      overrides: {
        "run-1112": {
          ...deliveredRun,
          path: ".github/workflows/network-baseline-record.yml",
          event,
          head_sha: fixture.expected,
        },
      },
    });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain(
      `selected=${fixture.expected} recorded=true`,
    );
  });
}

test("only a successful recording run makes its commit a candidate", async () => {
  const runs = { total_count: 1, workflow_runs: [] as unknown[] };
  for (const conclusion of ["failure", "cancelled", null]) {
    runs.workflow_runs = [
      recordingRun({ head_sha: fixture.expected, conclusion }),
    ];
    const result = await replay({ overrides: { "record-runs": runs } });
    expect(result.code, String(conclusion)).toBe(0);
    expect(result.stdout, String(conclusion)).toContain("recorded=false");
    expect(result.summary, String(conclusion)).toContain(
      `candidate=${fixture.expected} artifacts=not-queried verdict=no-successful-record-run`,
    );
  }
});

test("a successful recording behind a full page of unsuccessful runs is found", async () => {
  const failed = Array.from({ length: RUNS_PER_PAGE }, () =>
    recordingRun({ head_sha: fixture.base, conclusion: "failure" }),
  );
  const result = await replay({
    overrides: listing([
      ...failed,
      recordingRun({ head_sha: fixture.expected, event: "push" }),
    ]),
  });
  expect(result.code).toBe(0);
  expect(result.stdout).toContain(`selected=${fixture.expected} recorded=true`);
  expect(result.pages).toEqual(["record-runs-1", "record-runs-2"]);
});

test("a recording artifact cannot claim a different main commit", async () => {
  const result = await replay({
    walk: fixture.walk.slice(0, fixture.walk.indexOf(fixture.expected) + 1),
    overrides: {
      "run-1112": {
        ...deliveredRun,
        path: ".github/workflows/network-baseline-record.yml",
        event: "workflow_dispatch",
        head_sha: fixture.base,
      },
    },
  });
  expect(result.code).toBe(0);
  expect(result.stdout).toContain("recorded=false");
  expect(result.stderr).toContain("verdict=skipped");
});

test("a retained delivery from an earlier push recorder remains eligible", async () => {
  const result = await replay({
    overrides: {
      "record-runs": {
        total_count: 1,
        workflow_runs: [
          recordingRun({ head_sha: fixture.expected, event: "push" }),
        ],
      },
    },
  });
  expect(result.code).toBe(0);
  expect(result.stdout).toContain(`selected=${fixture.expected} recorded=true`);
});

test("removing recorder source identity admits the mismatched recording", async () => {
  const original = readFileSync(selector, "utf-8");
  const mutant = original.replace(" and .head_sha == $source", "");
  expect(mutant).not.toBe(original);
  const result = await replay({
    selectorSource: mutant,
    overrides: {
      "run-1112": {
        ...deliveredRun,
        path: ".github/workflows/network-baseline-record.yml",
        event: "workflow_dispatch",
        head_sha: fixture.base,
      },
    },
  });
  expect(result.code).toBe(0);
  expect(result.stdout).toContain(`selected=${fixture.expected} recorded=true`);
});

const recordedRuns = fixture.responses["record-runs"].workflow_runs;
const selectorMutant = (from: string, to: string): string => {
  const original = readFileSync(selector, "utf-8");
  const mutant = original.replace(from, () => to);
  expect(mutant).not.toBe(original);
  return mutant;
};

// timeout: 30 selections, each a shell with a few dozen jq processes.
test("every recorded merge base selects what a complete read of the listing selects", async () => {
  const artifacts = new Map(Object.entries(fixture.responses));
  const hasRecording = (sha: string): boolean =>
    JSON.stringify(artifacts.get(`artifacts-${sha}`) ?? "").includes(
      `"network-baseline-main-${sha}"`,
    );
  const successful = new Set(
    recordedRuns
      .filter(({ conclusion }) => conclusion === "success")
      .map(({ head_sha }) => head_sha),
  );
  const pages = new Set<number>();
  // Full pages of failed runs spread the recorded history over many pages.
  const spread = recordedRuns.flatMap((run, index) => [
    ...Array.from({ length: index % 5 === 4 ? RUNS_PER_PAGE : 0 }, () => ({
      ...run,
      conclusion: "failure",
    })),
    run,
  ]);
  for (let index = 0; index < fixture.walk.length; index += 14) {
    const walk = fixture.walk.slice(index);
    const [base = "", ...ancestors] = walk;
    const expected = hasRecording(base)
      ? base
      : ancestors.find((sha) => successful.has(sha) && hasRecording(sha));
    for (const runs of [recordedRuns, spread]) {
      const result = await replay({
        walk,
        overrides: {
          [`artifacts-${base}`]:
            artifacts.get(`artifacts-${base}`) ?? noArtifacts,
          ...listing(runs),
        },
      });
      expect(result.code, result.stderr).toBe(0);
      expect(result.stdout, `merge base ${base}`).toContain(
        `selected=${expected ?? ""} recorded=${expected !== undefined}`,
      );
      pages.add(result.pages.length);
    }
  }
  expect(Math.max(...pages)).toBeGreaterThan(4);
}, 120_000);

test("page requests do not grow with the recorded history", async () => {
  const oldest = recordedRuns.at(-1) ?? expect.unreachable("recorded runs");
  // Each replay owns its directory. Run the three history sizes together
  // while keeping the selector and its read-everything control separate.
  const pagesRead = async (selectorSource?: string) =>
    Promise.all(
      [0, 1, 12].map(async (olderPages) => {
        const older = Array.from(
          { length: olderPages * RUNS_PER_PAGE },
          () => oldest,
        );
        const result = await replay({
          overrides: listing([...recordedRuns, ...older]),
          ...(selectorSource === undefined ? {} : { selectorSource }),
        });
        expect(result.code, result.stderr).toBe(0);
        expect(result.stdout).toContain(
          `selected=${fixture.expected} recorded=true`,
        );
        return result.pages.length;
      }),
    );
  expect(await pagesRead()).toEqual([1, 1, 1]);
  // Reading every page selects the same recording and only costs requests.
  const readEverything = selectorMutant(
    `[[ "$candidates" != *$'\\n'"$source"$'\\n'* && "$all_runs_read" == false ]] &&
      [[ -z "$oldest_run_read" || $((committed - RUN_CLOCK_SLACK_SECONDS)) -le "$oldest_run_read" ]]`,
    '[[ "$all_runs_read" == false ]]',
  );
  expect(await pagesRead(readEverything)).toEqual([2, 3, 14]);
});

// Three consecutive main commits; the base has no recording of its own.
const [farBase = "", nearest = "", farther = ""] = fixture.walk.slice(60, 63);
const farWalk = [farBase, nearest, farther];
const bothRecorded = {
  [`artifacts-${farBase}`]: noArtifacts,
  ...delivered(nearest),
  ...delivered(farther),
};
/** Runs of commits newer than the base, which no merge base can inherit. */
const newerRuns = (length: number, createdAt = commitTime(fixture.base)) =>
  Array.from({ length }, () =>
    recordingRun({
      head_sha: fixture.base,
      created_at: listedTime(createdAt),
    }),
  );
const stopAfterFirstPage = () =>
  selectorMutant(
    '|| $((committed - RUN_CLOCK_SLACK_SECONDS)) -le "$oldest_run_read"',
    "",
  );

test("a merge base far behind main reads past the pages of newer commits", async () => {
  const options = {
    walk: farWalk,
    overrides: {
      ...bothRecorded,
      ...listing([
        ...newerRuns(2 * RUNS_PER_PAGE + 1),
        recordingRun({ head_sha: nearest }),
        recordingRun({
          head_sha: farther,
          created_at: listedTime(
            Math.min(commitTime(farther), commitTime(nearest)) + 1,
          ),
        }),
      ]),
    },
  };
  const result = await replay(options);
  expect(result.code, result.stderr).toBe(0);
  expect(result.stdout).toContain(`selected=${nearest} recorded=true`);
  expect(result.pages).toHaveLength(3);
  const mutation = await replay({
    ...options,
    selectorSource: stopAfterFirstPage(),
  });
  expect(mutation.stdout).toContain("recorded=false");
});

test("a farther recording on an earlier page cannot displace a nearer one on the next", async () => {
  // The farther commit was recorded again, and the nearer commit's run reads
  // as created the whole clock slack before the commit itself.
  const boundary = commitTime(nearest) - RUN_CLOCK_SLACK_SECONDS;
  const options = {
    walk: farWalk,
    overrides: {
      ...bothRecorded,
      ...listing([
        ...newerRuns(RUNS_PER_PAGE - 1),
        recordingRun({ head_sha: farther, created_at: listedTime(boundary) }),
        // Created in the same second as the last run of the first page.
        recordingRun({ head_sha: nearest, created_at: listedTime(boundary) }),
      ]),
    },
  };
  const result = await replay(options);
  expect(result.code, result.stderr).toBe(0);
  expect(result.stdout).toContain(`selected=${nearest} recorded=true`);
  expect(result.pages).toEqual(["record-runs-1", "record-runs-2"]);
  for (const selectorSource of [
    stopAfterFirstPage(),
    selectorMutant(
      "RUN_CLOCK_SLACK_SECONDS=$((5 * 60))",
      "RUN_CLOCK_SLACK_SECONDS=0",
    ),
    selectorMutant(
      'SECONDS)) -le "$oldest_run_read"',
      'SECONDS)) -lt "$oldest_run_read"',
    ),
  ]) {
    expect((await replay({ ...options, selectorSource })).stdout).toContain(
      `selected=${farther} recorded=true`,
    );
  }
});

test("runs landing between page reads repeat runs and skip none", async () => {
  const runs = listing([
    ...newerRuns(RUNS_PER_PAGE),
    recordingRun({ head_sha: nearest }),
  ]);
  for (const landed of [1, RUNS_PER_PAGE - 1, RUNS_PER_PAGE + 1]) {
    const result = await replay({
      walk: farWalk,
      overrides: { ...bothRecorded, ...runs },
      landed: newerRuns(landed, commitTime(fixture.base) + 60),
    });
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout, `${landed} landed`).toContain(
      `selected=${nearest} recorded=true`,
    );
  }
});

test("a failed or malformed later page ends selection with the reason", async () => {
  const options = {
    walk: farWalk,
    overrides: {
      ...bothRecorded,
      ...listing([
        ...newerRuns(RUNS_PER_PAGE),
        recordingRun({ head_sha: nearest }),
      ]),
    },
  };
  const failed = await replay({
    ...options,
    failure: { endpoint: "record-runs-2", reason: "unavailable (502)" },
  });
  expect(failed.summary).toContain("unavailable (502)");
  const malformed = await replay({ ...options, malformed: "record-runs-2" });
  expect(malformed.summary).toContain("unparsable");
  for (const result of [failed, malformed]) {
    expect(result.code).not.toBe(0);
    expect(result.stdout).not.toContain("selected=");
    expect(result.summary).not.toContain("committed bootstrap");
    expect(result.pages).toEqual(["record-runs-1", "record-runs-2"]);
  }
});

// The list of runs is old: it names one old recording and no recent commit.
const outdatedList = (recentCount = 4) => {
  const recent = fixture.walk.slice(0, recentCount);
  const old = fixture.walk.at(-1) ?? expect.unreachable("an old commit");
  return {
    recent,
    old,
    options: {
      walk: [...recent, old],
      tooOldBefore: Math.min(...recent.map(commitTime)),
      overrides: {
        ...Object.fromEntries(
          recent.map((sha) => [`artifacts-${sha}`, noArtifacts]),
        ),
        ...delivered(old),
        ...listing([recordingRun({ head_sha: old })]),
      },
    },
  };
};
const PAUSES = ["pause-5", "pause-15", "pause-30"];
/** What was requested after the old recording had been selected. */
const furtherRequests = (requests: string[]) =>
  requests.slice(requests.indexOf("pause-5"));

test("a recording missing from every read of the list is found by its name", async () => {
  const { recent, options } = outdatedList();
  const [, newer = "", recorded = "", older = ""] = recent;
  const result = await replay({
    ...options,
    overrides: {
      ...options.overrides,
      ...delivered(recorded),
      ...delivered(older),
    },
  });
  expect(result.code, result.stderr).toBe(0);
  expect(result.stdout).toContain(`selected=${recorded} recorded=true`);
  expect(furtherRequests(result.requests)).toEqual([
    ...PAUSES.flatMap((pause) => [pause, "record-runs-1"]),
    `artifacts-${newer}`,
    `artifacts-${recorded}`,
    "run-1112",
  ]);
});

test("a list that is fresh on a later read ends the search there", async () => {
  const { recent, old, options } = outdatedList();
  const recorded = recent.at(2) ?? expect.unreachable("a recent commit");
  const stillOld = [recordingRun({ head_sha: old })];
  const result = await replay({
    ...options,
    overrides: { ...options.overrides, ...delivered(recorded) },
    rereads: [stillOld, [recordingRun({ head_sha: recorded }), ...stillOld]],
  });
  expect(result.code, result.stderr).toBe(0);
  expect(result.stdout).toContain(`selected=${recorded} recorded=true`);
  expect(furtherRequests(result.requests)).toEqual([
    "pause-5",
    "record-runs-1",
    "pause-15",
    "record-runs-1",
    `artifacts-${recorded}`,
    "run-1112",
  ]);
});

test("without a recent recording the search says what it asked for", async () => {
  const { recent, options } = outdatedList();
  const result = await replay(options);
  expect(result.code, result.stderr).toBe(0);
  expect(result.stdout).toContain("recorded=false");
  expect(result.summary).toContain(
    "read again 3 times (it may itself be old), then 3 of 3 recent main commits asked for by artifact name",
  );
  // The old commit lies before the limit, so its recording stays unused.
  expect(furtherRequests(result.requests).slice(2 * PAUSES.length)).toEqual(
    recent.slice(1).map((sha) => `artifacts-${sha}`),
  );
});

// timeout: runs the full 70-commit search through the command fixture.
test(
  "the search asks for at most 70 commits by name",
  async () => {
    const { recent, options } = outdatedList(75);
    const result = await replay(options);
    expect(result.stdout, result.stderr).toContain("recorded=false");
    expect(result.summary).toContain("70 of 74 recent main commits");
    expect(furtherRequests(result.requests).slice(2 * PAUSES.length)).toEqual(
      recent.slice(1, 71).map((sha) => `artifacts-${sha}`),
    );
  },
  1700 * HOSTED_SCAN_FACTOR,
);

test("a commit is asked for once, however often the list names it", async () => {
  const { recent, old, options } = outdatedList();
  const [, listed = ""] = recent;
  const result = await replay({
    ...options,
    rereads: [
      [recordingRun({ head_sha: listed }), recordingRun({ head_sha: old })],
    ],
  });
  expect(result.stdout, result.stderr).toContain("recorded=false");
  expect(
    result.requests.filter((request) => request === `artifacts-${listed}`),
  ).toHaveLength(1);
});

// timeout: validates the named artifact in a separate process.
test(
  "an artifact found by name passes the same checks",
  async () => {
    const { recent, options } = outdatedList();
    const [, recorded = ""] = recent;
    const search = async (run: Record<string, unknown>) =>
      await replay({
        ...options,
        overrides: {
          ...options.overrides,
          ...delivered(recorded),
          "run-1112": {
            ...deliveredRun,
            path: ".github/workflows/network-baseline-record.yml",
            event: "schedule",
            head_sha: recorded,
            ...run,
          },
        },
      });
    expect((await search({})).stdout).toContain(`selected=${recorded}`);
    for (const run of [
      { head_sha: recent.at(-1) },
      { conclusion: "failure" },
      { head_branch: "feature" },
      { path: ".github/workflows/ci.yml" },
    ]) {
      const result = await search(run);
      expect(result.stdout, JSON.stringify(run)).toContain("recorded=false");
      expect(result.stderr).toContain("verdict=skipped");
    }
  },
  1700 * HOSTED_SCAN_FACTOR,
);

test("an API error during the search stays an error", async () => {
  const { recent, options } = outdatedList();
  const [, asked = ""] = recent;
  const result = await replay({
    ...options,
    failure: {
      endpoint: `artifacts-${asked}`,
      reason: "GitHub API unavailable (503)",
    },
  });
  expect(result.code).not.toBe(0);
  expect(result.summary).toContain("GitHub API unavailable (503)");
  expect(result.stdout).not.toContain("selected=");
});

test("a page that is not newest first ends selection instead of bounding it", async () => {
  const result = await replay({
    overrides: listing(recordedRuns.toReversed()),
  });
  expect(result.code).not.toBe(0);
  expect(result.summary).toContain("not listed newest first");
  expect(result.summary).not.toContain("committed bootstrap");
});
