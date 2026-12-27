// Starts each exported bundle in the JavaScript engine the app ships, on this
// computer, up to the registration of its root component: every module that
// loads at launch runs, with stand-ins for the native side
// (bundle-start/native.ts).
//
//   bun scripts/bundle-start.ts --engine <dir> --dist dist
//   bun scripts/bundle-start.ts --version    the engine release to build

import { panic } from "better-result";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import * as v from "valibot";

import { MOBILE_UPDATE_PLATFORMS } from "@stll/api-contract/mobile-updates";
import type { MobileUpdatePlatform } from "@stll/api-contract/mobile-updates";

const APP_ROOT = path.resolve(import.meta.dir, "..");
const PARTS = path.join(import.meta.dir, "bundle-start");

/** The Hermes release this React Native's builds contain. */
export const engineVersion = (): string => {
  const reactNative = path.dirname(
    createRequire(path.join(APP_ROOT, "package.json")).resolve(
      "react-native/package.json",
    ),
  );
  const properties = readFileSync(
    path.join(reactNative, "sdks/hermes-engine/version.properties"),
    "utf-8",
  );
  return (
    /^HERMES_VERSION_NAME=(?<version>[\d.]+)$/mu.exec(properties)?.groups?.[
      "version"
    ] ?? panic("React Native names no Hermes release")
  );
};

const linkedSchema = v.object({
  modules: v.array(
    v.object({
      pods: v.optional(v.array(v.object({ podspecDir: v.string() })), []),
      projects: v.optional(v.array(v.object({ sourceDir: v.string() })), []),
    }),
  ),
});

/** What one of Expo's command line tools answers, as JSON. */
const toolAnswer = (command: readonly string[]): unknown => {
  const { exitCode, stdout } = Bun.spawnSync(
    [process.execPath, "x", "--bun", ...command],
    {
      cwd: APP_ROOT,
      stderr: "inherit",
    },
  );
  if (exitCode !== 0) {
    panic(`${command.join(" ")} failed`);
  }
  return JSON.parse(stdout.toString());
};

/** The names a platform's linked Expo modules answer to in JavaScript. */
export const linkedModuleNames = (
  platform: MobileUpdatePlatform,
): Set<string> => {
  const { modules } = v.parse(
    linkedSchema,
    toolAnswer([
      "expo-modules-autolinking",
      "resolve",
      "--platform",
      platform,
      "--json",
    ]),
  );
  const names = new Set<string>();
  for (const { pods, projects } of modules) {
    for (const root of [
      ...pods.map(({ podspecDir }) => podspecDir),
      ...projects.map(({ sourceDir }) => sourceDir),
    ]) {
      for (const file of new Bun.Glob("**/*.{swift,kt}").scanSync(root)) {
        const source = readFileSync(path.join(root, file), "utf-8");
        for (const { groups } of source.matchAll(
          /^[ \t]*Name\((?:"(?<name>\w+)"|(?<constant>\w+))\)/gmu,
        )) {
          names.add(
            groups?.["name"] ??
              constantIn(source, groups?.["constant"]) ??
              panic(`${file} names its module in an unknown way`),
          );
        }
      }
    }
  }
  return names;
};

/** The text a Kotlin file gives a constant. */
const constantIn = (
  source: string,
  name: string | undefined,
): string | undefined =>
  source
    .split("\n")
    .map((line) =>
      /\bval (?<name>\w+) = "(?<value>\w+)"$/u.exec(line.trimEnd()),
    )
    .find((match) => match?.groups?.["name"] === name)?.groups?.["value"];

const exportSchema = v.object({
  fileMetadata: v.record(v.string(), v.object({ bundle: v.string() })),
});

/** What finish.ts prints. */
const outcomeSchema = v.object({
  problems: v.array(v.string()),
  registered: v.array(v.string()),
});

/** Runs the bundle; its first errors, or undefined once the app registered. */
const startBundle = ({
  absent,
  appConfig,
  bundle,
  engine,
}: {
  absent: readonly string[];
  /** The configuration a build carries for the app to read. */
  appConfig: unknown;
  bundle: string;
  engine: string;
}): string | undefined => {
  const folder = mkdtempSync(path.join(tmpdir(), "bundle-start-"));
  try {
    // Each part is one script: its names stay out of the bundle's way.
    const part = (name: "finish" | "native", before = ""): string => {
      const source = new Bun.Transpiler({ loader: "ts" }).transformSync(
        readFileSync(path.join(PARTS, `${name}.ts`), "utf-8"),
      );
      const file = path.join(folder, `${name}.js`);
      writeFileSync(file, `(() => {\n${before}${source}\n})();\n`);
      return file;
    };
    const { exitCode, stderr, stdout } = Bun.spawnSync(
      [
        path.join(engine, "load-bundle"),
        part(
          "native",
          `const ABSENT_MODULES = ${JSON.stringify(absent)};\nconst APP_CONFIG = ${JSON.stringify(appConfig)};\n`,
        ),
        bundle,
        part("finish"),
      ],
      { timeout: 60_000 },
    );
    if (exitCode !== 0) {
      return (
        stderr.toString().trim() || `The engine stopped (${String(exitCode)})`
      );
    }
    const { problems, registered } = v.parse(
      outcomeSchema,
      JSON.parse(stdout.toString()),
    );
    if (problems.length > 0) {
      return problems.join("\n\n");
    }
    return registered.length === 0
      ? "It ran without registering the app"
      : undefined;
  } finally {
    rmSync(folder, { force: true, recursive: true });
  }
};

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      dist: { type: "string" },
      engine: { type: "string" },
      version: { type: "boolean", default: false },
    },
  });
  if (values.version) {
    process.stdout.write(`${engineVersion()}\n`);
    process.exit(0);
  }
  const { dist, engine } = values;
  if (!dist || !engine) {
    panic("--engine and --dist are required");
  }
  const { fileMetadata } = v.parse(
    exportSchema,
    JSON.parse(readFileSync(path.join(dist, "metadata.json"), "utf-8")),
  );
  const linked = {
    android: linkedModuleNames("android"),
    ios: linkedModuleNames("ios"),
  } satisfies Record<MobileUpdatePlatform, Set<string>>;
  const everywhere = new Set(
    MOBILE_UPDATE_PLATFORMS.flatMap((platform) => [...linked[platform]]),
  );
  const exported = MOBILE_UPDATE_PLATFORMS.filter(
    (platform) => fileMetadata[platform] !== undefined,
  );
  if (exported.length === 0) {
    panic(`${dist} holds no phone bundle`);
  }
  const appConfig = toolAnswer([
    "expo",
    "config",
    "--type",
    "public",
    "--json",
  ]);
  for (const platform of exported) {
    const problem = startBundle({
      absent: [...everywhere].filter((name) => !linked[platform].has(name)),
      appConfig,
      bundle: path.join(
        dist,
        fileMetadata[platform]?.bundle ?? panic("No bundle"),
      ),
      engine: path.resolve(engine),
    });
    if (problem === undefined) {
      process.stdout.write(`${platform}: the app starts\n`);
      continue;
    }
    process.stderr.write(`${platform}: the app does not start\n${problem}\n`);
    process.exitCode = 1;
  }
}
