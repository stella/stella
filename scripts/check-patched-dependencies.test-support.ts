// Fixture text for the patched-dependency tests. Built-ins only: the
// install-free CI step runs check-patched-dependencies.test.ts, which imports
// this module.

// Bun writes bun.lock with trailing commas; the fixtures keep them so the
// parser sees the real shape.
export const lockfile = ({
  packages,
  patches,
}: {
  packages: Record<string, string>;
  patches: Record<string, string>;
}) => {
  const packageLines = Object.entries(packages)
    .map(
      ([key, ident]) =>
        `    "${key}": ["${ident}", "", {}, "sha512-AAAA=="],\n`,
    )
    .join("");
  const patchLines = Object.entries(patches)
    .map(([key, file]) => `    "${key}": "${file}",\n`)
    .join("");
  return `{\n  "lockfileVersion": 1,\n  "workspaces": {\n    "": {\n      "name": "root",\n    },\n  },\n  "patchedDependencies": {\n${patchLines}  },\n  "packages": {\n${packageLines}  },\n}\n`;
};

export const copies = (entries: unknown[] = []) =>
  JSON.stringify({ copies: entries });
