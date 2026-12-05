import {
  BedrockRuntimeClient,
  ConverseCommand,
} from "@aws-sdk/client-bedrock-runtime";
import { panic, Result, TaggedError } from "better-result";
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";

import { type Node, parseSource, walk } from "@stll/scripts/src/syntax-tree";
import { createTestState } from "@stll/test-state";

import { API_TEST_PRELOADS } from "../../scripts/test-preloads";
import { WRITABLE_ENVIRONMENT_KEYS } from "./env-write-guard";

const state = createTestState({ file: import.meta.path, config: {} });
const apiRoot = path.join(import.meta.dir, "../..");
const repoRoot = realpathSync(path.join(apiRoot, "../.."));

const readers = Object.entries(WRITABLE_ENVIRONMENT_KEYS);
const sourceReaders = readers.flatMap(([key, reader]) =>
  reader.type === "source" ? [[key, reader] as const] : [],
);
const dependencyReaders = readers.flatMap(([key, reader]) =>
  reader.type === "dependency" ? [[key, reader] as const] : [],
);

type WritableKeys = typeof WRITABLE_ENVIRONMENT_KEYS;
type ObservedKey = {
  [Key in keyof WritableKeys]: WritableKeys[Key]["type"] extends "observed"
    ? Key
    : never;
}[keyof WritableKeys];

/** Two writes in turn, and what the reader shows after each. */
type Observation = {
  readonly writes: readonly [string, string];
  readonly read: () => Promise<string>;
  readonly expected: readonly [string, string];
};

class BedrockProbeStop extends TaggedError("BedrockProbeStop")<{
  message: string;
}> {}

/** The host a Bedrock request is sent to, stopped before it leaves. */
const bedrockRequestHost = async () => {
  let host = "none";
  const client = new BedrockRuntimeClient({
    region: "us-east-1",
    credentials: { accessKeyId: "probe", secretAccessKey: "probe" },
    requestHandler: {
      handle: async ({ hostname }: { hostname: string }) => {
        host = hostname;
        return await Promise.reject(
          new BedrockProbeStop({ message: "The probe sends nothing" }),
        );
      },
      updateHttpClientConfig: () => undefined,
      httpHandlerConfigs: () => ({}),
    },
  });
  await Result.tryPromise(
    async () =>
      await client.send(
        new ConverseCommand({ modelId: "probe", messages: [] }),
      ),
  );
  return host;
};

const newYear = new Date(Date.UTC(2024, 0, 1));
const OBSERVATIONS = {
  AWS_ENDPOINT_URL_BEDROCK_RUNTIME: {
    writes: ["https://first.invalid", "https://second.invalid"],
    read: bedrockRequestHost,
    expected: ["first.invalid", "second.invalid"],
  },
  TZ: {
    writes: ["UTC", "Asia/Tokyo"],
    read: async () =>
      await Promise.resolve(String(newYear.getTimezoneOffset())),
    expected: ["0", "-540"],
  },
} as const satisfies Record<ObservedKey, Observation>;

/** The function `symbol` names in `program`, by declaration or binding. */
const functionNamed = (program: Node, symbol: string) => {
  let found: Node | undefined;
  walk(program, (node) => {
    if (found !== undefined) {
      return "skip-children";
    }
    if (node.type === "FunctionDeclaration" && node.id?.name === symbol) {
      found = node;
    } else if (
      node.type === "VariableDeclarator" &&
      node.id.type === "Identifier" &&
      node.id.name === symbol &&
      (node.init?.type === "ArrowFunctionExpression" ||
        node.init?.type === "FunctionExpression")
    ) {
      found = node.init;
    }
    return undefined;
  });
  return found;
};

/**
 * Whether the body of `reader` reads `key`: by property name, by a computed
 * lookup with the key or a file-level constant holding it, or by passing the
 * key to an environment helper. Module scope runs once, so only the function
 * body counts.
 */
const readsKeyPerCall = ({
  file,
  symbol,
  key,
}: {
  file: string;
  symbol: string;
  key: string;
}) => {
  const { program, sourceText } = parseSource(
    file,
    readFileSync(file, "utf-8"),
  );
  const holdingKey = new Set<string>();
  walk(program, (node) => {
    if (
      node.type === "VariableDeclarator" &&
      node.id.type === "Identifier" &&
      node.init?.type === "Literal" &&
      node.init.value === key
    ) {
      holdingKey.add(node.id.name);
    }
  });
  const reader = functionNamed(program, symbol);
  let reads = false;
  if (reader !== undefined) {
    walk(reader, (node) => {
      if (node.type === "MemberExpression") {
        const { property } = node;
        reads ||= node.computed
          ? (property.type === "Literal" && property.value === key) ||
            (property.type === "Identifier" && holdingKey.has(property.name))
          : property.type === "Identifier" && property.name === key;
      } else if (node.type === "CallExpression") {
        reads ||= node.arguments.some(
          (argument) => argument.type === "Literal" && argument.value === key,
        );
      }
    });
  }
  return {
    declared: reader !== undefined,
    readsKey: reads,
    readsProcessEnvironment: sourceText.includes("process.env"),
  };
};

/**
 * The installed copy of `name`, resolved only inside this checkout: a copy
 * found elsewhere would make the check depend on the machine.
 */
const installedPackageRoot = (name: string) => {
  const candidate =
    [
      path.join(apiRoot, "node_modules", name),
      path.join(repoRoot, "node_modules", name),
    ].find((directory) => existsSync(directory)) ??
    panic(`${name} is not installed in this checkout`);
  const resolved = realpathSync(candidate);
  if (!resolved.startsWith(`${repoRoot}${path.sep}`)) {
    panic(`${name} resolves outside this checkout: ${resolved}`);
  }
  return resolved;
};

describe("environment write guard", () => {
  test.each(sourceReaders)(
    "%s is read per call by the source it cites",
    (key, reader) => {
      const file = path.join(apiRoot, reader.file);

      expect(existsSync(file)).toBe(true);
      expect(readsKeyPerCall({ file, symbol: reader.symbol, key })).toEqual({
        declared: true,
        readsKey: true,
        readsProcessEnvironment: true,
      });
    },
  );

  test.each(dependencyReaders)(
    "%s is read per call by the pinned dependency it cites",
    (key, reader) => {
      const packageRoot = installedPackageRoot(reader.package);
      const manifest: unknown = JSON.parse(
        readFileSync(path.join(packageRoot, "package.json"), "utf-8"),
      );
      const file = path.join(packageRoot, reader.file);

      expect(manifest).toMatchObject({
        name: reader.package,
        version: reader.version,
      });
      expect(
        readFileSync(path.join(repoRoot, "bun.lock"), "utf-8").includes(
          `"${reader.package}@${reader.version}"`,
        ),
      ).toBe(true);
      expect(existsSync(file)).toBe(true);
      expect(readsKeyPerCall({ file, symbol: reader.symbol, key })).toEqual({
        declared: true,
        readsKey: true,
        readsProcessEnvironment: true,
      });
    },
  );

  test.each(Object.entries(OBSERVATIONS))(
    "%s is read per call where its test watches it",
    async (key, { writes, read, expected }) => {
      const seen: string[] = [];
      for (const value of writes) {
        state.setEnv(key, value);
        seen.push(await read());
      }

      expect(seen).toEqual([...expected]);
    },
  );

  test("lets a listed key through", () => {
    state.setEnv("RAILWAY_GIT_COMMIT_SHA", "listed");

    expect(process.env["RAILWAY_GIT_COMMIT_SHA"]).toBe("listed");
  });

  // `Bun.env` is `process.env`, so a configuration write through either
  // reaches the same guard as `setEnv`.
  test("refuses a write to an unlisted key through every write path", () => {
    const refused = "AI_PROVIDER is written to process.env during a test";

    expect(() => {
      state.setEnv("AI_PROVIDER", "openai");
    }).toThrow(refused);
    expect(() => {
      state.setEnvIfAbsent("AI_PROVIDER", "openai");
    }).toThrow(refused);
    expect(() => {
      state.deleteEnv("AI_PROVIDER");
    }).toThrow(refused);
    for (const environment of [process.env, Bun.env]) {
      const target = state.forConfig(environment);

      expect(() => {
        target.setConfig("AI_PROVIDER", "openai");
      }).toThrow(refused);
      expect(() => {
        target.deleteConfig("AI_PROVIDER");
      }).toThrow(refused);
      expect(() => {
        target.patchConfig({ AI_PROVIDER: "openai" });
      }).toThrow(refused);
    }
  });
});

describe("the test environment preload", () => {
  const preload = path.join(apiRoot, API_TEST_PRELOADS.environment);

  // Scripts outside `bun test` (`bun --preload <it> script.ts`) load it too.
  test("imports nothing from bun:test", async () => {
    const build = await Bun.build({
      entrypoints: [preload],
      target: "bun",
      metafile: true,
      throw: false,
    });

    expect(build.logs).toEqual([]);
    const { inputs } =
      build.metafile ?? panic("Bun.build returns a metafile when asked");
    expect(
      Object.entries(inputs).flatMap(([file, { imports }]) =>
        imports.some(({ path: imported }) => imported === "bun:test")
          ? [file]
          : [],
      ),
    ).toEqual([]);
  });

  test("runs under a plain bun --preload", () => {
    const child = Bun.spawnSync({
      cmd: [
        process.execPath,
        "--preload",
        preload,
        "-e",
        'console.log("PRELOADED", process.env.VITE_API_URL)',
      ],
      cwd: apiRoot,
      env: process.env,
      stdout: "pipe",
      stderr: "pipe",
      timeout: 60_000,
    });

    expect({
      exitCode: child.exitCode,
      stderr: child.stderr.toString(),
      stdout: child.stdout.toString().trim().split("\n").at(-1),
    }).toEqual({
      exitCode: 0,
      stderr: "",
      stdout: `PRELOADED ${process.env["VITE_API_URL"] ?? panic("setup-env.ts sets VITE_API_URL")}`,
    });
  });
});
