import path from "node:path";

import { repoRelativePath } from "@stll/portable-path";

/** Names the root a generator writes its outputs under, when its caller asks. */
export const GENERATION_OUTPUT_ENV = "STELLA_GENERATION_OUTPUT";

/** The caller's output root, or undefined to write in place. */
export const generationOutputRoot = (): string | undefined =>
  process.env[GENERATION_OUTPUT_ENV];

/** Where to write an output that belongs at `file`. */
export const generationOutputPath = (root: string, file: string): string => {
  const outputRoot = generationOutputRoot();
  return outputRoot === undefined
    ? file
    : path.join(outputRoot, repoRelativePath(root, file));
};
