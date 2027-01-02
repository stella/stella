import { Result, TaggedError } from "better-result";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import { sha256Hex } from "@stll/sha256/node";

import {
  BETTERLEAKS_BINARY_SHA256,
  BETTERLEAKS_SHA256,
  BETTERLEAKS_VERSION,
} from "./betterleaks-pins";

class BetterleaksProvisionError extends TaggedError(
  "BetterleaksProvisionError",
)<{
  message: string;
  cause?: unknown;
}> {}

const hasPinnedVersion = (binary: string) => {
  const result = Bun.spawnSync([binary, "version"], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  return (
    result.exitCode === 0 &&
    result.stdout.toString().trim() === BETTERLEAKS_VERSION
  );
};

const downloadArchive = (url: string) => {
  const response = Bun.spawnSync(
    [
      "curl",
      "--fail",
      "--silent",
      "--show-error",
      "--location",
      "--proto",
      "=https",
      "--proto-redir",
      "=https",
      "--max-time",
      "120",
      "--max-filesize",
      "67108864",
      url,
    ],
    { stdin: "ignore", stdout: "pipe", stderr: "pipe", maxBuffer: 67_108_864 },
  );
  if (response.exitCode !== 0) {
    throw new BetterleaksProvisionError({
      message: `download failed: ${response.stderr.toString().trim()}`,
    });
  }
  return new Uint8Array(response.stdout);
};

type ResolveBetterleaksOptions = {
  platform?: string | undefined;
  arch?: string | undefined;
  cacheHome?: string;
  pathBinary?: string | null;
  download?: (url: string) => Uint8Array | Promise<Uint8Array>;
  // Tests supply a local fixture archive and its digest; the hook always uses repo pins.
  checksums?: Readonly<Record<keyof typeof BETTERLEAKS_SHA256, string>>;
  binaryChecksums?: Readonly<Record<keyof typeof BETTERLEAKS_SHA256, string>>;
};

const hasPinnedBytes = (
  binary: string | null,
  digest: string,
): binary is string =>
  binary !== null &&
  existsSync(binary) &&
  sha256Hex(readFileSync(binary)) === digest;

/** Cached archives are reverified; an executable is trusted only by its pinned release bytes. */
export const resolveBetterleaks = async ({
  platform = process.platform,
  arch = process.arch,
  cacheHome = process.env["XDG_CACHE_HOME"] || path.join(homedir(), ".cache"),
  pathBinary = Bun.which("betterleaks"),
  download = downloadArchive,
  checksums = BETTERLEAKS_SHA256,
  binaryChecksums = BETTERLEAKS_BINARY_SHA256,
}: ResolveBetterleaksOptions = {}) =>
  Result.tryPromise({
    try: async () => {
      if (
        (platform !== "linux" && platform !== "darwin") ||
        (arch !== "x64" && arch !== "arm64")
      ) {
        throw new BetterleaksProvisionError({
          message: `unsupported betterleaks platform ${platform}/${arch}`,
        });
      }
      const digest = checksums[`${platform}-${arch}`];
      const cache = path.join(
        cacheHome,
        "stella",
        "betterleaks",
        BETTERLEAKS_VERSION,
        `${platform}-${arch}`,
      );
      // An installed or cached executable with the pinned release bytes needs
      // no archive: hosts that install the scanner ahead of time (offline
      // sandboxes included) never download here.
      const binaryDigest = binaryChecksums[`${platform}-${arch}`];
      for (const candidate of [pathBinary, path.join(cache, "betterleaks")]) {
        if (hasPinnedBytes(candidate, binaryDigest)) {
          return candidate;
        }
      }
      mkdirSync(cache, { recursive: true, mode: 0o700 });
      const scratch = mkdtempSync(path.join(cache, ".provision-"));
      const archive = path.join(cache, "archive.tar.gz");
      try {
        const name = `betterleaks_${BETTERLEAKS_VERSION}_${platform}_${arch}.tar.gz`;
        const bytes = existsSync(archive)
          ? readFileSync(archive)
          : await download(
              `https://github.com/betterleaks/betterleaks/releases/download/v${BETTERLEAKS_VERSION}/${name}`,
            );
        if (sha256Hex(bytes) !== digest) {
          throw new BetterleaksProvisionError({
            message: `checksum mismatch for ${name}; remove ${archive} and retry`,
          });
        }
        const verifiedArchive = path.join(scratch, "archive.tar.gz");
        writeFileSync(verifiedArchive, bytes, { mode: 0o600 });
        // Only this member is read, to stdout: archive paths cannot write files.
        const extracted = Bun.spawnSync(
          ["tar", "-xOzf", verifiedArchive, "betterleaks"],
          {
            stdin: "ignore",
            stdout: "pipe",
            stderr: "pipe",
          },
        );
        if (extracted.exitCode !== 0 || extracted.stdout.length === 0) {
          throw new BetterleaksProvisionError({
            message: `cannot extract betterleaks from ${name}`,
          });
        }
        // A PATH version string cannot attest the executable. Compare bytes
        // with the member extracted only after the release archive was verified.
        const installed =
          pathBinary !== null &&
          existsSync(pathBinary) &&
          sha256Hex(readFileSync(pathBinary)) === sha256Hex(extracted.stdout)
            ? pathBinary
            : undefined;
        const binary = path.join(scratch, "betterleaks");
        writeFileSync(binary, extracted.stdout, { mode: 0o700 });
        if (!hasPinnedVersion(binary)) {
          throw new BetterleaksProvisionError({
            message: `provisioned betterleaks does not report version ${BETTERLEAKS_VERSION}`,
          });
        }
        // Publish only complete, verified files; parallel hooks use independent scratch dirs.
        renameSync(verifiedArchive, archive);
        const cachedBinary = path.join(cache, "betterleaks");
        renameSync(binary, cachedBinary);
        return installed ?? cachedBinary;
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
    },
    catch: (cause) =>
      new BetterleaksProvisionError({
        message: `cannot provision betterleaks ${BETTERLEAKS_VERSION}: ${String(cause)}`,
        cause,
      }),
  });

if (import.meta.main) {
  const result = await resolveBetterleaks();
  if (result.isErr()) {
    console.error(`error: ${result.error.message}; secret scanning refused.`);
    process.exit(1);
  }
  console.log(result.value);
}
