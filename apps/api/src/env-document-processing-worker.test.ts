import { describe, expect, test } from "bun:test";
import nodePath from "node:path";
import { fileURLToPath } from "node:url";

import { AUTH_LOGIN } from "@/api/db-url";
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
  CONTENT_ENCRYPTION_KEY: "a".repeat(64),
} as const;

const workerEnvModuleUrl = new URL(
  "env-document-processing-worker.ts",
  import.meta.url,
).href;
const contentEncryptionModuleUrl = new URL(
  "lib/content-encryption.ts",
  import.meta.url,
).href;
const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
const workerEntrypoint = nodePath.resolve(
  apiSourceRoot,
  "scripts/document-processing-worker.ts",
);

const validateWorkerEnv = (env: Record<string, string | undefined> = baseEnv) =>
  Bun.spawnSync({
    // A developer's .env in the repository root would otherwise leak in.
    cmd: [
      process.execPath,
      "--no-env-file",
      "-e",
      `import ${JSON.stringify(workerEnvModuleUrl)};`,
    ],
    cwd: repoRoot,
    env,
    stderr: "pipe",
    stdout: "pipe",
  });

const encryptWithEnv = (env: Record<string, string | undefined>) =>
  Bun.spawnSync({
    cmd: [
      process.execPath,
      "--no-env-file",
      "-e",
      `const { encryptContent } = await import(${JSON.stringify(contentEncryptionModuleUrl)}); await encryptContent("test-organization", "fixture");`,
    ],
    cwd: repoRoot,
    env,
    stderr: "pipe",
    stdout: "pipe",
  });

describe("document-processing worker environment", () => {
  test("boots without API auth, frontend, email, or Gotenberg settings", () => {
    expect(validateWorkerEnv().exitCode).toBe(0);
  });

  test("leased readers boot with only their own database and assignment settings", () => {
    const { CONTENT_ENCRYPTION_KEY: _content, ...shared } = baseEnv;
    const leased = {
      ...shared,
      REDIS_URL: undefined,
      DOCUMENT_PROCESSING_ASSIGNMENT_KEY: "b".repeat(64),
      DOCUMENT_PROCESSING_CLAIM_MODE: "leased",
    };
    const login = { ...leased, DATABASE_RUNTIME_LOGIN: "fixture" };
    const isolated = { ...login, S3_CREDENTIALS_PROVIDER: "none" };
    const auth = {
      AUTH_DATABASE_LOGIN: AUTH_LOGIN,
      AUTH_DATABASE_PASSWORD: "fixture",
      DATABASE_ROOT_POOL_MAX: "12",
    };
    expect(validateWorkerEnv({ ...baseEnv, ...auth }).exitCode).toBe(0);
    for (const extra of [
      auth,
      { AUTH_DATABASE_LOGIN: AUTH_LOGIN },
      { AUTH_DATABASE_PASSWORD: auth.AUTH_DATABASE_PASSWORD },
      { AI_CONFIG_ENCRYPTION_KEY: "c".repeat(64) },
      { API_FEATURE_ACCESS_GRANTS: "{}" },
      { API_FEATURE_ACCESS_GRANTS_SSM_PARAMETER_NAME: "/grants" },
      { POSTHOG_KEY: "fixture" },
      { LOGS_OTLP_TOKEN: "fixture" },
      { LOGS_OTLP_TOKEN: "" },
      { LOGS_OTLP_TOKEN: " " },
      {
        PUBLIC_LAW_DATABASE_URL: baseEnv.DATABASE_URL,
        LEGAL_SEARCH_PROVIDER: "corpus-index",
        CORPUS_INDEX_Q09_SEARCH_ENDPOINT: "http://localhost:9001",
      },
      { REDIS_URL: baseEnv.REDIS_URL },
      { REDIS_USERNAME: "fixture" },
      { REDIS_PASSWORD: "fixture" },
    ]) {
      expect(validateWorkerEnv({ ...isolated, ...extra }).exitCode).not.toBe(0);
    }
    expect(
      validateWorkerEnv({
        ...isolated,
        CONTENT_ENCRYPTION_KEY: baseEnv.CONTENT_ENCRYPTION_KEY,
      }).exitCode,
    ).not.toBe(0);
    for (const key of [undefined, "0".repeat(64), "invalid"]) {
      expect(
        validateWorkerEnv({
          ...isolated,
          DOCUMENT_PROCESSING_ASSIGNMENT_KEY: key,
        }).exitCode,
      ).not.toBe(0);
    }
    expect(
      validateWorkerEnv({
        ...baseEnv,
        DOCUMENT_PROCESSING_ASSIGNMENT_KEY: "A".repeat(64),
      }).exitCode,
    ).not.toBe(0);
    expect(validateWorkerEnv(login).exitCode).not.toBe(0);
    expect(
      validateWorkerEnv({
        ...login,
        S3_CREDENTIALS_PROVIDER: "none",
        S3_SCOPED_SIGNING_ROLE_ARN: "fixture",
      }).exitCode,
    ).not.toBe(0);
    const missing = validateWorkerEnv(leased);
    expect(missing.exitCode).not.toBe(0);
    expect(missing.stderr.toString()).toContain("DATABASE_RUNTIME_LOGIN");
    expect(validateWorkerEnv(isolated).exitCode).toBe(0);
    expect(
      validateWorkerEnv({ ...leased, DOCUMENT_PROCESSING_CLAIM_MODE: "other" })
        .exitCode,
    ).not.toBe(0);
  });

  test("refuses to boot without a Redis endpoint", () => {
    const withoutRedis = Object.fromEntries(
      Object.entries(baseEnv).filter(([key]) => key !== "REDIS_URL"),
    );
    const result = validateWorkerEnv(withoutRedis);

    expect(result.exitCode).not.toBe(0);
    expect(result.stderr.toString()).toContain("REDIS_URL is required");
  });

  test("requires a content encryption key without local development access", () => {
    const { CONTENT_ENCRYPTION_KEY: _key, ...withoutKey } = baseEnv;

    for (const nodeEnv of [undefined, "development", "production"]) {
      const result = validateWorkerEnv({ ...withoutKey, NODE_ENV: nodeEnv });

      expect(result.exitCode).not.toBe(0);
      expect(result.stderr.toString()).toContain(
        "CONTENT_ENCRYPTION_KEY is required outside local development.",
      );
    }
    expect(
      validateWorkerEnv({
        ...withoutKey,
        NODE_ENV: "development",
        STELLA_LOCAL_DEV: "1",
      }).exitCode,
    ).toBe(0);
  });

  test("accepts Railway private-network Redis in production", () => {
    expect(
      validateWorkerEnv({
        ...baseEnv,
        CONTENT_ENCRYPTION_KEY: "a".repeat(64),
        NODE_ENV: "production",
        REDIS_URL: "redis://default:password@redis.railway.internal:6379",
      }).exitCode,
    ).toBe(0);
  });

  test("does not pull the full API environment into the worker graph", async () => {
    const modules = await collectApiModuleGraph(workerEntrypoint);

    expect(modules).toContain(
      nodePath.resolve(apiSourceRoot, "env-document-processing-worker.ts"),
    );
    expect(modules).not.toContain(nodePath.resolve(apiSourceRoot, "env.ts"));
  });
});

describe("content encryption environment", () => {
  test("encrypts without unrelated worker S3 or Redis configuration", () => {
    expect(
      encryptWithEnv({
        CONTENT_ENCRYPTION_KEY: "a".repeat(64),
        NODE_ENV: "production",
      }).exitCode,
    ).toBe(0);
  });

  test("refuses plaintext storage outside local development", () => {
    const result = encryptWithEnv({ NODE_ENV: "production" });
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr.toString()).toContain(
      "CONTENT_ENCRYPTION_KEY is required outside local development.",
    );
  });
});
