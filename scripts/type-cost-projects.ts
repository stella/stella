import { panic } from "better-result";
import { realpathSync, statSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import * as v from "valibot";

import { isPathInside, repoRelativePath } from "@stll/portable-path";
import { sha256Hex } from "@stll/sha256/bun";

const manifestSchema = v.object({
  name: v.string(),
  scripts: v.optional(v.record(v.string(), v.string()), {}),
});
const matrixLimit = 256;

async function discoverProjects(root: string) {
  const projects = new Map<
    string,
    { id: string; project: string; package: string }
  >();
  const workspaces = new Bun.Glob("{apps,packages}/*/package.json");
  for (const file of [
    "package.json",
    ...Array.from(workspaces.scanSync(root)).toSorted(),
  ]) {
    const manifest = path.join(root, file);
    const { name, scripts } = v.parse(
      manifestSchema,
      await Bun.file(manifest).json(),
    );
    for (const [task, command] of Object.entries(scripts)) {
      if (task !== "typecheck" && !task.startsWith("typecheck:")) {
        continue;
      }
      for (const [, target] of command.matchAll(
        /\bbun check\b[^;&]*?--project=([^\s;&]+)/gu,
      )) {
        if (!target) {
          panic("Missing compiler project");
        }
        const config = realpathSync(
          path.resolve(path.dirname(manifest), target),
        );
        const project = repoRelativePath(root, config);
        if (
          !isPathInside(root, config) ||
          project === "tsconfig.json" ||
          !statSync(config).isFile()
        ) {
          panic(`Expected an individual compiler project: ${project}`);
        }
        const id = sha256Hex(project).slice(0, 12);
        projects.set(project, { id, project, package: name });
      }
    }
  }
  if (!projects.size) {
    panic("No Bun typecheck projects found");
  }
  return projects;
}

const { values } = parseArgs({ options: { root: { type: "string" } } });
const projects = await discoverProjects(
  realpathSync(values.root ?? path.join(import.meta.dir, "..")),
);
const targets = process.env["TYPE_COST_PROJECTS"]?.trim();
const selected = targets
  ? targets.split(/\s+/u)
  : [...projects.keys()].toSorted();
if (new Set(selected).size !== selected.length) {
  panic("Duplicate compiler projects");
}
if (selected.length > matrixLimit) {
  panic("Project selection exceeds the matrix limit");
}
const include = selected.map((project) => {
  const entry = projects.get(project);
  if (!entry) {
    panic(`Projects must appear in existing typecheck scripts: ${project}`);
  }
  return entry;
});
console.log(JSON.stringify({ include }));
