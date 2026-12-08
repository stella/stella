// Hold the crypto owner registry (scripts/crypto-algorithm-owners.ts) to the
// tree.
//
// The `crypto-algorithm-policy` rule runs in census mode over every tracked
// source that can reach a cryptography API, with suppression comments
// neutralized, and reports every site: public-key cryptography, named weak
// algorithms, unresolved digests and ciphers, indirect uses and TLS overrides
// outside the test exemptions, and the findings no owner can admit. The check
// fails on a site no owner admits, on an owner claiming a kind its reason does
// not admit, and on a claimed kind or weak algorithm with no site left, so
// the registry can only describe what the code does and a disable comment
// never hides a site.
//
//   bun scripts/crypto-inventory.ts
//
// CI runs it as the "Crypto algorithm census" policy check.

import { panic, Result } from "better-result";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import * as v from "valibot";

import {
  CRYPTO_ALGORITHM_OWNERS,
  CRYPTO_CANDIDATE_SOURCE,
  type CryptoOwner,
  OWNED_SITE_KINDS,
  type OwnedSiteKind,
  reasonAdmits,
} from "./crypto-algorithm-owners.ts";

const ROOT = path.resolve(import.meta.dir, "..");
const RULE = "crypto-algorithm-policy";
// The trees the policy rule lints; a Git pathspec `*` spans directories.
const SOURCE_PATTERNS = ["apps", "packages", "scripts"].flatMap((root) =>
  ["ts", "tsx", "mts", "cts", "js", "mjs", "cjs", "jsx"].map(
    (extension) => `${root}/*.${extension}`,
  ),
);
// The relative imports a source reads an `export const` algorithm from.
const RELATIVE_IMPORT = /\bfrom\s+["'](\.{1,2}\/[^"']+)["']/gu;
const RESOLVED_EXTENSIONS = ["", ".ts", ".tsx", ".mts", "/index.ts"];

// Owned kinds whose census rows carry no algorithm.
const SITE_ONLY_KINDS = OWNED_SITE_KINDS.filter(
  (kind): kind is Exclude<OwnedSiteKind, "public-key"> => kind !== "public-key",
);

const CENSUS_ENTRY = v.variant("kind", [
  v.object({
    kind: v.literal("public-key"),
    site: v.string(),
    api: v.string(),
    algorithm: v.nullable(v.string()),
  }),
  v.object({
    kind: v.literal("weak-algorithm"),
    site: v.string(),
    api: v.string(),
    algorithm: v.string(),
  }),
  v.object({
    kind: v.picklist(SITE_ONLY_KINDS),
    site: v.string(),
    api: v.string(),
  }),
  v.object({
    kind: v.literal("violation"),
    site: v.string(),
    api: v.string(),
    detail: v.string(),
  }),
]);
const LINT_OUTPUT = v.object({
  diagnostics: v.array(
    v.object({
      code: v.string(),
      filename: v.string(),
      message: v.string(),
      labels: v.array(
        v.object({ span: v.object({ offset: v.number(), line: v.number() }) }),
      ),
    }),
  ),
});

export type CensusSite = v.InferOutput<typeof CENSUS_ENTRY> & {
  path: string;
  line: number;
};

const where = (site: CensusSite) =>
  `${site.path}:${String(site.line)} (${site.site}, ${site.api})`;

const gitFiles = (root: string): string[] => {
  const listed = Bun.spawnSync(["git", "ls-files", "--", ...SOURCE_PATTERNS], {
    cwd: root,
  });
  if (listed.exitCode !== 0) {
    panic("Cannot enumerate tracked sources");
  }
  return listed.stdout.toString().trim().split("\n").filter(Boolean);
};

// The files a candidate reads constants from, so the census resolves them as
// the rule does in the checkout.
const relativeImports = (
  root: string,
  file: string,
  source: string,
): string[] =>
  [...source.matchAll(RELATIVE_IMPORT)].flatMap(([, specifier]) => {
    const base = path.join(path.dirname(file), specifier ?? "");
    const stem = base.replace(/\.[cm]?jsx?$/u, "");
    const found = [base, ...RESOLVED_EXTENSIONS.map((ext) => `${stem}${ext}`)]
      .map((candidate) => path.normalize(candidate))
      .find((candidate) =>
        Result.try(() => readFileSync(path.join(root, candidate))).isOk(),
      );
    return found === undefined ? [] : [found];
  });

type CensusOptions = { root?: string; files?: readonly string[] };

// Every census site in `files` (tracked sources by default) under `root`.
export const censusSites = ({
  root = ROOT,
  files = gitFiles(root),
}: CensusOptions = {}): CensusSite[] => {
  const directory = mkdtempSync(path.join(tmpdir(), "crypto-inventory-"));
  const config = path.join(directory, "oxlint.config.ts");
  const report = path.join(directory, "report.json");
  const tree = path.join(directory, "tree");
  const copy = (file: string, text: string) => {
    const destination = path.join(tree, file);
    mkdirSync(path.dirname(destination), { recursive: true });
    writeFileSync(destination, text);
  };
  let copied = 0;
  const imported = new Set<string>();
  for (const file of files) {
    if (file.endsWith(".d.ts")) {
      continue;
    }
    const source = readFileSync(path.join(root, file), "utf-8");
    if (!CRYPTO_CANDIDATE_SOURCE.test(source)) {
      continue;
    }
    // A suppression must not hide a site from the census.
    copy(
      file,
      source.replaceAll(
        /\b(?:oxlint|eslint)-(?:disable|enable)\b/gu,
        "crypto-inventory-census-directive",
      ),
    );
    copied += 1;
    for (const dependency of relativeImports(root, file, source)) {
      imported.add(dependency);
    }
  }
  for (const dependency of imported) {
    const destination = path.join(tree, dependency);
    if (Result.try(() => readFileSync(destination)).isErr()) {
      copy(dependency, readFileSync(path.join(root, dependency), "utf-8"));
    }
  }
  writeFileSync(
    config,
    `export default ${JSON.stringify({
      categories: { correctness: "off" },
      jsPlugins: [path.join(ROOT, ".oxlint-plugins", `${RULE}.ts`)],
      rules: { [`${RULE}/${RULE}`]: ["error", { census: true }] },
    })};\n`,
  );
  const result =
    copied === 0
      ? null
      : Bun.spawnSync(
          [
            process.execPath,
            "--bun",
            path.join(ROOT, "node_modules/oxlint/bin/oxlint"),
            "-c",
            config,
            "--format=json",
            ".",
          ],
          { cwd: tree, stdout: Bun.file(report), stderr: "pipe" },
        );
  const output = result === null ? null : readFileSync(report, "utf-8");
  rmSync(directory, { recursive: true, force: true });
  if (output === null) {
    return [];
  }
  if (result !== null && result.exitCode !== 0 && result.exitCode !== 1) {
    panic(`crypto census failed: ${result.stderr.toString()}`);
  }
  return v
    .parse(LINT_OUTPUT, JSON.parse(output))
    .diagnostics.map(({ code, filename, message, labels }) => {
      if (!code.startsWith(`${RULE}(`)) {
        panic(`Unexpected crypto census diagnostic: ${code}: ${message}`);
      }
      const entry = v.parse(
        CENSUS_ENTRY,
        JSON.parse(message.replace(/^crypto-inventory /u, "")),
      );
      return {
        ...entry,
        path: filename.replace(/^\.\//u, ""),
        line: labels.at(0)?.span.line ?? panic("Census site without span"),
      };
    });
};

const claims = (owner: CryptoOwner): readonly OwnedSiteKind[] => owner.sites;

// The registry failures `sites` reveal; none when they agree.
export const reconcile = (
  sites: readonly CensusSite[],
  owners: Readonly<Record<string, CryptoOwner>>,
): string[] => {
  const failures: string[] = [];
  for (const site of sites) {
    const owner = Object.hasOwn(owners, site.path)
      ? owners[site.path]
      : undefined;
    switch (site.kind) {
      case "violation":
        failures.push(
          `Not admissible: ${where(site)}: ${site.detail}; fix the site (a disable comment does not hide it from the census)`,
        );
        break;
      case "weak-algorithm":
        if (
          owner === undefined ||
          !owner.weakAlgorithms.some(
            (algorithm) => algorithm === site.algorithm,
          )
        ) {
          failures.push(
            `Unregistered ${site.algorithm}: ${where(site)}; use an approved algorithm or name it in the owner's weakAlgorithms`,
          );
        }
        break;
      case "indirect-use":
      case "public-key":
      case "tls-override":
      case "unresolved-cipher":
      case "unresolved-digest":
        if (
          owner === undefined ||
          !claims(owner).includes(site.kind) ||
          !reasonAdmits(owner.reason, site.kind)
        ) {
          failures.push(
            `Unregistered ${site.kind}: ${where(site)}; add the file to scripts/crypto-algorithm-owners.ts with a reason that admits \`${site.kind}\` and claim it in \`sites\``,
          );
        }
        break;
    }
  }
  for (const [file, owner] of Object.entries(owners)) {
    const used = sites.filter((site) => site.path === file);
    if (claims(owner).length === 0 && owner.weakAlgorithms.length === 0) {
      failures.push(
        `Empty owner: ${file} claims no site and no weak algorithm; remove it from scripts/crypto-algorithm-owners.ts`,
      );
    }
    for (const kind of claims(owner)) {
      if (!reasonAdmits(owner.reason, kind)) {
        failures.push(
          `Owner reason mismatch: ${file} claims \`${kind}\`, which \`${owner.reason}\` does not admit`,
        );
      }
      if (!used.some((site) => site.kind === kind)) {
        failures.push(
          `Stale owner: ${file} has no \`${kind}\` site left; drop it from sites`,
        );
      }
    }
    for (const algorithm of owner.weakAlgorithms) {
      if (
        !used.some(
          (site) =>
            site.kind === "weak-algorithm" && site.algorithm === algorithm,
        )
      ) {
        failures.push(
          `Stale owner: ${file} no longer uses ${algorithm}; drop it from weakAlgorithms`,
        );
      }
    }
  }
  return failures;
};

const check = (): number => {
  const sites = censusSites();
  const failures = reconcile(sites, CRYPTO_ALGORITHM_OWNERS);
  for (const failure of failures) {
    console.error(failure);
  }
  if (failures.length > 0) {
    return 1;
  }
  const count = (kind: CensusSite["kind"]) =>
    String(sites.filter((site) => site.kind === kind).length);
  console.log(
    `Crypto census: ${count("public-key")} public-key, ${count("weak-algorithm")} weak-algorithm, ${count("unresolved-digest")} unresolved-digest, ${count("unresolved-cipher")} unresolved-cipher, ${count("indirect-use")} indirect-use and ${count("tls-override")} tls-override sites; ${String(Object.keys(CRYPTO_ALGORITHM_OWNERS).length)} owners verified.`,
  );
  return 0;
};

// The census lints a copy of the tree with oxlint; it writes nothing, so it
// takes no `--check` flag (the offline-verification convention for
// generated artifacts).
if (import.meta.main) {
  if (process.argv.length > 2) {
    console.error("Usage: bun scripts/crypto-inventory.ts");
    process.exit(2);
  }
  process.exit(check());
}
