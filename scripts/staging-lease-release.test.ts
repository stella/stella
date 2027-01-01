import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

const SCRIPT = path.join(import.meta.dirname, "staging-lease-release.sh");
const WORKFLOWS = path.join(import.meta.dirname, "../.github/workflows");

// Answers the three requests the script makes and logs every release.
const FAKE_GH_RETRY = `#!/usr/bin/env bash
set -euo pipefail
case "$*" in
  *"/dispatches"*)
    echo "$GH_TOKEN $*" >> "$FAKE_ROOT/log"
    [[ "$*" != *"inputs[run_id]=$FAKE_FAIL" ]] ;;
  *"/artifacts"*)
    [[ "$FAKE_FAIL" != artifacts ]] || exit 1
    printf '%s' "$FAKE_ARTIFACTS" ;;
  "run download"*)
    while (($#)); do
      case "$1" in --name) name="$2" ;; --dir) dir="$2" ;; esac
      shift
    done
    [[ "$FAKE_FAIL" != "$name" ]] || exit 1
    mkdir -p "$dir"
    cp "$FAKE_ROOT/$name" "$dir/staging-lease-runs" ;;
  api*)
    [[ "$FAKE_FAIL" != attempt ]] || exit 1
    echo "$FAKE_ATTEMPT" ;;
  *) echo "unexpected request: $*" >&2; exit 99 ;;
esac
`;

let root = "";
beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), "staging-lease-release-"));
  await writeFile(path.join(root, "gh-retry.sh"), FAKE_GH_RETRY);
  await writeFile(path.join(root, "staging-lease-runs-wake-1"), "11\n");
  await writeFile(
    path.join(root, "staging-lease-runs-proof-1"),
    "12\n13\nnot-a-run\n",
  );
});
afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

const ALL = "staging-lease-runs-wake-1\nstaging-lease-runs-proof-1";

const release = async ({
  artifacts = ALL,
  attempt = "1",
  fail = "nothing",
}: {
  artifacts?: string;
  attempt?: string;
  /** The one request that fails: attempt, artifacts, a record or a run id. */
  fail?: string;
}) => {
  const log = path.join(root, "log");
  await writeFile(log, "");
  const run = Bun.spawn(["bash", SCRIPT], {
    env: {
      PATH: process.env["PATH"] ?? "/usr/bin:/bin",
      FAKE_ROOT: root,
      FAKE_ARTIFACTS: artifacts,
      FAKE_ATTEMPT: attempt,
      FAKE_FAIL: fail,
      GH_RETRY_SCRIPT: path.join(root, "gh-retry.sh"),
      GH_TOKEN: "repo-token",
      STAGING_POWER_TOKEN: "power-token",
      INFRA_REPO: "example/infra",
      GITHUB_REPOSITORY: "stella/stella",
      PROOF_RUN: "99",
      PROOF_ATTEMPT: "1",
      RUNNER_TEMP: root,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [status, output] = await Promise.all([
    run.exited,
    new Response(run.stdout).text(),
  ]);
  const requests = (await readFile(log, "utf-8")).split("\n").filter(Boolean);
  return { status, output, requests };
};

describe("staging lease release", () => {
  test("releases each recorded lease by its run id, never with off", async () => {
    const { status, requests } = await release({});
    expect(status).toBe(0);
    expect(
      requests.map((line) => /inputs\[run_id\]=(\S+)/u.exec(line)?.[1]),
    ).toEqual(["11", "12", "13"]);
    for (const line of requests) {
      expect(line).toStartWith("power-token ");
      expect(line).toContain("inputs[action]=release");
    }
  });

  test("a proof that was started again keeps its leases", async () => {
    const { status, requests } = await release({ attempt: "2" });
    expect(status).toBe(0);
    expect(requests).toEqual([]);
  });

  test("an attempt without a lease record releases nothing", async () => {
    const { status, requests } = await release({ artifacts: "" });
    expect(status).toBe(0);
    expect(requests).toEqual([]);
  });

  test("a failed release fails the run after the other leases were released", async () => {
    const { status, output, requests } = await release({ fail: "11" });
    expect(status).toBe(1);
    expect(output).toContain("::error::Releasing the staging lease of run 11");
    expect(requests).toHaveLength(3);
    expect(output).toContain(
      "Requested the release of the staging lease of run 13",
    );
  });

  test("an unreadable record fails the run after the readable one was released", async () => {
    const { status, requests } = await release({
      fail: "staging-lease-runs-wake-1",
    });
    expect(status).toBe(1);
    expect(requests).toHaveLength(2);
  });

  test.each(["attempt", "artifacts"])(
    "a failed read of the %s fails the run and releases nothing",
    async (fail) => {
      const { status, output, requests } = await release({ fail });
      expect(status).toBe(1);
      expect(output).toContain("end at their expiry");
      expect(requests).toEqual([]);
    },
  );

  test("both lease-taking jobs record their runs per attempt", async () => {
    const proof = await readFile(
      path.join(WORKFLOWS, "deploy-staging.yml"),
      "utf-8",
    );
    for (const job of ["wake", "proof"]) {
      expect(proof).toContain(
        `name: staging-lease-runs-${job}-\${{ github.run_attempt }}`,
      );
    }
  });

  test("staging stays up for 30 minutes only after a proof that did not pass", async () => {
    const workflow = await readFile(
      path.join(WORKFLOWS, "release-staging-lease.yml"),
      "utf-8",
    );
    expect(workflow).toContain(
      "if: github.event.workflow_run.conclusion != 'success'\n        timeout-minutes: 31\n        run: sleep 1800",
    );
  });
});
