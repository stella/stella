import { $ } from "bun";
import { afterEach, expect, test } from "bun:test";
import { existsSync, lstatSync, readdirSync } from "node:fs";
import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { sha256Hex } from "@stll/sha256/bun";

const SCRIPT = path.resolve(import.meta.dir, "download-run-artifact.sh");
// Dynamic reads inspect disposable artifact fixtures, never checkout Markdown.
export const CI_MARKDOWN_READER_INPUTS = [] as const;

// The bound of an attempt that answers: far beyond any answer here.
const ANSWER_BOUND_SECONDS = 60;
// The bound of an attempt that stalls, counted from where it stalls.
const STALL_BOUND_SECONDS = 1;

// Call N of the fake runs the fixture responses/N with $dir set to the
// directory the download was asked to write into.
const FAKE_GH = `#!/usr/bin/env bash
set -euo pipefail
count=0
[[ ! -e "$FAKE_ROOT/count" ]] || count=$(cat "$FAKE_ROOT/count")
count=$((count + 1))
echo "$count" > "$FAKE_ROOT/count"
printf '%s\\n' "$*" >> "$FAKE_ROOT/calls"
dir=''
while (($# > 0)); do
  case "$1" in
    --dir) dir=$2; shift 2 ;;
    *) shift ;;
  esac
done
[[ -z "$dir" ]] || mkdir -p "$dir"
source "$FAKE_ROOT/responses/$count"
`;

// Stands in for GNU timeout, which is not part of every developer host, and
// keeps its contract for the script: the command's whole process group is
// stopped at the bound and the exit status is 124. The bound counts from the
// moment the command says that it stalls, so an attempt that answers is never
// stopped, however long the host takes to start it. With STALL_SIGNAL=none it
// counts from the start, as GNU timeout does. Stderr belongs to the command:
// some shells report a job they stopped there, so the stand-in keeps none.
const TIMEOUT_STAND_IN = `#!/usr/bin/env bash
set -u
grace=1
while (($# > 0)); do
  case "$1" in
    --kill-after=*) grace=$(echo "$1" | cut -d= -f2); shift ;;
    -k|--kill-after) grace=$2; shift 2 ;;
    --) shift; break ;;
    -*) echo "timeout stand-in: unsupported option $1" >&2; exit 125 ;;
    *) break ;;
  esac
done
seconds=$1
shift
echo "$seconds" >> "$FAKE_ROOT/bounds"
marker=$(mktemp -d)
mkfifo "$marker/pause"
if [[ "\${STALL_SIGNAL:-}" != none ]]; then
  export STALL_SIGNAL="$marker/stalls"
  mkfifo "$STALL_SIGNAL"
fi
exec 3>&2 2>/dev/null
set -m
"$@" 2>&3 3>&- &
command_pid=$!
# The watcher waits in reads of its own, never in a child that could outlive it.
(
  [[ "$STALL_SIGNAL" == none ]] || read -r _ < "$STALL_SIGNAL"
  read -r -t "$seconds" _ <> "$marker/pause"
  : > "$marker/expired"
  kill -TERM -- "-$command_pid"
  read -r -t "$grace" _ <> "$marker/pause"
  kill -KILL -- "-$command_pid"
) >/dev/null 3>&- &
watcher_pid=$!
echo "$watcher_pid" >> "$FAKE_ROOT/watchers"
wait "$command_pid"
status=$?
kill -KILL "$watcher_pid"
wait "$watcher_pid"
if [[ -e "$marker/expired" ]]; then status=124; fi
rm -rf "$marker"
exit "$status"
`;

// Skips the pauses between attempts, which are seconds long.
const SHORT_SLEEP = `#!/usr/bin/env bash
if (($1 > 30)); then exec ${Bun.which("sleep") ?? "sleep"} "$1"; fi
`;

// The real curl, sent to the local API over HTTP.
const LOCAL_CURL = `#!/usr/bin/env bash
args=()
for arg in "$@"; do
  case "$arg" in
    '=https') arg='=http' ;;
    https://api.github.com/*) arg="$FAKE_API_URL/\${arg#https://api.github.com/}" ;;
  esac
  args+=("$arg")
done
status=0
${Bun.which("curl") ?? "curl"} "\${args[@]}" || status=$?
`;

// A stalled download. It records its process id, so a test checks that the
// bound stopped the process rather than timing how long the run took.
const HANG = `[[ -z "$dir" ]] || echo partial > "$dir/partial.txt"
echo $$ > "$FAKE_ROOT/stalled-$count"
[[ "$STALL_SIGNAL" == none ]] || echo stalls > "$STALL_SIGNAL"
exec sleep 120
`;

const isRunning = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return !(
      error instanceof Error &&
      "code" in error &&
      error.code === "ESRCH"
    );
  }
};
// The artifact listing a pattern download reads first.
const list = (...names: string[]) =>
  names.map((name) => `printf '%s\\n' ${$.escape(name)}\n`).join("");
const fail = (message: string, status: number) =>
  `printf '%s\\n' ${$.escape("private trace line")} ${$.escape(`gh: ${message} (HTTP ${String(status)})`)} >&2
exit 1
`;
const write = (files: Record<string, string>) =>
  Object.entries(files)
    .map(
      ([file, content]) =>
        `target="$dir"/${$.escape(file)}; mkdir -p "\${target%/*}"; printf '%s' ${$.escape(content)} > "$target"\n`,
    )
    .join("");

type ScenarioOptions = {
  responses: string[];
  args: string[];
  existing?: Record<string, string>;
  // One bound for every attempt, or the list of their bounds.
  boundSeconds?: number | string;
  // The waits between attempts; one more attempt than waits.
  pausesSeconds?: string;
  // What stops an attempt: the stand-in, or the host's own timeout if any.
  stoppedBy?: "stand-in" | "host";
  // The API a continued download asks for the archive.
  apiUrl?: string;
  prepare?: (paths: { root: string; destination: string }) => Promise<void>;
};

const roots: string[] = [];
const servers: (() => void)[] = [];
afterEach(async () => {
  for (const stop of servers.splice(0)) {
    stop();
  }
  await Promise.all(
    roots
      .splice(0)
      .map(async (root) => rm(root, { recursive: true, force: true })),
  );
});

// Every file under a scenario directory, relative to it.
const treeOf = async (
  directory: string,
  files: readonly string[],
): Promise<Record<string, string>> => {
  const entries = await Promise.all(
    files.map(async (file) => {
      const entry = path.join(directory, file);
      const info = await lstat(entry);
      return [
        file,
        info.isSymbolicLink()
          ? `symlink:${await readlink(entry)}`
          : await readFile(entry, "utf-8"),
      ] as const;
    }),
  );
  return Object.fromEntries(entries);
};

const runScenario = async ({
  responses,
  args,
  existing,
  boundSeconds = ANSWER_BOUND_SECONDS,
  pausesSeconds = "0 0",
  stoppedBy = "stand-in",
  apiUrl,
  prepare,
}: ScenarioOptions) => {
  const root = await realpath(
    await mkdtemp(path.join(tmpdir(), "download-run-artifact-")),
  );
  roots.push(root);
  const bin = path.join(root, "bin");
  const runnerTemp = path.join(root, "runner-temp");
  const destination = path.join(root, "workspace", "destination");
  await mkdir(bin);
  await mkdir(runnerTemp);
  await mkdir(path.join(root, "responses"));
  await writeFile(path.join(bin, "gh"), FAKE_GH);
  await chmod(path.join(bin, "gh"), 0o755);
  if (stoppedBy === "stand-in" || Bun.which("timeout") === null) {
    await writeFile(path.join(bin, "timeout"), TIMEOUT_STAND_IN);
    await chmod(path.join(bin, "timeout"), 0o755);
  }
  await Promise.all(
    responses.map(async (response, index) =>
      writeFile(path.join(root, "responses", String(index + 1)), response),
    ),
  );
  if (existing !== undefined) {
    for (const [file, content] of Object.entries(existing)) {
      await mkdir(path.dirname(path.join(destination, file)), {
        recursive: true,
      });
      await writeFile(path.join(destination, file), content);
    }
  }
  await writeFile(
    path.join(bin, "curl"),
    `${LOCAL_CURL}exit "$status"
`,
    { mode: 0o755 },
  );
  await writeFile(path.join(bin, "sleep"), SHORT_SLEEP, { mode: 0o755 });
  await prepare?.({ root, destination });
  const child = Bun.spawn(["bash", SCRIPT, ...args, "--path", destination], {
    env: {
      PATH: `${bin}:${process.env["PATH"] ?? ""}`,
      HOME: root,
      TMPDIR: runnerTemp,
      RUNNER_TEMP: runnerTemp,
      FAKE_ROOT: root,
      ...(stoppedBy === "host" ? { STALL_SIGNAL: "none" } : {}),
      GH_TOKEN: "test-token",
      ...(apiUrl === undefined ? {} : { FAKE_API_URL: apiUrl }),
      GITHUB_RUN_ID: "4242",
      GITHUB_REPOSITORY: "example/repo",
      ARTIFACT_DOWNLOAD_ATTEMPT_SECONDS: String(boundSeconds),
      ARTIFACT_DOWNLOAD_RETRY_PAUSES_SECONDS: pausesSeconds,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  const recorded = async (file: string) =>
    existsSync(path.join(root, file))
      ? (await readFile(path.join(root, file), "utf-8")).trim().split("\n")
      : [];
  return {
    exitCode,
    stdout,
    stderr,
    calls: await recorded("calls"),
    // The bound each listing or attempt ran under, in their order.
    bounds: await recorded("bounds"),
    stalledRunning: await Promise.all(
      readdirSync(root)
        .filter((entry) => entry.startsWith("stalled-"))
        .map(async (entry) =>
          Number((await readFile(path.join(root, entry), "utf-8")).trim()),
        ),
    ).then((pids) => pids.filter((pid) => isRunning(pid))),
    destination,
    files: await treeOf(
      destination,
      existsSync(destination)
        ? readdirSync(destination, { recursive: true, encoding: "utf-8" })
            .filter(
              (entry) =>
                !lstatSync(path.join(destination, entry)).isDirectory(),
            )
            .toSorted()
        : [],
    ),
    leftovers: readdirSync(runnerTemp),
  };
};

const errorLines = (output: string) =>
  output.split("\n").filter((line) => line.startsWith("::error::"));

test.each([
  { ends: "answers", command: "exit 3", exitCode: 3 },
  {
    ends: "stalls",
    command: 'echo stalls > "$STALL_SIGNAL"; exec sleep 120',
    exitCode: 124,
  },
])(
  "stderr holds only the command's own words when it $ends, and no watcher stays",
  async ({ command, exitCode }) => {
    const root = await mkdtemp(path.join(tmpdir(), "download-run-artifact-"));
    roots.push(root);
    const standIn = path.join(root, "timeout");
    await writeFile(standIn, TIMEOUT_STAND_IN);
    const child = Bun.spawn(
      [
        "bash",
        standIn,
        "--kill-after=600",
        String(STALL_BOUND_SECONDS),
        "bash",
        "-c",
        `echo said >&2; ${command}`,
      ],
      {
        env: { PATH: process.env["PATH"] ?? "", TMPDIR: root, FAKE_ROOT: root },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [stdout, stderr] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect(await child.exited).toBe(exitCode);
    expect({ stdout, stderr }).toEqual({ stdout: "", stderr: "said\n" });
    const watcher = Number(
      await readFile(path.join(root, "watchers"), "utf-8"),
    );
    // Neither the watcher nor anything it started.
    expect([isRunning(watcher), isRunning(-watcher)]).toEqual([false, false]);
  },
);

test("a stalled first attempt is stopped at the bound and the retry's files alone reach the destination", async () => {
  const result = await runScenario({
    responses: [HANG, write({ "index.html": "second" })],
    args: ["--name", "e2e-web-build"],
    boundSeconds: `${String(STALL_BOUND_SECONDS)} ${String(ANSWER_BOUND_SECONDS)}`,
  });
  expect(result.exitCode).toBe(0);
  expect(result.calls).toHaveLength(2);
  expect(result.files).toEqual({ "index.html": "second" });
  expect(result.stderr).toContain(
    `Artifact download attempt 1 for artifact 'e2e-web-build' timed out after ${String(STALL_BOUND_SECONDS)} s`,
  );
  expect(result.stdout).toContain(
    "Downloaded artifact 'e2e-web-build' from run 4242 of example/repo: 1 files,",
  );
  expect(result.stdout).toContain("(attempt 2)");
  // The stalled attempt was stopped, not left running behind the retry.
  expect(result.stalledRunning).toEqual([]);
  expect(result.leftovers).toEqual([]);
});

test("two stalled attempts are retried, and the third attempt's files reach the destination", async () => {
  const result = await runScenario({
    responses: [HANG, HANG, write({ "index.html": "third" })],
    args: ["--name", "e2e-web-build"],
    boundSeconds: `${String(STALL_BOUND_SECONDS)} ${String(STALL_BOUND_SECONDS)} ${String(ANSWER_BOUND_SECONDS)}`,
  });
  expect(result.exitCode).toBe(0);
  expect(result.calls).toHaveLength(3);
  expect(result.files).toEqual({ "index.html": "third" });
  expect(result.stderr).toContain(
    "Artifact download attempt 2 for artifact 'e2e-web-build' timed out",
  );
  expect(result.stdout).toContain("(attempt 3)");
  expect(result.stalledRunning).toEqual([]);
  expect(result.leftovers).toEqual([]);
});

test("every stalled attempt fails with one error naming the artifact, each outcome and the run", async () => {
  const result = await runScenario({
    responses: [HANG, HANG, HANG],
    args: ["--name", "e2e-web-build"],
    boundSeconds: STALL_BOUND_SECONDS,
  });
  expect(result.exitCode).toBe(1);
  expect(result.calls).toHaveLength(3);
  expect(errorLines(result.stdout + result.stderr)).toHaveLength(1);
  const [error] = errorLines(result.stdout);
  expect(error).toBe(
    `::error::Artifact download failed for artifact 'e2e-web-build' in run 4242 of example/repo: ${[
      1, 2, 3,
    ]
      .map(
        (attempt) =>
          `attempt ${String(attempt)} timed out after ${String(STALL_BOUND_SECONDS)} s with 0 KiB received (no stderr output)`,
      )
      .join("; ")}`,
  );
  expect(existsSync(result.destination)).toBe(false);
});

test("the bound stops an attempt that says nothing of its stall", async () => {
  const result = await runScenario({
    responses: [HANG],
    args: ["--name", "e2e-web-build"],
    boundSeconds: STALL_BOUND_SECONDS,
    pausesSeconds: "",
    stoppedBy: "host",
  });
  expect(result.exitCode).toBe(1);
  expect(errorLines(result.stdout)).toEqual([
    `::error::Artifact download failed for artifact 'e2e-web-build' in run 4242 of example/repo: attempt 1 timed out after ${String(STALL_BOUND_SECONDS)} s with 0 KiB received (no stderr output)`,
  ]);
  expect(result.stalledRunning).toEqual([]);
  expect(result.leftovers).toEqual([]);
});

test.each(["", " ", "0", "60 x", "60 -1"])(
  "bounds %p are refused or fall back to the defaults",
  async (boundSeconds) => {
    const result = await runScenario({
      responses: [write({ "index.html": "first" })],
      args: ["--name", "e2e-web-build"],
      boundSeconds,
    });
    // An empty setting means the defaults.
    expect(result.exitCode).toBe(boundSeconds === "" ? 0 : 2);
    expect(result.bounds).toEqual(boundSeconds === "" ? ["60"] : []);
  },
);

test("the attempts follow the configured waits: none configured means one attempt", async () => {
  const result = await runScenario({
    responses: [HANG, write({ "index.html": "unused" })],
    args: ["--name", "e2e-web-build"],
    boundSeconds: STALL_BOUND_SECONDS,
    pausesSeconds: "",
  });
  expect(result.exitCode).toBe(1);
  expect(result.calls).toHaveLength(1);
  expect(result.stderr).not.toContain("retrying in");
});

test("the download names this run, its repository and the artifact selector", async () => {
  const result = await runScenario({
    responses: [
      list("playwright-blob-1", "other"),
      write({ "playwright-blob-1/report-1.zip": "1" }),
    ],
    args: ["--pattern", "playwright-blob-*"],
  });
  expect(result.exitCode).toBe(0);
  expect(result.calls).toHaveLength(2);
  expect(result.calls[0]).toStartWith(
    "api --paginate repos/example/repo/actions/runs/4242/artifacts?per_page=100",
  );
  expect(result.calls[1]).toStartWith(
    "run download 4242 --repo example/repo --pattern playwright-blob-* --dir ",
  );
  // Without --merge every match keeps its own directory.
  expect(result.files).toEqual({ "playwright-blob-1/report-1.zip": "1" });
});

test("a merged pattern download puts the files of every match in the destination", async () => {
  const result = await runScenario({
    responses: [
      list("api-test-timings-api-1", "api-test-timings-api-2"),
      write({
        "api-test-timings-api-1/api-1.json": "1",
        "api-test-timings-api-2/nested/api-2.json": "2",
      }),
    ],
    args: ["--pattern", "api-test-timings-api-*", "--merge"],
  });
  expect(result.exitCode).toBe(0);
  expect(result.files).toEqual({
    "api-1.json": "1",
    "nested/api-2.json": "2",
  });
  expect(result.stdout).toContain(
    "Downloaded artifacts matching 'api-test-timings-api-*' from run 4242 of example/repo: 2 files,",
  );
});

test("a merged pattern download refuses a file two artifacts share and leaves the destination untouched", async () => {
  const result = await runScenario({
    responses: [
      list("playwright-blob-1", "playwright-blob-2"),
      write({
        "playwright-blob-1/only-first.zip": "only",
        "playwright-blob-1/report.zip": "first",
        "playwright-blob-2/report.zip": "second",
      }),
    ],
    args: ["--pattern", "playwright-blob-*", "--merge"],
  });
  expect(result.exitCode).toBe(1);
  // The listing, then one download: a collision is not retried.
  expect(result.calls).toHaveLength(2);
  expect(errorLines(result.stdout)).toEqual([
    "::error::Artifact download for artifacts matching 'playwright-blob-*' in run 4242 of example/repo: 'report.zip' is in more than one matching artifact (one is 'playwright-blob-2'); merged artifacts must not share file names",
  ]);
  expect(existsSync(result.destination)).toBe(false);
  expect(result.leftovers).toEqual([]);
});

test("a stopped attempt leaves no partial file in an existing destination", async () => {
  const result = await runScenario({
    responses: [HANG, write({ "api-test-durations.json": "{}" })],
    args: ["--name", "api-test-durations-plan"],
    boundSeconds: `${String(STALL_BOUND_SECONDS)} ${String(ANSWER_BOUND_SECONDS)}`,
    existing: { "unrelated.txt": "kept" },
  });
  expect(result.exitCode).toBe(0);
  expect(result.files).toEqual({
    "api-test-durations.json": "{}",
    "unrelated.txt": "kept",
  });
  expect(result.leftovers).toEqual([]);
});

test("stopped attempts that never complete leave no file behind", async () => {
  const result = await runScenario({
    responses: [list("playwright-blob-1"), HANG, HANG, HANG],
    args: ["--pattern", "playwright-blob-*", "--merge"],
    existing: { "unrelated.txt": "kept" },
    boundSeconds: STALL_BOUND_SECONDS,
  });
  expect(result.exitCode).toBe(1);
  expect(result.files).toEqual({ "unrelated.txt": "kept" });
  expect(result.leftovers).toEqual([]);
});

test("a pattern that matches no artifact of the run downloads nothing and succeeds", async () => {
  const result = await runScenario({
    responses: [list("generated-sources-abc", "api-test-durations-plan")],
    args: ["--pattern", "playwright-blob-*", "--merge"],
  });
  expect(result.exitCode).toBe(0);
  expect(result.calls).toHaveLength(1);
  expect(result.calls[0]).toStartWith("api --paginate ");
  expect(existsSync(result.destination)).toBe(true);
  expect(result.files).toEqual({});
  expect(result.stdout).toContain(
    "No artifact of run 4242 of example/repo matches 'playwright-blob-*'; nothing to download.",
  );
});

test.each([
  { args: ["--name", "a"], reason: "no destination" },
  {
    args: ["--name", "a", "--pattern", "b", "--path", "unused"],
    reason: "two selectors",
  },
  {
    args: ["--name", "a", "--merge", "--path", "unused"],
    reason: "merge without a pattern",
  },
])(
  "arguments with $reason are refused before any download",
  async ({ args }) => {
    const root = await realpath(
      await mkdtemp(path.join(tmpdir(), "download-run-artifact-")),
    );
    roots.push(root);
    const child = Bun.spawn(["bash", SCRIPT, ...args], {
      env: {
        PATH: process.env["PATH"] ?? "",
        GH_TOKEN: "test-token",
        GITHUB_RUN_ID: "4242",
        GITHUB_REPOSITORY: "example/repo",
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(await child.exited).toBe(2);
  },
);

test.each([401, 403, 404])(
  "permanent HTTP %i downloads fail once without an outer retry",
  async (status) => {
    const result = await runScenario({
      responses: [
        fail("permanent failure", status),
        write({ unexpected: "retry" }),
      ],
      args: ["--name", "required"],
    });
    expect(result.exitCode).toBe(1);
    expect(result.calls).toHaveLength(1);
    expect(errorLines(result.stdout)).toEqual([
      `::error::Artifact download failed for artifact 'required' in run 4242 of example/repo: attempt 1 exit code 1 (GitHub command failed: HTTP ${String(status)}, attempt 1/4 (exit 1))`,
    ]);
    expect(result.stdout + result.stderr).not.toContain("private trace line");
    expect(result.stderr).not.toContain("retrying in");
    expect(existsSync(result.destination)).toBe(false);
    expect(result.leftovers).toEqual([]);
  },
);

test("unknown download failures stay single-shot", async () => {
  const result = await runScenario({
    responses: [
      "echo 'unknown decoder failure' >&2; exit 23",
      write({ unexpected: "retry" }),
    ],
    args: ["--name", "required"],
  });
  expect(result.exitCode).toBe(1);
  expect(result.calls).toHaveLength(1);
  expect(result.stdout).toContain(
    "exit code 23 (GitHub command failed: HTTP 0, attempt 1/4 (exit 23))",
  );
  expect(result.leftovers).toEqual([]);
});

test.each([
  fail("unavailable", 503),
  `echo 'Get "https://api.github.com/example": EOF' >&2; exit 1`,
])(
  "canonical classified recovery stays inside the first outer attempt: %s",
  async (response) => {
    const result = await runScenario({
      responses: [response, write({ "recovered.json": "{}" })],
      args: ["--name", "required"],
    });
    expect(result.exitCode).toBe(0);
    expect(result.calls).toHaveLength(2);
    expect(result.files).toEqual({ "recovered.json": "{}" });
    expect(result.stdout).toContain("(attempt 1)");
    expect(result.stderr).not.toContain("retrying in");
    expect(result.leftovers).toEqual([]);
  },
);

test.each([401, 403, 404, 0])(
  "pattern listing failure HTTP %i does not trigger a fallback download",
  async (status) => {
    const result = await runScenario({
      responses: [
        status === 0
          ? "echo 'unknown listing failure' >&2; exit 23"
          : fail("permanent failure", status),
        write({ "unexpected/file": "retry" }),
      ],
      args: ["--pattern", "optional-*"],
    });
    expect(result.exitCode).toBe(1);
    expect(result.calls).toHaveLength(1);
    expect(result.calls.at(0)).toStartWith("api --paginate ");
    expect(result.stdout).toContain("Artifact listing failed");
    expect(existsSync(result.destination)).toBe(false);
    expect(result.leftovers).toEqual([]);
  },
);

test("a listing deadline may conservatively try the actual download", async () => {
  const result = await runScenario({
    responses: [HANG, write({ "optional-one/file": "downloaded" })],
    args: ["--pattern", "optional-*"],
    boundSeconds: STALL_BOUND_SECONDS,
  });
  expect(result.exitCode).toBe(0);
  expect(result.calls).toHaveLength(2);
  expect(result.files).toEqual({ "optional-one/file": "downloaded" });
  expect(result.stderr).toContain("timed out; downloading");
  expect(result.stalledRunning).toEqual([]);
  expect(result.leftovers).toEqual([]);
});

test("merging includes hidden artifact roots and preserves arbitrary file names and contents", async () => {
  const unusual = "nested/line\nquote'ユニコード%$(touch injected).txt";
  const content = "a'\n$(touch injected) `literal` \\";
  const result = await runScenario({
    responses: [
      list(".hidden", "visible"),
      write({
        [`.hidden/${unusual}`]: content,
        ".hidden/.dotfile": "hidden",
        "visible/ordinary": "visible",
      }),
    ],
    args: ["--pattern", "*", "--merge"],
  });
  expect(result.exitCode).toBe(0);
  expect(result.files).toEqual({
    [unusual]: content,
    ".dotfile": "hidden",
    ordinary: "visible",
  });
  expect(result.stdout).toContain(": 3 files,");
  expect(result.leftovers).toEqual([]);
});

test("newline collisions are detected and escaped before destination writes", async () => {
  const file = "line\n::error::unexpected.zip";
  const result = await runScenario({
    responses: [
      list("first", "second"),
      write({ [`first/${file}`]: "one", [`second/${file}`]: "two" }),
    ],
    args: ["--pattern", "*", "--merge"],
    existing: { keep: "original" },
  });
  expect(result.exitCode).toBe(1);
  expect(result.files).toEqual({ keep: "original" });
  expect(errorLines(result.stdout)).toHaveLength(1);
  expect(result.stdout).toContain("line%0A::error::unexpected.zip");
  expect(result.leftovers).toEqual([]);
});

test.each(["file-over-directory", "directory-over-file"])(
  "validates the complete %s overlay before any file is changed",
  async (kind) => {
    const existing =
      kind === "file-over-directory"
        ? { "node/child": "original", keep: "kept" }
        : { node: "original", keep: "kept" };
    const incoming =
      kind === "file-over-directory"
        ? { node: "replacement", new: "new" }
        : { "node/child": "replacement", new: "new" };
    const result = await runScenario({
      responses: [write(incoming)],
      args: ["--name", "required"],
      existing,
    });
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toContain("file/directory type conflict");
    expect(result.files).toEqual(existing);
    expect(result.leftovers).toEqual([]);
  },
);

test.each(["root", "ancestor", "descendant", "dangling"])(
  "rejects an affected %s symlink without outside writes",
  async (kind) => {
    let outside = "";
    const result = await runScenario({
      responses: [write({ "nested/entry": "new", new: "new" })],
      args: ["--name", "required"],
      prepare: async ({ root, destination }) => {
        outside = path.join(root, "outside");
        await mkdir(outside);
        await writeFile(path.join(outside, "keep"), "original");
        if (kind === "ancestor") {
          await symlink(outside, path.dirname(destination));
        } else {
          await mkdir(path.dirname(destination), { recursive: true });
          if (kind === "root") {
            await symlink(outside, destination);
          } else {
            await mkdir(destination);
            await writeFile(path.join(destination, "keep"), "kept");
            await symlink(
              kind === "dangling" ? path.join(root, "absent") : outside,
              path.join(destination, "nested"),
            );
          }
        }
      },
    });
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toContain("symlink");
    expect(await readFile(path.join(outside, "keep"), "utf-8")).toBe(
      "original",
    );
    expect(existsSync(path.join(outside, "entry"))).toBe(false);
    expect(existsSync(path.join(outside, "new"))).toBe(false);
    expect(existsSync(path.join(result.destination, "new"))).toBe(false);
    expect(result.leftovers).toEqual([]);
  },
);

test.each(["symlink", "fifo"])(
  "source %s nodes are refused before the overlay changes",
  async (kind) => {
    const special =
      kind === "symlink"
        ? 'ln -s "$FAKE_ROOT/outside" "$dir/special"'
        : 'mkfifo "$dir/special"';
    const result = await runScenario({
      responses: [write({ new: "new" }) + special],
      args: ["--name", "required"],
      existing: { keep: "kept" },
      prepare: async ({ root }) => {
        await writeFile(path.join(root, "outside"), "original");
      },
    });
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toContain("symlink or special node");
    expect(result.files).toEqual({ keep: "kept" });
    expect(result.leftovers).toEqual([]);
  },
);

test("read-only source files can be flattened without modifying their source directories", async () => {
  const result = await runScenario({
    responses: [
      list(".hidden"),
      `${write({ ".hidden/readonly": "retained" })}chmod 444 "$dir/.hidden/readonly"`,
    ],
    args: ["--pattern", "*", "--merge"],
    existing: { keep: "kept" },
  });
  expect(result.exitCode).toBe(0);
  expect(result.files).toEqual({ readonly: "retained", keep: "kept" });
  expect(result.leftovers).toEqual([]);
});

test.each([124, 137])(
  "an early command exit %i is not retried as a deadline",
  async (status) => {
    for (const selector of ["--name", "--pattern"]) {
      const result = await runScenario({
        responses: [`exit ${String(status)}`, write({ unexpected: "retry" })],
        args: [selector, "required"],
      });
      expect(result.exitCode).toBe(1);
      expect(result.calls).toHaveLength(1);
      expect(result.stdout).toContain(
        selector === "--name"
          ? `exit code ${String(status)}`
          : "Artifact listing failed",
      );
      expect(result.stdout + result.stderr).not.toContain("timed out");
      expect(existsSync(result.destination)).toBe(false);
      expect(result.leftovers).toEqual([]);
    }
  },
);

test("affected hardlinks are rejected before any existing destination file changes", async () => {
  let outside = "";
  const result = await runScenario({
    responses: [write({ entry: "replacement", keep: "changed", new: "new" })],
    args: ["--name", "required"],
    existing: { keep: "original" },
    prepare: async ({ root, destination }) => {
      outside = path.join(root, "outside");
      await writeFile(outside, "outside original");
      await link(outside, path.join(destination, "entry"));
    },
  });
  expect(result.exitCode).toBe(1);
  expect(result.stdout).toContain("affected hardlink");
  expect(await readFile(outside, "utf-8")).toBe("outside original");
  expect(result.files).toEqual({ keep: "original", entry: "outside original" });
  expect(result.leftovers).toEqual([]);
});

test("unrelated hardlinks and symlinks survive a valid overlay", async () => {
  let unrelatedLink = "";
  let outside = "";
  const result = await runScenario({
    responses: [write({ entry: "new" })],
    args: ["--name", "required"],
    existing: { keep: "original" },
    prepare: async ({ root, destination }) => {
      outside = path.join(root, "outside");
      unrelatedLink = path.join(destination, "symlink");
      await writeFile(outside, "outside original");
      await link(outside, path.join(destination, "hardlink"));
      await symlink(outside, unrelatedLink);
    },
  });
  expect(result.exitCode).toBe(0);
  expect(result.files["entry"]).toBe("new");
  expect(result.files["keep"]).toBe("original");
  expect(result.files["hardlink"]).toBe("outside original");
  expect((await lstat(unrelatedLink)).isSymbolicLink()).toBe(true);
  expect(await readlink(unrelatedLink)).toBe(outside);
  expect(result.leftovers).toEqual([]);
});

// An artifact as its API and its storage serve it: the API answers with a
// redirect to a signed URL on another host, a new one for each request.
const SIGNATURE = "sig=private-signature";
type Storage = {
  // Bytes each storage answer sends before the connection drops.
  cutsAfter?: number[];
  ranges?: "served" | "ignored";
  digest?: "right" | "wrong";
  // Requests the API refuses before it answers.
  outage?: number;
};
const serveArtifact = async ({
  cutsAfter = [],
  ranges = "served",
  digest = "right",
  outage = 0,
}: Storage) => {
  const root = await mkdtemp(path.join(tmpdir(), "download-run-artifact-"));
  roots.push(root);
  await mkdir(path.join(root, "assets"));
  await writeFile(path.join(root, "index.html"), "whole");
  // Incompressible, so that a cut leaves a part of it behind.
  const asset = crypto.getRandomValues(new Uint8Array(4096)).toHex();
  await writeFile(path.join(root, "assets", "příloha.js"), asset);
  await $`zip -q -r artifact.zip index.html assets`.cwd(root);
  const archive = await readFile(path.join(root, "artifact.zip"));
  const hash = sha256Hex(archive);
  const requests: { host: "api" | "storage"; range: string | null }[] = [];
  const authorizations: (string | null)[] = [];
  let signed = 0;
  let refused = 0;
  let answered = 0;
  const storage = Bun.listen<undefined>({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      data(socket, data) {
        const request = data.toString();
        const range = /^range: (.+)\r$/imu.exec(request)?.[1] ?? null;
        requests.push({ host: "storage", range });
        authorizations.push(
          /^authorization: (.+)\r$/imu.exec(request)?.[1] ?? null,
        );
        const start =
          range === null || ranges === "ignored"
            ? 0
            : Number(/^bytes=(\d+)-$/u.exec(range)?.[1]);
        const body = archive.subarray(start);
        const status =
          start === 0
            ? "200 OK"
            : `206 Partial Content\r\nContent-Range: bytes ${String(start)}-${String(archive.length - 1)}/${String(archive.length)}`;
        socket.write(
          `HTTP/1.1 ${status}\r\nContent-Length: ${String(body.length)}\r\nConnection: close\r\n\r\n`,
        );
        socket.write(body.subarray(0, cutsAfter[answered] ?? body.length));
        answered += 1;
        socket.end();
      },
    },
  });
  const api = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) => {
      requests.push({ host: "api", range: null });
      if (
        new URL(request.url).pathname !==
          "/repos/example/repo/actions/artifacts/7/zip" ||
        request.headers.get("authorization") !== "Bearer test-token"
      ) {
        return new Response(null, { status: 404 });
      }
      if (refused < outage) {
        refused += 1;
        return new Response(null, { status: 503 });
      }
      signed += 1;
      return new Response(null, {
        status: 302,
        headers: {
          location: `http://localhost:${String(storage.port)}/archive?${SIGNATURE}-${String(signed)}`,
        },
      });
    },
  });
  servers.push(() => {
    storage.stop(true);
    void api.stop(true);
  });
  return {
    archive,
    archiveFile: path.join(root, "artifact.zip"),
    files: { "index.html": "whole", "assets/příloha.js": asset },
    apiUrl: `http://127.0.0.1:${String(api.port)}`,
    // What the artifact listing answers for it.
    listing: `echo '7 ${String(archive.length)} sha256:${digest === "right" ? hash : "0".repeat(64)}'\n`,
    ranges: () =>
      requests.filter(({ host }) => host === "storage").map((r) => r.range),
    signedUrls: () => signed,
    authorizations,
  };
};

const PART = 1000;
// gh is stopped at the bound with the first PART bytes in its archive.
const partialArchive = (archiveFile: string) =>
  `head -c ${String(PART)} ${$.escape(archiveFile)} > "$TMPDIR/gh-artifact.1.zip"\n${HANG}`;
const continuing = {
  args: ["--name", "e2e-web-build"],
  boundSeconds: `${String(STALL_BOUND_SECONDS)} ${String(ANSWER_BOUND_SECONDS)}`,
};

test("an attempt after a slow one asks only for the rest of the archive", async () => {
  const served = await serveArtifact({});
  const result = await runScenario({
    ...continuing,
    apiUrl: served.apiUrl,
    responses: [partialArchive(served.archiveFile), served.listing],
  });
  expect(result.exitCode).toBe(0);
  expect(served.ranges()).toEqual([`bytes=${String(PART)}-`]);
  expect(result.files).toEqual(served.files);
  expect(result.stdout).toContain("(attempt 2)");
  expect(result.calls[1]).toContain("name=e2e-web-build");
  expect(result.bounds).toEqual([
    String(STALL_BOUND_SECONDS),
    String(ANSWER_BOUND_SECONDS),
  ]);
  // The token stays with the API.
  expect(served.authorizations).toEqual([null]);
  expect(result.leftovers).toEqual([]);
});

test("a dropped connection continues where it stopped, each time with a new signed URL", async () => {
  const served = await serveArtifact({ cutsAfter: [500, 700] });
  const result = await runScenario({
    ...continuing,
    apiUrl: served.apiUrl,
    responses: [partialArchive(served.archiveFile), served.listing],
  });
  expect(result.exitCode).toBe(0);
  expect(served.ranges()).toEqual([
    `bytes=${String(PART)}-`,
    `bytes=${String(PART + 500)}-`,
    `bytes=${String(PART + 1200)}-`,
  ]);
  expect(served.signedUrls()).toBe(3);
  expect(result.files).toEqual(served.files);
});

test("a short outage of the API is waited out within the attempt", async () => {
  const served = await serveArtifact({ outage: 2 });
  const result = await runScenario({
    ...continuing,
    apiUrl: served.apiUrl,
    responses: [partialArchive(served.archiveFile), served.listing],
  });
  expect(result.exitCode).toBe(0);
  expect(served.ranges()).toEqual([`bytes=${String(PART)}-`]);
  expect(result.files).toEqual(served.files);
  expect(result.stdout).toContain("(attempt 2)");
});

test("a third attempt continues what the second one received", async () => {
  const served = await serveArtifact({ cutsAfter: [500] });
  const result = await runScenario({
    ...continuing,
    boundSeconds: `${String(STALL_BOUND_SECONDS)} ${String(STALL_BOUND_SECONDS)} ${String(ANSWER_BOUND_SECONDS)}`,
    apiUrl: served.apiUrl,
    responses: [
      partialArchive(served.archiveFile),
      served.listing,
      served.listing,
    ],
    prepare: async ({ root }) => {
      // The first transfer stalls once its connection has dropped.
      await writeFile(
        path.join(root, "bin", "curl"),
        `${LOCAL_CURL}[[ ! -e "$FAKE_ROOT/stalled-curl" ]] || exit "$status"
echo $$ > "$FAKE_ROOT/stalled-curl"
echo stalls > "$STALL_SIGNAL"
exec sleep 120
`,
        { mode: 0o755 },
      );
    },
  });
  expect(result.exitCode).toBe(0);
  expect(served.ranges()).toEqual([
    `bytes=${String(PART)}-`,
    `bytes=${String(PART + 500)}-`,
  ]);
  expect(result.files).toEqual(served.files);
  expect(result.stdout).toContain("(attempt 3)");
  expect(result.stalledRunning).toEqual([]);
  expect(result.leftovers).toEqual([]);
});

test("a server that ignores the range sends the archive again from its start", async () => {
  const served = await serveArtifact({ ranges: "ignored" });
  const result = await runScenario({
    ...continuing,
    apiUrl: served.apiUrl,
    responses: [partialArchive(served.archiveFile), served.listing],
  });
  expect(result.exitCode).toBe(0);
  expect(served.ranges()).toEqual([`bytes=${String(PART)}-`, null]);
  expect(result.files).toEqual(served.files);
});

test.each([
  { fault: "a digest", digest: "wrong", junk: false },
  { fault: "a first part", digest: "right", junk: true },
] as const)(
  "$fault that does not match fails before anything is unpacked",
  async ({ digest, junk }) => {
    const served = await serveArtifact({ digest });
    const result = await runScenario({
      ...continuing,
      apiUrl: served.apiUrl,
      responses: [
        partialArchive(junk ? "/dev/zero" : served.archiveFile),
        served.listing,
      ],
      existing: { keep: "kept" },
    });
    expect(result.exitCode).toBe(1);
    expect(errorLines(result.stdout)).toHaveLength(1);
    expect(result.stdout).toContain(
      "does not match its size and SHA-256 digest",
    );
    expect(result.files).toEqual({ keep: "kept" });
    expect(result.leftovers).toEqual([]);
  },
);

test("neither the signed URL nor the token reaches the log, whatever fails", async () => {
  const outputs = await Promise.all(
    (
      [
        {},
        { cutsAfter: [0, 0, 0, 0] },
        { ranges: "ignored" },
        { digest: "wrong" },
      ] satisfies Storage[]
    ).map(async (storage) => {
      const served = await serveArtifact(storage);
      const result = await runScenario({
        ...continuing,
        apiUrl: served.apiUrl,
        responses: [partialArchive(served.archiveFile), served.listing],
      });
      expect(served.signedUrls()).toBeGreaterThan(0);
      return result.stdout + result.stderr;
    }),
  );
  for (const output of outputs) {
    expect(output).toContain("e2e-web-build");
    expect(output).not.toContain("sig=");
    expect(output).not.toContain("test-token");
  }
});
