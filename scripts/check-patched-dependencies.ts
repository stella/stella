/**
 * Guard the root `patchedDependencies` against patches that silently stop
 * applying.
 *
 * Bun keys each patch to an exact `name@version`. When that package moves to
 * another version, `bun install` drops the patch from bun.lock and installs the
 * new version unpatched; a frozen install at most prints a warning. A second
 * copy of a patched package at another version installs unpatched the same
 * way. This check fails when:
 *
 * - a package.json patch key names a version bun.lock does not resolve, or
 *   bun.lock's own `patchedDependencies` differs from package.json's;
 * - a patch file is missing;
 * - bun.lock resolves a patched package at a version no patch covers, unless
 *   `scripts/unpatched-dependency-copies.json` declares that version, nested
 *   under the package that depends on it, with a reason. A declaration that
 *   no longer matches bun.lock fails too.
 *
 * A stale key is reported with the version it can move to and the commands
 * that move it; `scripts/fix-patched-dependencies.ts` carries the patch over
 * when bun can still apply it. This module also owns the re-key text edit and
 * the shape the Dependabot autofix boundary accepts.
 *
 * Anything that does not parse fails closed.
 *
 * Needs no dependency install: node builtins and Bun APIs only.
 *
 * Run: `bun scripts/check-patched-dependencies.ts`
 */

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

import { parseBunLockText } from "./bun-lock-text";
import {
  applyReplacements,
  directPropertyEntry,
  directPropertyValue,
  type JsonTextReplacement,
  rootObjectStart,
  stringTokenAt,
} from "./json-text-edit";

export const UNPATCHED_COPIES_FILE = "scripts/unpatched-dependency-copies.json";

export const FIX_PATCHED_DEPENDENCIES_COMMAND =
  "bun scripts/fix-patched-dependencies.ts";

const NO_LONGER_APPLIES =
  "the patch no longer applies to the installed version: re-key it to the new version (bun patch) or hold the package";

const MANIFEST_LABEL = "package.json";

// A local error class instead of better-result: the Dependabot autofix job
// runs this module without an install.
class PatchedDependenciesError extends Error {
  readonly _tag = "PatchedDependenciesError";

  constructor(message: string) {
    super(message);
    this.name = "PatchedDependenciesError";
  }
}

type PatchKey = { name: string; version: string };

type UnpatchedCopy = {
  package: string;
  /** Packages whose nested copy may stay unpatched. */
  parents: readonly string[];
  reason: string;
};

export type PatchedDependencyInputs = {
  manifestText: string;
  lockText: string;
  unpatchedCopiesText: string;
  patchFileExists: (file: string) => boolean;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Splits `name@version`; a scoped name keeps its leading `@`. */
const splitIdent = (ident: string): PatchKey | undefined => {
  const separator = ident.indexOf("@", 1);
  if (separator <= 0 || separator === ident.length - 1) {
    return undefined;
  }
  return {
    name: ident.slice(0, separator),
    version: ident.slice(separator + 1),
  };
};

/**
 * The package a bun.lock entry is nested under: `a/@scope/parent/name` is
 * `@scope/parent`. A hoisted entry has none. Hoisting moves the prefix, never
 * the direct parent.
 */
const nestingParent = (key: string, name: string): string | undefined => {
  if (!key.endsWith(`/${name}`)) {
    return undefined;
  }
  const segments = key.slice(0, -(name.length + 1)).split("/");
  const last = segments.at(-1);
  if (last === undefined || last.length === 0) {
    return undefined;
  }
  const scope = segments.at(-2);
  return scope?.startsWith("@") ? `${scope}/${last}` : last;
};

const readPatchMap = (
  value: unknown,
  label: string,
  errors: string[],
): Map<string, string> | undefined => {
  if (value === undefined) {
    return new Map();
  }
  if (!isRecord(value)) {
    errors.push(`${label} patchedDependencies must be an object`);
    return undefined;
  }
  const patches = new Map<string, string>();
  for (const [key, file] of Object.entries(value)) {
    if (typeof file !== "string" || file.length === 0) {
      errors.push(`${label} patchedDependencies "${key}" must name a file`);
      continue;
    }
    patches.set(key, file);
  }
  return patches;
};

const parseJson = (
  text: string,
  label: string,
  parse: (text: string) => unknown,
  errors: string[],
): unknown => {
  try {
    return parse(text);
  } catch (error) {
    errors.push(`${label} does not parse: ${String(error)}`);
    return undefined;
  }
};

const readUnpatchedCopies = (
  text: string,
  errors: string[],
): UnpatchedCopy[] | undefined => {
  const parsed = parseJson(text, UNPATCHED_COPIES_FILE, JSON.parse, errors);
  if (parsed === undefined) {
    return undefined;
  }
  const copies = isRecord(parsed) ? parsed["copies"] : undefined;
  if (!Array.isArray(copies)) {
    errors.push(`${UNPATCHED_COPIES_FILE} must hold a "copies" array`);
    return undefined;
  }
  const result: UnpatchedCopy[] = [];
  for (const [index, copy] of copies.entries()) {
    const parents = isRecord(copy) ? copy["parents"] : undefined;
    if (
      !isRecord(copy) ||
      typeof copy["package"] !== "string" ||
      splitIdent(copy["package"]) === undefined ||
      typeof copy["reason"] !== "string" ||
      copy["reason"].trim().length === 0 ||
      !Array.isArray(parents) ||
      parents.length === 0 ||
      !parents.every(
        (parent) => typeof parent === "string" && parent.length > 0,
      )
    ) {
      errors.push(
        `${UNPATCHED_COPIES_FILE} copies[${index}] needs "package" (name@version), a non-empty "parents" list and a "reason"`,
      );
      return undefined;
    }
    result.push({
      package: copy["package"],
      parents: parents.filter(
        (parent): parent is string => typeof parent === "string",
      ),
      reason: copy["reason"],
    });
  }
  return result;
};

type ResolvedCopy = {
  key: string;
  version: string;
  peers: Readonly<Record<string, unknown>>;
};

/** Patched versions per package name, from package.json. */
const groupPatchedVersions = (
  manifestPatches: ReadonlyMap<string, string>,
  errors: string[],
) => {
  const patchedVersions = new Map<string, Set<string>>();
  for (const key of manifestPatches.keys()) {
    const patch = splitIdent(key);
    if (patch === undefined) {
      errors.push(
        `package.json patchedDependencies "${key}" must be keyed name@version`,
      );
      continue;
    }
    const versions = patchedVersions.get(patch.name) ?? new Set<string>();
    versions.add(patch.version);
    patchedVersions.set(patch.name, versions);
  }
  return patchedVersions;
};

/** Every bun.lock entry of a patched package, with its resolved version. */
const resolvedCopies = (
  packages: Record<string, unknown>,
  patchedVersions: ReadonlyMap<string, ReadonlySet<string>>,
  errors: string[],
) => {
  const resolved = new Map<string, ResolvedCopy[]>();
  for (const [key, entry] of Object.entries(packages)) {
    const ident = Array.isArray(entry) ? entry.at(0) : undefined;
    const parsed = typeof ident === "string" ? splitIdent(ident) : undefined;
    if (parsed === undefined) {
      errors.push(`bun.lock package "${key}" has no name@version ident`);
      continue;
    }
    if (!patchedVersions.has(parsed.name)) {
      continue;
    }
    const entries = resolved.get(parsed.name) ?? [];
    const metadata: unknown = Array.isArray(entry) ? entry.at(2) : undefined;
    const peers = isRecord(metadata) ? metadata["peerDependencies"] : undefined;
    entries.push({
      key,
      version: parsed.version,
      peers: isRecord(peers) ? peers : {},
    });
    resolved.set(parsed.name, entries);
  }
  return resolved;
};

/** bun's file name for a `name@version` patch: a scope's `/` becomes `%2F`. */
export const patchFileFor = (name: string, version: string): string =>
  `patches/${name.replace("/", "%2F")}@${version}.patch`;

// A patch file an autofix may read, write or delete: one file directly under
// patches/. Names and versions come from the pull request's package.json and
// bun.lock, so a path built from them is checked before it is touched.
const AUTOFIX_PATCH_FILE = /^patches\/[^/]+\.patch$/u;

export const isAutofixPatchFile = (file: string): boolean =>
  AUTOFIX_PATCH_FILE.test(file);

export type PatchRekey = {
  readonly name: string;
  readonly from: string;
  readonly to: string;
  /** The patch file package.json names for `name@from`. */
  readonly fromFile: string;
  readonly toFile: string;
};

type StalePatchSubject = {
  readonly name: string;
  readonly from: string;
  readonly fromFile: string;
  /** Every version bun.lock resolves the package at. */
  readonly resolvedVersions: readonly string[];
};

/**
 * A package.json patch key whose version bun.lock no longer resolves. It can
 * move only to a resolved version that no other patch covers and no
 * unpatched-copy declaration accounts for; exactly one such version is a
 * mechanical re-key, none or several is a decision.
 */
export type StalePatch =
  | { readonly status: "rekey"; readonly rekey: PatchRekey }
  | ({ readonly status: "no-target" } & StalePatchSubject)
  | ({
      readonly status: "ambiguous";
      readonly candidates: readonly string[];
    } & StalePatchSubject);

type PatchState = {
  readonly manifestPatches: ReadonlyMap<string, string>;
  readonly lockPatches: ReadonlyMap<string, string>;
  readonly patchedVersions: ReadonlyMap<string, ReadonlySet<string>>;
  readonly resolved: ReadonlyMap<string, readonly ResolvedCopy[]>;
  readonly copies: readonly UnpatchedCopy[];
};

const declarationKey = (parent: string, ident: string) =>
  `${parent} > ${ident}`;

const declaredCopies = (copies: readonly UnpatchedCopy[]) =>
  new Set(
    copies.flatMap((copy) =>
      copy.parents.map((parent) => declarationKey(parent, copy.package)),
    ),
  );

const stalePatch = ({
  state,
  patch,
  fromFile,
}: {
  state: PatchState;
  patch: PatchKey;
  fromFile: string;
}): StalePatch => {
  const entries = state.resolved.get(patch.name) ?? [];
  const patched = state.patchedVersions.get(patch.name) ?? new Set<string>();
  const declared = declaredCopies(state.copies);
  const candidates = [
    ...new Set(
      entries
        .filter((entry) => {
          if (patched.has(entry.version)) {
            return false;
          }
          const parent = nestingParent(entry.key, patch.name);
          return (
            parent === undefined ||
            !declared.has(
              declarationKey(parent, `${patch.name}@${entry.version}`),
            )
          );
        })
        .map((entry) => entry.version),
    ),
  ].toSorted();
  const subject = {
    name: patch.name,
    from: patch.version,
    fromFile,
    resolvedVersions: [
      ...new Set(entries.map((entry) => entry.version)),
    ].toSorted(),
  };
  const [only, ...rest] = candidates;
  if (only === undefined) {
    return { status: "no-target", ...subject };
  }
  if (rest.length > 0) {
    return { status: "ambiguous", candidates, ...subject };
  }
  return {
    status: "rekey",
    rekey: {
      name: patch.name,
      from: patch.version,
      to: only,
      fromFile,
      toFile: patchFileFor(patch.name, only),
    },
  };
};

/** The commands that port a patch to another version by hand. */
export const portPatchCommands = ({
  name,
  from,
  to,
  fromFile,
}: Omit<PatchRekey, "toFile">): string =>
  [
    `  bun patch ${name}@${to}`,
    `  # re-apply the changes in ${fromFile} to the folder bun prepared, then:`,
    `  bun patch --commit 'node_modules/${name}'`,
    `  # and delete ${fromFile} and the "${name}@${from}" entry in package.json patchedDependencies`,
  ].join("\n");

const resolvedPhrase = ({ name, resolvedVersions }: StalePatchSubject) =>
  resolvedVersions.length > 0
    ? `bun.lock resolves ${name} only at ${resolvedVersions.join(", ")}`
    : `bun.lock does not resolve ${name} at all`;

/** What to do about a stale patch key: the same text in CI and in the fixer. */
export const stalePatchMessage = (stale: StalePatch): string => {
  switch (stale.status) {
    case "rekey": {
      const { name, from, to, fromFile } = stale.rekey;
      return [
        `${name}: package.json patches ${name}@${from}, but bun.lock no longer resolves that version; its unpatched copy is at ${to}. Run \`${FIX_PATCHED_DEPENDENCIES_COMMAND}\` to carry ${fromFile} to ${to}; if it reports that the patch no longer applies, port it by hand or hold ${name} at ${from}:`,
        portPatchCommands(stale.rekey),
      ].join("\n");
    }
    case "no-target":
      return `${stale.name}: package.json patches ${stale.name}@${stale.from}, but ${resolvedPhrase(stale)}, and no unpatched copy is left to carry the patch to; delete ${stale.fromFile} and the "${stale.name}@${stale.from}" entry in package.json patchedDependencies, or hold ${stale.name} at ${stale.from}.`;
    case "ambiguous":
      return [
        `${stale.name}: package.json patches ${stale.name}@${stale.from}, but ${resolvedPhrase(stale)}; unpatched copies at ${stale.candidates.join(", ")} could each take the patch, so port it by hand to every version it must cover or hold ${stale.name} at ${stale.from}:`,
        ...stale.candidates.map((to) =>
          portPatchCommands({
            name: stale.name,
            from: stale.from,
            to,
            fromFile: stale.fromFile,
          }),
        ),
      ].join("\n");
    default:
      stale satisfies never;
      throw new PatchedDependenciesError(
        `Unhandled stale patch: ${String(stale)}`,
      );
  }
};

/** Each package.json patch key resolves, and bun.lock records the same patches. */
const checkPatchKeys = ({
  state,
  patchFileExists,
  errors,
}: {
  state: PatchState;
  patchFileExists: (file: string) => boolean;
  errors: string[];
}) => {
  const { manifestPatches, lockPatches, resolved } = state;
  for (const [key, file] of manifestPatches) {
    const patch = splitIdent(key);
    if (patch === undefined) {
      continue;
    }
    const versions = (resolved.get(patch.name) ?? []).map(
      (entry) => entry.version,
    );
    if (!versions.includes(patch.version)) {
      errors.push(
        stalePatchMessage(stalePatch({ state, patch, fromFile: file })),
      );
      continue;
    }
    const lockFile = lockPatches.get(key);
    if (lockFile === undefined) {
      errors.push(
        `${patch.name}: package.json patches ${key}, but bun.lock does not record the patch; ${NO_LONGER_APPLIES}.`,
      );
    } else if (lockFile !== file) {
      errors.push(
        `${patch.name}: package.json patches ${key} with ${file}, but bun.lock records ${lockFile}; run bun install to refresh bun.lock.`,
      );
    }
    if (!patchFileExists(file)) {
      errors.push(`${patch.name}: patch file ${file} for ${key} is missing.`);
    }
  }
  for (const key of lockPatches.keys()) {
    if (!manifestPatches.has(key)) {
      errors.push(
        `bun.lock patchedDependencies lists ${key}, which package.json does not patch; run bun install to refresh bun.lock.`,
      );
    }
  }
};

/** A copy at a version no patch covers installs unpatched. */
const checkUnpatchedCopies = ({
  state: { patchedVersions, resolved, copies },
  errors,
}: {
  state: PatchState;
  errors: string[];
}) => {
  const declared = declaredCopies(copies);
  const usedDeclarations = new Set<string>();
  for (const [name, entries] of resolved) {
    const versions = patchedVersions.get(name) ?? new Set<string>();
    for (const entry of entries) {
      if (versions.has(entry.version)) {
        continue;
      }
      const parent = nestingParent(entry.key, name);
      const declaration =
        parent === undefined
          ? undefined
          : declarationKey(parent, `${name}@${entry.version}`);
      if (declaration !== undefined && declared.has(declaration)) {
        usedDeclarations.add(declaration);
        continue;
      }
      errors.push(
        `${name}: bun.lock resolves "${entry.key}" at ${entry.version}, which no patch covers (patched: ${[...versions].toSorted().join(", ")}); ${NO_LONGER_APPLIES}.`,
      );
    }
  }
  for (const declaration of declared) {
    if (!usedDeclarations.has(declaration)) {
      errors.push(
        `${UNPATCHED_COPIES_FILE} declares ${declaration} unpatched, but bun.lock has no such unpatched copy; remove or update the declaration.`,
      );
    }
  }
};

type PatchStateInputs = Omit<PatchedDependencyInputs, "patchFileExists">;

const readPatchState = (
  inputs: PatchStateInputs,
  errors: string[],
): PatchState | undefined => {
  const manifest = parseJson(
    inputs.manifestText,
    MANIFEST_LABEL,
    JSON.parse,
    errors,
  );
  const lock = parseJson(inputs.lockText, "bun.lock", parseBunLockText, errors);
  const copies = readUnpatchedCopies(inputs.unpatchedCopiesText, errors);
  if (errors.length > 0) {
    return undefined;
  }
  if (!isRecord(manifest)) {
    errors.push("package.json must be an object");
    return undefined;
  }
  if (!isRecord(lock) || !isRecord(lock["packages"])) {
    errors.push("bun.lock has no packages map");
    return undefined;
  }

  const manifestPatches = readPatchMap(
    manifest["patchedDependencies"],
    MANIFEST_LABEL,
    errors,
  );
  const lockPatches = readPatchMap(
    lock["patchedDependencies"],
    "bun.lock",
    errors,
  );
  if (manifestPatches === undefined || lockPatches === undefined || !copies) {
    return undefined;
  }

  const patchedVersions = groupPatchedVersions(manifestPatches, errors);
  const resolved = resolvedCopies(lock["packages"], patchedVersions, errors);
  return { manifestPatches, lockPatches, patchedVersions, resolved, copies };
};

/** Every error the patched dependencies have; empty when they all apply. */
export const checkPatchedDependencies = (
  inputs: PatchedDependencyInputs,
): string[] => {
  const errors: string[] = [];
  const state = readPatchState(inputs, errors);
  if (state === undefined) {
    return errors;
  }
  checkPatchKeys({ state, patchFileExists: inputs.patchFileExists, errors });
  checkUnpatchedCopies({ state, errors });
  return errors;
};

export type StalePatchPlan =
  | { readonly status: "planned"; readonly stale: readonly StalePatch[] }
  | { readonly status: "invalid"; readonly errors: readonly string[] };

// The scratch install omits peers. A clean patch application cannot establish
// compatibility if no locked copy of a patched peer satisfies the new pair.
const incompatiblePatchPeers = (
  state: PatchState,
  stale: readonly StalePatch[],
) => {
  const moving = new Set(
    stale.flatMap((item) => (item.status === "rekey" ? [item.rekey.name] : [])),
  );
  const conflicts = new Set<string>();
  for (const [name, copies] of state.resolved) {
    for (const { version, peers } of copies) {
      for (const [peer, range] of Object.entries(peers)) {
        if (!moving.has(name) && !moving.has(peer)) {
          continue;
        }
        const locked = state.resolved.get(peer);
        if (locked === undefined || typeof range !== "string") {
          continue;
        }
        if (locked.some((copy) => Bun.semver.satisfies(copy.version, range))) {
          continue;
        }
        const versions = [...new Set(locked.map((copy) => copy.version))].join(
          ", ",
        );
        conflicts.add(
          `${name}@${version} requires ${peer}@${range}, but bun.lock resolves ${versions}. Update the pair together or hold the bump.`,
        );
      }
    }
  }
  return [...conflicts];
};

/** Every package.json patch key whose version bun.lock no longer resolves. */
export const planStalePatches = (inputs: PatchStateInputs): StalePatchPlan => {
  const errors: string[] = [];
  const state = readPatchState(inputs, errors);
  if (state === undefined || errors.length > 0) {
    return { status: "invalid", errors };
  }
  const stale: StalePatch[] = [];
  for (const [key, fromFile] of state.manifestPatches) {
    const patch = splitIdent(key);
    if (patch === undefined) {
      continue;
    }
    const resolvedHere = (state.resolved.get(patch.name) ?? []).some(
      (entry) => entry.version === patch.version,
    );
    if (!resolvedHere) {
      stale.push(stalePatch({ state, patch, fromFile }));
    }
  }
  const conflicts = incompatiblePatchPeers(state, stale);
  return conflicts.length === 0
    ? { status: "planned", stale }
    : { status: "invalid", errors: conflicts };
};

/**
 * Moves each re-keyed entry of the root `patchedDependencies` to its new
 * version and patch file in place, changing no other byte, so the autofix
 * boundary can replay the edit and compare texts.
 */
export const applyPatchRekeys = (
  manifestText: string,
  rekeys: readonly PatchRekey[],
): string => {
  if (rekeys.length === 0) {
    return manifestText;
  }
  const patchesStart = directPropertyValue({
    label: MANIFEST_LABEL,
    missingMessage: "package.json has no patchedDependencies object",
    objectStart: rootObjectStart(manifestText, MANIFEST_LABEL),
    property: "patchedDependencies",
    text: manifestText,
  });
  if (manifestText[patchesStart] !== "{") {
    throw new PatchedDependenciesError(
      "package.json patchedDependencies must be an object",
    );
  }
  const replacements: JsonTextReplacement[] = rekeys.flatMap(
    ({ name, from, to, toFile }) => {
      const entry = directPropertyEntry({
        label: MANIFEST_LABEL,
        missingMessage: `package.json patchedDependencies has no entry for ${name}@${from}`,
        objectStart: patchesStart,
        property: `${name}@${from}`,
        text: manifestText,
      });
      const file = stringTokenAt(manifestText, entry.valueStart);
      return [
        {
          start: entry.key.start,
          end: entry.key.end,
          value: JSON.stringify(`${name}@${to}`),
        },
        { start: file.start, end: file.end, value: JSON.stringify(toFile) },
      ];
    },
  );
  return applyReplacements(manifestText, replacements);
};

export type PatchRekeyVerdict =
  | { readonly status: "unchanged" }
  | {
      readonly status: "rekeyed";
      readonly rekeys: readonly PatchRekey[];
      /** `before` with only the re-keys applied. */
      readonly replayed: string;
    }
  | { readonly status: "rejected"; readonly reason: string };

const patchEntries = (text: string): [string, unknown][] | string => {
  let manifest: unknown;
  try {
    manifest = JSON.parse(text);
  } catch {
    return "package.json is not JSON";
  }
  if (!isRecord(manifest)) {
    return "package.json is not a JSON object";
  }
  const patches = manifest["patchedDependencies"];
  if (patches === undefined) {
    return [];
  }
  return isRecord(patches)
    ? Object.entries(patches)
    : "package.json patchedDependencies is not an object";
};

/**
 * The autofix boundary for `patchedDependencies`: every changed entry must be
 * the same package moved in place to another version and that version's bun
 * patch file. `replayed` lets the caller prove no other byte moved.
 */
export const inspectPatchRekeys = (
  before: string,
  after: string,
): PatchRekeyVerdict => {
  const beforeEntries = patchEntries(before);
  const afterEntries = patchEntries(after);
  if (typeof beforeEntries === "string") {
    return { status: "rejected", reason: beforeEntries };
  }
  if (typeof afterEntries === "string") {
    return { status: "rejected", reason: afterEntries };
  }
  if (isDeepStrictEqual(beforeEntries, afterEntries)) {
    return { status: "unchanged" };
  }
  if (beforeEntries.length !== afterEntries.length) {
    return {
      status: "rejected",
      reason: "patchedDependencies entries were added or removed",
    };
  }
  const rekeys: PatchRekey[] = [];
  for (const [index, [beforeKey, fromFile]] of beforeEntries.entries()) {
    const [afterKey, toFile] = afterEntries[index] ?? [];
    if (beforeKey === afterKey && fromFile === toFile) {
      continue;
    }
    const from = splitIdent(beforeKey);
    const to = afterKey === undefined ? undefined : splitIdent(afterKey);
    if (
      from === undefined ||
      to === undefined ||
      from.name !== to.name ||
      from.version === to.version ||
      typeof fromFile !== "string" ||
      !isAutofixPatchFile(fromFile) ||
      toFile !== patchFileFor(to.name, to.version) ||
      !isAutofixPatchFile(toFile)
    ) {
      return {
        status: "rejected",
        reason: `patchedDependencies "${beforeKey}" changed other than by moving to another version and its bun patch file`,
      };
    }
    rekeys.push({
      name: from.name,
      from: from.version,
      to: to.version,
      fromFile,
      toFile,
    });
  }
  return {
    status: "rekeyed",
    rekeys,
    replayed: applyPatchRekeys(before, rekeys),
  };
};

const main = () => {
  const root = path.resolve(import.meta.dir, "..");
  const unreadable: string[] = [];
  const read = (file: string): string | undefined => {
    try {
      return readFileSync(path.join(root, file), "utf-8");
    } catch (error) {
      unreadable.push(`${file} cannot be read: ${String(error)}`);
      return undefined;
    }
  };
  const manifestText = read("package.json");
  const lockText = read("bun.lock");
  const unpatchedCopiesText = read(UNPATCHED_COPIES_FILE);
  const errors =
    manifestText === undefined ||
    lockText === undefined ||
    unpatchedCopiesText === undefined
      ? unreadable
      : checkPatchedDependencies({
          manifestText,
          lockText,
          unpatchedCopiesText,
          patchFileExists: (file) => existsSync(path.join(root, file)),
        });
  if (errors.length > 0) {
    console.error(errors.join("\n"));
    process.exit(1);
  }
  console.log(
    "Patched dependencies: every patch applies to every resolved copy.",
  );
};

if (import.meta.main) {
  main();
}
