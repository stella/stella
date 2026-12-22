import { lstat, realpath } from "node:fs/promises";
import path from "node:path";

import { RestorationPlanError } from "@/api/scripts/decision-body-restoration-plan";

type PathPresence =
  { type: "present" } | { type: "absent"; evidence: "ENOENT" | "ENOTDIR" };

const inspectPath = async (file: string): Promise<PathPresence> => {
  try {
    await lstat(file);
    return { type: "present" };
  } catch (error) {
    if (
      error instanceof Error &&
      "code" in error &&
      (error.code === "ENOENT" || error.code === "ENOTDIR")
    ) {
      return { type: "absent", evidence: error.code };
    }
    throw error;
  }
};

const refuseRepositoryPath = async (file: string): Promise<void> => {
  let directory = file;
  while (true) {
    if ((await inspectPath(path.join(directory, ".git"))).type === "present") {
      throw new RestorationPlanError({
        message: "Plan inputs and outputs must be outside repositories",
      });
    }
    // Also cover a bare repository or a path into Git's own metadata.
    if (
      (await inspectPath(path.join(directory, "HEAD"))).type === "present" &&
      (await inspectPath(path.join(directory, "objects"))).type === "present" &&
      (await inspectPath(path.join(directory, "refs"))).type === "present"
    ) {
      throw new RestorationPlanError({
        message: "Plan inputs and outputs must be outside repositories",
      });
    }
    const parent = path.dirname(directory);
    if (parent === directory) {
      return;
    }
    directory = parent;
  }
};

/** Resolve a future leaf through its nearest existing real parent without writing. */
const resolveDestination = async (destination: string): Promise<string> => {
  const missing: string[] = [];
  let parent = path.resolve(destination);
  while ((await inspectPath(parent)).type === "absent") {
    missing.unshift(path.basename(parent));
    const next = path.dirname(parent);
    if (next === parent) {
      throw new RestorationPlanError({
        message: "Output has no existing parent",
      });
    }
    parent = next;
  }
  return path.join(await realpath(parent), missing.join(path.sep));
};

/** Local output admission; same-user hostile processes are outside this contract. */
export const assertRestorationOutputParent = (
  parent: { ownerUid: number; mode: number; directory: boolean },
  runningUid: number | undefined,
): void => {
  // POSIX group and other write permissions are the 0o020 and 0o002 places.
  const groupWritable = Math.floor(parent.mode / 0o020) % 2 === 1;
  const otherWritable = Math.floor(parent.mode / 0o002) % 2 === 1;
  if (
    runningUid === undefined ||
    parent.ownerUid !== runningUid ||
    !parent.directory ||
    groupWritable ||
    otherWritable
  ) {
    throw new RestorationPlanError({
      message:
        "Output parent must be owned by the running user and not writable by group or others",
      reason: "unsafe-output-parent",
    });
  }
};

/** Check logical and real paths before creating any directory or receipt. */
export const validateRestorationPlanLocations = async (
  manifest: string,
  output: string,
) => {
  const logicalManifest = path.resolve(manifest);
  const logicalOutput = path.resolve(output);
  const manifestPath = await realpath(logicalManifest);
  const outputDirectory = await resolveDestination(logicalOutput);
  for (const candidate of [
    logicalManifest,
    logicalOutput,
    manifestPath,
    outputDirectory,
  ]) {
    await refuseRepositoryPath(candidate);
  }
  const parent = path.dirname(outputDirectory);
  if ((await inspectPath(parent)).type === "absent") {
    throw new RestorationPlanError({
      message: "Output parent must already exist",
      reason: "unsafe-output-parent",
    });
  }
  const parentStat = await lstat(parent);
  assertRestorationOutputParent(
    {
      ownerUid: parentStat.uid,
      mode: parentStat.mode,
      directory: parentStat.isDirectory(),
    },
    process.getuid?.(),
  );
  return { manifestPath, outputDirectory };
};
