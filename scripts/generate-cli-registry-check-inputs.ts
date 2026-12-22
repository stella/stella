import path from "node:path";

import { writeOrCheckArtifacts } from "./generated-artifacts";
import {
  CLI_REGISTRY,
  CLI_REGISTRY_REFRESH,
  CLI_REGISTRY_SUPPLEMENT,
  type Generator,
  GENERATORS,
} from "./generated-files";
import { deriveCheckInputs } from "./generated-files-guard";

type RegistryOptions = {
  root: string;
  registry: Generator;
  generators: readonly Generator[];
  write: boolean;
};

export const generateRegistryCheckInputs = async ({
  root,
  registry,
  generators,
  write,
}: RegistryOptions) => {
  const files = deriveCheckInputs(registry, generators, root);
  if (files.isErr()) {
    console.error(files.error.message);
    return 1;
  }
  const status = await writeOrCheckArtifacts(
    [
      {
        path: path.join(root, CLI_REGISTRY_SUPPLEMENT),
        // Manifest inputs are Bun globs. A module name is a literal path.
        contents: files.value
          .map((file) => `${file.replaceAll(/[\\*?[\]{}!]/gu, "\\$&")}\n`)
          .join(""),
      },
    ],
    { matched: "the CLI registry import graph", write },
  );
  if (status !== 0) {
    console.error(`Run ${CLI_REGISTRY_REFRESH.join(" ")}`);
  }
  return status;
};

if (import.meta.main) {
  process.exitCode = await generateRegistryCheckInputs({
    root: path.resolve(import.meta.dirname, ".."),
    registry: CLI_REGISTRY,
    generators: GENERATORS,
    write: process.argv.includes("--write"),
  });
}
