// Which generated, never committed files a change rewrites. Their importers
// see the change, but a generated file does not import all of its sources.
import {
  effectiveGeneratorInputs,
  type Generator,
  GENERATORS,
  matchesGeneratedGlob,
} from "./generated-files";
import { isMcpAppBuildInput, MCP_APP_OWNERS } from "./mcp-app-build-inputs";

const TEST_FILE = /\.test\.tsx?$/u;

const readsInput = (generator: Generator, file: string) =>
  // The build itself proves this list: it refuses to read any other file.
  MCP_APP_OWNERS.some(({ id }) => id === generator.id)
    ? isMcpAppBuildInput(file)
    : [
        ...effectiveGeneratorInputs(generator),
        ...(generator.checkInputs ?? []),
      ].some((glob) => matchesGeneratedGlob(glob, file));

/** Whether a file is a generated one that `changed` may rewrite. */
export const derivedOutputChanges = (changed: readonly string[]) => {
  // No generator reads a test, though the broad input patterns match them.
  const sources = changed.filter((file) => !TEST_FILE.test(file));
  const derived = GENERATORS.filter(
    ({ outputKind }) => outputKind === "derived",
  );
  // `after` names its upstream generators as plain strings.
  const rewritten = new Set<string>(
    derived
      .filter((generator) =>
        sources.some((file) => readsInput(generator, file)),
      )
      .map(({ id }) => id),
  );
  for (let size = -1; size !== rewritten.size;) {
    size = rewritten.size;
    for (const { after, id } of derived) {
      if (after.some((upstream) => rewritten.has(upstream))) {
        rewritten.add(id);
      }
    }
  }
  const outputs = derived
    .filter(({ id }) => rewritten.has(id))
    .flatMap((generator) => generator.outputs);
  const known = new Map<string, boolean>();
  return (file: string) => {
    const answer =
      known.get(file) ??
      outputs.some((glob) => matchesGeneratedGlob(glob, file));
    known.set(file, answer);
    return answer;
  };
};
