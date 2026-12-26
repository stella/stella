import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { assertProperty } from "@stll/property-testing";

import {
  canonicalJson,
  changesetNamesCli,
  classifyCliRelease,
  CLI_CONTRACT_SURFACE,
  type CliContractSurface,
  compareStableVersions,
  findSurfaceDrift,
  parseGeneratedConstants,
  type PublishedCli,
  readHeadSurface,
  readPublishedPackageSurface,
  readUnversionedChangesets,
  REFRESH_COMMAND,
  verdictFromClassification,
} from "./check-cli-release-coupling";
import { readCiCheckCommandText } from "./ci-check-pool-registry";
import {
  assertNoOpenReleasePullRequests,
  MaintenanceReleaseError,
} from "./prepare-maintenance-release";
import { workflowJobSteps } from "./workflow-steps";

// Dynamic reads consume temporary Git fixtures, never repository Markdown.
export const CI_MARKDOWN_READER_INPUTS = [] as const;

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const SCRIPT = "scripts/check-cli-release-coupling.ts";
/** The script's import closure, copied into checkouts without an install. */
const NO_INSTALL_FILES = [
  SCRIPT,
  "scripts/changeset-guard.ts",
  "scripts/changeset-entry.ts",
  "scripts/capability-catalog-revision.ts",
  "scripts/borrowed-dependencies.ts",
  "packages/collation/src/collation.ts",
] as const;

const copyNoInstallFiles = (root: string) => {
  for (const file of NO_INSTALL_FILES) {
    mkdirSync(path.join(root, path.dirname(file)), { recursive: true });
    copyFileSync(path.join(REPO_ROOT, file), path.join(root, file));
  }
};

const published: PublishedCli = {
  latest: "0.10.1",
  versions: ["0.9.0", "0.10.0", "0.10.1"],
};

const classify = (
  cliVersion: string,
  pendingCliChangesets: readonly string[] = [],
  version = "0.9.5",
) =>
  classifyCliRelease({ version, cliVersion, pendingCliChangesets, published });

const stableVersion = fc
  .tuple(fc.nat({ max: 20 }), fc.nat({ max: 20 }), fc.nat({ max: 20 }))
  .map((parts) => parts.join("."));

describe("changesetNamesCli", () => {
  test("reads the package keys of the frontmatter only", () => {
    expect(
      changesetNamesCli('---\n"@stll/cli": major\n---\n\nSummary.\n'),
    ).toBe(true);
    expect(changesetNamesCli("---\n@stll/cli: patch\n---\n\nSummary.\n")).toBe(
      true,
    );
    expect(
      changesetNamesCli(
        '---\n"@stll/ui": minor\n"@stll/cli": minor\n---\n\nSummary.\n',
      ),
    ).toBe(true);
    expect(
      changesetNamesCli(
        '---\n"@stll/ssr-kit": minor\n---\n\nMentions @stll/cli.\n',
      ),
    ).toBe(false);
    expect(changesetNamesCli("---\n---\n\nEmpty changeset.\n")).toBe(false);
    expect(changesetNamesCli("No frontmatter at all.\n")).toBe(false);
  });
});

describe("compareStableVersions", () => {
  test("orders numerically per segment", () => {
    expect(compareStableVersions("0.10.1", "0.9.9")).toBeGreaterThan(0);
    expect(compareStableVersions("1.0.0", "0.10.1")).toBeGreaterThan(0);
    expect(compareStableVersions("0.10.1", "0.10.1")).toBe(0);
    expect(compareStableVersions("0.10.0", "0.10.1")).toBeLessThan(0);
  });

  test("refuses anything but major.minor.patch", () => {
    expect(() => compareStableVersions("1.0.0-rc.1", "1.0.0")).toThrow(
      "not a plain major.minor.patch version",
    );
    expect(() => compareStableVersions("1.0", "1.0.0")).toThrow(
      "not a plain major.minor.patch version",
    );
  });

  test("is antisymmetric and consistent with segment-wise numeric order", async () => {
    await assertProperty(
      "is antisymmetric and consistent with segment-wise numeric order",
      fc.property(stableVersion, stableVersion, (a, b) => {
        const forward = Math.sign(compareStableVersions(a, b));
        const backward = Math.sign(compareStableVersions(b, a));
        // Summed, not negated: `toBe` is `Object.is`, and -0 !== 0 for equal inputs.
        expect(forward + backward).toBe(0);
        const left = a.split(".").map(Number);
        const right = b.split(".").map(Number);
        let expected = 0;
        for (const [index, part] of left.entries()) {
          expected = Math.sign(part - (right[index] ?? 0));
          if (expected !== 0) {
            break;
          }
        }
        expect(forward).toBe(expected);
      }),
      { numRuns: 200 },
    );
  });
});

describe("classifyCliRelease", () => {
  test("a prerelease never gates the CLI", () => {
    expect(classify("0.10.1", ["a.md"], "0.9.5-rc.1")).toEqual({
      status: "prerelease",
    });
  });

  test("a pending CLI changeset blocks before anything else is considered", () => {
    expect(classify("1.0.0", [".changeset/matters.md"])).toEqual({
      status: "pending-changesets",
      changesets: [".changeset/matters.md"],
    });
  });

  test("the published version rides unchanged", () => {
    expect(classify("0.10.1")).toEqual({
      status: "published",
      cliVersion: "0.10.1",
    });
  });

  test("an unpublished newer version is a coupled release", () => {
    expect(classify("1.0.0")).toEqual({
      status: "coupled",
      cliVersion: "1.0.0",
      latest: "0.10.1",
    });
  });

  test("a version npm already has, or one behind latest, is refused", () => {
    expect(classify("0.10.0")).toEqual({
      status: "behind-npm",
      cliVersion: "0.10.0",
      latest: "0.10.1",
    });
    expect(classify("0.9.5")).toEqual({
      status: "behind-npm",
      cliVersion: "0.9.5",
      latest: "0.10.1",
    });
  });

  test("a pending changeset dominates every version relation", async () => {
    await assertProperty(
      "a pending changeset dominates every version relation",
      fc.property(
        stableVersion,
        fc.array(fc.string({ minLength: 1 }), { minLength: 1 }),
        (cliVersion, changesets) => {
          expect(classify(cliVersion, changesets).status).toBe(
            "pending-changesets",
          );
        },
      ),
      { numRuns: 100 },
    );
  });

  test("without pending changesets, coupled means strictly newer than npm", async () => {
    await assertProperty(
      "without pending changesets, coupled means strictly newer than npm",
      fc.property(stableVersion, (cliVersion) => {
        const status = classify(cliVersion).status;
        const order = compareStableVersions(cliVersion, published.latest);
        if (order > 0) {
          expect(status).toBe("coupled");
        } else if (order === 0) {
          expect(status).toBe("published");
        } else {
          expect(status).toBe("behind-npm");
        }
      }),
      { numRuns: 200 },
    );
  });
});

describe("verdictFromClassification", () => {
  test("blocked verdicts carry the remedy", () => {
    const verdict = verdictFromClassification({
      status: "pending-changesets",
      changesets: [".changeset/matters.md"],
    });
    expect(verdict.status).toBe("blocked");
    if (verdict.status !== "blocked") {
      throw new TypeError("expected a blocked verdict");
    }
    expect(verdict.message).toContain(REFRESH_COMMAND);
    expect(verdict.message).toContain(".changeset/matters.md");
  });

  test("the two accepted shapes pass through", () => {
    expect(
      verdictFromClassification({ status: "published", cliVersion: "0.10.1" }),
    ).toEqual({ status: "unchanged", cliVersion: "0.10.1" });
    expect(
      verdictFromClassification({
        status: "coupled",
        cliVersion: "1.0.0",
        latest: "0.10.1",
      }),
    ).toEqual({ status: "coupled", cliVersion: "1.0.0", latest: "0.10.1" });
  });
});

describe("readUnversionedChangesets", () => {
  const EMPTY = "---\n---\n";
  const withChangesets = (
    files: Readonly<Record<string, string>>,
    check: (root: string) => void,
  ) => {
    const root = mkdtempSync(path.join(tmpdir(), "unversioned-changesets-"));
    try {
      mkdirSync(path.join(root, ".changeset"));
      for (const [file, text] of Object.entries(files)) {
        writeFileSync(path.join(root, ".changeset", file), text);
      }
      check(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };

  test("a cut release, a release cut with nothing pending and a hand-prepared one pass", () => {
    for (const files of [
      { "release-v1.2.3.md": EMPTY, "README.md": "# Changesets\n" },
      { "README.md": "# Changesets\n", "config.json": "{}\n" },
      { "quiet-fox.md": `${EMPTY}\nHand-prepared release.\n` },
      { "release-v1.2.2.md": EMPTY, "release-v1.2.3.md": EMPTY },
    ]) {
      withChangesets(files, (root) => {
        expect(readUnversionedChangesets(root)).toEqual([]);
      });
    }
  });

  test("main merged in leaves its package bumps unversioned", () => {
    withChangesets(
      {
        "release-v1.2.3.md": EMPTY,
        "later.md": '---\n"@stll/cli": patch\n---\n\nLater.\n',
        "earlier.md": "---\n'@stll/api': minor\n---\n\nEarlier.\n",
        "none.md": '---\n"@stll/web": none\n---\n\nNothing to version.\n',
      },
      (root) => {
        expect(readUnversionedChangesets(root)).toEqual([
          ".changeset/earlier.md",
          ".changeset/later.md",
        ]);
      },
    );
  });

  test("the remedy names a command the repository defines", () => {
    const scripts: unknown = JSON.parse(
      readFileSync(path.join(REPO_ROOT, "package.json"), "utf-8"),
    ).scripts;
    const [, script, flag] = REFRESH_COMMAND.split(" ").slice(1);
    expect(script).toBe("release:maintenance");
    expect(flag).toBe("--refresh");
    expect(
      typeof scripts === "object" && scripts !== null
        ? Reflect.get(scripts, "release:maintenance")
        : undefined,
    ).toBe("bun scripts/prepare-maintenance-release.ts");
  });
});

describe("parseGeneratedConstants", () => {
  test("reads the TypeScript source the generator writes", () => {
    expect(
      parseGeneratedConstants(
        [
          "// GENERATED by `bun run codegen`. Do not edit by hand.",
          "",
          "export const CLI_SUPPORTED_API_PROTOCOLS = [2] as const;",
          "export const CLI_MINIMUM_SERVER_REVISION = 2;",
          "export const CLI_REQUIRED_CAPABILITIES = {",
          '  "document-version-upload": 1,',
          '  "mcp-v2-transport": 1,',
          "} as const;",
          'export const MCP_DISCOVERY_PATH =\n  "/.well-known/oauth-protected-resource/mcp" as const;',
          "export type McpErrorCode = (typeof MCP_ERROR_CODES)[number];",
        ].join("\n"),
      ),
    ).toEqual({
      CLI_SUPPORTED_API_PROTOCOLS: [2],
      CLI_MINIMUM_SERVER_REVISION: 2,
      CLI_REQUIRED_CAPABILITIES: {
        "document-version-upload": 1,
        "mcp-v2-transport": 1,
      },
      MCP_DISCOVERY_PATH: "/.well-known/oauth-protected-resource/mcp",
    });
  });

  test("reads the compiled JavaScript the tarball ships, bare keys included", () => {
    expect(
      parseGeneratedConstants(
        [
          'export const MCP_HTTP_PATH = "/mcp";',
          "export const CLI_SUPPORTED_API_PROTOCOLS = [1];",
          "export const MCP_DEPRECATED_INPUT_ALIASES = {",
          '    matter_id: "workspace_id",',
          "};",
          "//# sourceMappingURL=mcp-contract.js.map",
        ].join("\n"),
      ),
    ).toEqual({
      MCP_HTTP_PATH: "/mcp",
      CLI_SUPPORTED_API_PROTOCOLS: [1],
      MCP_DEPRECATED_INPUT_ALIASES: { matter_id: "workspace_id" },
    });
  });

  test("refuses a literal it cannot read as data", () => {
    expect(() =>
      parseGeneratedConstants("export const X = computeSomething();"),
    ).toThrow("generated constant X is not a plain literal");
  });

  test("reads the committed generated modules of this checkout", () => {
    for (const [part, source] of Object.entries(CLI_CONTRACT_SURFACE)) {
      if (source.kind !== "constants") {
        continue;
      }
      const constants = parseGeneratedConstants(
        readFileSync(path.join(REPO_ROOT, "packages/cli", part), "utf-8"),
      );
      expect(Object.keys(constants).length).toBeGreaterThan(0);
    }
  });
});

describe("canonicalJson", () => {
  test("sorts object keys at every level and keeps array order", () => {
    expect(canonicalJson({ b: [{ z: 1, a: 2 }, 3], a: "x" })).toBe(
      '{"a":"x","b":[{"a":2,"z":1},3]}',
    );
  });

  test("is invariant under key reordering", async () => {
    const record = fc.dictionary(
      fc.string({ minLength: 1, maxLength: 6 }),
      fc.oneof(fc.integer(), fc.string(), fc.array(fc.integer())),
      { maxKeys: 6 },
    );
    await assertProperty(
      "is invariant under key reordering",
      fc.property(record, (value) => {
        const reversed = Object.fromEntries(Object.entries(value).toReversed());
        expect(canonicalJson(reversed)).toBe(canonicalJson(value));
      }),
      { numRuns: 200 },
    );
  });
});

describe("findSurfaceDrift", () => {
  const surface: CliContractSurface = {
    "capability-catalog.json": '[{"id":"matters.list","inputSchema":{}}]',
    "src/generated/registry-snapshot.json":
      '{"tools":[{"name":"list_matters"}]}',
    "src/generated/api-contract.ts": [
      "export const CLI_SUPPORTED_API_PROTOCOLS = [2] as const;",
      "export const CLI_MINIMUM_SERVER_REVISION = 2;",
      'export const CLI_REQUIRED_CAPABILITIES = {\n  "mcp-v2-transport": 1,\n  "document-version-upload": 1,\n} as const;',
    ].join("\n"),
    "src/generated/mcp-contract.ts":
      'export const MCP_HTTP_PATH = "/mcp" as const;\nexport const CLI_KNOWN_SCOPES = ["openid", "stella:read"] as const;',
  };

  test("formatting, key order and compilation do not count as drift", () => {
    expect(
      findSurfaceDrift({
        head: surface,
        published: {
          "capability-catalog.json":
            '[\n  {\n    "inputSchema": {},\n    "id": "matters.list"\n  }\n]\n',
          "src/generated/registry-snapshot.json":
            '{ "tools": [ { "name": "list_matters" } ] }',
          "src/generated/api-contract.ts": [
            "export const CLI_SUPPORTED_API_PROTOCOLS = [2];",
            "export const CLI_MINIMUM_SERVER_REVISION = 2;",
            'export const CLI_REQUIRED_CAPABILITIES = {\n    "document-version-upload": 1,\n    "mcp-v2-transport": 1,\n};',
          ].join("\n"),
          "src/generated/mcp-contract.ts":
            'export const MCP_HTTP_PATH = "/mcp";\nexport const CLI_KNOWN_SCOPES = [\n    "openid",\n    "stella:read",\n];',
        },
      }),
    ).toEqual([]);
  });

  test("each drifted part is named", () => {
    expect(
      findSurfaceDrift({
        head: surface,
        published: {
          "capability-catalog.json":
            '[{"id":"workspaces.list","inputSchema":{}}]',
          "src/generated/registry-snapshot.json":
            '{"tools":[{"name":"list_workspaces"}]}',
          "src/generated/api-contract.ts":
            "export const CLI_SUPPORTED_API_PROTOCOLS = [1];\nexport const CLI_MINIMUM_SERVER_REVISION = 1;\nexport const CLI_REQUIRED_CAPABILITIES = {};",
          "src/generated/mcp-contract.ts":
            'export const MCP_HTTP_PATH = "/mcp";\nexport const CLI_KNOWN_SCOPES = ["openid"];\nexport const MCP_DEPRECATED_INPUT_ALIASES = { matter_id: "workspace_id" };',
        },
      }),
    ).toEqual([
      "capability-catalog.json",
      "src/generated/registry-snapshot.json",
      "src/generated/api-contract.ts",
      "src/generated/mcp-contract.ts",
    ]);
  });
});

describe("release workflows run the gate", () => {
  const read = (file: string) =>
    readFileSync(path.join(REPO_ROOT, file), "utf-8");

  test("the RC workflow checks CLI coupling before its candidate tag push", () => {
    const workflow = read(".github/workflows/release-tag.yml");
    const gate = workflow.indexOf(SCRIPT);
    const verdict = workflow.indexOf("- name: Report every release gate");
    const push = workflow.indexOf("- name: Push candidate tag once");
    expect(gate).toBeGreaterThan(0);
    expect(verdict).toBeGreaterThan(gate);
    expect(push).toBeGreaterThan(verdict);
  });

  test("a release pull request sees the same verdict before merging", () => {
    expect(readCiCheckCommandText()).toContain(
      `bun ${SCRIPT} --base "$BASE_SHA"`,
    );
  });

  test("a queue entry is checked against the entry ahead of it", () => {
    const guard = workflowJobSteps(
      Bun.YAML.parse(read(".github/workflows/ci.yml")),
      "ci-checks-rest",
    ).find(
      (step) => step["name"] === "Release CLI coupling guard per queue entry",
    );
    const env: unknown = guard?.["env"];
    // The plan's entry base is the entry ahead in a merge group and empty
    // elsewhere; the target base is main's tip, which misses entries queued
    // ahead (a release among them).
    expect(
      typeof env === "object" && env !== null
        ? Reflect.get(env, "BASE_SHA")
        : undefined,
    ).toBe(
      [
        "$",
        "{{ needs.ci-plan.outputs.entry_base_sha",
        " || needs.ci-plan.outputs.target_base_sha }}",
      ].join(""),
    );
  });
});

describe("catalog storage layout preserves the release contract", () => {
  const entries = [
    {
      id: "matters.get",
      inputSchema: { properties: { id: { type: "string" } }, type: "object" },
    },
    { id: "matters.list", inputSchema: { type: "object", properties: {} } },
  ];

  const withPackageFixture = (callback: (root: string) => void): void => {
    const root = mkdtempSync(path.join(tmpdir(), "stella-cli-surface-"));
    try {
      for (const [part, metadata] of Object.entries(CLI_CONTRACT_SURFACE)) {
        if (part === "capability-catalog.json") {
          continue;
        }
        for (const relativePath of [
          `packages/cli/${part}`,
          `package/${metadata.published}`,
        ]) {
          const file = path.join(root, relativePath);
          mkdirSync(path.dirname(file), { recursive: true });
          writeFileSync(
            file,
            metadata.kind === "json" ? "{}" : "export const contract = {};",
          );
        }
      }
      mkdirSync(path.join(root, "packages/cli/capabilities"));
      // Reverse creation order and object keys: neither is contract drift.
      for (const entry of entries.toReversed()) {
        writeFileSync(
          path.join(root, "packages/cli/capabilities", `${entry.id}.json`),
          JSON.stringify({ inputSchema: entry.inputSchema, id: entry.id }),
        );
      }
      return callback(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };

  test.each(["legacy", "shards"])(
    "compares the head shards against %s published data",
    (layout) => {
      withPackageFixture((root) => {
        const publishedRoot = path.join(root, "package");
        if (layout === "legacy") {
          writeFileSync(
            path.join(publishedRoot, "capability-catalog.json"),
            JSON.stringify(entries),
          );
        } else {
          mkdirSync(path.join(publishedRoot, "capabilities"));
          for (const entry of entries) {
            writeFileSync(
              path.join(publishedRoot, "capabilities", `${entry.id}.json`),
              JSON.stringify(entry),
            );
          }
        }
        const publishedSurface = readPublishedPackageSurface(publishedRoot);
        expect(
          findSurfaceDrift({
            head: readHeadSurface(root),
            published: publishedSurface,
          }),
        ).toEqual([]);
        writeFileSync(
          path.join(root, "packages/cli/capabilities/matters.list.json"),
          '{"id":"matters.list","inputSchema":{"changed":true}}',
        );
        expect(
          findSurfaceDrift({
            head: readHeadSurface(root),
            published: publishedSurface,
          }),
        ).toEqual(["capability-catalog.json"]);
      });
    },
  );

  test("reads the head contract in a checkout without installed dependencies", () => {
    withPackageFixture((root) => {
      copyNoInstallFiles(root);
      writeFileSync(
        path.join(root, "read-surface.ts"),
        'import { readHeadSurface } from "./scripts/check-cli-release-coupling";\n' +
          'process.stdout.write(readHeadSurface(import.meta.dirname)["capability-catalog.json"]);\n',
      );
      const result = Bun.spawnSync([process.execPath, "read-surface.ts"], {
        cwd: root,
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(result.stderr.toString()).toBe("");
      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout.toString())).toEqual(entries);
    });
  });

  test("fails closed when a shard does not match its filename", () => {
    withPackageFixture((root) => {
      writeFileSync(
        path.join(root, "packages/cli/capabilities/matters.list.json"),
        JSON.stringify(entries),
      );
      expect(() => readHeadSurface(root)).toThrow(
        "must contain one entry matching its filename",
      );
    });
  });
});

test("release contract reads committed data and generated shards without installed dependencies or derived runtime outputs", () => {
  const root = mkdtempSync(
    path.join(tmpdir(), "stella-cli-release-no-install-"),
  );
  try {
    copyNoInstallFiles(root);
    for (const part of Object.keys(CLI_CONTRACT_SURFACE)) {
      // The catalog is generated, never committed; a fixture shard stands in
      // for the directory the gate derives before comparing.
      if (part === "capability-catalog.json") {
        mkdirSync(path.join(root, "packages/cli/capabilities"), {
          recursive: true,
        });
        writeFileSync(
          path.join(root, "packages/cli/capabilities/matters.list.json"),
          '{"id":"matters.list","inputSchema":{"type":"object"}}',
        );
        continue;
      }
      const relativePath = `packages/cli/${part}`;
      const committed = spawnSync("git", ["show", `HEAD:${relativePath}`], {
        cwd: REPO_ROOT,
        encoding: "utf-8",
        timeout: 10_000,
        maxBuffer: 32 * 1024 * 1024,
      });
      expect(committed.error).toBeUndefined();
      expect(committed.status, committed.stderr).toBe(0);
      const file = path.join(root, relativePath);
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, committed.stdout);
    }
    expect(
      existsSync(path.join(root, "packages/cli/capability-catalog.json")),
    ).toBe(false);
    expect(existsSync(path.join(root, "node_modules"))).toBe(false);
    for (const file of ["route-map.ts", "tool-annotations.ts"]) {
      expect(
        existsSync(path.join(root, "packages/cli/src/generated", file)),
      ).toBe(false);
    }
    writeFileSync(
      path.join(root, "read-surface.ts"),
      'import { readHeadSurface } from "./scripts/check-cli-release-coupling";\n' +
        "process.stdout.write(JSON.stringify(readHeadSurface(import.meta.dirname)));\n",
    );
    const result = spawnSync(process.execPath, ["read-surface.ts"], {
      cwd: root,
      encoding: "utf-8",
      timeout: 10_000,
      maxBuffer: 32 * 1024 * 1024,
    });
    expect(result.error).toBeUndefined();
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual(readHeadSurface(root));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const releasedTagFixture = (tagged: "release" | "elsewhere" | "none") => {
  const root = mkdtempSync(path.join(tmpdir(), "stella-release-tagged-"));
  const git = (...args: string[]) => {
    const result = spawnSync("git", args, {
      maxBuffer: 2 ** 30,
      cwd: root,
      encoding: "utf-8",
    });
    expect(result.status).toBe(0);
    return result.stdout.trim();
  };
  copyNoInstallFiles(root);
  git("init");
  git("config", "user.name", "Release fixture");
  git("config", "user.email", "fixture@example.test");
  git("config", "commit.gpgsign", "false");
  git("config", "tag.gpgsign", "false");
  writeFileSync(path.join(root, "VERSION"), "0.9.47\n");
  git("add", ".");
  git("commit", "-m", "fixture base");
  git("branch", "fixture-main");
  const base = git("rev-parse", "HEAD");
  writeFileSync(path.join(root, "VERSION"), "0.9.48\n");
  git("add", ".");
  git("commit", "-m", "fixture release");
  if (tagged === "release") {
    git("tag", "-a", "v0.9.48", "-m", "v0.9.48");
  }
  if (tagged === "elsewhere") {
    git("checkout", "--detach", base);
    writeFileSync(path.join(root, "other.txt"), "other\n");
    git("add", "other.txt");
    git("commit", "-m", "fixture unrelated");
    git("tag", "-a", "v0.9.48", "-m", "v0.9.48");
    git("checkout", "-");
  }
  return root;
};

const runBase = (root: string, env: NodeJS.ProcessEnv = {}) =>
  Bun.spawnSync([process.execPath, SCRIPT, "--base", "fixture-main"], {
    cwd: root,
    env: {
      ...process.env,
      GITHUB_EVENT_NAME: "pull_request",
      GITHUB_REF: "refs/pull/123/merge",
      ...env,
    },
    stdout: "pipe",
    stderr: "pipe",
  });

test("a release pull request whose version is already tagged releases nothing on merge", () => {
  const root = releasedTagFixture("release");
  try {
    const result = runBase(root);
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toContain("v0.9.48 is already tagged at");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an untagged release, or a tag outside this history, still gets the full check", () => {
  for (const tagged of ["none", "elsewhere"] as const) {
    const root = releasedTagFixture(tagged);
    try {
      const result = runBase(root);
      // The fixture has no CLI package, so reaching the full check fails it:
      // a release the tag does not cover is never waved through.
      expect(result.exitCode, tagged).not.toBe(0);
      expect(result.stdout.toString()).not.toContain("already tagged");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("an advancing base does not turn an unchanged PR into a release", () => {
  const root = mkdtempSync(path.join(tmpdir(), "stella-release-base-"));
  try {
    copyNoInstallFiles(root);
    const git = (...args: string[]) => {
      const result = spawnSync("git", args, {
        maxBuffer: 2 ** 30,
        cwd: root,
        encoding: "utf-8",
      });
      expect(result.status).toBe(0);
      return result.stdout.trim();
    };
    git("init");
    git("config", "user.name", "Release fixture");
    git("config", "user.email", "fixture@example.test");
    git("config", "commit.gpgsign", "false");
    writeFileSync(path.join(root, "VERSION"), "0.9.47\n");
    git("add", ".");
    git("commit", "-m", "fixture base");
    const base = git("rev-parse", "HEAD");
    writeFileSync(path.join(root, "VERSION"), "0.9.48\n");
    git("add", "VERSION");
    git("commit", "-m", "fixture release");
    git("branch", "advanced-base");
    git("checkout", "--detach", base);
    writeFileSync(path.join(root, "feature.txt"), "feature\n");
    git("add", "feature.txt");
    git("commit", "-m", "fixture feature");
    const result = Bun.spawnSync(
      [process.execPath, SCRIPT, "--base", "advanced-base"],
      {
        cwd: root,
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toContain(
      "VERSION unchanged against advanced-base",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const mergeGroupFixture = (tagged: "release" | "elsewhere" | "none") => {
  const root = releasedTagFixture(tagged);
  const git = (...args: string[]) => {
    const result = spawnSync("git", args, {
      maxBuffer: 2 ** 30,
      cwd: root,
      encoding: "utf-8",
    });
    expect(result.status, result.stderr).toBe(0);
    return result.stdout.trim();
  };
  const prHead = git("rev-parse", "HEAD");
  git("clone", "--bare", "--no-local", root, path.join(root, "remote.git"));
  git("remote", "add", "origin", path.join(root, "remote.git"));
  git("push", "origin", `${prHead}:refs/pull/123/head`);
  git("checkout", "fixture-main");
  mkdirSync(path.join(root, ".changeset"));
  writeFileSync(
    path.join(root, ".changeset/pending.md"),
    '---\n"@stll/cli": patch\n---\nPending CLI change.\n',
  );
  git("add", ".changeset/pending.md");
  git("commit", "-m", "fixture pending CLI change on main");
  // The queue builds its group commit on top of the base, never on it.
  git("checkout", "-b", "merge-group");
  git("merge", "--squash", prHead);
  git("commit", "-m", "fixture squash merge group");
  expect(
    spawnSync("git", ["merge-base", "--is-ancestor", prHead, "HEAD"], {
      maxBuffer: 2 ** 30,
      cwd: root,
    }).status,
  ).toBe(1);
  // Keep the fixture offline even if the guard falls through to npm.
  mkdirSync(path.join(root, "packages/cli"), { recursive: true });
  writeFileSync(
    path.join(root, "packages/cli/package.json"),
    '{"version":"0.10.1"}',
  );
  mkdirSync(path.join(root, "bin"));
  writeFileSync(
    path.join(root, "bin/npm"),
    `#!/bin/sh\nprintf '%s\\n' '{"dist-tags.latest":"0.10.1","versions":["0.10.1"]}'\n`,
    { mode: 0o755 },
  );
  const env = {
    GITHUB_EVENT_NAME: "merge_group",
    GITHUB_REF: `refs/heads/gh-readonly-queue/main/pr-123-${git("rev-parse", "HEAD")}`,
    PATH: `${path.join(root, "bin")}${path.delimiter}${process.env["PATH"] ?? ""}`,
  };
  return { root, git, prHead, env };
};

test("a squash merge group accepts the tagged PR history despite pending CLI changesets on main", () => {
  const { root, env } = mergeGroupFixture("release");
  try {
    const result = runBase(root, env);
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    expect(result.stdout.toString()).toContain("v0.9.48 is already tagged at");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a pull request queued behind a release is not read as a release", () => {
  // The release's squash group lands first; the next entry is a pull request
  // branched before the release, queued on top of it while main still holds
  // the pending CLI changeset.
  const { root, env, git } = mergeGroupFixture("release");
  try {
    const entryAhead = git("rev-parse", "HEAD");
    git("checkout", "-b", "feature", "fixture-main");
    writeFileSync(path.join(root, "feature.txt"), "feature\n");
    git("add", "feature.txt");
    git("commit", "-m", "fixture feature");
    git("push", "origin", "HEAD:refs/pull/124/head");
    git("checkout", "--detach", entryAhead);
    git("merge", "--squash", "feature");
    git("commit", "-m", "fixture squash merge group behind the release");
    const queuedEnv = {
      ...env,
      GITHUB_REF: `refs/heads/gh-readonly-queue/main/pr-124-${entryAhead}`,
    };
    const runAgainst = (base: string) =>
      Bun.spawnSync([process.execPath, SCRIPT, "--base", base], {
        cwd: root,
        env: { ...process.env, ...queuedEnv },
        stdout: "pipe",
        stderr: "pipe",
      });

    const fromEntryAhead = runAgainst(entryAhead);
    expect(fromEntryAhead.exitCode, fromEntryAhead.stderr.toString()).toBe(0);
    expect(fromEntryAhead.stdout.toString()).toContain(
      `VERSION unchanged against ${entryAhead}`,
    );

    // Main's tip predates the release, so measured from it the queued entry
    // looks like a version bump without its own final tag.
    const fromMain = runAgainst("fixture-main");
    expect(fromMain.exitCode).not.toBe(0);
    expect(
      `${fromMain.stdout.toString()}${fromMain.stderr.toString()}`,
    ).toContain("Cannot verify final tag v0.9.48");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a squash merge group fetches a PR head absent from the checkout", () => {
  const { root, env, git, prHead } = mergeGroupFixture("release");
  try {
    git("push", "origin", "HEAD:refs/heads/merge-group");
    const checkout = path.join(root, "checkout");
    git(
      "clone",
      "--no-local",
      "--depth",
      "1",
      "--branch",
      "merge-group",
      path.join(root, "remote.git"),
      checkout,
    );
    expect(
      spawnSync("git", ["cat-file", "-e", prHead], {
        maxBuffer: 2 ** 30,
        cwd: checkout,
      }).status,
    ).not.toBe(0);
    const result = runBase(checkout, env);
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    expect(result.stdout.toString()).toContain("v0.9.48 is already tagged at");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the queue waits for the final tag even with no later CLI changes", () => {
  const { root, env, git, prHead } = mergeGroupFixture("none");
  try {
    git("rm", ".changeset/pending.md");
    git("commit", "-m", "fixture without a pending CLI change");
    git("tag", "v0.9.48-rc.1", prHead);
    const early = runBase(root, env);
    expect(early.exitCode).toBe(1);
    expect(early.stderr.toString()).toContain(
      "Cannot verify final tag v0.9.48",
    );
    git("tag", "v0.9.48", prHead);
    const finalized = runBase(root, env);
    expect(finalized.exitCode, finalized.stderr.toString()).toBe(0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

for (const failure of [
  "head-after-tag",
  "unrelated-tag",
  "malformed-ref",
  "trailing-newline",
  "zero-pr",
  "short-sha",
  "missing-pr-head",
  "lookup-failure",
] as const) {
  test(`merge groups fail closed for ${failure}`, () => {
    const { root, env, git } = mergeGroupFixture(
      failure === "unrelated-tag" ? "elsewhere" : "release",
    );
    try {
      switch (failure) {
        case "head-after-tag":
          git("checkout", "--detach", "refs/tags/v0.9.48");
          git("commit", "--allow-empty", "-m", "fixture later head");
          git("push", "origin", "HEAD:refs/pull/123/head");
          git("checkout", "merge-group");
          break;
        case "unrelated-tag":
          break;
        case "malformed-ref":
          env.GITHUB_REF += "/extra";
          break;
        case "trailing-newline":
          env.GITHUB_REF += "\n";
          break;
        case "zero-pr":
          env.GITHUB_REF = env.GITHUB_REF.replace("pr-123-", "pr-0-");
          break;
        case "short-sha":
          env.GITHUB_REF = env.GITHUB_REF.slice(0, -1);
          break;
        case "missing-pr-head":
          git("push", "origin", ":refs/pull/123/head");
          break;
        case "lookup-failure":
          git("remote", "set-url", "origin", path.join(root, "missing.git"));
          break;
        default:
          failure satisfies never;
      }
      const result = runBase(root, env);
      expect(result.exitCode, failure).toBe(1);
      expect(result.stderr.toString(), failure).toContain(
        "Cannot verify final tag v0.9.48",
      );
      expect(result.stdout.toString(), failure).not.toContain("already tagged");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}

test("finalized release PRs cannot deadlock the next cut with pending CLI changesets", async () => {
  const root = releasedTagFixture("release");
  const git = (...args: string[]) => {
    const result = spawnSync("git", args, {
      cwd: root,
      encoding: "utf-8",
      maxBuffer: 32 * 1024 * 1024,
    });
    expect(result.status, result.stderr).toBe(0);
    return result.stdout.trim();
  };
  try {
    const headRefOid = git("rev-parse", "HEAD");
    git("checkout", "fixture-main");
    mkdirSync(path.join(root, ".changeset"), { recursive: true });
    writeFileSync(
      path.join(root, ".changeset/pending-cli.md"),
      '---\n"@stll/cli": patch\n---\n\nCLI change after the release cut.\n',
    );
    git("add", ".changeset/pending-cli.md");
    git("commit", "-m", "pending CLI change on main");
    git("checkout", "-b", "release-merge");
    git("merge", "--no-edit", headRefOid);
    expect(
      readFileSync(path.join(root, ".changeset/pending-cli.md"), "utf-8"),
    ).toContain('"@stll/cli": patch');
    mkdirSync(path.join(root, "packages/cli"), { recursive: true });
    writeFileSync(
      path.join(root, "packages/cli/package.json"),
      '{"name":"@stll/cli","version":"0.10.1"}',
    );
    mkdirSync(path.join(root, "bin"));
    writeFileSync(
      path.join(root, "bin/npm"),
      '#!/bin/sh\nprintf \'%s\\n\' \'{"dist-tags.latest":"0.10.1","versions":["0.10.1"]}\'\n',
      { mode: 0o755 },
    );
    const env = {
      PATH: `${path.join(root, "bin")}:${process.env["PATH"] ?? "/usr/bin:/bin"}`,
    };
    const check = runBase(root, env);
    expect(check.exitCode, check.stderr.toString()).toBe(0);
    expect(check.stdout.toString()).toContain("v0.9.48 is already tagged at");
    git("branch", "-f", "fixture-main", "HEAD");
    // The cut's verdict depends on the checkout, not on the listing, so one
    // run covers every sample.
    expect(runBase(root, env).exitCode).toBe(0);
    await assertProperty(
      "finalized release PRs cannot deadlock the next cut with pending CLI changesets",
      fc.property(fc.integer({ min: 1, max: 1_000_000 }), (number) => {
        const open = [{ number, title: "chore: release v0.9.48", headRefOid }];
        expect(() => assertNoOpenReleasePullRequests(open)).toThrow(
          MaintenanceReleaseError,
        );
        expect(() => assertNoOpenReleasePullRequests(open)).toThrow(
          `merge-bar ${number}`,
        );

        // The merged PR disappears from the open listing used by the cut.
        assertNoOpenReleasePullRequests([]);
      }),
      { numRuns: 3 },
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
