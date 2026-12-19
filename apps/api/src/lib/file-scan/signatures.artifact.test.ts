import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// timeout: compile and start a native program on the test runner.
test("AOT scanner embeds signatures and detects active SVG content", () => {
  const testDir = mkdtempSync(
    path.join(tmpdir(), "stella-signature-artifact-"),
  );
  const entrypoint = path.join(testDir, "probe.ts");
  const executable = path.join(testDir, "probe.aot");
  try {
    writeFileSync(
      entrypoint,
      `import { signatureScanner } from ${JSON.stringify(path.join(import.meta.dir, "signatures.ts"))};
const active = await signatureScanner.scan(new TextEncoder().encode('<svg><script>alert(1)</script></svg>'));
const benign = await signatureScanner.scan(new TextEncoder().encode('<svg><rect width="1" height="1"/></svg>'));
process.stdout.write(JSON.stringify({ active, benign }));
`,
    );
    const build = Bun.spawnSync({
      cmd: [
        process.execPath,
        "build",
        "--compile",
        "--aot",
        "--no-compile-runtime",
        "--no-compile-autoload-dotenv",
        "--outfile",
        executable,
        entrypoint,
      ],
      cwd: path.resolve(import.meta.dir, "../../.."),
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(build.exitCode, new TextDecoder().decode(build.stderr)).toBe(0);

    const run = Bun.spawnSync({
      cmd: [process.execPath, "--aot-program-file", executable],
      cwd: testDir,
      env: {
        PATH: process.env["PATH"] ?? "",
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(run.exitCode, new TextDecoder().decode(run.stderr)).toBe(0);
    const output: unknown = JSON.parse(new TextDecoder().decode(run.stdout));
    expect(output).toMatchObject({
      active: expect.arrayContaining([
        expect.objectContaining({
          rule: "svg_script_tag",
          severity: "suspicious",
        }),
      ]),
      benign: [],
    });
  } finally {
    rmSync(testDir, { recursive: true, force: true });
  }
}, 30_000);
