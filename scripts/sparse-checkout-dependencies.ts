import path from "node:path";

// A sparse checkout materializes only the listed paths, so a listed script
// that calls a sibling (`$(dirname "${BASH_SOURCE[0]}")/gh-retry.sh`,
// `$script_dir/x.sh`) fails with exit 127 at run time unless the sibling is
// listed too. A listed TypeScript script fails module resolution the same way
// when a relative runtime import is missing. Follow both transitively for every
// sparse checkout.
const SIBLING_REFERENCE =
  /(?:\$\(dirname (?:-- )?"(?:\$\{BASH_SOURCE\[0\]\}|\$0)"\)|\$\{?script_dir\}?)\/([\w./-]+\.(?:sh|jq|ts))/gu;

type Read = (file: string) => string | null;

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const siblingReferences = (file: string, source: string): string[] =>
  Array.from(source.matchAll(SIBLING_REFERENCE), ([, target = ""]) =>
    path.posix.normalize(path.posix.join(path.posix.dirname(file), target)),
  );

const transpiler = new Bun.Transpiler({ loader: "ts" });

// Runtime imports only: Bun erases type-only imports, so they need no file.
// The scanner rejects a shebang, which executable scripts start with.
export const relativeImports = (file: string, source: string): string[] =>
  transpiler
    .scanImports(source.replace(/^#!.*/u, ""))
    .map(({ path: specifier }) => specifier)
    .filter(
      (specifier) => specifier.startsWith("./") || specifier.startsWith("../"),
    )
    .map((specifier) => {
      const target = path.posix.normalize(
        path.posix.join(path.posix.dirname(file), specifier),
      );
      return path.posix.extname(target) === "" ? `${target}.ts` : target;
    });

const dependencies = (file: string, source: string): string[] =>
  file.endsWith(".ts")
    ? relativeImports(file, source)
    : siblingReferences(file, source);

export const coveredBySparseCheckout = (
  file: string,
  listed: readonly string[],
): boolean =>
  listed.some(
    (entry) =>
      entry === file || file.startsWith(`${entry.replace(/\/$/u, "")}/`),
  );

const uncoveredDependencies = (
  listed: readonly string[],
  read: Read,
): string[] => {
  const missing = new Set<string>();
  const seen = new Set<string>();
  const pending = listed.filter(
    (entry) => entry.endsWith(".sh") || entry.endsWith(".ts"),
  );
  for (let file = pending.pop(); file !== undefined; file = pending.pop()) {
    if (seen.has(file)) {
      continue;
    }
    seen.add(file);
    const source = read(file);
    if (source === null) {
      continue;
    }
    for (const target of dependencies(file, source)) {
      if (!coveredBySparseCheckout(target, listed)) {
        missing.add(target);
      }
      pending.push(target);
    }
  }
  return [...missing].toSorted();
};

export const sparseCheckouts = (files: readonly string[], read: Read) => {
  const checkouts: { file: string; listed: string[] }[] = [];
  for (const file of files) {
    const parsed: unknown = Bun.YAML.parse(read(file) ?? "");
    if (!record(parsed)) {
      continue;
    }
    const jobs = record(parsed["jobs"]) ? parsed["jobs"] : {};
    const runs = parsed["runs"];
    const stepLists = [
      ...Object.values(jobs).map((job) => (record(job) ? job["steps"] : [])),
      record(runs) ? runs["steps"] : [],
    ];
    for (const steps of stepLists) {
      for (const step of Array.isArray(steps) ? steps.filter(record) : []) {
        const settings = step["with"];
        if (
          !record(settings) ||
          typeof settings["sparse-checkout"] !== "string"
        ) {
          continue;
        }
        const listed = settings["sparse-checkout"]
          .split("\n")
          .map((line) => line.trim().replace(/^\//u, ""))
          .filter(Boolean);
        checkouts.push({ file, listed });
      }
    }
  }
  return checkouts;
};

export const sparseCheckoutProblems = (
  checkouts: ReturnType<typeof sparseCheckouts>,
  read: Read,
) =>
  checkouts.flatMap(({ file, listed }) =>
    uncoveredDependencies(listed, read).map(
      (missing) => `${file}: sparse checkout lacks ${missing}`,
    ),
  );
