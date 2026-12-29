import { expect, test } from "bun:test";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { GENERATION_OUTPUT_ENV } from "@stll/scripts/src/generation-output";
import { sha256Hex } from "@stll/sha256/bun";

import { MCP_APPS } from "../src/manifest";

const packageRoot = path.resolve(import.meta.dirname, "..");
const readOutputs = async () =>
  await Promise.all(
    [
      ...new Bun.Glob("src/**/generated/**/*").scanSync({
        cwd: packageRoot,
        onlyFiles: true,
      }),
    ]
      .toSorted()
      .map(async (file) => {
        const filename = path.join(packageRoot, file);
        return {
          file,
          hash: sha256Hex(await Bun.file(filename).bytes()),
          modified: (await stat(filename)).mtimeMs,
        };
      }),
  );

test("MCP app bundles build in production without server configuration or output writes", async () => {
  const before = await readOutputs();
  const child = Bun.spawn(
    [process.execPath, "--no-env-file", "scripts/build-mcp-apps.ts", "--check"],
    {
      cwd: packageRoot,
      env: { PATH: process.env["PATH"], NODE_ENV: "production" },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
  expect(stdout).toContain(
    `Checked ${MCP_APPS.length} MCP app bundles without writing outputs`,
  );
  expect(await readOutputs()).toEqual(before);
}, 30_000);

test("a build beside the current outputs never reads an old contract", async () => {
  const outputRoot = await mkdtemp(path.join(tmpdir(), "mcp-apps-beside-"));
  try {
    // The contracts generator made nothing for this build.
    const before = await readOutputs();
    const child = Bun.spawn(
      [process.execPath, "--no-env-file", "scripts/build-mcp-apps.ts"],
      {
        cwd: packageRoot,
        env: {
          PATH: process.env["PATH"],
          NODE_ENV: "production",
          [GENERATION_OUTPUT_ENV]: outputRoot,
        },
        stdout: "ignore",
        stderr: "pipe",
      },
    );
    const [exitCode, stderr] = await Promise.all([
      child.exited,
      new Response(child.stderr).text(),
    ]);
    expect(exitCode).not.toBe(0);
    expect(stderr).toContain("ENOENT");
    expect(stderr).toContain(outputRoot);
    expect(await readOutputs()).toEqual(before);
  } finally {
    await rm(outputRoot, { recursive: true, force: true });
  }
});

test("every MCP app has non-empty derived outputs", async () => {
  const appsRoot = path.resolve(import.meta.dirname, "../src");
  for (const { directory } of MCP_APPS) {
    for (const file of ["app.js.txt", "app.css.txt", "app.html.txt"]) {
      const output = Bun.file(
        path.join(appsRoot, directory, "generated", file),
      );
      expect(await output.exists()).toBe(true);
      expect(output.size).toBeGreaterThan(0);
    }
  }
});
