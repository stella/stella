#!/usr/bin/env bun
/**
 * Schema keys that an installed dependency reads from the environment by
 * name, so no stella source looks them up. `env:check` verifies each npm
 * citation against the install and each crate citation against its
 * Cargo.lock pin; `env:check-crate-sources` also reads the unpacked crate
 * source, which only exists where `cargo fetch` ran. This module imports no
 * packages so a CI job with only Bun can run that mode.
 */
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import { rustProductionCode } from "./rust-source-mask";

/** `file` is relative to the installed package or unpacked crate root. */
export type DependencyEnvReader =
  | {
      readonly type: "npm";
      readonly package: string;
      readonly version: string;
      readonly file: string;
    }
  | {
      readonly type: "crate";
      readonly crate: string;
      readonly version: string;
      /** The repository Cargo.lock that pins the crate. */
      readonly lockfile: string;
      readonly file: string;
    };

type CrateEnvReader = Extract<DependencyEnvReader, { type: "crate" }>;

export const DEPENDENCY_ENV_READERS = {
  // The desktop's Linux log and local-store directories come from
  // dirs::state_dir().
  XDG_STATE_HOME: {
    type: "crate",
    crate: "dirs",
    version: "7.0.0",
    lockfile: "apps/desktop/src-tauri/Cargo.lock",
    file: "src/lin.rs",
  },
} as const satisfies Record<string, DependencyEnvReader>;

const REPO_ROOT = path.resolve(import.meta.dir, "..");

const CRATES_IO_SOURCE =
  "registry+https://github.com/rust-lang/crates.io-index";

export type RustEnvLookups =
  | { type: "names"; names: readonly string[] }
  | { type: "unparseable"; line: number };

const RUST_ENV_LOOKUP_PATTERN =
  /\b(?:env\s*::\s*var(?:_os)?\s*\(|(?:option_)?env\s*!\s*\()/gu;
const RUST_ENV_NAME_ARGUMENT_PATTERN = /^\s*"([A-Z][A-Z0-9_]*)"/u;

/**
 * Names Rust code looks up with `env::var`, `env::var_os`, `env!` or
 * `option_env!` outside comments and test items. A constant naming a key
 * looks nothing up.
 */
export const findRustEnvLookups = (text: string): RustEnvLookups => {
  const production = rustProductionCode(text);
  if (production.type === "unparseable") {
    return production;
  }
  const names = [...production.code.matchAll(RUST_ENV_LOOKUP_PATTERN)].flatMap(
    (match) => {
      const name = RUST_ENV_NAME_ARGUMENT_PATTERN.exec(
        text.slice(match.index + match[0].length),
      )?.[1];
      return name === undefined ? [] : [name];
    },
  );
  return { type: "names", names };
};

export const isInside = (parent: string, child: string) =>
  child.startsWith(`${parent}${path.sep}`);

type CrateCitationOptions = {
  name: string;
  reader: CrateEnvReader;
  root: string;
};

/** Why the cited Cargo.lock does not pin the crate from crates.io, if it does not. */
export const cratePinFailure = ({
  name,
  reader,
  root,
}: CrateCitationOptions) => {
  const lockfile = path.join(root, reader.lockfile);
  const locked =
    existsSync(lockfile) &&
    readFileSync(lockfile, "utf-8")
      .split("[[package]]")
      .some(
        (entry) =>
          entry.includes(`\nname = "${reader.crate}"\n`) &&
          entry.includes(`\nversion = "${reader.version}"\n`) &&
          entry.includes(`\nsource = "${CRATES_IO_SOURCE}"\n`),
      );
  return locked
    ? undefined
    : `${name}: DEPENDENCY_ENV_READERS cites ${reader.crate}@${reader.version}, which ${reader.lockfile} does not lock from crates.io.`;
};

type CrateSourceFailureOptions = CrateCitationOptions & {
  cargoRegistrySource: string;
};

const crateSourceFailure = ({
  cargoRegistrySource,
  name,
  reader,
  root,
}: CrateSourceFailureOptions) => {
  const pinFailure = cratePinFailure({ name, reader, root });
  if (pinFailure !== undefined) {
    return pinFailure;
  }
  const cited = `${reader.crate}@${reader.version}`;
  const crateRoot = path.join(
    cargoRegistrySource,
    `${reader.crate}-${reader.version}`,
  );
  if (!existsSync(crateRoot)) {
    const manifest = path.posix.join(
      path.posix.dirname(reader.lockfile),
      "Cargo.toml",
    );
    return `${name}: the source of ${cited} is not at ${crateRoot}; run cargo fetch --locked --manifest-path ${manifest}.`;
  }
  const file = path.join(crateRoot, reader.file);
  if (!existsSync(file)) {
    return `${name}: ${cited} has no ${reader.file}.`;
  }
  const resolved = realpathSync(file);
  if (!isInside(realpathSync(crateRoot), resolved)) {
    return `${name}: ${cited} ${reader.file} resolves outside the crate.`;
  }
  const lookups = findRustEnvLookups(readFileSync(resolved, "utf-8"));
  if (lookups.type === "unparseable") {
    return `${name}: ${cited} ${reader.file} has a test item at line ${lookups.line} the scanner cannot parse.`;
  }
  return lookups.names.includes(name)
    ? undefined
    : `${name}: ${cited} ${reader.file} does not look it up.`;
};

type CrateSourceFailuresOptions = {
  cargoRegistrySource: string;
  readers: Readonly<Record<string, DependencyEnvReader>>;
  root: string;
};

/** Crate citations checked against their unpacked sources. */
export const crateSourceFailures = ({
  cargoRegistrySource,
  readers,
  root,
}: CrateSourceFailuresOptions) =>
  Object.entries(readers).flatMap(([name, reader]) => {
    if (reader.type !== "crate") {
      return [];
    }
    const failure = crateSourceFailure({
      cargoRegistrySource,
      name,
      reader,
      root,
    });
    return failure === undefined ? [] : [failure];
  });

/**
 * Where `cargo fetch` unpacks crates.io sources: the one location this mode
 * reads. A checkout without it fails rather than passing unverified.
 */
const cargoRegistrySource = () =>
  path.join(
    process.env["CARGO_HOME"] ?? path.join(homedir(), ".cargo"),
    "registry",
    "src",
    "index.crates.io-1949cf8c6b5b557f",
  );

if (import.meta.main) {
  const failures = crateSourceFailures({
    cargoRegistrySource: cargoRegistrySource(),
    readers: DEPENDENCY_ENV_READERS,
    root: REPO_ROOT,
  });
  for (const failure of failures) {
    console.error(failure);
  }
  if (failures.length === 0) {
    console.log("Every cited crate source looks its key up.");
  } else {
    process.exitCode = 1;
  }
}
