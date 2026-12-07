import { describe, expect, test } from "bun:test";
import * as v from "valibot";

import {
  RedisConfigurationError,
  redisConnectionConfig,
  redisSettingsSchema,
} from "./connection";

const settings = {
  REDIS_CONNECTION_ENFORCED: true,
  REDIS_USERNAME: "service",
  REDIS_PASSWORD: "example-value",
  REDIS_TLS_CA_PEM: "example-ca",
  REDIS_TLS_SERVER_NAME: "redis.example.test",
};
const url = "rediss://redis.example.test:6379";

describe("Redis connection policy", () => {
  test("keeps the configured mode by default", () => {
    expect(v.parse(redisSettingsSchema, {}).REDIS_CONNECTION_ENFORCED).toBe(
      false,
    );
    expect(
      redisConnectionConfig({ url: "redis://localhost:6379" }).unwrap(),
    ).toEqual({
      mode: "configured",
      url: "redis://localhost:6379",
      tls: undefined,
    });
  });

  test("verifies the certificate chain unless the deployment opts out", () => {
    const parse = (value: string | undefined) =>
      v.parse(redisSettingsSchema, { REDIS_TLS_REJECT_UNAUTHORIZED: value })
        .REDIS_TLS_REJECT_UNAUTHORIZED;
    expect(parse(undefined)).toBe(true);
    expect(parse("false")).toBe(false);
    expect(parse("0")).toBe(false);
    expect(parse("FALSE")).toBe(false);
    expect(parse("1")).toBe(true);
    // A typo fails at startup instead of silently choosing either mode.
    for (const invalid of ["", "garbage"]) {
      expect(
        v.safeParse(redisSettingsSchema, {
          REDIS_TLS_REJECT_UNAUTHORIZED: invalid,
        }).success,
      ).toBe(false);
    }
    for (const settingsInput of [
      {},
      v.parse(redisSettingsSchema, {}),
      { REDIS_TLS_REJECT_UNAUTHORIZED: true },
    ]) {
      expect(
        redisConnectionConfig({ url, settings: settingsInput }).unwrap(),
      ).toEqual({ mode: "configured", url, tls: { rejectUnauthorized: true } });
    }
    expect(
      redisConnectionConfig({
        url,
        settings: v.parse(redisSettingsSchema, {
          REDIS_TLS_REJECT_UNAUTHORIZED: "false",
        }),
      }).unwrap(),
    ).toEqual({ mode: "configured", url, tls: { rejectUnauthorized: false } });
    expect(
      redisConnectionConfig({
        url: "redis://localhost:6379",
        settings: { REDIS_TLS_REJECT_UNAUTHORIZED: false },
      }).unwrap().tls,
    ).toBeUndefined();
  });

  test("uses configured credentials independently of the connection mode", () => {
    const configured = redisConnectionConfig({
      url,
      settings: {
        REDIS_USERNAME: "service",
        REDIS_PASSWORD: "example@value",
      },
    }).unwrap();
    const parsed = new URL(configured.url);
    expect(decodeURIComponent(parsed.username)).toBe("service");
    expect(decodeURIComponent(parsed.password)).toBe("example@value");
    expect(configured.mode).toBe("configured");
  });

  test("requires a complete enforced configuration", () => {
    for (const field of [
      "REDIS_USERNAME",
      "REDIS_PASSWORD",
      "REDIS_TLS_CA_PEM",
      "REDIS_TLS_SERVER_NAME",
    ] as const) {
      for (const value of [undefined, ""]) {
        const result = redisConnectionConfig({
          url,
          settings: { ...settings, [field]: value },
        });
        expect(result.isErr()).toBe(true);
        if (result.isErr()) {
          expect(result.error).toBeInstanceOf(RedisConfigurationError);
        }
      }
    }
    for (const options of [
      { url: "redis://localhost:6379", settings },
      { url, settings: { ...settings, REDIS_USERNAME: "default" } },
    ]) {
      const result = redisConnectionConfig(options);
      expect(result.isErr()).toBe(true);
      if (result.isErr()) {
        expect(result.error).toBeInstanceOf(RedisConfigurationError);
      }
    }
  });

  test("applies the enforced certificate policy", () => {
    const config = redisConnectionConfig({
      url,
      settings: { ...settings, REDIS_TLS_REJECT_UNAUTHORIZED: false },
    }).unwrap();
    expect(config.mode).toBe("enforced");
    expect(config.tls).toEqual({
      ca: "example-ca",
      serverName: "redis.example.test",
      rejectUnauthorized: true,
    });
    const parsed = new URL(config.url);
    expect(parsed.username).toBe("service");
    expect(parsed.password).toBe("example-value");
  });

  test("accepts service credentials from the URL", () => {
    expect(
      redisConnectionConfig({
        url: "rediss://service:example-value@redis.example.test:6379",
        settings: {
          REDIS_CONNECTION_ENFORCED: true,
          REDIS_TLS_CA_PEM: "example-ca",
          REDIS_TLS_SERVER_NAME: "redis.example.test",
        },
      }).unwrap().mode,
    ).toBe("enforced");
  });
});

test("reports invalid URL settings as configuration errors", () => {
  for (const invalidUrl of [
    "invalid",
    "rediss://service:%ZZ@redis.example.test",
  ]) {
    const result = redisConnectionConfig({ url: invalidUrl });
    expect(result.isErr()).toBe(true);
    if (result.isErr()) {
      expect(result.error).toBeInstanceOf(RedisConfigurationError);
      expect(result.error.message).toBe("Redis connection URL must be valid.");
    }
  }
});
