import { describe, expect, test } from "bun:test";
import * as v from "valibot";

import { RUNTIME_MODE } from "@stll/runtime-mode";

import {
  collabEnvInvariantViolation,
  envCollabServerSchema,
  isSecureCollabRedisUrl,
  isSecureStellaApiUrl,
} from "./env-schema";

describe("Stella API transport", () => {
  test.each([
    "https://api.example.test",
    "http://localhost:3001",
    "http://127.0.0.1:3001",
    "http://[::1]:3001",
  ])("accepts secure or loopback URL %s", (url) => {
    expect(isSecureStellaApiUrl(url)).toBe(true);
  });

  test.each(["http://api.example.test", "ftp://api.example.test", "invalid"])(
    "rejects insecure API URL %s",
    (url) => {
      expect(isSecureStellaApiUrl(url)).toBe(false);
    },
  );
});

describe("Redis transport", () => {
  test("the collaboration environment verifies certificates by default and honours an opt-out", () => {
    const redisTls = v.pick(v.object(envCollabServerSchema), [
      "REDIS_TLS_REJECT_UNAUTHORIZED",
    ]);
    expect(v.parse(redisTls, {})).toEqual({
      REDIS_TLS_REJECT_UNAUTHORIZED: true,
    });
    expect(
      v.parse(redisTls, { REDIS_TLS_REJECT_UNAUTHORIZED: "false" }),
    ).toEqual({ REDIS_TLS_REJECT_UNAUTHORIZED: false });
  });

  test.each([
    "rediss://redis.example.test:6379",
    "rediss://redis.example.test:6379/0",
    "rediss://redis.example.test:6379?db=0",
    "redis://localhost:6379",
    "redis://127.0.0.1:6379",
    "redis://[::1]:6379",
  ])("accepts TLS or loopback URL %s", (url) => {
    expect(isSecureCollabRedisUrl(url)).toBe(true);
  });

  test.each([
    "redis://redis.example.test:6379",
    "rediss://redis.example.test:6379/1",
    "rediss://redis.example.test:6379?db=1",
    "http://redis.example.test",
    "invalid",
  ])("rejects insecure Redis URL %s", (url) => {
    expect(isSecureCollabRedisUrl(url)).toBe(false);
  });

  test("requires Redis in the scalable mode", () => {
    expect(
      collabEnvInvariantViolation({
        mode: "redis",
        redisUrl: undefined,
        runtimeMode: { mode: RUNTIME_MODE.strict },
      }),
    ).toBe("STELLA_COLLAB_REDIS_URL is required in redis mode.");
  });

  test("allows the single-process mode in local development", () => {
    expect(
      collabEnvInvariantViolation({
        mode: "single-process",
        redisUrl: undefined,
        runtimeMode: { mode: RUNTIME_MODE.open },
      }),
    ).toBeNull();
  });

  test("rejects the single-process mode outside local development", () => {
    expect(
      collabEnvInvariantViolation({
        mode: "single-process",
        redisUrl: undefined,
        runtimeMode: { mode: RUNTIME_MODE.strict },
      }),
    ).toContain(
      "STELLA_COLLAB_MODE=single-process is only supported in local development",
    );
  });
});
