import { copyFileSync, existsSync, lstatSync, readdirSync } from "node:fs";
import path from "node:path";

// The only Maestro output that may be uploaded. Its logs, commands, manifests
// and recordings can hold filled-in links. Element trees are small and explain
// a missed selector, so they take the budget before the screenshots.
const ALLOWED = [
  { kind: "screen-hierarchy", extension: ".json" },
  { kind: "screenshots", extension: ".png" },
] as const;

const newestFirst = (a: string, b: string) => {
  if (a === b) {
    return 0;
  }
  return a < b ? 1 : -1;
};

const entries = (dir: string, type: "directory" | "file") =>
  existsSync(dir)
    ? readdirSync(dir, { withFileTypes: true })
        // A link is neither, so nothing outside the run can be reached.
        .filter((entry) =>
          type === "directory" ? entry.isDirectory() : entry.isFile(),
        )
        .map(({ name }) => name)
        .toSorted(newestFirst)
    : [];

/**
 * Maestro names a step's files `step-<number>-<command>-<argument>`. The
 * argument can be a filled-in link, so only the part before it is kept.
 */
const stepName = (file: string) =>
  /^(?:final|step-\d+(?:-[A-Za-z0-9]+)?)(?=[-.])/u.exec(file)?.[0] ?? "capture";

type CopyMaestroEvidenceOptions = {
  home: string;
  target: string;
  budget: number;
};

export const copyMaestroEvidence = ({
  home,
  target,
  budget,
}: CopyMaestroEvidenceOptions) => {
  const tests = path.join(home, ".maestro/tests");
  const found = entries(tests, "directory").flatMap((run) =>
    entries(path.join(tests, run), "directory").flatMap((flow) =>
      ALLOWED.flatMap(({ kind, extension }) => {
        const dir = path.join(tests, run, flow, kind);
        // The folder itself may be a link, which `readdirSync` would follow.
        if (!entries(path.dirname(dir), "directory").includes(kind)) {
          return [];
        }
        return entries(dir, "file")
          .filter((file) => path.extname(file) === extension)
          .map((file) => ({
            source: path.join(dir, file),
            kind,
            name: `${flow.replaceAll(/[^A-Za-z0-9]+/gu, "-")}-${kind}-${stepName(file)}${extension}`,
          }));
      }),
    ),
  );
  let remaining = budget;
  let copied = 0;
  for (const { source, name } of found) {
    const { size } = lstatSync(source);
    if (size > remaining) {
      continue;
    }
    copied += 1;
    // The number keeps the names of repeated flows apart.
    const order = String(copied).padStart(3, "0");
    copyFileSync(source, path.join(target, `maestro-${order}-${name}`));
    remaining -= size;
  }
  const summary = [
    `Maestro evidence: ${String(copied)} of ${String(found.length)} files copied.`,
  ];
  if (!found.some(({ kind }) => kind === "screen-hierarchy")) {
    summary.push("No Maestro element tree found");
  }
  return summary;
};

if (import.meta.main) {
  const [home = "", target = "", budget = ""] = process.argv.slice(2);
  for (const line of copyMaestroEvidence({
    home,
    target,
    budget: Number(budget),
  })) {
    process.stdout.write(`${line}\n\n`);
  }
}
