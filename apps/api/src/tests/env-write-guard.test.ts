import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { createTestState } from "@stll/test-state";

import { env } from "@/api/env";
import { envBaseServerSchema } from "@/api/env-base-schema";

import {
  DEPENDENCY_READ_ENVIRONMENT_KEYS,
  environmentOwnerThatParsed,
  PARSED_ENVIRONMENT_OWNERS,
  SOURCE_READ_ENVIRONMENT_KEYS,
} from "./env-write-guard";

const state = createTestState({ file: import.meta.path, config: env });
const apiSourceRoot = path.join(import.meta.dir, "..");

const environmentModules = readdirSync(apiSourceRoot).filter(
  (name) =>
    /^env.*\.ts$/u.test(name) &&
    !name.endsWith(".test.ts") &&
    !name.endsWith("-schema.ts"),
);

describe("environment write guard", () => {
  test("lists exactly the environment modules that parse once as they load", () => {
    const parsing = environmentModules.filter((name) =>
      readFileSync(path.join(apiSourceRoot, name), "utf-8").includes(
        "createEnv(",
      ),
    );

    expect(Object.keys(PARSED_ENVIRONMENT_OWNERS).toSorted()).toEqual(
      parsing.toSorted(),
    );
  });

  test("lists each hand-picked key under the module that parses it", () => {
    for (const module of [
      "env-db-load-gate.ts",
      "env-db-timeouts.ts",
    ] as const) {
      const source = readFileSync(path.join(apiSourceRoot, module), "utf-8");
      const parsed = Object.keys(envBaseServerSchema).filter((key) =>
        source.includes(`envBaseServerSchema.${key}`),
      );

      expect(PARSED_ENVIRONMENT_OWNERS[module].toSorted()).toEqual(
        parsed.toSorted(),
      );
    }
  });

  // A module that reads `process.env` by name, or by a string it holds, sees
  // a later write: those keys stay writable. Only the parse-once owners are
  // skipped; another `env-*.ts` module may read its key on every call.
  test("exempts exactly the parsed keys product code reads per call", async () => {
    const parsedKeys = new Set(Object.values(PARSED_ENVIRONMENT_OWNERS).flat());
    const liveRead = new Set<string>();
    for await (const file of new Bun.Glob("**/*.{ts,tsx}").scan(
      apiSourceRoot,
    )) {
      if (
        /\.test\.tsx?$/u.test(file) ||
        file.startsWith("tests/") ||
        Object.hasOwn(PARSED_ENVIRONMENT_OWNERS, file)
      ) {
        continue;
      }
      const source = readFileSync(path.join(apiSourceRoot, file), "utf-8");
      if (!source.includes("process.env")) {
        continue;
      }
      for (const [, quoted, dotted] of source.matchAll(
        /["'`]([A-Z0-9_]+)["'`]|process\.env\.([A-Z0-9_]+)/gu,
      )) {
        const key = quoted ?? dotted;
        if (key !== undefined && parsedKeys.has(key)) {
          liveRead.add(key);
        }
      }
    }

    expect(SOURCE_READ_ENVIRONMENT_KEYS.toSorted()).toEqual(
      [...liveRead].toSorted(),
    );
  });

  test("exempts parsed keys only where the named dependency reads them", () => {
    const parsedKeys = new Set(Object.values(PARSED_ENVIRONMENT_OWNERS).flat());
    for (const [key, dependency] of Object.entries(
      DEPENDENCY_READ_ENVIRONMENT_KEYS,
    )) {
      const packageRoot = path.dirname(
        Bun.resolveSync(`${dependency}/package.json`, apiSourceRoot),
      );
      const readsKey = [
        ...new Bun.Glob("**/*.{js,mjs}").scanSync(packageRoot),
      ].some((file) =>
        readFileSync(path.join(packageRoot, file), "utf-8").includes(key),
      );

      expect({ key, parsed: parsedKeys.has(key), readsKey }).toEqual({
        key,
        parsed: true,
        readsKey: true,
      });
    }
  });

  test("names the loaded module that parsed a key, and none before it loads", () => {
    const loaded = new Set([path.join(apiSourceRoot, "env.ts")]);
    const isLoaded = (modulePath: string) => loaded.has(modulePath);

    expect(environmentOwnerThatParsed("AI_PROVIDER", isLoaded)).toBe("env.ts");
    expect(
      environmentOwnerThatParsed("DATABASE_STATEMENT_TIMEOUT_MS", isLoaded),
    ).toBeUndefined();
    expect(
      environmentOwnerThatParsed("NOT_AN_ENVIRONMENT_KEY", isLoaded),
    ).toBeUndefined();
    expect(environmentOwnerThatParsed("AI_PROVIDER", () => false)).toBe(
      undefined,
    );
  });

  // This file imports the parsed environment, so the preload's guard refuses
  // a fixture write that could no longer reach it.
  test("refuses a fixture write to a key the loaded environment parsed", () => {
    expect(() => {
      state.setEnv("AI_PROVIDER", "openai");
    }).toThrow(
      "AI_PROVIDER is written to process.env after src/env.ts parsed it",
    );
    expect(() => {
      state.setEnvIfAbsent("AI_PROVIDER", "openai");
    }).toThrow("after src/env.ts parsed it");
    expect(() => {
      state.deleteEnv("AI_PROVIDER");
    }).toThrow("after src/env.ts parsed it");
  });
});
