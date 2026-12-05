import { spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { setTimeout as sleepMs } from "node:timers/promises";

import { childExitStatus } from "../packages/scripts/src/child-exit-status.ts";
import {
  REGISTRY_ATTEMPT_MS,
  REGISTRY_BACKOFF_MS,
  retryRegistryOperation,
} from "./registry-retry.ts";

const NON_RETRYABLE_AUTH_ERROR =
  /incorrect username or password|invalid username or password|bad credentials|unauthorized: authentication required|401 unauthorized|403 forbidden/iu;

type LoginAttempt =
  | { kind: "authenticated"; index: number }
  | {
      kind:
        | "registry-authentication"
        | "registry-unavailable"
        | "docker-login-execution";
      status: number;
    };

export const isNonRetryableLoginError = (output: string): boolean =>
  NON_RETRYABLE_AUTH_ERROR.test(output);

const escapeCommandData = (value: string): string =>
  value.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");

const maskSecret = (secret: string): void => {
  for (const line of secret.split(/\r?\n/u)) {
    if (line.length > 0) {
      process.stdout.write(`::add-mask::${escapeCommandData(line)}\n`);
    }
  }
};

const parsePositiveInt = (raw: string, fallback: number): number => {
  const trimmed = raw.trim();
  if (!trimmed || !/^[1-9][0-9]*$/u.test(trimmed)) {
    return fallback;
  }
  return Number(trimmed);
};

const parseDelays = (raw: string, fallback: readonly number[]): number[] => {
  const trimmed = raw.trim();
  if (!trimmed) {
    return [...fallback];
  }
  const parts = trimmed.split(/\s+/u);
  if (parts.some((part) => !/^[0-9]+$/u.test(part))) {
    return [...fallback];
  }
  return parts.map(Number);
};

const defaultSleep = async (seconds: number): Promise<void> => {
  await sleepMs(seconds * 1000);
};

const saveState = (
  statePath: string | undefined,
  entries: Readonly<Record<string, string>>,
): void => {
  if (!statePath) {
    return;
  }
  const lines = Object.entries(entries).map(([key, value]) => {
    const clean = value.replaceAll("\r", "").replaceAll("\n", "");
    return `${key}=${clean}\n`;
  });
  appendFileSync(statePath, lines.join(""), "utf-8");
};

export type DockerLoginOptions = {
  registry?: string;
  username: string;
  password: string;
  logout?: string;
  attempts?: number;
  delaysSeconds?: readonly number[];
  statePath?: string | undefined;
  dockerBin?: string;
  sleep?: (seconds: number) => Promise<void>;
};

export const runDockerLogin = async (
  options: DockerLoginOptions,
): Promise<number> => {
  const registry = (options.registry ?? "").trim();
  const username = options.username.trim();
  const password = options.password;
  const logout = (options.logout ?? "true").trim() || "true";
  const maxAttempts = REGISTRY_BACKOFF_MS.length + 1;
  const attempts = Math.min(
    maxAttempts,
    Math.max(1, options.attempts ?? maxAttempts),
  );
  const delays = options.delaysSeconds ?? [];
  const backoffMs = REGISTRY_BACKOFF_MS.slice(0, attempts - 1).map(
    (fallback, index) => {
      const delay = delays[Math.min(index, delays.length - 1)];
      return delay === undefined
        ? fallback
        : Math.min(15, Math.max(0, delay)) * 1000;
    },
  );
  const dockerBin = options.dockerBin ?? "docker";
  const sleep = options.sleep ?? defaultSleep;
  const target = registry || "Docker Hub";

  if (!username) {
    process.stderr.write("::error::docker-login: username is required\n");
    return 1;
  }
  if (!password) {
    process.stderr.write("::error::docker-login: password is required\n");
    return 1;
  }

  maskSecret(password);

  const args = ["login", "--username", username, "--password-stdin"];
  if (registry) {
    args.push(registry);
  }

  const result = await retryRegistryOperation<LoginAttempt>({
    attempt: (index) => {
      const child = spawnSync(dockerBin, args, {
        input: `${password}\n`,
        encoding: "utf-8",
        maxBuffer: 1024 * 1024,
        timeout: REGISTRY_ATTEMPT_MS,
        killSignal: "SIGKILL",
        stdio: ["pipe", "pipe", "pipe"],
      });
      const status = childExitStatus(child);
      if (status === 0 && !child.error) {
        return { kind: "authenticated", index };
      }
      if (
        child.error &&
        !("code" in child.error && child.error.code === "ETIMEDOUT")
      ) {
        return { kind: "docker-login-execution", status: status || 1 };
      }
      // Docker diagnostics can contain the registry's token URL and query.
      const kind = isNonRetryableLoginError(`${child.stdout}\n${child.stderr}`)
        ? "registry-authentication"
        : "registry-unavailable";
      return { kind, status: status || 1 };
    },
    shouldRetry: ({ kind }) => kind === "registry-unavailable",
    wait: async (delay) => {
      process.stderr.write(
        `docker login ${escapeCommandData(target)}: registry unavailable; retrying in ${delay / 1000}s\n`,
      );
      await sleep(delay / 1000);
    },
    backoffMs,
  });
  if (result.kind === "authenticated") {
    process.stdout.write(`Login Succeeded (${escapeCommandData(target)})\n`);
    if (result.index > 0) {
      process.stderr.write(
        `::warning::docker login ${escapeCommandData(target)} succeeded on attempt ${result.index + 1}/${attempts}\n`,
      );
    }
    saveState(options.statePath, { logged_in: "true", registry, logout });
    return 0;
  }
  const detail = {
    "registry-unavailable": `Registry unavailable after ${attempts} attempts`,
    "registry-authentication": "Registry rejected the credentials",
    "docker-login-execution": "Docker login could not run",
  }[result.kind];
  process.stderr.write(
    `::error title=${result.kind}::docker login ${escapeCommandData(target)}: ${detail}\n`,
  );
  return result.status;
};

export type DockerLogoutOptions = {
  loggedIn?: string | undefined;
  registry?: string | undefined;
  logout?: string | undefined;
  dockerBin?: string | undefined;
};

export const runDockerLogout = (options: DockerLogoutOptions): number => {
  if (options.loggedIn !== "true" || options.logout === "false") {
    return 0;
  }
  const registry = (options.registry ?? "").trim();
  const dockerBin = options.dockerBin ?? "docker";
  const args = registry ? ["logout", registry] : ["logout"];
  const result = spawnSync(dockerBin, args, {
    encoding: "utf-8",
    maxBuffer: 1024 * 1024,
    timeout: 30_000,
    killSignal: "SIGKILL",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.stdout) {
    process.stdout.write(result.stdout);
  }
  if (result.stderr) {
    process.stderr.write(result.stderr);
  }
  const status = childExitStatus(result);
  if (status !== 0) {
    const target = registry || "Docker Hub";
    process.stderr.write(
      `::warning::docker logout ${target} exited with status ${status}\n`,
    );
  }
  return 0;
};

export const runDockerLoginFromEnv = async (): Promise<void> => {
  process.exitCode = childExitStatus(
    await runDockerLogin({
      registry: process.env["INPUT_REGISTRY"] ?? "",
      username: process.env["INPUT_USERNAME"] ?? "",
      password: process.env["INPUT_PASSWORD"] ?? "",
      logout: process.env["INPUT_LOGOUT"] ?? "true",
      attempts: parsePositiveInt(process.env["INPUT_ATTEMPTS"] ?? "3", 3),
      delaysSeconds: parseDelays(
        process.env["INPUT_DELAYS-SECONDS"] ?? "",
        REGISTRY_BACKOFF_MS.map((delay) => delay / 1000),
      ),
      statePath: process.env["GITHUB_STATE"],
    }),
  );
};

export const runDockerLogoutFromEnv = (): void => {
  process.exitCode = runDockerLogout({
    loggedIn: process.env["STATE_logged_in"],
    registry: process.env["STATE_registry"],
    logout: process.env["STATE_logout"],
  });
};

if (import.meta.main) {
  await runDockerLoginFromEnv();
}
