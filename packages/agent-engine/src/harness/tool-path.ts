import { panic } from "better-result";
import path from "node:path";

/** The name `base` gives `PATH`, which Windows spells in any case. */
export const pathVariable = (
  base: Readonly<Record<string, string>>,
  delimiter: string = path.delimiter,
) =>
  delimiter === ";"
    ? (Object.keys(base).find((key) => key.toUpperCase() === "PATH") ?? "Path")
    : "PATH";

/**
 * The `PATH` a turn's harness starts with: the tools the desktop manages ahead
 * of what the harness inherits, which stays. Without tools nothing is set.
 *
 * A launch's `environment` replaces a variable's whole value, so this reads the
 * value it extends. A process must not end up with two of the variable, so the
 * name the base already uses is kept.
 */
export const toolPathEnvironment = (
  base: Readonly<Record<string, string>>,
  toolPath: readonly string[],
  delimiter: string = path.delimiter,
): Record<string, string> => {
  if (toolPath.length === 0) {
    return {};
  }
  if (toolPath.some((directory) => !path.isAbsolute(directory))) {
    panic("Tool path: a tool directory must be an absolute path");
  }
  const name = pathVariable(base, delimiter);
  const inherited = base[name];
  return {
    [name]: [...toolPath, ...(inherited ? [inherited] : [])].join(delimiter),
  };
};
