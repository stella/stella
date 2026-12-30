import { buildCommand } from "@stricli/core";
import type { Command } from "@stricli/core";
import { Result, TaggedError, type TaggedErrorClass } from "better-result";
import { chmod, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import * as v from "valibot";

import { parseIntegerToken } from "@stll/agent-input/numeric-token";
import { createFetchWithTimeout, type Fetcher } from "@stll/fetch";
import {
  readBodyJsonWithIdleDeadline,
  readBodyTextWithIdleDeadline,
  readBodyWithIdleDeadline,
} from "@stll/fetch/body-reader";

import { CliCommandError } from "../cli-exit-code.js";
import type { Context } from "../context.js";
import { CLI_VERSION } from "../generated/cli-version.js";
import {
  detectInstallChannel,
  type InstallChannel,
  upgradeCommandFor,
} from "../install-channel.js";
import { EXIT_CODES } from "../mcp-constants.js";
import { buildServerFlag } from "../output-flags.js";
import { sha256Hex } from "../sha256.js";

const LATEST_VERSION_URL = "https://registry.npmjs.org/@stll/cli/latest";
const RELEASE_DOWNLOAD_URL =
  "https://github.com/stella/stella/releases/download";
const HEADERS_TIMEOUT_MS = 30_000;
// A slow line may take as long as it needs while bytes keep arriving.
const BODY_IDLE_MS = 30_000;
const TEXT_LIMIT = { idleMs: BODY_IDLE_MS, maxBytes: 1024 * 1024 };
const EXECUTABLE_LIMIT = { idleMs: BODY_IDLE_MS, maxBytes: 512 * 1024 * 1024 };
// The installer fetches the same file, so npm is the way on. The executable it
// placed stays first in PATH until it is removed.
const npmInstallHint = (executablePath: string): string =>
  `To install with npm instead, remove ${executablePath} first, then run ${upgradeCommandFor("npm")}. While the old file stays, it may run instead of the new version.`;
const latestVersionSchema = v.object({ version: v.string() });
const NativeUpdateErrorBase: TaggedErrorClass<"NativeUpdateError"> =
  TaggedError("NativeUpdateError");
export class NativeUpdateError extends NativeUpdateErrorBase<{
  message: string;
  cause?: unknown;
}> {}

type StableVersion = { major: number; minor: number; patch: number };

const parseStableVersion = (version: string): StableVersion | undefined => {
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u.exec(version);
  if (match === null) {
    return undefined;
  }
  const major = parseIntegerToken(match.at(1), { sign: "unsigned" });
  const minor = parseIntegerToken(match.at(2), { sign: "unsigned" });
  const patch = parseIntegerToken(match.at(3), { sign: "unsigned" });
  if (Result.isError(major) || Result.isError(minor) || Result.isError(patch)) {
    return undefined;
  }
  return { major: major.value, minor: minor.value, patch: patch.value };
};

/** The newest published CLI version; npm names it once its files are public. */
const readLatestVersion = async (
  fetcher: Fetcher,
): Promise<Result<string, NativeUpdateError>> => {
  const response = await createFetchWithTimeout(fetcher)(LATEST_VERSION_URL, {
    timeout: { type: "headers", ms: HEADERS_TIMEOUT_MS },
    redirect: "error",
  });
  if (!response.ok) {
    return Result.err(
      new NativeUpdateError({
        message: `Could not read the latest CLI version from npm (HTTP ${response.status}); installation was not changed.`,
      }),
    );
  }
  const latest = v.safeParse(
    latestVersionSchema,
    await readBodyJsonWithIdleDeadline(response, TEXT_LIMIT),
  );
  if (
    !latest.success ||
    parseStableVersion(latest.output.version) === undefined
  ) {
    return Result.err(
      new NativeUpdateError({
        message: "npm names a missing or malformed stable CLI version.",
      }),
    );
  }
  return Result.ok(latest.output.version);
};

type DownloadAssetOptions = {
  name: string;
  version: string;
  executablePath: string;
  fetcher: Fetcher;
};

const downloadAsset = async ({
  name,
  version,
  executablePath,
  fetcher,
}: DownloadAssetOptions): Promise<Result<Response, NativeUpdateError>> => {
  let url = `${RELEASE_DOWNLOAD_URL}/cli-v${version}/${name}`;
  for (let redirects = 0; redirects < 5; redirects += 1) {
    // oxlint-disable-next-line no-network-await-in-loop/no-network-await-in-loop -- each address comes from the previous redirect; five at most
    const response = await createFetchWithTimeout(fetcher)(url, {
      timeout: { type: "headers", ms: HEADERS_TIMEOUT_MS },
      redirect: "manual",
    });
    if (![301, 302, 303, 307, 308].includes(response.status)) {
      return response.ok
        ? Result.ok(response)
        : Result.err(
            new NativeUpdateError({
              message: `Could not download ${name} of stella ${version} (HTTP ${response.status}); installation was not changed. ${npmInstallHint(executablePath)}`,
            }),
          );
    }
    const location = response.headers.get("location");
    if (location === null) {
      return Result.err(
        new NativeUpdateError({
          message: "CLI release redirect has no location.",
        }),
      );
    }
    // The first address names the version. GitHub answers it from its file
    // host; a redirect back to github.com could name another release.
    const target = new URL(location, url);
    if (
      target.protocol !== "https:" ||
      !target.hostname.endsWith(".githubusercontent.com")
    ) {
      return Result.err(
        new NativeUpdateError({
          message: "CLI release downloads require a verified HTTPS GitHub URL.",
        }),
      );
    }
    url = target.href;
  }
  return Result.err(
    new NativeUpdateError({ message: "Too many CLI release redirects." }),
  );
};

type UpdateNativeOptions = {
  channel: InstallChannel;
  executablePath: string;
  platform?: NodeJS.Platform;
  arch?: string;
  allowDowngrade?: boolean;
  beforeReplace?: (change: {
    from: string;
    to: string;
    direction: "upgrade" | "downgrade";
  }) => void;
  fetcher?: Fetcher;
};

export const updateNative = async ({
  channel,
  executablePath,
  platform = process.platform,
  arch = process.arch,
  allowDowngrade = false,
  beforeReplace,
  fetcher = fetch,
}: UpdateNativeOptions): Promise<Result<string, NativeUpdateError>> => {
  if (channel !== "native") {
    return Result.err(
      new NativeUpdateError({
        message: `This installation is managed by ${channel}; run ${upgradeCommandFor(channel)}.`,
      }),
    );
  }
  const os = platform === "win32" ? "windows" : platform;
  if (
    !(
      (os === "darwin" || os === "linux") &&
      (arch === "arm64" || arch === "x64")
    ) &&
    !(os === "windows" && arch === "x64")
  ) {
    return Result.err(
      new NativeUpdateError({
        message: `Unsupported platform: ${os}-${arch}.`,
      }),
    );
  }
  const asset = `stella-${os}-${arch}${os === "windows" ? ".exe" : ""}`;
  const download = await Result.tryPromise({
    try: async () => {
      const latest = await readLatestVersion(fetcher);
      if (Result.isError(latest)) {
        return latest;
      }
      const version = latest.value;
      const current = parseStableVersion(CLI_VERSION);
      const target = parseStableVersion(version);
      if (current === undefined || target === undefined) {
        return Result.err(
          new NativeUpdateError({
            message: "Could not compare stable CLI release versions.",
          }),
        );
      }
      const comparison =
        target.major - current.major ||
        target.minor - current.minor ||
        target.patch - current.patch;
      if (comparison < 0 && !allowDowngrade) {
        return Result.err(
          new NativeUpdateError({
            message: `Refusing to downgrade stella ${CLI_VERSION} -> ${version}; repeat with --allow-downgrade to opt in.`,
          }),
        );
      }
      if (comparison === 0) {
        return Result.ok(`stella ${CLI_VERSION} is already current.`);
      }
      const binary = await downloadAsset({
        executablePath,
        name: asset,
        version,
        fetcher,
      });
      if (Result.isError(binary)) {
        return binary;
      }
      const sums = await downloadAsset({
        executablePath,
        name: "checksums.txt",
        version,
        fetcher,
      });
      if (Result.isError(sums)) {
        return sums;
      }
      const bytes = await readBodyWithIdleDeadline(
        binary.value,
        EXECUTABLE_LIMIT,
      );
      const expected = (
        await readBodyTextWithIdleDeadline(sums.value, TEXT_LIMIT)
      )
        .split(/\r?\n/u)
        .map((line) => line.trim().split(/\s+/u))
        .find((parts) => parts.at(1) === asset)
        ?.at(0);
      if (
        expected === undefined ||
        !/^[a-fA-F0-9]{64}$/u.test(expected) ||
        sha256Hex(bytes) !== expected.toLowerCase()
      ) {
        return Result.err(
          new NativeUpdateError({
            message:
              "CLI checksum verification failed; installation was not changed.",
          }),
        );
      }
      beforeReplace?.({
        from: CLI_VERSION,
        to: version,
        direction: comparison < 0 ? "downgrade" : "upgrade",
      });
      // Stage beside the executable so rename stays on the same filesystem.
      const staging = await mkdtemp(
        path.join(path.dirname(executablePath), ".stella-update-"),
      );
      const replacement = path.join(staging, path.basename(executablePath));
      const replaced = await Result.tryPromise(async () => {
        await writeFile(replacement, bytes, { mode: 0o755 });
        await chmod(replacement, 0o755);
        if (platform === "win32") {
          // Windows permits renaming a running executable, but not overwriting it.
          const previous = path.join(staging, "previous.exe");
          await rename(executablePath, previous);
          const moved = await Result.tryPromise(async () =>
            rename(replacement, executablePath),
          );
          if (Result.isError(moved)) {
            await rename(previous, executablePath);
            return Result.err(
              new NativeUpdateError({
                message: "Could not replace the CLI executable.",
                cause: moved.error,
              }),
            );
          }
        } else {
          await rename(replacement, executablePath);
        }
        return Result.ok(`Updated stella ${CLI_VERSION} -> ${version}.`);
      });
      if (platform === "win32" && Result.isError(replaced)) {
        // A failed rollback must retain the previous executable for recovery.
        return Result.err(
          new NativeUpdateError({
            message: `Could not replace stella; recovery files remain at ${staging}.`,
            cause: replaced.error,
          }),
        );
      }
      const cleanup = await Result.tryPromise(async () =>
        rm(staging, { recursive: true, force: true }),
      );
      if (Result.isError(cleanup) && platform !== "win32") {
        return Result.err(
          new NativeUpdateError({
            message: `Could not remove staging directory ${staging}.`,
            cause: cleanup.error,
          }),
        );
      }
      if (Result.isError(replaced)) {
        return Result.err(
          new NativeUpdateError({
            message: "Could not replace the CLI executable.",
            cause: replaced.error,
          }),
        );
      }
      if (Result.isError(cleanup)) {
        return Result.ok(
          `Updated stella. Remove ${staging} after exiting stella.`,
        );
      }
      return replaced.value;
    },
    catch: (cause) =>
      new NativeUpdateError({
        message: "Could not complete the stella update.",
        cause,
      }),
  });
  return Result.isError(download) ? download : download.value;
};

export const updateCommand: Command<Context> = buildCommand<
  { server: string | undefined; "allow-downgrade": boolean | undefined },
  [],
  Context
>({
  docs: { brief: "Update a standalone stella installation" },
  parameters: {
    flags: {
      ...buildServerFlag(),
      "allow-downgrade": {
        kind: "boolean",
        optional: true,
        brief: "Explicitly permit replacing this CLI with an older release",
      },
    },
  },
  func: async function func(this: Context, flags) {
    const channel = await detectInstallChannel({ configDir: this.configDir });
    if (Result.isError(channel)) {
      return new CliCommandError(channel.error.message, EXIT_CODES.validation);
    }
    const result = await updateNative({
      channel: channel.value,
      executablePath: this.process.execPath,
      allowDowngrade: flags["allow-downgrade"] === true,
      beforeReplace: ({ from, to, direction }) => {
        this.process.stdout.write(
          `${direction === "downgrade" ? "Warning: downgrading" : "Updating"} stella ${from} -> ${to}.\n`,
        );
      },
    });
    if (Result.isError(result)) {
      return new CliCommandError(result.error.message, EXIT_CODES.validation);
    }
    this.process.stdout.write(`${result.value}\n`);
    return undefined;
  },
});
