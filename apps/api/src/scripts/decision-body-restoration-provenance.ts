import { panic } from "better-result";
import { readFile } from "node:fs/promises";
import * as v from "valibot";

import { BUILD_KIND, type BuildKind } from "@stll/runtime-mode";

import {
  restorationDigest,
  RestorationPlanError,
} from "@/api/scripts/decision-body-restoration-plan";

export type RestorationCodeProvenance =
  | { type: "source-files"; digests: Record<string, string> }
  | { type: "release-build-stamps"; version: string; commitSha: string };

const releaseStamps = v.object({
  version: v.pipe(
    v.string(),
    v.minLength(1),
    v.check((value) => value !== "dev" && value === value.trim()),
  ),
  commitSha: v.pipe(v.string(), v.regex(/^[0-9a-f]{40}$/u)),
});

type RestorationProvenanceOptions = {
  buildKind: BuildKind;
  version: string | undefined;
  commitSha: string | undefined;
  sourceFiles: readonly { label: string; url: URL }[];
  readSource?: (url: URL) => Promise<string>;
};

/** Release attribution uses deployment stamps, never a claim to hash absent sources. */
export const readRestorationCodeProvenance = async ({
  buildKind,
  version,
  commitSha,
  sourceFiles,
  readSource = async (url) => await readFile(url, "utf-8"),
}: RestorationProvenanceOptions): Promise<RestorationCodeProvenance> => {
  switch (buildKind) {
    case BUILD_KIND.release: {
      const stamps = v.safeParse(releaseStamps, { version, commitSha });
      if (!stamps.success) {
        throw new RestorationPlanError({
          message:
            "Release build stamps are missing or invalid; refusing an unattributed plan",
        });
      }
      return {
        type: "release-build-stamps",
        version: stamps.output.version,
        commitSha: stamps.output.commitSha,
      };
    }
    case BUILD_KIND.source: {
      const digests = new Map<string, string>();
      for (const { label, url } of sourceFiles) {
        digests.set(label, restorationDigest(await readSource(url)));
      }
      return { type: "source-files", digests: Object.fromEntries(digests) };
    }
    default:
      buildKind satisfies never;
      return panic("Unhandled restoration build kind");
  }
};
