import { panic } from "better-result";
import os from "node:os";
import path from "node:path";

export type GeneratedArtifact = { path: string; contents: string };

/** The formatter run that lays out its stdin as the file `stdinPath`. */
const formatterRun = (
  stdinPath: string,
  contents: string,
  repositoryRoot: string,
) => ({
  cmd: [process.execPath, "fmt", "--stdin-filepath", stdinPath],
  cwd: repositoryRoot,
  stdin: new Blob([contents]),
  stdout: "pipe" as const,
});

/**
 * Format every artifact as the repository formatter lays out its file type.
 * Each artifact is formatted under a neutral root-level name, so the root
 * bunfig.toml style applies and an ignore pattern that covers the real path
 * cannot leave the output unformatted.
 */
const formatArtifact = async (
  { path: file, contents }: GeneratedArtifact,
  repositoryRoot: string,
): Promise<GeneratedArtifact> => {
  const child = Bun.spawn({
    ...formatterRun(
      `generated-artifact${path.extname(file)}`,
      contents,
      repositoryRoot,
    ),
    stderr: "inherit",
  });
  const [formatted, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    child.exited,
  ]);
  if (exitCode !== 0) {
    return panic(`bun fmt failed on the generated artifact ${file}`);
  }
  return { path: file, contents: formatted };
};

export const formattedArtifactsLikeRepository = async (
  artifacts: readonly GeneratedArtifact[],
  repositoryRoot: string,
): Promise<GeneratedArtifact[]> => {
  const formatted: GeneratedArtifact[] = [];
  const width = os.availableParallelism();
  for (let start = 0; start < artifacts.length; start += width) {
    formatted.push(
      ...(await Promise.all(
        artifacts
          .slice(start, start + width)
          .map(async (artifact) => formatArtifact(artifact, repositoryRoot)),
      )),
    );
  }
  return formatted;
};

/** `source` as the repository formatter lays out a `.${extension}` file. */
export const formattedLikeRepository = async (
  source: string,
  extension: string,
  repositoryRoot: string,
): Promise<string> => {
  const artifacts = await formattedArtifactsLikeRepository(
    [{ path: `output.${extension}`, contents: source }],
    repositoryRoot,
  );
  return artifacts.at(0)?.contents ?? panic("Missing formatted artifact");
};

// The formatter's answer for a file type it has no language for, such as
// TOML. `bun fmt --check` does not check those files, so contents stand as is.
const NO_FORMATTER_LANGUAGE = /No parser could be inferred/u;

/**
 * `contents` as `bun fmt --check` expects the committed file `file`, relative
 * to `repositoryRoot`. Unlike a generated artifact it is formatted at its real
 * path, so ignore patterns and path-scoped .editorconfig sections apply as
 * they do to the committed file. A file type the formatter has no language
 * for comes back unchanged; contents it cannot parse panic. Synchronous for
 * callers that recompute an edit and compare it byte for byte.
 */
export const formattedAtRepositoryPath = (
  file: string,
  contents: string,
  repositoryRoot: string,
): string => {
  const child = Bun.spawnSync({
    ...formatterRun(file, contents, repositoryRoot),
    stderr: "pipe",
  });
  if (child.exitCode === 0) {
    return child.stdout.toString();
  }
  if (NO_FORMATTER_LANGUAGE.test(child.stderr.toString())) {
    return contents;
  }
  return panic(`bun fmt cannot format ${file}`);
};
