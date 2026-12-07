import { describe, expect, test } from "bun:test";
import path from "node:path";

const apiRoot = path.resolve(import.meta.dir, "../../..");

// Matter status changes go through status-transition.ts, which takes the rows
// FOR UPDATE before it closes a matter to writers. no-direct-status-set already
// refuses a raw status write outside the transition engine; this census keeps
// the engine's matter spec, the one other way to write the column, with its
// owner, so no caller can move a matter without the lock.
const OWNER = "src/lib/workspaces/status-transition.ts";
const REGISTRY = "src/lib/db/transition-specs.ts";

const SPEC_USE = /\bWORKSPACE_TRANSITIONS\b/u;
const REGISTRY_READ =
  /\bTRANSITIONS\s*(?:\??\.\s*workspaces\b|\[\s*["'`]workspaces["'`]\s*\])|\{[^{}]*\bworkspaces\b[^{}]*\}\s*=\s*TRANSITIONS\b/u;
const SPEC_DEFINITION =
  /\bdefine(?:(?:Keyed|Scoped)?Transitions|(?:Fixed)?Lifecycle)\s*\(\s*(?:\{[^}]*?\btable\s*:\s*)?workspaces\b/su;

const isTestSource = (relativePath: string) =>
  relativePath.includes(".test.") ||
  relativePath.startsWith("src/tests/") ||
  relativePath.includes("/__fixtures__/");

const productionSources = async function* () {
  const glob = new Bun.Glob("{src,scripts}/**/*.{ts,tsx}");
  for await (const relativePath of glob.scan({ cwd: apiRoot })) {
    if (isTestSource(relativePath)) {
      continue;
    }
    yield {
      relativePath,
      source: await Bun.file(path.join(apiRoot, relativePath)).text(),
    };
  }
};

describe("matter status owner", () => {
  test("only the owner defines and uses the matter transition spec", async () => {
    const outside: string[] = [];
    for await (const { relativePath, source } of productionSources()) {
      if (relativePath === OWNER) {
        continue;
      }
      if (
        (SPEC_USE.test(source) && relativePath !== REGISTRY) ||
        REGISTRY_READ.test(source) ||
        SPEC_DEFINITION.test(source)
      ) {
        outside.push(relativePath);
      }
    }
    expect(
      outside,
      "Move a matter's status through status-transition.ts: it locks the rows a closing move must wait on.",
    ).toEqual([]);
  });

  test("the patterns recognise each way around the owner", () => {
    expect(
      SPEC_USE.test("transitionBatch({ spec: WORKSPACE_TRANSITIONS })"),
    ).toBe(true);
    expect(REGISTRY_READ.test("spec: TRANSITIONS.workspaces,")).toBe(true);
    expect(REGISTRY_READ.test('spec: TRANSITIONS["workspaces"],')).toBe(true);
    expect(
      SPEC_DEFINITION.test(
        "defineTransitions(\n  workspaces,\n  { active: [] },",
      ),
    ).toBe(true);
    expect(
      SPEC_DEFINITION.test(
        'defineKeyedTransitions({ table: workspaces, key: "id" })',
      ),
    ).toBe(true);
    expect(REGISTRY_READ.test("const { workspaces } = TRANSITIONS;")).toBe(
      true,
    );
    expect(
      REGISTRY_READ.test("const { workspaces: spec } = TRANSITIONS;"),
    ).toBe(true);
    expect(
      SPEC_DEFINITION.test("defineLifecycle({ table: workspaces, graphs })"),
    ).toBe(true);
    expect(SPEC_DEFINITION.test("defineFixedLifecycle(workspaces, {")).toBe(
      true,
    );
    expect(REGISTRY_READ.test("TRANSITIONS.workspaceMembers")).toBe(false);
  });
});
