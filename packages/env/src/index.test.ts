import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import * as v from "valibot";

import { assertProperty } from "@stll/property-testing";

import { createClientEnv, createServerEnv } from "./index";

describe("@stll/env", () => {
  test("createServerEnv parses valid values and applies defaults", () => {
    const env = createServerEnv({
      server: {
        PORT: v.optional(v.pipe(v.string(), v.transform(Number)), "3001"),
        API_URL: v.pipe(v.string(), v.url()),
      },
      runtimeEnv: {
        API_URL: "https://api.example.com",
      },
      emptyStringAsUndefined: true,
    });

    expect(env).toEqual({
      PORT: 3001,
      API_URL: "https://api.example.com",
    });
  });

  test("emptyStringAsUndefined treats empty strings as absent without mutating source", () => {
    const source: Record<string, string | undefined> = {
      OPTIONAL_VAR: "",
      REQUIRED_VAR: "ok",
      EXTRA_EMPTY: "",
    };
    const snapshot = { ...source };

    const env = createServerEnv({
      server: {
        OPTIONAL_VAR: v.optional(v.string(), "default_val"),
        REQUIRED_VAR: v.string(),
      },
      runtimeEnv: source,
      emptyStringAsUndefined: true,
    });

    expect(env.OPTIONAL_VAR).toBe("default_val");
    expect(source).toEqual(snapshot);
    expect(Object.hasOwn(source, "OPTIONAL_VAR")).toBe(true);
    expect(source["OPTIONAL_VAR"]).toBe("");
  });

  test("preserves empty string when emptyStringAsUndefined is false", () => {
    const env = createServerEnv({
      server: {
        OPTIONAL_VAR: v.optional(v.string(), "default_val"),
      },
      runtimeEnv: { OPTIONAL_VAR: "" },
      emptyStringAsUndefined: false,
    });

    expect(env.OPTIONAL_VAR).toBe("");
  });

  test("missing required key panics with key path and never leaks secret values", () => {
    const secretValue = "super-secret-token-value-12345";
    let caughtMessage = "";
    try {
      createServerEnv({
        server: {
          SECRET_KEY: v.pipe(v.string(), v.minLength(100)),
          MISSING_URL: v.pipe(v.string(), v.url()),
        },
        runtimeEnv: {
          SECRET_KEY: secretValue,
        },
        emptyStringAsUndefined: true,
      });
    } catch (error) {
      caughtMessage = error instanceof Error ? error.message : String(error);
    }

    expect(caughtMessage).toContain("SECRET_KEY");
    expect(caughtMessage).toContain("MISSING_URL");
    expect(caughtMessage).not.toContain(secretValue);
  });

  test("createClientEnv enforces prefix and ignores non-declared Vite builtins", () => {
    const env = createClientEnv({
      clientPrefix: "VITE_",
      client: {
        VITE_PUBLIC_APP_URL: v.pipe(v.string(), v.url()),
        VITE_OPTIONAL_FLAG: v.optional(v.string(), "off"),
      },
      runtimeEnv: {
        VITE_PUBLIC_APP_URL: "https://app.example.com",
        VITE_OPTIONAL_FLAG: "",
        MODE: "production",
        DEV: false,
        PROD: true,
        SSR: false,
        BASE_URL: "/",
        SERVER_SECRET: "must-not-appear",
      },
      emptyStringAsUndefined: true,
    });

    expect(env).toEqual({
      VITE_PUBLIC_APP_URL: "https://app.example.com",
      VITE_OPTIONAL_FLAG: "off",
    });
    expect(Object.hasOwn(env, "SERVER_SECRET")).toBe(false);
    expect(Object.hasOwn(env, "DEV")).toBe(false);
  });

  test("createClientEnv rejects keys lacking clientPrefix at runtime", () => {
    expect(() =>
      createClientEnv({
        clientPrefix: "VITE_",
        client: {
          // @ts-expect-error runtime guard for unprefixed client keys
          DATABASE_URL: v.string(),
        },
        runtimeEnv: { DATABASE_URL: "postgres://localhost/db" },
      }),
    ).toThrow(
      'Client environment variable "DATABASE_URL" must start with "VITE_".',
    );
  });

  test("returned object is plain and mutable for test-state restoration", () => {
    const env = createServerEnv({
      server: {
        FEATURE: v.optional(v.string(), "a"),
      },
      runtimeEnv: {},
    });
    expect(Object.isFrozen(env)).toBe(false);
    expect(Object.keys(env)).toEqual(["FEATURE"]);
  });

  test("property: source record is never mutated for any input", async () => {
    await assertProperty(
      "property: source record is never mutated for any input",
      fc.property(
        fc.dictionary(
          fc.stringMatching(/^[A-Z_]{1,8}$/u),
          fc.oneof(fc.string(), fc.constant(undefined)),
        ),
        (source) => {
          const before = { ...source };
          const env = createServerEnv({
            server: {
              FOO: v.optional(v.string(), "fallback"),
            },
            runtimeEnv: source,
            emptyStringAsUndefined: true,
          });
          expect(source).toEqual(before);
          expect(typeof env.FOO).toBe("string");
        },
      ),
    );
  });
});
