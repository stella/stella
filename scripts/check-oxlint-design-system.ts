import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import * as v from "valibot";

const ROOT = path.resolve(import.meta.dirname, "..");
const RULE = "no-conflicting-classes";
const BENIGN = "size-[1em] object-contain";
const CONFLICTING = "size-[1em] w-[2em]";

// Force the declaration worker to answer from the web stylesheet, independently
// of the snapshots used during ordinary repository lint.
const cache = mkdtempSync(path.join(tmpdir(), "stella-tailwind-probe-"));
const started = performance.now();
try {
  const config = path.join(cache, "oxlint.json");
  const source = path.join(cache, "link.tsx");
  writeFileSync(
    config,
    JSON.stringify({
      categories: { correctness: "off" },
      jsPlugins: [path.join(ROOT, "node_modules/oxlint-tailwindcss")],
      settings: {
        tailwindcss: {
          entryPoint: path.join(ROOT, "apps/web/src/styles/app.css"),
        },
      },
      rules: { [`tailwindcss/${RULE}`]: "error" },
    }),
  );
  writeFileSync(
    source,
    `const good = <span className="${BENIGN}" />;\nconst bad = <span className="${CONFLICTING}" />;\n`,
  );
  const result = Bun.spawnSync(
    [
      process.execPath,
      "lint",
      "--no-script",
      "--flavor=oxlint",
      "-c",
      config,
      "--format=json",
      source,
    ],
    {
      cwd: ROOT,
      env: {
        ...process.env,
        OXLINT_TAILWINDCSS_CACHE_DIR: cache,
        OXLINT_TAILWINDCSS_CACHE_READ_ONLY: "0",
      },
    },
  );
  assert.equal(
    result.exitCode,
    1,
    result.stderr.toString() + result.stdout.toString(),
  );
  const report = v.parse(
    v.object({
      diagnostics: v.array(v.object({ code: v.string(), message: v.string() })),
      number_of_files: v.literal(1),
    }),
    JSON.parse(result.stdout.toString()),
  );
  assert.deepEqual(
    report.diagnostics.map(({ code }) => code),
    [`tailwindcss(${RULE})`],
  );
  assert.ok(
    report.diagnostics
      .at(0)
      ?.message.includes('"size-[1em]" and "w-[2em]" both affect "width"'),
  );
  process.stdout.write(
    `${JSON.stringify({ rule: RULE, totalMs: Math.round(performance.now() - started), runtime: Bun.version })}\n`,
  );
} finally {
  rmSync(cache, { recursive: true, force: true });
}
