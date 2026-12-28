import { panic } from "better-result";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { MCP_APPS } from "../packages/mcp-apps/src/manifest";
import { readRuntimeMode } from "../packages/runtime-mode/src/index";
import {
  MCP_APP_DIRECTORY_OUTPUTS,
  MCP_APP_GENERATED_OUTPUTS,
  MCP_APPS_RECORD,
} from "../packages/scripts/src/generated-files";
import { withGeneratedOutputCache } from "../packages/scripts/src/generated-output-cache";
import { GENERATION_OUTPUT_ENV } from "../packages/scripts/src/generation-output";
import { GENERATION_READS_ENV } from "../packages/scripts/src/generation-reads";
import { hasPreparedGeneratedSources } from "../packages/scripts/src/prepared-generated-sources";
import { checkMcpGeneratedTracking } from "./check-mcp-generated-tracking";
import {
  buildScriptModules,
  MCP_APP_BUILD_INPUTS,
  MCP_APP_OWNERS,
  uncoveredMcpAppReads,
} from "./mcp-app-build-inputs";

const root = path.resolve(import.meta.dirname, "..");
// Source archives and image stages have no Git index to validate.
if (existsSync(path.join(root, ".git"))) {
  checkMcpGeneratedTracking(root);
}

/** Runs the owners in order; each reads what the ones before it made. */
const generate = async (outputRoot?: string) => {
  const directory = mkdtempSync(path.join(tmpdir(), "mcp-app-reads-"));
  try {
    const reads = new Set(await buildScriptModules(root));
    for (const owner of MCP_APP_OWNERS) {
      const report = path.join(directory, owner.id);
      const generated = Bun.spawn([...owner.write], {
        cwd: root,
        env: {
          ...process.env,
          [GENERATION_READS_ENV]: report,
          ...(outputRoot === undefined
            ? {}
            : { [GENERATION_OUTPUT_ENV]: outputRoot }),
        },
        stdout: "inherit",
        stderr: "inherit",
      });
      if ((await generated.exited) !== 0) {
        panic(`MCP app generation failed: ${owner.id}`);
      }
      // A generator that reports nothing fails here, never unnoticed.
      for (const file of readFileSync(report, "utf-8").split("\n")) {
        if (file !== "") {
          reads.add(file);
        }
      }
    }
    // Nothing is stored for a build that read a file its key omits.
    const uncovered = uncoveredMcpAppReads([...reads]);
    if (uncovered.length > 0) {
      panic(
        `The MCP app build read files outside its declared inputs; add them in scripts/mcp-app-build-inputs.ts: ${uncovered.join(", ")}`,
      );
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
};

if (!hasPreparedGeneratedSources(root)) {
  await withGeneratedOutputCache({
    root,
    name: "mcp-apps",
    environment: readRuntimeMode().nodeEnv,
    inputs: MCP_APP_BUILD_INPUTS,
    outputs: MCP_APP_OWNERS.flatMap(({ outputs }) => outputs),
    record: MCP_APPS_RECORD,
    generateInto: generate,
    // The bundler resolves these files on disk even when it reads new ones.
    whenAbsent: {
      files: [
        ...Object.values(MCP_APP_GENERATED_OUTPUTS).flat(),
        ...MCP_APPS.flatMap(({ directory }) =>
          MCP_APP_DIRECTORY_OUTPUTS.map(
            (file) => `packages/mcp-apps/src/${directory}/generated/${file}`,
          ),
        ),
      ],
      generate: async () => await generate(),
    },
  });
}
