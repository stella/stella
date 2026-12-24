import { appendFileSync } from "node:fs";
import path from "node:path";

import { repoRelativePath } from "@stll/portable-path";

/** Names the file a generator reports its reads to, when its caller asks. */
export const GENERATION_READS_ENV = "STELLA_GENERATION_READS";

/** Reports files a generator read, so its caller can check their coverage. */
export const reportGenerationReads = (
  root: string,
  files: readonly string[],
) => {
  const report = process.env[GENERATION_READS_ENV];
  if (report === undefined || files.length === 0) {
    return;
  }
  const names = files.map((file) => repoRelativePath(root, path.resolve(file)));
  appendFileSync(report, `${names.join("\n")}\n`);
};
