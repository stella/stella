import { Result } from "better-result";
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  copyFile,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import type { Fetcher } from "@stll/fetch";

import { CLI_VERSION } from "../generated/cli-version.js";
import {
  backgroundUpdateCheckEnabled,
  detectInstallChannel,
  upgradeCommandFor,
} from "../install-channel.js";
import { sha256Hex } from "../sha256.js";
import { updateNative } from "./update.js";

const replacement = new TextEncoder().encode("new executable");
const newerVersion = `${Number(CLI_VERSION.split(".").at(0)) + 1}.0.0`;
const fakeRelease =
  (
    checksum: string,
    version = newerVersion,
    requests: string[] = [],
    asset = "stella-linux-x64",
  ): Fetcher =>
  async (input) => {
    const url = new URL(
      input instanceof Request ? input.url : input.toString(),
    );
    requests.push(url.href);
    if (url.hostname === "registry.npmjs.org") {
      return Response.json({ version });
    }
    if (url.hostname === "github.com") {
      return new Response(null, {
        status: 302,
        headers: {
          location: `https://release-assets.githubusercontent.com${url.pathname}`,
        },
      });
    }
    return new Response(
      url.pathname.endsWith("checksums.txt")
        ? `${checksum}  ${asset}\n`
        : replacement,
    );
  };

// Windows can hold the file of a program that has just ended for a few seconds.
// A loop, because Bun's rm ignores maxRetries and retryDelay.
const removeOnceReleased = async (dir: string) => {
  // real-time: Windows gives no signal when it releases the file; 40 waits of 250 ms.
  for (let waits = 0; ; waits += 1) {
    try {
      await rm(dir, { recursive: true, force: true });
      return;
    } catch (error) {
      const held =
        error instanceof Error &&
        "code" in error &&
        (error.code === "EBUSY" ||
          error.code === "EPERM" ||
          error.code === "ENOTEMPTY");
      if (!held || waits === 40) {
        throw error;
      }
      // real-time: see above.
      // oxlint-disable-next-line no-real-timers-in-tests/no-real-timers-in-tests -- nothing signals that Windows has released the file
      await Bun.sleep(250);
    }
  }
};

describe("native self update", () => {
  test("a missing channel marker defaults to npm", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "stella-channel-"));
    try {
      expect(
        await detectInstallChannel({
          configDir: dir,
          entrypoint: "/tmp/stella",
          executablePath: "/tmp/stella",
        }),
      ).toEqual(Result.ok("npm"));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("channel read failures and invalid records return tagged errors", async () => {
    const dir = await mkdtemp(
      path.join(os.tmpdir(), "stella-channel-failure-"),
    );
    const options = {
      configDir: dir,
      entrypoint: "/native/stella",
      executablePath: "/native/stella",
    };
    try {
      await mkdir(path.join(dir, "install-channel"));
      const unreadable = await detectInstallChannel(options);
      expect(Result.isError(unreadable)).toBe(true);
      if (Result.isError(unreadable)) {
        expect(unreadable.error._tag).toBe("InstallChannelError");
        expect(unreadable.error.cause).toMatchObject({ code: "EISDIR" });
      }
      await rm(path.join(dir, "install-channel"), { recursive: true });
      await writeFile(path.join(dir, "install-channel"), "unknown-channel");
      const invalid = await detectInstallChannel(options);
      expect(Result.isError(invalid)).toBe(true);
      if (Result.isError(invalid)) {
        expect(invalid.error.message).toContain("invalid");
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test.each([
    "http://release-assets.githubusercontent.com/stella",
    "https://example.test/stella",
    "https://github.com/stella/stella/releases/download/cli-v1.0.0/stella-linux-x64",
  ])(
    "refuses a release redirect to %s before requesting it",
    async (location) => {
      const requests: string[] = [];
      const result = await updateNative({
        channel: "native",
        executablePath: "/unused",
        platform: "linux",
        arch: "x64",
        fetcher: async (input) => {
          const url = input instanceof Request ? input.url : input.toString();
          requests.push(url);
          return url.startsWith("https://registry.npmjs.org/")
            ? Response.json({ version: newerVersion })
            : new Response(null, { status: 302, headers: { location } });
        },
      });
      expect(Result.isError(result)).toBe(true);
      expect(requests).toEqual([
        "https://registry.npmjs.org/@stll/cli/latest",
        `https://github.com/stella/stella/releases/download/cli-v${newerVersion}/stella-linux-x64`,
      ]);
    },
  );

  test("checksum failure preserves the executable and leaves no staged binary", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "stella-update-"));
    try {
      const executablePath = path.join(dir, "stella");
      await writeFile(executablePath, "old executable");
      const result = await updateNative({
        channel: "native",
        executablePath,
        platform: "linux",
        arch: "x64",
        fetcher: fakeRelease("0".repeat(64)),
      });
      expect(Result.isError(result)).toBe(true);
      if (Result.isError(result)) {
        expect(result.error.message).toContain("checksum verification failed");
      }
      expect(await readFile(executablePath, "utf-8")).toBe("old executable");
      expect(await readdir(dir)).toEqual(["stella"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a verified release atomically replaces the executable", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "stella-update-"));
    try {
      const executablePath = path.join(dir, "stella");
      await writeFile(executablePath, "old executable");
      const oldHandle = await open(executablePath, "r");
      try {
        const result = await updateNative({
          channel: "native",
          executablePath,
          platform: "linux",
          arch: "x64",
          fetcher: fakeRelease(sha256Hex(replacement)),
          beforeReplace: ({ from, to, direction }) => {
            expect({ from, to, direction }).toEqual({
              from: CLI_VERSION,
              to: newerVersion,
              direction: "upgrade",
            });
            expect(readFileSync(executablePath, "utf-8")).toBe(
              "old executable",
            );
          },
        });
        expect(Result.isOk(result)).toBe(true);
        expect(await readFile(executablePath, "utf-8")).toBe("new executable");
        expect(await oldHandle.readFile("utf-8")).toBe("old executable");
        expect(await readdir(dir)).toEqual(["stella"]);
      } finally {
        await oldHandle.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  // Windows refuses to overwrite a running program, so this needs a real one.
  // timeout: copying and starting the runtime takes longer on a cold disk.
  test("a running executable is replaced and keeps running", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "stella-running-"));
    const windows = process.platform === "win32";
    const executablePath = path.join(dir, windows ? "stella.exe" : "stella");
    await copyFile(process.execPath, executablePath);
    const child = Bun.spawn(
      [
        executablePath,
        "--eval",
        "process.stdout.write('up'); setInterval(() => {}, 1000);",
      ],
      { stdout: "pipe", stderr: "inherit" },
    );
    try {
      const started = await child.stdout.getReader().read();
      expect(new TextDecoder().decode(started.value)).toBe("up");
      const result = await updateNative({
        channel: "native",
        executablePath,
        fetcher: fakeRelease(
          sha256Hex(replacement),
          newerVersion,
          [],
          `stella-${windows ? "windows" : process.platform}-${process.arch}${windows ? ".exe" : ""}`,
        ),
      });
      expect(result).toMatchObject({
        value: expect.stringContaining("Updated stella"),
      });
      expect(await readFile(executablePath, "utf-8")).toBe("new executable");
      expect(child.exitCode).toBeNull();
    } finally {
      child.kill();
      await child.exited;
      await removeOnceReleased(dir);
    }
  }, 30_000);

  test("a lower latest release refuses before changing the executable", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "stella-downgrade-"));
    const executablePath = path.join(dir, "stella");
    const requests: string[] = [];
    try {
      await writeFile(executablePath, "old executable");
      const result = await updateNative({
        channel: "native",
        executablePath,
        platform: "linux",
        arch: "x64",
        fetcher: fakeRelease(sha256Hex(replacement), "0.0.1", requests),
      });
      expect(Result.isError(result)).toBe(true);
      if (Result.isError(result)) {
        expect(result.error.message).toContain("--allow-downgrade");
      }
      expect(await readFile(executablePath, "utf-8")).toBe("old executable");
      expect(await readdir(dir)).toEqual(["stella"]);
      expect(requests.some((url) => url.endsWith("checksums.txt"))).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("an equal latest version leaves the executable alone", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "stella-equal-update-"));
    const executablePath = path.join(dir, "stella");
    try {
      await writeFile(executablePath, "old executable");
      const result = await updateNative({
        channel: "native",
        executablePath,
        platform: "linux",
        arch: "x64",
        fetcher: fakeRelease(sha256Hex(replacement), CLI_VERSION),
      });
      expect(result).toEqual(
        Result.ok(`stella ${CLI_VERSION} is already current.`),
      );
      expect(await readFile(executablePath, "utf-8")).toBe("old executable");
      expect(await readdir(dir)).toEqual(["stella"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("an explicit downgrade verifies and reports the transition before replacing", async () => {
    const dir = await mkdtemp(
      path.join(os.tmpdir(), "stella-opt-in-downgrade-"),
    );
    const executablePath = path.join(dir, "stella");
    const transitions: string[] = [];
    try {
      await writeFile(executablePath, "old executable");
      const result = await updateNative({
        channel: "native",
        executablePath,
        platform: "linux",
        arch: "x64",
        allowDowngrade: true,
        fetcher: fakeRelease(sha256Hex(replacement), "0.0.1"),
        beforeReplace: ({ from, to, direction }) => {
          expect(readFileSync(executablePath, "utf-8")).toBe("old executable");
          transitions.push(`${direction}: ${from} -> ${to}`);
        },
      });
      expect(Result.isOk(result)).toBe(true);
      expect(transitions).toEqual([`downgrade: ${CLI_VERSION} -> 0.0.1`]);
      expect(await readFile(executablePath, "utf-8")).toBe("new executable");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test.each(["not-a-version", "01.2.3", "1.2", "1.2.3-rc.1"])(
    "a malformed release version %s refuses before replacement",
    async (version) => {
      const result = await updateNative({
        channel: "native",
        executablePath: "/unused",
        platform: "linux",
        arch: "x64",
        fetcher: fakeRelease(sha256Hex(replacement), version),
      });
      expect(Result.isError(result)).toBe(true);
      if (Result.isError(result)) {
        expect(result.error.message).toContain("malformed stable CLI version");
      }
    },
  );

  test.each([
    { failing: "registry.npmjs.org", says: "from npm (HTTP 404)" },
    { failing: "github.com", says: "npm i -g @stll/cli@latest" },
  ])(
    "a missing answer from $failing changes nothing",
    async ({ failing, says }) => {
      const dir = await mkdtemp(path.join(os.tmpdir(), "stella-missing-"));
      const executablePath = path.join(dir, "stella");
      const release = fakeRelease(sha256Hex(replacement));
      try {
        await writeFile(executablePath, "old executable");
        const result = await updateNative({
          channel: "native",
          executablePath,
          platform: "linux",
          arch: "x64",
          fetcher: async (input, init) =>
            new URL(input instanceof Request ? input.url : input.toString())
              .hostname === failing
              ? new Response(null, { status: 404 })
              : await release(input, init),
        });
        expect(Result.isError(result)).toBe(true);
        if (Result.isError(result)) {
          expect(result.error.message).toContain(says);
          expect(
            result.error.message.includes(`remove ${executablePath}`),
          ).toBe(failing === "github.com");
        }
        expect(await readFile(executablePath, "utf-8")).toBe("old executable");
        expect(await readdir(dir)).toEqual(["stella"]);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );

  test("the executable and its checksums come from the version npm names", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "stella-pinned-update-"));
    const requests: string[] = [];
    try {
      const result = await updateNative({
        channel: "native",
        executablePath: path.join(dir, "stella"),
        platform: "linux",
        arch: "x64",
        fetcher: fakeRelease(sha256Hex(replacement), newerVersion, requests),
      });
      expect(Result.isOk(result)).toBe(true);
      const files = `releases/download/cli-v${newerVersion}`;
      expect(
        requests.filter((url) => !url.includes("githubusercontent")),
      ).toEqual([
        "https://registry.npmjs.org/@stll/cli/latest",
        `https://github.com/stella/stella/${files}/stella-linux-x64`,
        `https://github.com/stella/stella/${files}/checksums.txt`,
      ]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test.each([
    {
      environmentVersion: "0.0.1",
      targetVersion: newerVersion,
      allowDowngrade: false,
    },
    {
      environmentVersion: "not-a-version",
      targetVersion: newerVersion,
      allowDowngrade: false,
    },
    {
      environmentVersion: "not-a-version",
      targetVersion: "0.0.1",
      allowDowngrade: true,
    },
  ])(
    "the update command ignores inherited pins and requires explicit downgrade consent: %j",
    async ({ environmentVersion, targetVersion, allowDowngrade }) => {
      const dir = await mkdtemp(
        path.join(os.tmpdir(), "stella-command-update-"),
      );
      try {
        const executablePath = path.join(dir, "stella");
        const configHome = path.join(dir, "config");
        await mkdir(path.join(configHome, "stella"), { recursive: true });
        await writeFile(
          path.join(configHome, "stella", "install-channel"),
          "native\n",
        );
        await writeFile(executablePath, "old executable");
        const entrypoint = path.join(dir, "entry.ts");
        await writeFile(
          entrypoint,
          `process.execPath = ${JSON.stringify(executablePath)};
process.argv = [process.execPath, ${JSON.stringify(path.join(import.meta.dirname, "../cli.ts"))}, "update", ...${JSON.stringify(allowDowngrade ? ["--allow-downgrade"] : [])}];
globalThis.fetch = async (input) => {
  const url = new URL(input instanceof Request ? input.url : input.toString());
  if (url.hostname === "registry.npmjs.org") return Response.json({ version: ${JSON.stringify(targetVersion)} });
  if (!url.pathname.startsWith(${JSON.stringify(`/stella/stella/releases/download/cli-v${targetVersion}/`)})) return new Response(null, { status: 404 });
  return new Response(url.pathname.endsWith("checksums.txt") ? ${JSON.stringify(`${sha256Hex(replacement)}  stella-${process.platform === "win32" ? "windows" : process.platform}-${process.arch}${process.platform === "win32" ? ".exe" : ""}\n`)} : new TextEncoder().encode("new executable"));
};
await import(${JSON.stringify(pathToFileURL(path.join(import.meta.dirname, "../cli-main.ts")).href)});
`,
        );
        const child = Bun.spawn([process.execPath, entrypoint], {
          env: {
            ...process.env,
            XDG_CONFIG_HOME: configHome,
            STELLA_VERSION: environmentVersion,
          },
          stdout: "pipe",
          stderr: "pipe",
        });
        const [code, stdout, stderr] = await Promise.all([
          child.exited,
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
        ]);
        expect(stderr).toBe("");
        expect(code).toBe(0);
        expect(stdout).toContain(
          `${allowDowngrade ? "Warning: downgrading" : "Updating"} stella ${CLI_VERSION} -> ${targetVersion}`,
        );
        expect(await readFile(executablePath, "utf-8")).toBe("new executable");
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );

  test.each(["npm", "homebrew"] as const)(
    "%s stays with its package manager without making a request",
    async (channel) => {
      let requests = 0;
      const result = await updateNative({
        channel,
        executablePath: "/unused",
        fetcher: async () => {
          requests += 1;
          return new Response();
        },
      });
      expect(Result.isError(result)).toBe(true);
      if (Result.isError(result)) {
        expect(result.error.message).toContain(upgradeCommandFor(channel));
      }
      expect(requests).toBe(0);
    },
  );

  test("CI and explicit opt out disable background checks", () => {
    expect(backgroundUpdateCheckEnabled({ CI: "true" })).toBe(false);
    expect(backgroundUpdateCheckEnabled({ STELLA_NO_UPDATE_CHECK: "1" })).toBe(
      false,
    );
    expect(backgroundUpdateCheckEnabled({})).toBe(true);
  });

  test("a native marker never takes ownership of the npm entrypoint", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "stella-channel-"));
    try {
      await writeFile(path.join(dir, "install-channel"), "native\n");
      expect(
        await detectInstallChannel({
          configDir: dir,
          entrypoint: "/prefix/lib/node_modules/@stll/cli/dist/cli.js",
          executablePath: "/prefix/bin/node",
        }),
      ).toEqual(Result.ok("npm"));
      expect(
        await detectInstallChannel({
          configDir: dir,
          entrypoint: "/source/packages/cli/src/cli.ts",
          executablePath: "/usr/local/bin/bun",
        }),
      ).toEqual(Result.ok("npm"));
      expect(
        await detectInstallChannel({
          configDir: dir,
          entrypoint: "/home/user/.local/bin/stella",
          executablePath: "/home/user/.local/bin/stella",
        }),
      ).toEqual(Result.ok("native"));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
