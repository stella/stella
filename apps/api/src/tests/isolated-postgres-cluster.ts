import { panic } from "better-result";
import {
  chownSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  orderedPostgresLogs,
  waitForTestPostgres,
} from "@stll/scripts/src/postgres-readiness";

/**
 * The image a container fixture starts when the environment names none: the
 * version CI's service containers run, pinned so a run never resolves a tag.
 * CI passes the service image the job has already pulled.
 */
const DEFAULT_CONTAINER_IMAGE =
  "postgres:18.7@sha256:64c8b0d31e4ab6ea665e8426ea406a94bf52de3c05b3a4a8bf713704eefa9328";

/**
 * A throwaway cluster never needs its writes to survive a crash: no flush, so
 * starting it and its DDL wait on no synchronous disk I/O on a busy runner.
 */
const NO_DURABILITY = [
  "-c",
  "fsync=off",
  "-c",
  "full_page_writes=off",
  "-c",
  "synchronous_commit=off",
] as const;

type IsolatedPostgresOptions = {
  prefix: string;
  database: string;
  user: string;
  password: string;
};

export const publishedPostgresPort = (binding: string) => {
  const port = /^127\.0\.0\.1:([1-9]\d{0,4})$/u.exec(binding)?.[1];
  if (port === undefined || Number(port) > 65_535) {
    return panic(`Unexpected PostgreSQL port binding: ${binding}`);
  }
  return port;
};

/** The callback receives a Bun SQL URL, including a socket path for native clusters. */
export const withIsolatedPostgresCluster = async <T>(
  { prefix, database, user, password }: IsolatedPostgresOptions,
  run: (databaseUrl: string) => Promise<T>,
): Promise<T> => {
  const native = Bun.which("initdb");
  // Keep the socket name within Darwin's sockaddr_un limit even with long TMPDIRs.
  const root = mkdtempSync(
    native === null ? path.join(tmpdir(), `${prefix}-`) : "/tmp/stella-pg-",
  );
  const dataDir = path.join(root, "data");
  const fixture =
    native === null
      ? ({
          type: "container",
          name: `${prefix}-${Bun.randomUUIDv7()}`,
        } as const)
      : ({ type: "native", initdb: native } as const);
  const runNativeAsPostgres =
    fixture.type === "native" && process.getuid?.() === 0;
  const postgresIdentity = runNativeAsPostgres
    ? {
        uid: Number(
          new TextDecoder().decode(
            Bun.spawnSync(["id", "-u", "postgres"], { stdout: "pipe" }).stdout,
          ),
        ),
        gid: Number(
          new TextDecoder().decode(
            Bun.spawnSync(["id", "-g", "postgres"], { stdout: "pipe" }).stdout,
          ),
        ),
      }
    : null;
  if (runNativeAsPostgres) {
    chownSync(root, postgresIdentity?.uid ?? 0, postgresIdentity?.gid ?? 0);
  }
  const command = (cmd: string[]) =>
    Bun.spawnSync(
      runNativeAsPostgres ? ["runuser", "-u", "postgres", "--", ...cmd] : cmd,
      {
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env, PGPASSWORD: password, PGCONNECT_TIMEOUT: "10" },
      },
    );
  const checked = (cmd: string[]) => {
    const result = command(cmd);
    if (result.exitCode !== 0) {
      panic(
        `PostgreSQL fixture command failed: ${new TextDecoder().decode(result.stderr)}`,
      );
    }
    return result.stdout.toString().trim();
  };
  const url = new URL("postgres://127.0.0.1");
  url.username = user;
  url.password = password;
  url.pathname = database;
  let started = false;
  try {
    const passwordFile = path.join(root, "password");
    writeFileSync(passwordFile, `${password}\n`, { mode: 0o600 });
    if (runNativeAsPostgres) {
      chownSync(
        passwordFile,
        postgresIdentity?.uid ?? 0,
        postgresIdentity?.gid ?? 0,
      );
    }
    switch (fixture.type) {
      case "native":
        checked([
          fixture.initdb,
          "-D",
          dataDir,
          "-U",
          user,
          "--auth-local=scram-sha-256",
          "--auth-host=scram-sha-256",
          `--pwfile=${passwordFile}`,
          "-E",
          "utf-8",
          "--locale=C.UTF-8",
          "--no-sync",
        ]);
        started = true;
        checked([
          "pg_ctl",
          "-D",
          dataDir,
          "-w",
          "-l",
          path.join(root, "postgres.log"),
          "-o",
          [
            // The postmaster runs in dataDir. Its private socket directory
            // lets every native fixture use 5432 without a TCP listener.
            "-c listen_addresses='' -c port=5432 -c unix_socket_directories=.",
            ...NO_DURABILITY,
          ].join(" "),
          "start",
        ]);
        checked([
          "createdb",
          "-h",
          dataDir,
          "-p",
          "5432",
          "-U",
          user,
          database,
        ]);
        url.searchParams.set("path", dataDir);
        break;
      case "container":
        started = true;
        checked([
          "docker",
          "run",
          "--pull",
          process.env["CI"] !== undefined ||
          process.env["STELLA_ISOLATED_POSTGRES_IMAGE"] !== undefined
            ? "never"
            : "missing",
          "--name",
          fixture.name,
          "-e",
          `POSTGRES_USER=${user}`,
          "-e",
          `POSTGRES_PASSWORD=${password}`,
          "-e",
          `POSTGRES_DB=${database}`,
          "-e",
          "POSTGRES_INITDB_ARGS=--no-sync",
          // The data directory lives in memory: nothing outlives the fixture.
          "--tmpfs",
          "/var/lib/postgresql",
          "-p",
          "127.0.0.1::5432",
          "-d",
          process.env["STELLA_ISOLATED_POSTGRES_IMAGE"] ??
            DEFAULT_CONTAINER_IMAGE,
          ...NO_DURABILITY,
        ]);
        break;
      default:
        fixture satisfies never;
    }
    const readiness =
      fixture.type === "native"
        ? [
            "pg_isready",
            "-h",
            dataDir,
            "-p",
            "5432",
            "-U",
            user,
            "-d",
            database,
          ]
        : [
            "docker",
            "exec",
            fixture.name,
            "pg_isready",
            "-h",
            "127.0.0.1",
            "-U",
            user,
            "-d",
            database,
          ];
    const failure = await waitForTestPostgres({
      step: `Isolated PostgreSQL fixture ${prefix}`,
      now: () => performance.now(),
      sleep: async (ms) => Bun.sleep(ms),
      intervalMs: fixture.type === "container" ? 500 : 100,
      ready: () => command(readiness).exitCode === 0,
      status: () => {
        if (fixture.type === "native") {
          return existsSync(path.join(dataDir, "postmaster.pid"))
            ? "running"
            : "exited";
        }
        const inspected = command([
          "docker",
          "inspect",
          "--format",
          "{{.State.Status}}",
          fixture.name,
        ]);
        return inspected.exitCode === 0
          ? inspected.stdout.toString().trim()
          : {
              error:
                inspected.stderr.toString().trim() || "Docker inspect failed",
            };
      },
      logTail: () => {
        if (fixture.type === "native") {
          const log = path.join(root, "postgres.log");
          return existsSync(log)
            ? readFileSync(log, "utf-8")
                .trimEnd()
                .split("\n")
                .slice(-20)
                .join("\n")
            : "";
        }
        const log = command([
          "docker",
          "logs",
          "--timestamps",
          "--tail",
          "20",
          fixture.name,
        ]);
        return log.exitCode === 0
          ? orderedPostgresLogs(log.stdout.toString(), log.stderr.toString())
          : "";
      },
    });
    if (failure) {
      panic(failure);
    }
    if (fixture.type === "container") {
      const binding = checked(["docker", "port", fixture.name, "5432/tcp"]);
      url.port = publishedPostgresPort(binding);
    }
    return await run(url.href);
  } finally {
    try {
      if (started) {
        if (fixture.type === "native") {
          // Startup can fail before a PID exists; keep the original failure.
          if (existsSync(path.join(dataDir, "postmaster.pid"))) {
            checked(["pg_ctl", "-D", dataDir, "-m", "immediate", "-w", "stop"]);
          }
        } else {
          checked(["docker", "rm", "-fv", fixture.name]);
        }
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
};
