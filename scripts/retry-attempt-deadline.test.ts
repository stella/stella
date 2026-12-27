import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { waitForExternalState } from "@stll/property-testing/external-state";

const RETRY = path.join(import.meta.dir, "retry.sh");
const COMMIT = "1".repeat(40);

const scratch = () => mkdtempSync(path.join(tmpdir(), "retry-deadline-"));

/** This process's environment without the retry settings of its own runner. */
const environment = (settings: Record<string, string>) => ({
  ...Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith("RETRY_")),
  ),
  ...settings,
});

const retry = (command: string[], env: Record<string, string> = {}) =>
  Bun.spawn(["bash", RETRY, ...command], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: environment({
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_TERMINAL_PROMPT: "0",
      RETRY_DELAYS_SECONDS: "0",
      RETRY_ATTEMPT_TIMEOUT_SECONDS: "1",
      ...env,
    }),
  });

const finish = async (child: ReturnType<typeof retry>) => {
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { stdout, stderr, exitCode };
};

/** Command lines of live processes that mention the marker. */
const running = (marker: string) =>
  Bun.spawnSync(["ps", "-axww", "-o", "stat=,command="])
    .stdout.toString()
    .split("\n")
    .filter((line) => line.includes(marker) && !line.startsWith("Z"));

const isRunning = (pid: number) =>
  !["", "Z"].includes(
    Bun.spawnSync(["ps", "-o", "stat=", "-p", String(pid)])
      .stdout.toString()
      .trim()
      .slice(0, 1),
  );

const readPid = async (file: string) => {
  const read = () =>
    existsSync(file) ? Number(readFileSync(file, "utf-8")) : 0;
  await waitForExternalState({
    description: "the attempt writes its process ID",
    intervalMs: 20,
    timeoutMs: 20_000,
    read: async () => await Promise.resolve(read() > 0),
  });
  return read();
};

// Real processes run until retry.sh's own deadline and grace end, longer than
// Bun's default limit: run with the script runner's --timeout 35000.
describe("retry.sh attempt deadline", () => {
  test("cuts off a git fetch the server never answers and retries it", async () => {
    let requests = 0;
    let first: string[] = [];
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      idleTimeout: 0,
      fetch: async (request) => {
        requests += 1;
        const { pathname, port } = new URL(request.url);
        if (requests === 1) {
          first = running(`127.0.0.1:${port}/`);
          return await new Promise<Response>(() => {});
        }
        return pathname.endsWith("/info/refs")
          ? new Response(`${COMMIT}\trefs/heads/main\n`)
          : new Response("", { status: 404 });
      },
    });
    const url = `http://127.0.0.1:${String(server.port)}/`;
    try {
      // Long enough for the second attempt to finish on a loaded runner; the
      // first one never ends without a deadline.
      const result = await finish(
        retry(["git", "ls-remote", url], {
          RETRY_ATTEMPT_TIMEOUT_SECONDS: "5",
        }),
      );
      expect(result.exitCode, result.stderr).toBe(0);
      expect(result.stdout).toBe(`${COMMIT}\trefs/heads/main\n`);
      expect(result.stderr).toContain(
        "attempt 1/3 failed (timed out after 5s)",
      );
      expect(result.stderr).toContain("succeeded on attempt 2/3");
      // The transport is git's child, so stopping git alone would leave it.
      expect(first.some((line) => line.includes("git-remote-http"))).toBe(true);
      expect(running(url)).toEqual([]);
    } finally {
      await server.stop(true);
    }
  });

  test("kills an attempt whose processes ignore termination", async () => {
    const file = path.join(scratch(), "pid");
    const result = await finish(
      retry(
        [
          "bash",
          "-c",
          `trap '' TERM; (while :; do sleep 0.2; done) & echo $! > "$0"; wait`,
          file,
        ],
        { RETRY_ATTEMPTS: "1", RETRY_ATTEMPT_TIMEOUT_SECONDS: "3" },
      ),
    );
    expect(result.exitCode).toBe(124);
    expect(isRunning(await readPid(file))).toBe(false);
  });

  test.each([
    {
      name: "an answer code",
      env: { RETRY_PASSTHROUGH_EXIT_CODES: "124 143" },
    },
    { name: "an unlisted code", env: { RETRY_ONLY_EXIT_CODES: "134" } },
  ])("a deadline is never mistaken for $name", async ({ env }) => {
    const result = await finish(
      retry(["sleep", "30"], { ...env, RETRY_ATTEMPTS: "2" }),
    );
    expect(result.exitCode).toBe(124);
    expect(result.stderr).toContain("failed after 2 attempts (timed out");
  });

  test("an attempt within its deadline keeps its streams and exit code", async () => {
    const file = path.join(scratch(), "input");
    writeFileSync(file, "input\n");
    const child = Bun.spawn(
      [
        "bash",
        "-c",
        `exec < "$0"; "$@"`,
        file,
        "bash",
        RETRY,
        "bash",
        "-c",
        "cat; exit 7",
      ],
      {
        stdout: "pipe",
        stderr: "pipe",
        env: environment({
          RETRY_ATTEMPTS: "1",
          RETRY_ATTEMPT_TIMEOUT_SECONDS: "30",
        }),
      },
    );
    const result = await finish(child);
    expect(result).toEqual({ stdout: "input\n", stderr: "", exitCode: 7 });
  });

  test.each([
    { name: "", nested: [], body: "exec sleep 30" },
    {
      name: " that ignores it",
      nested: [],
      body: "trap '' TERM; while :; do sleep 0.2; done",
    },
    {
      name: " that ignores it in a nested retry.sh",
      nested: ["bash", RETRY],
      body: "trap '' TERM; while :; do sleep 0.2; done",
    },
    {
      name: " that ignores it two retry.sh deep",
      nested: ["bash", RETRY, "bash", RETRY],
      body: "trap '' TERM; while :; do sleep 0.2; done",
    },
  ])(
    "a signal to the script stops an attempt$name",
    async ({ nested, body }) => {
      const file = path.join(scratch(), "pid");
      const child = retry(
        [...nested, "bash", "-c", `echo $$ > "$0"; ${body}`, file],
        { RETRY_ATTEMPT_TIMEOUT_SECONDS: "25" },
      );
      const pid = await readPid(file);
      child.kill("SIGTERM");
      expect((await finish(child)).exitCode).toBe(143);
      expect(isRunning(pid)).toBe(false);
    },
  );

  test.each([
    { signal: "SIGTERM", exit: 143 },
    { signal: "SIGINT", exit: 130 },
  ] as const)(
    "a stop signal repeated after $signal prints nothing and still stops the attempt",
    async ({ exit, signal }) => {
      const directory = scratch();
      const file = path.join(directory, "pid");
      const startup = path.join(directory, "startup.sh");
      // Sends TERM while the handler changes its traps.
      writeFileSync(
        startup,
        `trap() {
  if [[ "\${FUNCNAME[1]:-}" == forward_signal ]]; then
    builtin trap "$@" $(echo x >> "${directory}/repeated"; kill -s TERM $$)
    return
  fi
  builtin trap "$@"
}
`,
      );
      const child = retry(
        ["/bin/sh", "-c", `echo $$ > "$0"; exec sleep 30`, file],
        { BASH_ENV: startup, RETRY_ATTEMPT_TIMEOUT_SECONDS: "25" },
      );
      const pid = await readPid(file);
      child.kill(signal);
      const result = await finish(child);
      expect(result).toEqual({ stdout: "", stderr: "", exitCode: exit });
      expect(existsSync(path.join(directory, "repeated"))).toBe(true);
      expect(isRunning(pid)).toBe(false);
    },
  );

  test.each(["3", "10", "x"])(
    "refuses a deadline at nesting %s, which it could not clean up",
    async (nesting) => {
      const file = path.join(scratch(), "ran");
      const result = await finish(
        retry(["touch", file], { RETRY_NESTING: nesting }),
      );
      expect(result.exitCode).toBe(2);
      expect(result.stderr).toContain("remove an outer retry.sh");
      expect(existsSync(file)).toBe(false);
    },
  );

  test("rejects a deadline that is not a positive integer", async () => {
    const result = await finish(
      retry(["true"], { RETRY_ATTEMPT_TIMEOUT_SECONDS: "1m" }),
    );
    expect(result.exitCode).toBe(2);
  });
});
