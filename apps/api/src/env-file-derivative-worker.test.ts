import { describe, expect, test } from "bun:test";
import nodePath from "node:path";
import { fileURLToPath } from "node:url";

import {
  apiSourceRoot,
  collectApiModuleGraph,
} from "@/api/tests/api-module-graph";

const baseEnv = {
  DATABASE_URL: "postgres://postgres:postgres@localhost:5432/stella",
  S3_ENDPOINT: "http://localhost:9000",
  S3_BUCKET: "stella-test",
  S3_REGION: "us-east-1",
  REDIS_URL: "redis://localhost:6379",
  GOTENBERG_URL: "http://localhost:3002",
  GOTENBERG_USERNAME: "test",
  GOTENBERG_PASSWORD: "test",
} as const;
const moduleUrl = new URL("env-file-derivative-worker.ts", import.meta.url)
  .href;
const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));

const validate = (env: Record<string, string | undefined> = baseEnv) =>
  Bun.spawnSync({
    cmd: [
      process.execPath,
      "--no-env-file",
      "-e",
      `import ${JSON.stringify(moduleUrl)};`,
    ],
    cwd: repoRoot,
    env,
    stderr: "pipe",
  });

describe("file-derivative worker environment", () => {
  test("boots with only database, storage, Valkey, and converter settings", () => {
    expect(validate().exitCode).toBe(0);
  });

  test("requires Valkey and converter settings", () => {
    const { REDIS_URL: _redis, ...withoutRedis } = baseEnv;
    expect(validate(withoutRedis).stderr.toString()).toContain(
      "REDIS_URL is required",
    );
    const { GOTENBERG_URL: _gotenberg, ...withoutGotenberg } = baseEnv;
    expect(validate(withoutGotenberg).exitCode).not.toBe(0);
  });

  test("shares the background-worker mode schema", () => {
    expect(
      validate({
        ...baseEnv,
        NODE_ENV: "test",
        STELLA_LOCAL_DEV: "1",
        SCHEDULED_JOBS_MODE: "disabled",
      }).exitCode,
    ).toBe(0);
    expect(
      validate({ ...baseEnv, SCHEDULED_JOBS_MODE: "invalid" }).exitCode,
    ).not.toBe(0);
    expect(
      validate({ ...baseEnv, SCHEDULED_JOBS_MODE: "disabled" }).exitCode,
    ).not.toBe(0);
  });

  test("renders a PDF thumbnail with the preview settings alone", () => {
    const queueUrl = new URL("lib/file-derivative-queue.ts", import.meta.url)
      .href;
    const thumbnailUrl = new URL("lib/files/file-thumbnail.ts", import.meta.url)
      .href;
    // The renderer launches Bun and uses ps for memory accounting on macOS.
    const result = Bun.spawnSync({
      cmd: [
        process.execPath,
        "--no-env-file",
        "-e",
        `
          import ${JSON.stringify(queueUrl)};
          import { generateFileThumbnail } from ${JSON.stringify(thumbnailUrl)};
          import { PdfFixture } from "@stll/pdf-engine/test-fixture";
          const pdf = new PdfFixture();
          pdf.addPage({ width: 600, height: 800 });
          const result = await generateFileThumbnail({
            bytes: pdf.bytes(), mimeType: "application/pdf",
          });
          const thumbnail = result.unwrap();
          const { width, height, format } = await new Bun.Image(thumbnail.webp).metadata();
          console.log(JSON.stringify({
            width, height, format,
            placeholder: thumbnail.placeholder.startsWith("data:image/png;base64,"),
          }));
          process.exit(0);
        `,
      ],
      cwd: nodePath.resolve(apiSourceRoot, ".."),
      env: {
        ...baseEnv,
        PATH: process.env["PATH"],
        FEATURE_FILE_USAGE_LIMITS: "true",
      },
      stderr: "pipe",
      stdout: "pipe",
      timeout: 15_000,
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString().trim().split("\n").at(-1)).toBe(
      JSON.stringify({
        width: 384,
        height: 512,
        format: "webp",
        placeholder: true,
      }),
    );
  });

  test("does not import API or document processing settings", async () => {
    const modules = await collectApiModuleGraph(
      nodePath.resolve(apiSourceRoot, "scripts/file-derivative-worker.ts"),
    );
    expect(modules).toContain(
      nodePath.resolve(apiSourceRoot, "env-file-derivative-worker.ts"),
    );
    expect(modules).not.toContain(nodePath.resolve(apiSourceRoot, "env.ts"));
    expect(modules).not.toContain(
      nodePath.resolve(apiSourceRoot, "env-document-processing-worker.ts"),
    );
  });
});
