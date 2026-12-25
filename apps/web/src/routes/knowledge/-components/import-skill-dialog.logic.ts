import { Result } from "better-result";

import { SKILL_PACKAGE_FILE_EXTENSIONS } from "@stll/api-contract";

export const summarizeSkillImportFailures = <TFailure extends { code: string }>(
  failures: readonly TFailure[],
  localize: (failure: TFailure) => string,
  fallback: string,
): string => {
  const messages = [
    ...new Set(
      failures
        .map((failure) => localize(failure).trim())
        .filter((message) => message.length > 0),
    ),
  ];
  return messages.length > 0 ? messages.join("; ") : fallback;
};

const hasExtension = (file: { name: string }, extension: string) =>
  file.name.toLowerCase().endsWith(extension);

const hasNoExtension = (file: { name: string }) =>
  !(file.name.split("/").at(-1) ?? "").slice(1).includes(".");

/**
 * The file of a drop or pick that installs a skill: a .zip or .skill pack,
 * or one file dropped on its own that is a markdown skill or has no
 * extension (the server reads what it holds, archive or SKILL.md). A dropped
 * folder arrives flattened into its files; installing just one of its
 * markdown files would lose the rest without a word, so a folder without a
 * pack answers `null` like any drop that holds no skill.
 */
export const pickSkillPackFile = <TFile extends { name: string }>(
  files: readonly TFile[],
): TFile | null => {
  const pack = files.find((file) =>
    SKILL_PACKAGE_FILE_EXTENSIONS.some((extension) =>
      hasExtension(file, extension),
    ),
  );
  if (pack !== undefined) {
    return pack;
  }
  const [only, ...rest] = files;
  return only !== undefined &&
    rest.length === 0 &&
    (hasExtension(only, ".md") || hasNoExtension(only))
    ? only
    : null;
};

/** Files that cannot be read are not the same: one changed on disk is gone. */
const sameContent = async (left: Blob, right: Blob): Promise<boolean> => {
  const read = await Result.tryPromise(
    async () => await Promise.all([left.arrayBuffer(), right.arrayBuffer()]),
  );
  if (Result.isError(read)) {
    return false;
  }
  const [one, other] = read.value.map((buffer) => new Uint8Array(buffer));
  return one?.every((byte, index) => byte === other?.[index]) ?? false;
};

/**
 * A pack picked again, as the file it was first sent as. The browser gives a
 * new File for every pick, and a submission repeats only with the same one.
 */
export const asFirstSent = async (
  picked: File,
  sent: readonly File[],
): Promise<File> => {
  for (const file of sent) {
    if (
      file === picked ||
      (file.name === picked.name &&
        file.type === picked.type &&
        file.size === picked.size &&
        (await sameContent(file, picked)))
    ) {
      return file;
    }
  }
  return picked;
};

type SkippedFile<TReason extends string> = {
  path: string;
  reason: TReason;
};

type ListSkippedImportFilesOptions<TReason extends string> = {
  installed: readonly {
    skippedFiles: readonly SkippedFile<TReason>[];
    sourceUrl: string;
  }[];
  skills: readonly { name: string; sourceUrl: string }[];
};

export type SkippedImportFile<TReason extends string> = SkippedFile<TReason> & {
  skillName: string;
};

/** The files one installed skill left out, by path, named after the skill. */
export const nameSkippedFiles = <TReason extends string>(
  skillName: string,
  skippedFiles: readonly SkippedFile<TReason>[],
): SkippedImportFile<TReason>[] =>
  skippedFiles
    .toSorted((a, b) => (a.path < b.path ? -1 : 1))
    .map(({ path, reason }) => ({ path, reason, skillName }));

/** Every file the imported skills left out, named after its skill. */
export const listSkippedImportFiles = <TReason extends string>({
  installed,
  skills,
}: ListSkippedImportFilesOptions<TReason>): SkippedImportFile<TReason>[] => {
  const names = new Map(skills.map(({ name, sourceUrl }) => [sourceUrl, name]));
  return installed.flatMap(({ skippedFiles, sourceUrl }) =>
    nameSkippedFiles(names.get(sourceUrl) ?? sourceUrl, skippedFiles),
  );
};
