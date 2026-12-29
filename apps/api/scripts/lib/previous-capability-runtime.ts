import { panic } from "better-result";
import path from "node:path";

import { repoRelativePath } from "@stll/portable-path";

import { relativePathWithin } from "./repo-relative-path";

const REPO_ROOT = path.resolve(import.meta.dirname, "../../../..");
const GENERATED_RUNTIME = "apps/api/src/mcp/generated";
const GENERATED_BINDINGS = `${GENERATED_RUNTIME}/capability-feature-bindings.ts`;

export const EMPTY_CAPABILITY_BINDINGS =
  "export const CAPABILITY_FEATURE_BINDINGS = new Map<string, string>();\n";

/**
 * Generation must not depend on the outputs it replaces, which stay on disk
 * while it runs. Discovery gets empty bindings; no other output may load.
 */
export const hidePreviousRuntime = () => {
  Bun.plugin({
    name: "previous-capability-runtime",
    setup(builder) {
      builder.onLoad(
        { filter: /[\\/]mcp[\\/]generated[\\/][^?]*\.ts$/u },
        ({ path: file }) => {
          const repoFile = repoRelativePath(REPO_ROOT, file);
          return repoFile === GENERATED_BINDINGS
            ? { contents: EMPTY_CAPABILITY_BINDINGS, loader: "ts" }
            : panic(`Capability generation loaded an old output: ${repoFile}`);
        },
      );
    },
  });
};

/** The same view for checks that read source text. */
export const withoutPreviousRuntime = (sources: ReadonlyMap<string, string>) =>
  new Map([
    ...[...sources].filter(
      ([file]) =>
        relativePathWithin({ root: GENERATED_RUNTIME, file }) === undefined,
    ),
    [GENERATED_BINDINGS, EMPTY_CAPABILITY_BINDINGS] as const,
  ]);
