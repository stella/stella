#!/usr/bin/env bun
/**
 * Regenerates the committed WebAssembly a Dependabot Cargo update changes.
 *
 * The generator manifest owns which packages qualify: every generator with a
 * Cargo.lock input builds its crate into `<crate>/generated/`. An update that
 * touches one of its Cargo manifests or lockfiles selects it.
 *
 *   select                 changed paths (NUL-separated) on stdin; prints the
 *                          selected ids and their output globs as GitHub
 *                          outputs
 *   build <stage> <id>...  installs each crate's pinned toolchain, runs the
 *                          generator's `write` and copies its output under
 *                          <stage>
 *   place <from> <id>...   replaces each output directory with the copy under
 *                          <from>, which may hold regular files only
 *
 * `select` and `place` run in the job that hands the result to the autofix
 * App, so this module and everything it imports resolve without
 * node_modules.
 */
import { cpSync, existsSync, lstatSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";

import {
  type Generator,
  GENERATORS,
  matchesGeneratedGlob,
} from "./generated-files";

const REPO_ROOT = path.resolve(import.meta.dir, "..");
const CARGO_FILES: ReadonlySet<string> = new Set(["Cargo.lock", "Cargo.toml"]);

export type CargoWasmGenerator = {
  readonly id: string;
  /** The directory of the generator's Cargo.lock. */
  readonly crateDir: string;
  /** Its Cargo manifest and lockfile inputs. */
  readonly cargoInputs: readonly string[];
  /** `<crateDir>/generated`, the one directory `write` produces. */
  readonly outputDir: string;
  readonly outputGlob: string;
  readonly write: readonly string[];
};

export class CargoWasmError extends Error {
  override readonly name = "CargoWasmError";
}

export const cargoWasmGenerators = (
  generators: readonly Generator[] = GENERATORS,
): CargoWasmGenerator[] =>
  generators.flatMap((generator) => {
    const locks = generator.inputs.filter(
      (input) => path.posix.basename(input) === "Cargo.lock",
    );
    if (locks.length === 0) {
      return [];
    }
    const [lock] = locks;
    const crateDir = lock === undefined ? "" : path.posix.dirname(lock);
    const outputDir = `${crateDir}/generated`;
    const outputGlob = `${outputDir}/*`;
    if (
      locks.length !== 1 ||
      crateDir === "." ||
      generator.outputKind !== "committed" ||
      generator.outputs.length !== 1 ||
      generator.outputs[0] !== outputGlob
    ) {
      throw new CargoWasmError(
        `${generator.id} reads a Cargo.lock, so it must read exactly one and commit only ${outputGlob}`,
      );
    }
    return [
      {
        id: generator.id,
        crateDir,
        cargoInputs: generator.inputs.filter((input) =>
          CARGO_FILES.has(path.posix.basename(input)),
        ),
        outputDir,
        outputGlob,
        write: generator.write,
      },
    ];
  });

export const selectCargoWasm = (
  changedPaths: readonly string[],
  generators: readonly CargoWasmGenerator[] = cargoWasmGenerators(),
): CargoWasmGenerator[] =>
  generators.filter((generator) =>
    generator.cargoInputs.some((input) =>
      changedPaths.some((file) => matchesGeneratedGlob(input, file)),
    ),
  );

export const selectionOutputs = (
  selected: readonly CargoWasmGenerator[],
): string =>
  [
    `ids=${selected.map((generator) => generator.id).join(" ")}`,
    `outputs=${selected.map((generator) => generator.outputGlob).join("|")}`,
    "",
  ].join("\n");

export const generatorsById = (
  ids: readonly string[],
  generators: readonly CargoWasmGenerator[] = cargoWasmGenerators(),
): CargoWasmGenerator[] => {
  if (ids.length === 0) {
    throw new CargoWasmError("name at least one generator");
  }
  return [...new Set(ids)].map((id) => {
    const generator = generators.find((candidate) => candidate.id === id);
    if (generator === undefined) {
      throw new CargoWasmError(`${id} is not a Cargo WebAssembly generator`);
    }
    return generator;
  });
};

/** Every regular file under `dir`; anything else (a link, a device) fails. */
const regularFiles = (dir: string, relative = ""): string[] =>
  readdirSync(path.join(dir, relative)).flatMap((name) => {
    const entry = path.join(relative, name);
    const stat = lstatSync(path.join(dir, entry));
    if (stat.isDirectory()) {
      return regularFiles(dir, entry);
    }
    if (!stat.isFile()) {
      throw new CargoWasmError(`${entry} is not a regular file`);
    }
    return [entry];
  });

export const placeCargoWasm = (
  from: string,
  generators: readonly CargoWasmGenerator[],
  root: string = REPO_ROOT,
): void => {
  for (const generator of generators) {
    const source = path.join(from, generator.outputDir);
    if (!existsSync(source) || !lstatSync(source).isDirectory()) {
      throw new CargoWasmError(
        `the regenerated ${generator.id} output is missing: ${generator.outputDir}`,
      );
    }
    if (regularFiles(source).length === 0) {
      throw new CargoWasmError(
        `the regenerated ${generator.id} output is empty: ${generator.outputDir}`,
      );
    }
  }
  for (const generator of generators) {
    const target = path.join(root, generator.outputDir);
    rmSync(target, { force: true, recursive: true });
    cpSync(path.join(from, generator.outputDir), target, { recursive: true });
  }
};

/** Runs `command` in `dir`, a directory relative to `root`. */
const run = (command: readonly string[], root: string, dir = ".") => {
  const [executable, ...args] = command;
  if (executable === undefined) {
    throw new CargoWasmError("empty command");
  }
  const result = Bun.spawnSync([executable, ...args], {
    cwd: path.join(root, dir),
    stdio: ["ignore", "inherit", "inherit"],
  });
  if (result.exitCode !== 0) {
    throw new CargoWasmError(`${command.join(" ")} failed in ${dir}`);
  }
};

export const buildCargoWasm = (
  stage: string,
  generators: readonly CargoWasmGenerator[],
  root: string = REPO_ROOT,
): void => {
  for (const generator of generators) {
    // rustup installs the channel and targets of the crate's
    // rust-toolchain.toml, the pin its build script enforces.
    run(
      ["rustup", "toolchain", "install", "--profile", "minimal"],
      root,
      generator.crateDir,
    );
    run(generator.write, root);
    cpSync(
      path.join(root, generator.outputDir),
      path.join(stage, generator.outputDir),
      { recursive: true },
    );
  }
};

const main = async (argv: readonly string[]) => {
  const [command, target, ...ids] = argv;
  if (command === "select") {
    const changed = (await Bun.stdin.text()).split("\0").filter(Boolean);
    process.stdout.write(selectionOutputs(selectCargoWasm(changed)));
    return;
  }
  if (command !== "build" && command !== "place") {
    throw new CargoWasmError(
      "usage: select | build <stage> <id>... | place <from> <id>...",
    );
  }
  if (target === undefined || target === "") {
    throw new CargoWasmError(`usage: ${command} <directory> <id>...`);
  }
  const generators = generatorsById(ids);
  if (command === "build") {
    buildCargoWasm(path.resolve(target), generators);
  } else {
    placeCargoWasm(path.resolve(target), generators);
  }
};

if (import.meta.main) {
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    if (!(error instanceof CargoWasmError)) {
      throw error;
    }
    console.error(`::error::${error.message}`);
    process.exit(1);
  }
}
