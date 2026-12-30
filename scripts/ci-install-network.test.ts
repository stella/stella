import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { isTransportFailure, runLoggedInstall } from "./ci-install";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { force: true, recursive: true });
  }
});

// timeout: exercise Bun's real HTTP idle timer and allow the native retry.
test("a frozen install recovers from an idle tarball response within one attempt", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ci-install-registry-"));
  roots.push(root);
  const pkgName = "colophon-catalog";
  const version = "1.0.0";
  const manifest = { name: pkgName, version };
  const archive = new Bun.Archive(
    { "package/package.json": JSON.stringify(manifest) },
    { compress: "gzip" },
  );
  const tarball = await archive.blob();
  const firstByte = new Uint8Array(await tarball.slice(0, 1).arrayBuffer());
  const integrity = `sha512-${new Bun.CryptoHasher("sha512")
    .update(await tarball.arrayBuffer())
    .digest("base64")}`;
  const tarballPath = `/${pkgName}/-/${pkgName}-${version}.tgz`;
  let phase: "prepare" | "install" = "prepare";
  let transfers = 0;
  const registry = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === `/${pkgName}`) {
        return Response.json({
          name: pkgName,
          "dist-tags": { latest: version },
          versions: {
            [version]: {
              ...manifest,
              dist: { tarball: new URL(tarballPath, url).href, integrity },
            },
          },
        });
      }
      if (url.pathname !== tarballPath) {
        return new Response(null, { status: 404 });
      }
      if (phase === "prepare") {
        return new Response(tarball);
      }
      transfers += 1;
      if (transfers > 1) {
        return new Response(tarball);
      }
      // Send headers and a partial body, then leave the socket open.
      const body = new ReadableStream({
        start: (controller) => controller.enqueue(firstByte),
      });
      return new Response(body, {
        headers: { "Content-Length": String(tarball.size) },
      });
    },
  });
  const run = async (
    args: string[],
    cacheDirectory: string,
    timeout: number,
  ) => {
    const child = Bun.spawn([process.execPath, ...args], {
      cwd: root,
      env: {
        BUN_CONFIG_REGISTRY: registry.url.href,
        BUN_INSTALL_CACHE_DIR: path.join(root, cacheDirectory),
        BUN_INSTALL_GLOBAL_STORE: "0",
        STELLA_CI_INSTALL_FLAGS: JSON.stringify([
          "--frozen-lockfile",
          "--ignore-scripts",
        ]),
        CI: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
      timeout,
      killSignal: "SIGKILL",
    });
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect(exitCode, `${stdout}\n${stderr}`).toBe(0);
    return stdout;
  };
  const logFile = path.join(root, "install.log");
  try {
    await Bun.write(
      path.join(root, "package.json"),
      JSON.stringify({
        name: "printing-register",
        dependencies: { [pkgName]: version },
      }),
    );
    // Generate the lock with the same Bun, then install from an empty cache.
    await run(
      ["install", "--lockfile-only", "--ignore-scripts"],
      "lockfile-cache",
      8000,
    );
    phase = "install";
    const output = await run(
      [path.join(import.meta.dir, "ci-install.ts"), logFile],
      "cache",
      25_000,
    );
    expect(output.match(/^ci-processor=.+$/gmu)).toHaveLength(1);
    expect(transfers).toBe(2);
    expect(
      (await Bun.file(logFile).text()).match(/Install started/gu),
    ).toHaveLength(1);
    expect(
      await Bun.file(
        path.join(root, "node_modules", pkgName, "package.json"),
      ).json(),
    ).toEqual(manifest);
  } finally {
    await registry.stop(true);
  }
}, 35_000);

const PACKAGE = { name: "colophon-catalog", version: "1.0.0" };

const packageArchive = async (manifest: object) =>
  await new Bun.Archive(
    { "package/package.json": JSON.stringify(manifest) },
    { compress: "gzip" },
  ).blob();

/** Runs a real frozen install whose registry serves `failure` until the retry. */
const installThrough = async (failure: () => Promise<Response> | Response) => {
  const root = mkdtempSync(path.join(tmpdir(), "ci-install-transport-"));
  roots.push(root);
  const tarball = await packageArchive(PACKAGE);
  const integrity = `sha512-${new Bun.CryptoHasher("sha512")
    .update(await tarball.arrayBuffer())
    .digest("base64")}`;
  const tarballPath = `/${PACKAGE.name}/-/${PACKAGE.name}-${PACKAGE.version}.tgz`;
  let healthy = true;
  const registry = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === tarballPath) {
        return healthy ? new Response(tarball) : await failure();
      }
      return Response.json({
        name: PACKAGE.name,
        "dist-tags": { latest: PACKAGE.version },
        versions: {
          [PACKAGE.version]: {
            ...PACKAGE,
            dist: { tarball: new URL(tarballPath, url).href, integrity },
          },
        },
      });
    },
  });
  const logFile = path.join(root, "install.log");
  const retries: string[] = [];
  const install = async (flags: string[], cache: string) =>
    await runLoggedInstall({
      command: [process.execPath, "install", "--cwd", root, ...flags],
      env: {
        PATH: process.env["PATH"],
        BUN_CONFIG_REGISTRY: registry.url.href,
        BUN_INSTALL_CACHE_DIR: path.join(root, cache),
        BUN_INSTALL_GLOBAL_STORE: "0",
        BUN_CONFIG_HTTP_RETRY_COUNT: "1",
        BUN_CONFIG_HTTP_RETRY_BACKOFF: "1",
        CI: "1",
      },
      logFile,
      progressRoots: [root],
      report: () => undefined,
      beforeRetry: async (reason) => {
        await Promise.resolve();
        retries.push(reason);
        healthy = true;
      },
    });
  try {
    await Bun.write(
      path.join(root, "package.json"),
      JSON.stringify({
        name: "printing-register",
        dependencies: { [PACKAGE.name]: PACKAGE.version },
      }),
    );
    expect(await install(["--lockfile-only"], "lockfile-cache")).toBe(0);
    healthy = false;
    const exitCode = await install(
      ["--verbose", "--frozen-lockfile", "--ignore-scripts"],
      "cache",
    );
    return { exitCode, retries, log: await Bun.file(logFile).text() };
  } finally {
    await registry.stop(true);
  }
};

test.each([429, 500, 503])(
  "an install the registry answered with %i starts once more",
  async (status) => {
    const { exitCode, retries, log } = await installThrough(
      () => new Response(null, { status }),
    );
    expect(exitCode, log).toBe(0);
    expect(retries).toEqual(["transport"]);
    expect(log).toContain("class=install-transport-retried");
  },
);

test.each([
  ["a missing package", () => new Response(null, { status: 404 })],
  ["a refused credential", () => new Response(null, { status: 403 })],
  [
    "a package that fails its integrity check",
    async () => new Response(await packageArchive({ name: "other" })),
  ],
] as const)("%s ends the install at once", async (_name, failure) => {
  const { exitCode, retries, log } = await installThrough(failure);
  expect(exitCode, log).not.toBe(0);
  expect(retries).toEqual([]);
});

test("only a log whose every error is a transport error counts as one", () => {
  const refused =
    "error: ConnectionRefused downloading tarball colophon-catalog@1.0.0";
  expect(isTransportFailure(refused)).toBe(true);
  for (const reason of ["ConnectionClosed", "DNSResolveFailed", "Timeout"]) {
    expect(
      isTransportFailure(
        `error: ${reason} downloading tarball colophon-catalog@1.0.0\n`,
      ),
    ).toBe(true);
  }
  expect(isTransportFailure("")).toBe(false);
  expect(isTransportFailure(`warn: ${refused}`)).toBe(false);
  expect(
    isTransportFailure(
      `${refused}\nerror: IntegrityCheckFailed extracting tarball from colophon-catalog`,
    ),
  ).toBe(false);
  expect(
    isTransportFailure("error: lockfile had changes, but lockfile is frozen"),
  ).toBe(false);
});
