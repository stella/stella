import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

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
    await run(
      [path.join(import.meta.dir, "ci-install.ts"), logFile],
      "cache",
      25_000,
    );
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
