import { panic } from "better-result";
import { expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { MCP_APPS } from "../src/manifest";
import { withStyleSources } from "./style-sources";

test("MCP styles ignore utilities in generated bundles and non-production sources", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "mcp-app-styles-"));
  try {
    const appsRoot = path.join(root, "packages/mcp-apps/src");
    const stylePath = path.join(appsRoot, "shared/style.css");
    const uiRoot = path.join(root, "packages/ui/src");
    mkdirSync(path.dirname(stylePath), { recursive: true });
    mkdirSync(uiRoot, { recursive: true });
    mkdirSync(path.join(appsRoot, "case-law-results"), { recursive: true });
    writeFileSync(
      path.join(appsRoot, "case-law-results/app.tsx"),
      '<div className="leading-3.5" />',
    );
    writeFileSync(path.join(uiRoot, "badge.tsx"), '<div className="px-1" />');
    // A UI module no app imports stays out of every app's stylesheet.
    writeFileSync(
      path.join(uiRoot, "sidebar.tsx"),
      '<div className="mt-98" />',
    );

    const tailwindPath = fileURLToPath(
      import.meta.resolve("tailwindcss/index.css"),
    )
      .split(path.sep)
      .join("/");
    // Resolve dependencies outside the fixture while retaining the real scan policy.
    const scanPolicy = readFileSync(
      path.join(import.meta.dirname, "../src/shared/style.css"),
      "utf-8",
    )
      .replace('"tailwindcss"', () => JSON.stringify(tailwindPath))
      .replace('@import "@stll/ui/theme.css";', "");
    const input = withStyleSources(scanPolicy, ["packages/ui/src/badge.tsx"]);
    writeFileSync(stylePath, input);
    const compile = () => {
      const result = Bun.spawnSync([
        "bun",
        "--bun",
        "tailwindcss",
        "-i",
        stylePath,
      ]);
      if (!result.success) {
        return panic(result.stderr.toString());
      }
      return result.stdout.toString();
    };
    const clean = compile();
    expect(clean).toContain(".leading-3\\.5");
    expect(clean).toContain(".px-1");
    expect(clean).not.toContain(".leading-3 {");
    expect(clean).not.toContain(".mt-98");

    for (const sourceRoot of [
      path.join(appsRoot, "case-law-results"),
      uiRoot,
      path.join(root, "packages/decision-reader/src"),
    ]) {
      mkdirSync(path.join(sourceRoot, "fixtures"), { recursive: true });
      for (const suffix of [
        "test.tsx",
        "dom.test.tsx",
        "test.ts",
        "spec.tsx",
        "story.tsx",
        "stories.tsx",
        "fixture.tsx",
      ]) {
        writeFileSync(
          path.join(sourceRoot, `unused.${suffix}`),
          '<div className="mt-97" />',
        );
      }
      writeFileSync(
        path.join(sourceRoot, "fixtures/example.tsx"),
        '<div className="mt-97" />',
      );
    }

    expect(compile()).toBe(clean);

    for (const { directory } of MCP_APPS) {
      const generated = path.join(appsRoot, directory, "generated");
      mkdirSync(generated, { recursive: true });
      writeFileSync(
        path.join(generated, "app.html.txt"),
        `<style>${clean}</style><div class="mt-97"></div>`,
      );
    }

    expect(compile()).toBe(clean);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
