import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const API_ROOT = path.resolve(import.meta.dirname, "../..");
// The preload writes its count every minute; the program does it on demand.
const PROGRAM = `
  const ticks = [];
  globalThis.setInterval = (tick) => (ticks.push(tick), { unref() {} });
  await import("./src/dev/register-stack-use.ts");
  const server = Bun.serve({
    port: 0,
    routes: { "/health": () => new Response("ok"), "/v1": () => new Response("v1") },
    fetch: () => new Response("none"),
  });
  const count = async (...paths) => {
    for (const path of paths) await (await fetch(new URL(path, server.url))).text();
    for (const tick of ticks) tick();
    return Bun.file(process.env.STELLA_DEV_USE_ROOT + "/.stella-dev/use-api").text();
  };
  console.log(await count("/health"), await count("/v1", "/other"));
  await server.stop(true);
  process.exit(0);
`;

const run = (env: Record<string, string>) =>
  Bun.spawnSync([process.execPath, "--no-env-file", "--eval", PROGRAM], {
    cwd: API_ROOT,
    env: { PATH: process.env["PATH"] ?? "", ...env },
  });

test("counts what the API answers, and not its health checks", () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "stack-use-"));
  try {
    const { stderr, stdout } = run({
      NODE_ENV: "development",
      STELLA_LOCAL_DEV: "1",
      STELLA_DEV_USE_ROOT: rootDir,
    });
    expect(`${stdout.toString()}${stderr.toString()}`.trim()).toBe("0 2");
    expect(
      readFileSync(path.join(rootDir, ".stella-dev/use-api"), "utf-8"),
    ).toBe("2");
  } finally {
    rmSync(rootDir, { force: true, recursive: true });
  }
});

test("refuses to load outside local development", () => {
  const { exitCode, stderr } = run({
    NODE_ENV: "production",
    STELLA_DEV_USE_ROOT: tmpdir(),
  });
  expect(exitCode).not.toBe(0);
  expect(stderr.toString()).toMatch(/STELLA_LOCAL_DEV/u);
});
