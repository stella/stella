import {
  BedrockRuntimeClient,
  ConverseCommand,
} from "@aws-sdk/client-bedrock-runtime";
import { panic, Result, TaggedError } from "better-result";
import { describe, expect, spyOn, test } from "bun:test";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";

import { createTestState } from "@stll/test-state";

import { SOFT_LAW_PERMISSION_GATED_AUTHORITIES } from "@/api/lib/legal-search/soft-law-permission-gated";

import { API_TEST_PRELOADS } from "../../scripts/test-preloads";
import { WRITABLE_ENVIRONMENT_KEYS } from "./env-write-guard";

const state = createTestState({ file: import.meta.path, config: {} });
const apiRoot = path.join(import.meta.dir, "../..");
const repoRoot = realpathSync(path.join(apiRoot, "../.."));

type WritableKeys = typeof WRITABLE_ENVIRONMENT_KEYS;
type KeyReadBy<Type> = {
  [Key in keyof WritableKeys]: WritableKeys[Key]["type"] extends Type
    ? Key
    : never;
}[keyof WritableKeys];

type Reader = (...args: unknown[]) => unknown;

/** Two writes in turn, and what the reader gives after each. */
type Probe = {
  readonly writes: readonly [string, string];
  /** Calls the cited reader the way its callers do. */
  readonly read: (reader: Reader) => unknown;
  readonly expected: readonly [unknown, unknown];
};

const callable = (value: unknown, name: string): Reader => {
  if (typeof value !== "function") {
    return panic(`${name} is not a function`);
  }
  return (...args) => {
    const result: unknown = Reflect.apply(value, undefined, args);
    return result;
  };
};

const fieldOf = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null
    ? Reflect.get(value, key)
    : panic(`Expected an object holding ${key}`);

/** A parsed environment object, read at the key that was written. */
const parsedField =
  (key: string) =>
  (reader: Reader): unknown =>
    fieldOf(reader(), key);

const FLAG_WRITES = ["true", "false"] as const;
const FLAG_VALUES = [true, false] as const;
const RUNTIME_PATHS = ["/stella-probe/first", "/stella-probe/second"] as const;

/**
 * Whether one OpenRouter caller logs each request: the caller is built once
 * and reused, so a change between two requests shows the per-request read.
 */
let openRouterCaller: Reader | undefined;
const openRouterLogs = async (createCaller: Reader) => {
  openRouterCaller ??= callable(
    createCaller({
      apiKey: "probe",
      serverURL: "https://openrouter.invalid/api/v1",
      httpClient: {
        request: async () =>
          await Promise.resolve(
            new Response("{}", {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
          ),
      },
    }),
    "an OpenRouter caller",
  );
  const spies = [
    spyOn(console, "group").mockImplementation(() => undefined),
    spyOn(console, "groupEnd").mockImplementation(() => undefined),
    spyOn(console, "log").mockImplementation(() => undefined),
  ];
  try {
    await openRouterCaller({
      method: "GET",
      path: "models",
      accept: "application/json",
      okStatus: 200,
      okTypes: ["application/json"],
      errorStatuses: [],
    });
    return spies.some((spy) => spy.mock.calls.length > 0);
  } finally {
    for (const spy of spies) {
      spy.mockRestore();
    }
  }
};

/**
 * The request one OpenAI client sends, built with `options` the way an
 * adapter builds it: its headers, and whether it logged the failed request.
 */
const openAIClientRequest = async (
  createClient: Reader,
  options: Record<string, unknown>,
): Promise<{ headers: Headers; logged: boolean }> => {
  const seen: Headers[] = [];
  let logged = false;
  const client = createClient({
    baseURL: "https://openai.invalid/v1",
    maxRetries: 0,
    logger: {
      debug: () => undefined,
      info: () => {
        logged = true;
      },
      warn: () => undefined,
      error: () => undefined,
    },
    fetch: async (input: unknown, init?: RequestInit) => {
      seen.push(
        input instanceof Request ? input.headers : new Headers(init?.headers),
      );
      return await Promise.resolve(
        new Response("{}", {
          status: 500,
          headers: { "content-type": "application/json" },
        }),
      );
    },
    ...options,
  });
  const create = callable(
    fieldOf(fieldOf(fieldOf(client, "chat"), "completions"), "create"),
    "an OpenAI client's chat completions",
  );
  await Promise.resolve(create({ model: "probe", messages: [] })).catch(
    (error: unknown) => error,
  );
  return {
    headers: seen.at(0) ?? panic("The OpenAI client sent no request"),
    logged,
  };
};

const PROBE_KEY = { apiKey: "probe" } as const;

const openAIRequestHeader =
  (name: string, options: Record<string, unknown>) =>
  async (createClient: Reader) =>
    (await openAIClientRequest(createClient, options)).headers.get(name);

const PROBES = {
  CASE_LAW_EU_COMPLETION_ENABLED: {
    writes: FLAG_WRITES,
    read: parsedField("CASE_LAW_EU_COMPLETION_ENABLED"),
    expected: FLAG_VALUES,
  },
  CASE_LAW_EU_COMPLETION_KILL_SWITCH: {
    writes: FLAG_WRITES,
    read: parsedField("CASE_LAW_EU_COMPLETION_KILL_SWITCH"),
    expected: FLAG_VALUES,
  },
  CASE_LAW_EU_COMPLETION_MAX_ROWS: {
    writes: ["7", "42"],
    read: parsedField("CASE_LAW_EU_COMPLETION_MAX_ROWS"),
    expected: [7, 42],
  },
  CASE_LAW_EU_COMPLETION_MODE: {
    writes: ["apply", "dry-run"],
    read: parsedField("CASE_LAW_EU_COMPLETION_MODE"),
    expected: ["apply", "dry-run"],
  },
  CASE_LAW_PARSED_INPUT_STATE_BACKFILL_KILL_SWITCH: {
    writes: FLAG_WRITES,
    read: parsedField("CASE_LAW_PARSED_INPUT_STATE_BACKFILL_KILL_SWITCH"),
    expected: FLAG_VALUES,
  },
  CASE_LAW_REPLAY_DISABLED_SOURCES: {
    writes: ["first-source", "second-source"],
    read: parsedField("CASE_LAW_REPLAY_DISABLED_SOURCES"),
    expected: ["first-source", "second-source"],
  },
  CASE_LAW_REPLAY_ENABLED: {
    writes: FLAG_WRITES,
    read: parsedField("CASE_LAW_REPLAY_ENABLED"),
    expected: FLAG_VALUES,
  },
  CASE_LAW_REPLAY_KILL_SWITCH: {
    writes: FLAG_WRITES,
    read: parsedField("CASE_LAW_REPLAY_KILL_SWITCH"),
    expected: FLAG_VALUES,
  },
  COMPANIES_HOUSE_API_KEY: {
    writes: ["first-key", "second-key"],
    read: (reader) => reader(),
    expected: ["first-key", "second-key"],
  },
  EDGAR_USER_AGENT: {
    writes: ["First first@example.test", "Second second@example.test"],
    read: (reader) => reader(),
    expected: ["First first@example.test", "Second second@example.test"],
  },
  INEGI_DENUE_API_TOKEN: {
    writes: ["first-token", "second-token"],
    read: (reader) => reader(),
    expected: ["first-token", "second-token"],
  },
  OPENAI_BASE_URL: {
    writes: ["https://first.invalid/v1", "https://second.invalid/v1"],
    read: (createClient) =>
      fieldOf(createClient({ apiKey: "probe" }), "baseURL"),
    expected: ["https://first.invalid/v1", "https://second.invalid/v1"],
  },
  OPENAI_API_KEY: {
    writes: ["first-key", "second-key"],
    read: openAIRequestHeader("authorization", {}),
    expected: ["Bearer first-key", "Bearer second-key"],
  },
  OPENAI_CUSTOM_HEADERS: {
    writes: ["x-probe: first", "x-probe: second"],
    read: openAIRequestHeader("x-probe", PROBE_KEY),
    expected: ["first", "second"],
  },
  OPENAI_LOG: {
    writes: ["debug", "off"],
    read: async (createClient) =>
      (await openAIClientRequest(createClient, PROBE_KEY)).logged,
    expected: [true, false],
  },
  OPENAI_ORG_ID: {
    writes: ["org-first", "org-second"],
    read: openAIRequestHeader("openai-organization", PROBE_KEY),
    expected: ["org-first", "org-second"],
  },
  OPENAI_PROJECT_ID: {
    writes: ["proj-first", "proj-second"],
    read: openAIRequestHeader("openai-project", PROBE_KEY),
    expected: ["proj-first", "proj-second"],
  },
  OPENROUTER_DEBUG: {
    writes: ["1", ""],
    read: openRouterLogs,
    expected: [true, false],
  },
  RAILWAY_GIT_COMMIT_SHA: {
    writes: ["first-sha", "second-sha"],
    read: (reader) => reader(undefined),
    expected: ["first-sha", "second-sha"],
  },
  SOFT_LAW_FULL_TEXT_PERMITTED_SOURCES: {
    writes: [
      SOFT_LAW_PERMISSION_GATED_AUTHORITIES.at(0) ??
        panic("A permission-gated soft-law source exists"),
      "",
    ],
    read: (reader) => reader(),
    expected: [[SOFT_LAW_PERMISSION_GATED_AUTHORITIES.at(0)], []],
  },
  STELLA_OCR_PDF_FONT_PATH: {
    writes: RUNTIME_PATHS,
    read: (reader) => reader(),
    expected: RUNTIME_PATHS,
  },
  STELLA_WORKER_DIR: {
    writes: RUNTIME_PATHS,
    read: (reader) => reader(),
    expected: RUNTIME_PATHS,
  },
  STELLA_YARA_RULES_DIR: {
    writes: RUNTIME_PATHS,
    read: (reader) => reader(),
    expected: RUNTIME_PATHS,
  },
} as const satisfies Record<KeyReadBy<"source" | "dependency">, Probe>;
const probes: Readonly<Partial<Record<string, Probe>>> = PROBES;

/** Two writes in turn, and what the runtime or a client shows after each. */
type Observation = {
  readonly writes: readonly [string, string];
  readonly read: () => Promise<string>;
  readonly expected: readonly [string, string];
};

class BedrockProbeStop extends TaggedError("BedrockProbeStop")<{
  message: string;
}> {}

/** A Bedrock client that records each request's host and sends nothing. */
const bedrockClient = (hosts: string[]) =>
  new BedrockRuntimeClient({
    region: "us-east-1",
    credentials: { accessKeyId: "probe", secretAccessKey: "probe" },
    requestHandler: {
      handle: async ({ hostname }: { hostname: string }) => {
        hosts.push(hostname);
        return await Promise.reject(
          new BedrockProbeStop({ message: "The probe sends nothing" }),
        );
      },
      updateHttpClientConfig: () => undefined,
      httpHandlerConfigs: () => ({}),
    },
  });

const sendThrough = async (client: BedrockRuntimeClient) => {
  await Result.tryPromise(
    async () =>
      await client.send(
        new ConverseCommand({ modelId: "probe", messages: [] }),
      ),
  );
};

/** The host a newly built client's first request goes to, as a turn's is. */
const firstRequestHost = async () => {
  const hosts: string[] = [];
  await sendThrough(bedrockClient(hosts));
  return hosts.at(0) ?? panic("The Bedrock client sent no request");
};

const newYear = new Date(Date.UTC(2024, 0, 1));
const OBSERVATIONS = {
  AWS_ENDPOINT_URL_BEDROCK_RUNTIME: {
    writes: ["https://first.invalid", "https://second.invalid"],
    read: firstRequestHost,
    expected: ["first.invalid", "second.invalid"],
  },
  TZ: {
    writes: ["UTC", "Asia/Tokyo"],
    read: async () =>
      await Promise.resolve(String(newYear.getTimezoneOffset())),
    expected: ["0", "-540"],
  },
} as const satisfies Record<KeyReadBy<"observed">, Observation>;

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

const citedReaders = Object.entries(WRITABLE_ENVIRONMENT_KEYS).flatMap(
  ([key, reader]) =>
    reader.type === "observed" ? [] : [[key, reader] as const],
);

/** The cited module path, imported by file so a package's exports map cannot hide it. */
const citedFile = (reader: (typeof citedReaders)[number][1]) => {
  switch (reader.type) {
    case "source":
      return path.join(apiRoot, reader.file);
    case "dependency":
      return path.join(installedPackageRoot(reader.package), reader.file);
    default:
      reader satisfies never;
      return panic("Unknown environment reader");
  }
};

describe("environment write guard", () => {
  test.each(citedReaders)(
    "%s is read on every call of the reader it cites",
    async (key, reader) => {
      const { writes, read, expected } =
        probes[key] ?? panic(`${key} has no probe`);
      const module: unknown = await import(citedFile(reader));
      const cited = callable(
        fieldOf(module, reader.symbol),
        `${reader.file}:${reader.symbol}`,
      );
      const seen: unknown[] = [];
      for (const value of writes) {
        state.setEnv(key, value);
        seen.push(await read(cited));
      }

      expect(seen).toEqual([...expected]);
    },
  );

  test.each(
    citedReaders.flatMap(([key, reader]) =>
      reader.type === "dependency" ? [[key, reader] as const] : [],
    ),
  )("%s cites the dependency version bun.lock pins", (_key, reader) => {
    const packageRoot = installedPackageRoot(reader.package);
    const manifest: unknown = JSON.parse(
      readFileSync(path.join(packageRoot, "package.json"), "utf-8"),
    );

    expect(manifest).toMatchObject({
      name: reader.package,
      version: reader.version,
    });
    expect(
      readFileSync(path.join(repoRoot, "bun.lock"), "utf-8").includes(
        `"${reader.package}@${reader.version}"`,
      ),
    ).toBe(true);
  });

  test.each(Object.entries(OBSERVATIONS))(
    "%s is read where its test watches it",
    async (key, { writes, read, expected }) => {
      const seen: string[] = [];
      for (const value of writes) {
        state.setEnv(key, value);
        seen.push(await read());
      }

      expect(seen).toEqual([...expected]);
    },
  );

  // A write redirects only clients that have not sent yet: one built before
  // the write follows it, one that already sent keeps its endpoint.
  test("a Bedrock client keeps the endpoint of its first request", async () => {
    const hosts: string[] = [];
    const client = bedrockClient(hosts);
    state.setEnv("AWS_ENDPOINT_URL_BEDROCK_RUNTIME", "https://first.invalid");
    await sendThrough(client);
    state.setEnv("AWS_ENDPOINT_URL_BEDROCK_RUNTIME", "https://second.invalid");
    await sendThrough(client);

    expect(hosts).toEqual(["first.invalid", "first.invalid"]);
  });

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
