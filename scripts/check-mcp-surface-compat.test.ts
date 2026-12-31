import { expect, test } from "bun:test";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { sha256Hex } from "@stll/sha256/bun";

import { compareReleasedSurface } from "./check-mcp-surface-compat";

const search = { name: "search_case_law", inputSchema: { type: "object" } };
const singleToolProfile = { "": [0] };
const surface = (
  tools: (typeof search & { feature?: string; outputSchema?: object })[],
  profiles: Record<string, number[]> = singleToolProfile,
) => ({ tools, modes: { law: profiles } });

test("distinguishes a new tool from a removed tool across changing feature profiles", () => {
  const previous = surface([search], { "": [0], retired: [0] });
  const added = { ...search, name: "new_tool" };
  expect(
    compareReleasedSurface(
      previous,
      surface([added, search], { "": [1], added: [0, 1] }),
    ),
  ).toEqual({ failures: [], transitions: [] });
  expect(
    compareReleasedSurface(
      previous,
      surface([added, search], { "": [1], added: [0] }),
    ),
  ).toEqual({
    failures: ["law search_case_law / tool-removed (enabled features: added)"],
    transitions: [],
  });
});

test("detects a newly imposed deployment gate and a removed output contract", () => {
  const previous = surface([{ ...search, outputSchema: { type: "object" } }]);
  expect(
    compareReleasedSurface(previous, surface([{ ...search, feature: "FLAG" }])),
  ).toEqual({
    failures: [
      "law search_case_law /feature deployment-feature-required (enabled features: none)",
      "law search_case_law /outputSchema output-schema-removed (enabled features: none)",
    ],
    transitions: [],
  });
  expect(
    compareReleasedSurface(surface([{ ...search, feature: "FLAG" }]), previous),
  ).toEqual({ failures: [], transitions: [] });
});

test("rejects invalid references and missing feature combinations", () => {
  const previous = surface([search]);
  expect(() =>
    compareReleasedSurface(previous, surface([search], { "": [2] })),
  ).toThrow("Unknown tool variant");
  expect(() =>
    compareReleasedSurface(previous, surface([search], { "a,b": [0] })),
  ).toThrow("Incomplete profiles");
});

test("a legacy release reports additions separately while enforcing removals and input compatibility", () => {
  const previous = surface([
    {
      ...search,
      outputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          title: { type: "string" },
          state: { type: "string", enum: ["draft"] },
        },
      },
    },
  ]);
  const requiredInput = { type: "object", required: ["query"] };
  const next = surface([
    {
      ...search,
      inputSchema: requiredInput,
      outputSchema: {
        type: "object",
        properties: {
          terms: { type: "array" },
          state: { type: "string", examples: ["draft", "final"] },
        },
      },
    },
  ]);
  const { failures, transitions } = compareReleasedSurface(previous, next);
  expect(failures).toEqual([
    "law search_case_law /inputSchema/properties/query input-required-property-added (enabled features: none)",
    "law search_case_law /outputSchema/properties/title output-property-removed (enabled features: none)",
  ]);
  const note =
    " — transition: breaks sessions listed from the released surface; clears when a release with open output schemas ships";
  expect(transitions).toEqual([
    `law search_case_law /outputSchema/properties/state/examples/1 output-enum-expanded (enabled features: none)${note}`,
    `law search_case_law /outputSchema/properties/terms output-closed-object-property-added (enabled features: none)${note}`,
  ]);
});

test("an open release permits additions and prohibits reintroducing closed outputs even in new tools", () => {
  const open = {
    type: "object",
    properties: { state: { type: "string", examples: ["draft"] } },
  };
  const previous = surface([{ ...search, outputSchema: open }]);
  const added = { ...search, name: "new_tool", outputSchema: open };
  const expanded = {
    ...search,
    outputSchema: {
      type: "object",
      properties: {
        state: { type: "string", examples: ["draft", "final"] },
        terms: { type: "array" },
      },
    },
  };
  expect(
    compareReleasedSurface(
      previous,
      surface([expanded, added], { "": [0, 1] }),
    ),
  ).toEqual({ failures: [], transitions: [] });
  const closed = {
    ...added,
    outputSchema: { ...open, additionalProperties: false },
  };
  expect(
    compareReleasedSurface(
      previous,
      surface([expanded, closed], { "": [0, 1] }),
    ),
  ).toEqual({
    failures: [
      "law new_tool /outputSchema/additionalProperties output-object-closed (enabled features: none)",
    ],
    transitions: [],
  });
});

const cursorTool = (cursor: object) => ({
  ...search,
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: { cursor },
  },
});

test("a shortened bound on a marked opaque cursor is a transition, not a failure", () => {
  const previous = surface([
    cursorTool({ type: "string", minLength: 1, maxLength: 4154 }),
  ]);
  const next = surface([
    cursorTool({
      type: "string",
      minLength: 1,
      maxLength: 512,
      "x-stella-opaque-cursor": true,
    }),
  ]);
  expect(compareReleasedSurface(previous, next)).toEqual({
    failures: [],
    transitions: [
      "law search_case_law /inputSchema/properties/cursor/maxLength input-opaque-cursor-shortened (enabled features: none) — transition: a cursor issued before this change is refused, with the instruction to start from the first page; clears when a release with this bound ships",
    ],
  });
});

test("an unmarked string's shortened bound, and a marked cursor's other tightening, still fail", () => {
  const previous = surface([
    cursorTool({ type: "string", minLength: 1, maxLength: 4154 }),
  ]);
  expect(
    compareReleasedSurface(
      previous,
      surface([cursorTool({ type: "string", minLength: 1, maxLength: 512 })]),
    ),
  ).toEqual({
    failures: [
      "law search_case_law /inputSchema/properties/cursor/maxLength input-constraint-tightened (enabled features: none)",
    ],
    transitions: [],
  });
  expect(
    compareReleasedSurface(
      previous,
      surface([
        cursorTool({
          type: "string",
          minLength: 2,
          maxLength: 4154,
          pattern: "^[A-Za-z0-9_-]*$",
          "x-stella-opaque-cursor": true,
        }),
      ]),
    ),
  ).toEqual({
    failures: [
      "law search_case_law /inputSchema/properties/cursor/minLength input-constraint-tightened (enabled features: none)",
      "law search_case_law /inputSchema/properties/cursor/pattern input-constraint-tightened (enabled features: none)",
    ],
    transitions: [],
  });
});

const releaseFixture = () => {
  const root = mkdtempSync(path.join(tmpdir(), "mcp-release-"));
  const scripts = path.join(root, "scripts");
  mkdirSync(scripts);
  for (const file of ["check-mcp-surface-compat.sh", "gh-retry.sh"]) {
    copyFileSync(path.join(import.meta.dir, file), path.join(scripts, file));
  }
  const body = '{"tools":["release"]}\n';
  const digest = sha256Hex(body);
  const fake = (name: string, script: string) => {
    writeFileSync(
      path.join(root, name),
      `#!/bin/bash
set -eu
echo "${name} $*" >> calls
${script}
`,
      { mode: 0o755 },
    );
  };
  fake(
    "gh",
    `
case "$*" in
  *matching-refs*) [[ "$LOGIN" == yes ]] || exit 4; echo '[{"ref":"refs/tags/v1.10.0"},{"ref":"refs/tags/v1.9.9"}]' ;;
  *releases/tags/v1.10.0*)
    if [[ "$MODE" == login-pending ]]; then echo '< HTTP/2.0 404' >&2; exit 1; fi
    echo '{"draft":false,"prerelease":false,"assets":["mcp-surface.json"]}' ;;
  *releases/tags/v1.9.9*) echo '{"draft":false,"prerelease":false,"assets":["mcp-surface.json"]}' ;;
  "release download v1.10.0 "*|"release download v1.9.9 "*) printf '%s' "$BODY" > "\${!#}/mcp-surface.json" ;;
  *) exit 1 ;;
esac`,
  );
  fake(
    "git",
    `
[[ "$*" == "ls-remote --tags --refs https://github.com/stella/stella v*" ]]
printf 'd\\trefs/tags/v1.8.0\\ne\\trefs/tags/v1.7.0\\na\\trefs/tags/v1.9.9\\nb\\trefs/tags/%s\\nc\\trefs/tags/v2.0.0-rc.1\\n' "$TAG"`,
  );
  fake(
    "curl",
    `
while [[ "$1" != --output ]]; do shift; done
case "$3" in
  "https://api.github.com/repos/stella/stella/releases/tags/$TAG")
    case "$MODE" in
      pending|unpublished) echo "HTTP/2 404"; exit 0 ;;
      limit) echo "HTTP/2 403"; exit 0 ;;
      network) exit 60 ;;
    esac
    echo "HTTP/2 200"
    printf '%s' "$METADATA" > "$2" ;;
  "https://api.github.com/repos/stella/stella/releases/tags/v1."*)
    if [[ "$MODE" == unpublished ]]; then echo "HTTP/2 404"; exit 0; fi
    echo "HTTP/2 200"
    printf '%s' "$OLDER" > "$2" ;;
  "https://github.com/stella/stella/releases/download/$TAG/mcp-surface.json"|"https://github.com/stella/stella/releases/download/v1.9.9/mcp-surface.json")
    [[ "$MODE" != missing ]] || exit 22
    printf '%s' "$BODY" > "$2" ;;
  *) exit 1 ;;
esac`,
  );
  fake(
    "bun",
    `
if [[ "$1" == scripts/check-mcp-surface-compat.ts ]]; then
  cp "$2" actual
  echo "checked $4"
fi`,
  );
  const cache = path.join(root, "cache/stella/mcp-surface.json");
  const run = (mode = "public", tag = "v1.10.0") => {
    writeFileSync(path.join(root, "calls"), "");
    const result = Bun.spawnSync(
      ["bash", "scripts/check-mcp-surface-compat.sh"],
      {
        cwd: root,
        env: {
          PATH: `${root}:${process.env["PATH"] ?? ""}`,
          XDG_CACHE_HOME: path.join(root, "cache"),
          LOGIN: mode.startsWith("login") ? "yes" : "no",
          CI: mode === "ci" ? "true" : "",
          MODE: mode,
          TAG: tag,
          BODY: mode === "partial" ? "part" : body,
          OLDER: JSON.stringify({
            tag_name: "v1.9.9",
            draft: false,
            prerelease: false,
            assets: [{ name: "mcp-surface.json", digest: `sha256:${digest}` }],
          }),
          METADATA: JSON.stringify({
            tag_name: tag,
            draft: mode === "draft",
            prerelease: mode === "prerelease",
            assets:
              mode === "absent"
                ? []
                : [{ name: "mcp-surface.json", digest: `sha256:${digest}` }],
          }),
        },
      },
    );
    const output = result.stdout.toString() + result.stderr.toString();
    const calls = readFileSync(path.join(root, "calls"), "utf-8");
    return { code: result.exitCode, output, calls };
  };
  return { root, body, cache, run };
};

test("the public and signed-in paths compare the same numeric tag and release bytes", () => {
  const { root, body, run } = releaseFixture();
  try {
    for (const mode of ["login", "public"]) {
      const { code, output, calls } = run(mode);
      expect(code, output).toBe(0);
      expect(output).toContain("checked v1.10.0");
      expect(readFileSync(path.join(root, "actual"), "utf-8")).toBe(body);
      expect(calls.includes("git ls-remote")).toBe(mode === "public");
      expect(calls.includes("gh release download")).toBe(mode === "login");
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("only a fresh intact surface for the current tag survives a rate limit", () => {
  const { root, run, cache } = releaseFixture();
  try {
    expect(run().code).toBe(0);
    const original = readFileSync(cache, "utf-8");
    const hit = run("limit");
    expect(hit.code, hit.output).toBe(0);
    expect(hit.calls).not.toContain("curl ");
    expect(run("limit", "v1.11.0").code).toBe(1);
    writeFileSync(cache, original.replace(/"saved":\s*[\d.]+/u, '"saved": 1'));
    expect(run("limit").code).toBe(1);
    writeFileSync(cache, original.replace("tools", "damaged"));
    expect(run("limit").code).toBe(1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("CI retains the authenticated release lookup", () => {
  const { root, run } = releaseFixture();
  try {
    const ci = run("ci");
    expect(ci.code).toBe(4);
    expect(ci.calls).not.toContain("git ls-remote");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test.each(["login-pending", "pending", "draft", "prerelease"])(
  "release lookup %s uses the previous stable tag and the same asset",
  (mode) => {
    const { root, body, run } = releaseFixture();
    try {
      const result = run(mode);
      expect(result.code, result.output).toBe(0);
      expect(result.output).toContain("checked v1.9.9");
      expect(readFileSync(path.join(root, "actual"), "utf-8")).toBe(body);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test("a pending tag is checked again after five minutes", () => {
  const { root, run, cache } = releaseFixture();
  try {
    expect(run("pending").code).toBe(0);
    const warm = run();
    expect(warm.calls).not.toContain("curl ");
    expect(warm.output).toContain("checked v1.9.9");
    const pending = `${cache}.pending-1`;
    writeFileSync(
      pending,
      readFileSync(pending, "utf-8").replace(
        /"saved":\s*([\d.]+)/u,
        (_match, saved: string) => `"saved": ${Number(saved) - 301}`,
      ),
    );
    expect(run().output).toContain("checked v1.10.0");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("three unpublished tags require a login even when older releases exist", () => {
  const { root, run } = releaseFixture();
  try {
    const { calls, code, output } = run("unpublished");
    expect(code).toBe(1);
    expect(output).toContain("needs a GitHub login");
    expect(calls.match(/releases\/tags\/v/gu)).toHaveLength(3);
    expect(calls).not.toContain("v1.7.0");
    expect(calls).not.toContain("bun ");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test.each(["absent", "missing", "partial", "limit", "network"])(
  "public release %s stops before comparison without trying an older tag",
  (mode) => {
    const { root, run } = releaseFixture();
    try {
      const { code, output, calls } = run(mode);
      expect(code, output).toBe(1);
      expect(output).toContain("needs a GitHub login");
      expect(calls).not.toContain("v1.9.9");
      expect(calls).not.toContain("bun ");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);
