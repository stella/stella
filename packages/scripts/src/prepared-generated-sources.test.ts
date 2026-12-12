import { panic } from "better-result";
import { expect, test } from "bun:test";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createSha256, sha256Hex as nodeSha256Hex } from "@stll/sha256/node";
import { createTestState } from "@stll/test-state";

import { ciGeneratedFiles } from "./generated-file-inventory";
import { TAILWIND_CLASS_CACHE } from "./generated-files";
import { stagedEntries } from "./git-tracked-paths";
import {
  generatedDirectoryFiles,
  generatedFileHash,
  generatedInputIdentity,
  hasPreparedGeneratedDirectory,
  hasPreparedGeneratedSources,
  PREPARED_MANIFEST_ENV,
  preparedGeneratedFile,
  preparedManifestPath,
  producerEnvironment,
  requireUnchangedGeneratedInputs,
  restorePreparedGeneratedSources,
  validatePreparedManifest,
  verifyPreparedGeneratedFiles,
} from "./prepared-generated-sources";

const state = createTestState({ file: import.meta.path, config: {} });

const fixture = () => {
  const root = realpathSync(
    mkdtempSync(path.join(tmpdir(), "prepared-sources-")),
  );
  const write = (file: string, bytes: string) => {
    const destination = path.join(root, file);
    mkdirSync(path.dirname(destination), { recursive: true });
    writeFileSync(destination, bytes);
  };
  write(
    "node_modules/typescript6/package.json",
    JSON.stringify({ version: "test-compiler" }),
  );
  write(
    "node_modules/tsrs/package.json",
    JSON.stringify({ version: "test-tsrs" }),
  );
  write(
    "node_modules/oxc-parser/package.json",
    JSON.stringify({ version: "test-oxc" }),
  );
  write("input.ts", "export const input = 1;\n");
  write(
    "apps/api/src/mcp/generated/capability-dispatch.ts",
    'import { CAPABILITY_DISPATCH as dispatch0 } from "./capability-dispatch/fixture.read";\n',
  );
  write("packages/mcp-apps/src/fixture/app.html", "<!doctype html>");
  for (const file of ciGeneratedFiles(root)) {
    if (file !== "apps/api/src/mcp/generated/capability-dispatch.ts") {
      write(file, `prepared:${file}\n`);
    }
  }
  // Ignored and never committed: generation names these files.
  write(TAILWIND_SNAPSHOT, "{}\n");
  for (const args of [
    ["init", "-q"],
    [
      "add",
      "input.ts",
      "packages/mcp-apps/src/fixture/app.html",
      // Per-capability outputs are ignored, untracked files in a checkout.
      ...ciGeneratedFiles(root).filter(
        (file) =>
          !file.startsWith("apps/api/src/mcp/generated/capability-dispatch/") &&
          !file.startsWith("packages/cli/capabilities/"),
      ),
    ],
    [
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-qm",
      "fixture",
    ],
  ]) {
    expect(Bun.spawnSync(["git", ...args], { cwd: root }).exitCode).toBe(0);
  }
  const manifest = {
    ...generatedInputIdentity(root),
    files: Object.fromEntries(
      [...ciGeneratedFiles(root), ...generatedDirectoryFiles(root)].map(
        (file) => [
          file,
          generatedFileHash(readFileSync(path.join(root, file))),
        ],
      ),
    ),
  };
  return { root, write, manifest };
};

const TAILWIND_SNAPSHOT = `${TAILWIND_CLASS_CACHE.directory}/${"a".repeat(32)}.json`;

test("the identity names the compilers the generators run on", () => {
  const { root, manifest, write } = fixture();
  try {
    expect(manifest.compilerVersion).toBe(
      "typescript6@test-compiler tsrs@test-tsrs oxc-parser@test-oxc",
    );
    write(
      "node_modules/oxc-parser/package.json",
      JSON.stringify({ version: "next-oxc" }),
    );
    const upgraded = generatedInputIdentity(root);
    expect(upgraded.compilerVersion).toBe(
      "typescript6@test-compiler tsrs@test-tsrs oxc-parser@next-oxc",
    );
    expect(upgraded.inputHash).not.toBe(manifest.inputHash);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("every prepared output has required identity and byte coverage", () => {
  const { root, manifest, write } = fixture();
  try {
    expect(verifyPreparedGeneratedFiles(root, manifest)).toEqual(manifest);
    for (const file of ciGeneratedFiles(root)) {
      const missing = {
        ...manifest,
        files: Object.fromEntries(
          Object.entries(manifest.files).filter(([output]) => output !== file),
        ),
      };
      expect(() => validatePreparedManifest({ root, raw: missing })).toThrow(
        "incomplete output inventory",
      );
      const original = readFileSync(path.join(root, file), "utf-8");
      write(file, `${original}changed`);
      expect(generatedInputIdentity(root).inputHash).toBe(manifest.inputHash);
      expect(() => verifyPreparedGeneratedFiles(root, manifest)).toThrow(
        `Prepared generated source differs: ${file}`,
      );
      write(file, original);
    }
    expect(() =>
      validatePreparedManifest({
        root,
        raw: {
          ...manifest,
          files: { ...manifest.files, extra: generatedFileHash("extra") },
        },
      }),
    ).toThrow("incomplete output inventory");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);

test("CLI runtime preparation preserves verified modules and generates npm catalog shards", () => {
  const { root, manifest, write } = fixture();
  try {
    for (const file of [
      "generated-files.ts",
      "prepare-cli-runtime.ts",
      "prepared-generated-sources.ts",
      "generated-file-inventory.ts",
      "generated-input-identity.ts",
      "git-tracked-paths.ts",
      "child-exit-status.ts",
    ]) {
      write(
        `packages/scripts/src/${file}`,
        readFileSync(new URL(file, import.meta.url), "utf-8"),
      );
    }
    for (const dependency of ["better-result", "valibot", "@stll/sha256/bun"]) {
      const entry = import.meta.resolve(dependency);
      const packageName = dependency.startsWith("@")
        ? dependency.split("/").slice(0, 2).join("/")
        : dependency;
      const directoryName = path.basename(packageName);
      let directory = path.dirname(fileURLToPath(entry));
      while (path.basename(directory) !== directoryName) {
        const parent = path.dirname(directory);
        if (parent === directory) {
          panic(`Fixture dependency directory not found: ${dependency}`);
        }
        directory = parent;
      }
      const destination = path.join(root, "node_modules", packageName);
      mkdirSync(path.dirname(destination), { recursive: true });
      symlinkSync(directory, destination);
    }
    for (const file of [
      "scripts/prepare-mcp-apps.ts",
      "apps/api/scripts/generate-capability-runtime.ts",
    ]) {
      write(
        file,
        'process.stderr.write("fixture producer invoked\\n"); process.exit(0);',
      );
    }
    write(
      "apps/api/scripts/export-capability-catalog.ts",
      'import { mkdirSync, writeFileSync } from "node:fs"; mkdirSync("packages/cli/capabilities", { recursive: true }); writeFileSync("packages/cli/capabilities/widgets.list.json", JSON.stringify({ id: "widgets.list" })); process.stderr.write("fixture catalog generated\\n");',
    );
    write(
      "scripts/capability-catalog-freshness.ts",
      'if (!process.argv.includes("--export")) process.exit(82); const exported = Bun.spawnSync([process.execPath, "apps/api/scripts/export-capability-catalog.ts", "--catalog-only"], { stderr: "inherit" }); process.stderr.write("fixture catalog stamped\\n"); process.exit(exported.exitCode);',
    );
    write(
      "packages/cli/scripts/codegen.ts",
      'process.stderr.write("fixture generator invoked"); process.exit(81);',
    );
    write(
      ".cache/ci-generated-sources/manifest.json",
      JSON.stringify(manifest),
    );
    const env = {
      ...process.env,
      CI_GENERATED_SOURCES_MANIFEST: preparedManifestPath(root),
    };
    const prepared = Bun.spawnSync(
      [process.execPath, "packages/scripts/src/prepare-cli-runtime.ts"],
      { cwd: root, env },
    );
    expect(prepared.exitCode, prepared.stderr.toString()).toBe(0);
    expect(prepared.stderr.toString()).toContain(
      "fixture catalog generated\nfixture catalog stamped",
    );
    expect(
      JSON.parse(
        readFileSync(
          path.join(root, "packages/cli/capabilities/widgets.list.json"),
          "utf-8",
        ),
      ),
    ).toEqual({ id: "widgets.list" });
    expect(prepared.stderr.toString()).not.toContain(
      "fixture producer invoked",
    );
    expect(prepared.stderr.toString()).not.toContain(
      "fixture generator invoked",
    );
    const ordinaryEnv = { ...process.env };
    delete ordinaryEnv["CI_GENERATED_SOURCES_MANIFEST"];
    const ordinary = Bun.spawnSync(
      [process.execPath, "packages/scripts/src/prepare-cli-runtime.ts"],
      { cwd: root, env: ordinaryEnv },
    );
    expect(ordinary.exitCode).toBe(81);
    expect(ordinary.stderr.toString()).toContain("fixture generator invoked");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("source and toolchain changes invalidate prepared sources while output writes do not", () => {
  const { root, manifest, write } = fixture();
  try {
    for (const [field, value] of Object.entries({
      sourceSha: "0".repeat(40),
      inputHash: "0".repeat(64),
      bunVersion: "different",
      compilerVersion: "different",
    })) {
      const mutation = { ...manifest, [field]: value };
      expect(() => validatePreparedManifest({ root, raw: mutation })).toThrow(
        "does not match this source and toolchain",
      );
    }
    write("input.ts", "export const input = 2;\n");
    expect(generatedInputIdentity(root).inputHash).not.toBe(manifest.inputHash);
    expect(() => validatePreparedManifest({ root, raw: manifest })).toThrow(
      "does not match this source and toolchain",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("restore validates the whole artifact before any writes and restores every output", () => {
  const { root, manifest, write } = fixture();
  const source = path.join(root, "artifact");
  try {
    mkdirSync(source);
    writeFileSync(path.join(source, "manifest.json"), JSON.stringify(manifest));
    for (const file of Object.keys(manifest.files)) {
      write(
        `artifact/files/${file}`,
        readFileSync(path.join(root, file), "utf-8"),
      );
      write(file, "before restore");
    }
    for (const file of Object.keys(manifest.files)) {
      const original = readFileSync(path.join(source, "files", file), "utf-8");
      write(`artifact/files/${file}`, "incomplete artifact");
      expect(() => restorePreparedGeneratedSources(root, source)).toThrow(
        file === "apps/api/src/mcp/generated/capability-dispatch.ts"
          ? "incomplete output inventory"
          : `Generated source artifact differs: ${file}`,
      );
      for (const output of Object.keys(manifest.files)) {
        expect(readFileSync(path.join(root, output), "utf-8")).toBe(
          "before restore",
        );
      }
      write(`artifact/files/${file}`, original);
    }
    restorePreparedGeneratedSources(root, source);
    expect(
      verifyPreparedGeneratedFiles(
        root,
        JSON.parse(readFileSync(preparedManifestPath(root), "utf-8")),
      ),
    ).toEqual(manifest);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a clean checkout restores every dispatch module with its capability shard", () => {
  const { root, manifest, write } = fixture();
  const source = path.join(root, "artifact");
  const outputs = ciGeneratedFiles(root);
  const module =
    "apps/api/src/mcp/generated/capability-dispatch/fixture.read.ts";
  const shard = "packages/cli/capabilities/fixture.read.json";
  try {
    expect(outputs).toContain(module);
    expect(outputs).toContain(shard);
    write("artifact/manifest.json", JSON.stringify(manifest));
    // The artifact carries every manifest file, generated-directory files
    // (such as the Tailwind class cache) included.
    for (const file of Object.keys(manifest.files)) {
      write(
        `artifact/files/${file}`,
        readFileSync(path.join(root, file), "utf-8"),
      );
      rmSync(path.join(root, file));
    }
    expect(ciGeneratedFiles(root)).not.toContain(module);
    const escaped = {
      ...manifest,
      files: Object.fromEntries(
        Object.entries(manifest.files).map(([file, hash]) => [
          file === module ? "../outside.ts" : file,
          hash,
        ]),
      ),
    };
    write("artifact/manifest.json", JSON.stringify(escaped));
    expect(() => restorePreparedGeneratedSources(root, source)).toThrow(
      "incomplete output inventory",
    );
    expect(() => readFileSync(path.join(root, module))).toThrow("ENOENT");
    write("artifact/manifest.json", JSON.stringify(manifest));
    restorePreparedGeneratedSources(root, source);
    expect(ciGeneratedFiles(root)).toEqual(outputs);
    expect(verifyPreparedGeneratedFiles(root, manifest)).toEqual(manifest);
    expect(readFileSync(path.join(root, module), "utf-8")).toBe(
      `prepared:${module}\n`,
    );
    expect(readFileSync(path.join(root, shard), "utf-8")).toBe(
      `prepared:${shard}\n`,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("regeneration keeps its concrete file diff after a verified handoff is cleared", () => {
  const { root, manifest, write } = fixture();
  try {
    write(
      ".cache/ci-generated-sources/manifest.json",
      JSON.stringify(manifest),
    );
    state.setEnv("CI_GENERATED_SOURCES_MANIFEST", preparedManifestPath(root));
    expect(hasPreparedGeneratedSources(root)).toBe(true);
    write("input.ts", "export const input = 2;\n");
    expect(() => hasPreparedGeneratedSources(root)).toThrow(
      "Generated source artifact does not match this source and toolchain",
    );
    state.deleteEnv("CI_GENERATED_SOURCES_MANIFEST");
    expect(hasPreparedGeneratedSources(root)).toBe(false);
    state.setEnv("CI_GENERATED_SOURCES_MANIFEST", "");
    expect(hasPreparedGeneratedSources(root)).toBe(false);
    const drift = Bun.spawnSync(
      ["git", "diff", "--exit-code", "--", "input.ts"],
      { cwd: root },
    );
    expect(drift.exitCode).toBe(1);
    expect(drift.stdout.toString()).toContain(
      "diff --git a/input.ts b/input.ts",
    );
    expect(drift.stdout.toString()).toContain("+export const input = 2;");
    expect(drift.stderr.toString()).not.toContain("artifact");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// It never reads CI_GENERATED_SOURCES_MANIFEST, so a regeneration guard that
// cleared the handoff cannot hide the producer's printout.
test("a prepared file is offered only for the recorded inputs and bytes", () => {
  const { root, manifest, write } = fixture();
  const [file] = ciGeneratedFiles(root);
  if (file === undefined) {
    panic("Fixture has no generated outputs");
  }
  try {
    // No manifest on disk.
    expect(preparedGeneratedFile(root, file)).toBeUndefined();
    write(
      ".cache/ci-generated-sources/manifest.json",
      JSON.stringify(manifest),
    );
    expect(
      Buffer.from(preparedGeneratedFile(root, file) ?? []).toString("utf-8"),
    ).toBe(`prepared:${file}\n`);
    // A file the manifest does not name.
    expect(preparedGeneratedFile(root, "input.ts")).toBeUndefined();
    // Bytes on disk no longer those the producer recorded.
    write(file, "rewritten\n");
    expect(preparedGeneratedFile(root, file)).toBeUndefined();
    if (file !== "apps/api/src/mcp/generated/capability-dispatch.ts") {
      write(file, `prepared:${file}\n`);
    }
    expect(preparedGeneratedFile(root, file)).toBeDefined();
    // Source inputs changed since the producer ran.
    write("input.ts", "export const input = 2;\n");
    expect(preparedGeneratedFile(root, file)).toBeUndefined();
    write("input.ts", "export const input = 1;\n");
    // A malformed manifest offers nothing rather than failing.
    write(".cache/ci-generated-sources/manifest.json", "{");
    expect(preparedGeneratedFile(root, file)).toBeUndefined();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("configured preparation fails closed and an ordinary checkout generates locally", () => {
  const { root, manifest, write } = fixture();
  try {
    state.deleteEnv("CI_GENERATED_SOURCES_MANIFEST");
    expect(hasPreparedGeneratedSources(root)).toBe(false);
    state.setEnv(
      "CI_GENERATED_SOURCES_MANIFEST",
      path.join(root, "other.json"),
    );
    expect(() => hasPreparedGeneratedSources(root)).toThrow(
      "must belong to this checkout",
    );
    state.setEnv("CI_GENERATED_SOURCES_MANIFEST", preparedManifestPath(root));
    expect(() => hasPreparedGeneratedSources(root)).toThrow("ENOENT");
    write(
      ".cache/ci-generated-sources/manifest.json",
      JSON.stringify(manifest),
    );
    expect(hasPreparedGeneratedSources(root)).toBe(true);
    const output =
      ciGeneratedFiles(root).at(0) ??
      panic("Generated output inventory is empty");
    write(output, "changed output");
    expect(() => hasPreparedGeneratedSources(root)).toThrow(
      "Prepared generated source differs",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a generated directory travels by file name and bytes and is required", () => {
  const { root, manifest, write } = fixture();
  const source = path.join(root, "artifact");
  try {
    const withFiles = (files: Record<string, string>) => ({
      ...manifest,
      files,
    });
    const { [TAILWIND_SNAPSHOT]: snapshotHash, ...withoutCache } =
      manifest.files;
    expect(snapshotHash).toBe(generatedFileHash("{}\n"));
    expect(() =>
      validatePreparedManifest({ root, raw: withFiles(withoutCache) }),
    ).toThrow("incomplete output inventory");
    for (const name of [
      `${TAILWIND_CLASS_CACHE.directory}/../input.ts`,
      `${TAILWIND_CLASS_CACHE.directory}/notes.txt`,
      `${TAILWIND_CLASS_CACHE.directory}/${"a".repeat(32)}.json.lock`,
      `other/${"a".repeat(32)}.json`,
    ]) {
      expect(
        () =>
          validatePreparedManifest({
            root,
            raw: withFiles({
              ...manifest.files,
              [name]: generatedFileHash("{}"),
            }),
          }),
        name,
      ).toThrow("incomplete output inventory");
    }
    mkdirSync(source);
    writeFileSync(path.join(source, "manifest.json"), JSON.stringify(manifest));
    for (const file of Object.keys(manifest.files)) {
      write(
        `artifact/files/${file}`,
        readFileSync(path.join(root, file), "utf-8"),
      );
    }
    // An earlier generation's file, and a restore that replaces the directory.
    const earlier = `${TAILWIND_CLASS_CACHE.directory}/${"c".repeat(32)}.json`;
    write(earlier, "{}\n");
    rmSync(path.join(root, TAILWIND_SNAPSHOT));
    restorePreparedGeneratedSources(root, source);
    expect(readFileSync(path.join(root, TAILWIND_SNAPSHOT), "utf-8")).toBe(
      "{}\n",
    );
    expect(existsSync(path.join(root, earlier))).toBe(false);
    state.setEnv("CI_GENERATED_SOURCES_MANIFEST", preparedManifestPath(root));
    expect(
      hasPreparedGeneratedDirectory(root, TAILWIND_CLASS_CACHE.directory),
    ).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a prepared generated directory is reused only with the producer's exact files", () => {
  const { root, manifest, write } = fixture();
  try {
    state.deleteEnv("CI_GENERATED_SOURCES_MANIFEST");
    expect(
      hasPreparedGeneratedDirectory(root, TAILWIND_CLASS_CACHE.directory),
    ).toBe(false);
    write(
      ".cache/ci-generated-sources/manifest.json",
      JSON.stringify(manifest),
    );
    state.setEnv("CI_GENERATED_SOURCES_MANIFEST", preparedManifestPath(root));
    expect(
      hasPreparedGeneratedDirectory(root, TAILWIND_CLASS_CACHE.directory),
    ).toBe(true);
    write(TAILWIND_SNAPSHOT, "{ }\n");
    expect(() =>
      hasPreparedGeneratedDirectory(root, TAILWIND_CLASS_CACHE.directory),
    ).toThrow(`Prepared generated source differs: ${TAILWIND_SNAPSHOT}`);
    write(TAILWIND_SNAPSHOT, "{}\n");
    const extra = `${TAILWIND_CLASS_CACHE.directory}/${"b".repeat(32)}.decl-0f.json`;
    write(extra, "{}\n");
    expect(() =>
      hasPreparedGeneratedDirectory(root, TAILWIND_CLASS_CACHE.directory),
    ).toThrow(`Prepared generated source differs: ${extra}`);
    rmSync(path.join(root, extra));
    // Files the cache never holds, such as the writer lock, are not outputs.
    write(`${TAILWIND_CLASS_CACHE.directory}/notes.txt`, "unrelated\n");
    expect(
      hasPreparedGeneratedDirectory(root, TAILWIND_CLASS_CACHE.directory),
    ).toBe(true);
    rmSync(path.join(root, TAILWIND_SNAPSHOT));
    expect(() =>
      hasPreparedGeneratedDirectory(root, TAILWIND_CLASS_CACHE.directory),
    ).toThrow(`Prepared generated source differs: ${TAILWIND_SNAPSHOT}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("API runtime generation works with only packaged sources and rejects a root-script import mutation", () => {
  const root = realpathSync(
    mkdtempSync(path.join(tmpdir(), "packaged-runtime-")),
  );
  const write = (file: string, source: string) => {
    const destination = path.join(root, file);
    mkdirSync(path.dirname(destination), { recursive: true });
    writeFileSync(destination, source);
  };
  try {
    for (const file of [
      "apps/api/scripts/generate-capability-runtime.ts",
      "packages/cli/src/capability-catalog-data.ts",
      "packages/scripts/src/prepared-generated-sources.ts",
      "packages/scripts/src/generated-input-identity.ts",
      "packages/scripts/src/git-tracked-paths.ts",
      "packages/scripts/src/generated-files.ts",
      "packages/scripts/src/generated-file-inventory.ts",
      "packages/scripts/src/generated-output-cache.ts",
      "packages/scripts/src/generation-lock.ts",
    ]) {
      write(
        file,
        readFileSync(new URL(`../../../${file}`, import.meta.url), "utf-8"),
      );
    }
    symlinkSync(
      fileURLToPath(new URL("../../../node_modules", import.meta.url)),
      path.join(root, "node_modules"),
    );
    write(
      "generate.ts",
      `import { hasPreparedGeneratedSources } from "./packages/scripts/src/prepared-generated-sources";
import { writeCapabilityRuntime } from "./apps/api/scripts/lib/write-capability-runtime";
const root = new URL("./", import.meta.url);
if (hasPreparedGeneratedSources(Bun.fileURLToPath(root))) throw new TypeError("Fixture must generate its runtime");
await writeCapabilityRuntime([{ id: "widgets.list", featureId: "fixture-feature" }], root);
process.exit(0);\n`,
    );
    symlinkSync(
      fileURLToPath(new URL("../../../apps/api/scripts/lib", import.meta.url)),
      path.join(root, "apps/api/scripts/lib"),
    );
    write("apps/api/src/handlers/widgets/list.ts", "export default {};\n");
    const env = Object.fromEntries(
      Object.entries(process.env).filter(
        ([key]) => key !== "CI_GENERATED_SOURCES_MANIFEST",
      ),
    );
    const run = () =>
      Bun.spawnSync([process.execPath, "generate.ts"], { cwd: root, env });
    const generated = run();
    expect(generated.exitCode, generated.stderr.toString()).toBe(0);
    expect(
      readFileSync(
        path.join(root, "apps/api/src/mcp/generated/capability-catalog.ts"),
        "utf-8",
      ),
    ).toContain('"id":"widgets.list"');
    expect(
      readFileSync(
        path.join(root, "apps/api/src/mcp/generated/capability-dispatch.ts"),
        "utf-8",
      ),
    ).toContain("widgets.list");
    expect(
      ciGeneratedFiles(root).filter((file) =>
        file.startsWith("apps/api/src/mcp/generated/capability-dispatch/"),
      ),
    ).toEqual([
      "apps/api/src/mcp/generated/capability-dispatch/widgets.list.ts",
    ]);
    expect(
      readFileSync(
        path.join(
          root,
          "apps/api/src/mcp/generated/capability-feature-bindings.ts",
        ),
        "utf-8",
      ),
    ).toContain('["widgets.list", "fixture-feature"]');
    const owner = "packages/scripts/src/prepared-generated-sources.ts";
    const source = readFileSync(path.join(root, owner), "utf-8");
    const mutated = source.replace(
      'from "./generated-file-inventory"',
      'from "../../../scripts/generated-files"',
    );
    expect(mutated).not.toBe(source);
    write(owner, mutated);
    const broken = run();
    expect(broken.exitCode).not.toBe(0);
    expect(broken.stderr.toString()).toContain(
      "Cannot find module '../../../scripts/generated-files'",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// A gitlink hashes its mode and object id, a symlink its target, anything
// else its contents.
const treeEntryBytes = (entry: string, separator: number, absolute: string) => {
  if (entry.startsWith("160000 ")) {
    return entry.slice(0, separator);
  }
  return lstatSync(absolute).isSymbolicLink()
    ? readlinkSync(absolute)
    : readFileSync(absolute);
};

test("prepared input identities retain tracked directory, symlink and byte framing", () => {
  const { root, write } = fixture();
  try {
    write("nested/Článek.ts", 'export const title = "Příliš žluťoučký kůň";\n');
    write("empty.txt", "");
    writeFileSync(
      path.join(root, "binary.dat"),
      new Uint8Array([255, 0, 128, 13, 10]),
    );
    symlinkSync("nested/Článek.ts", path.join(root, "link.ts"));
    expect(
      Bun.spawnSync(
        ["git", "add", "nested", "empty.txt", "binary.dat", "link.ts"],
        { cwd: root },
      ).exitCode,
    ).toBe(0);
    expect(
      Bun.spawnSync(
        [
          "git",
          "update-index",
          "--add",
          "--cacheinfo",
          "160000",
          "a".repeat(40),
          "submodule",
        ],
        { cwd: root },
      ).exitCode,
    ).toBe(0);
    const inventory = stagedEntries(root);
    expect(inventory.map((entry) => entry.path)).toContain("submodule");
    const oracle = createSha256().update(
      JSON.stringify({
        bun: Bun.version,
        compiler:
          "typescript6@test-compiler tsrs@test-tsrs oxc-parser@test-oxc",
      }),
    );
    const generated = new Set<string>(ciGeneratedFiles(root));
    for (const { record: entry } of inventory) {
      const separator = entry.indexOf("\t");
      expect(separator).toBeGreaterThan(0);
      const file = entry.slice(separator + 1);
      if (generated.has(file)) {
        continue;
      }
      const absolute = path.join(root, file);
      const bytes = treeEntryBytes(entry, separator, absolute);
      oracle.update(
        JSON.stringify([entry.slice(0, 6), file, nodeSha256Hex(bytes)]),
      );
    }
    expect(generatedInputIdentity(root).inputHash).toBe(oracle.digest("hex"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("preparation preserves tracked input identity while producing ignored compiler configs", () => {
  const { root, manifest, write } = fixture();
  try {
    for (const file of ciGeneratedFiles(root)) {
      write(file, `new generated bytes:${file}`);
    }
    expect(() => requireUnchangedGeneratedInputs(root, manifest)).not.toThrow();
    write("input.ts", "changed by generator");
    expect(() => requireUnchangedGeneratedInputs(root, manifest)).toThrow(
      "Generation changed tracked source inputs",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// A job that produces and then consumes names the manifest for every step,
// the producer's too, before the producer has written it.
test("a producer's generators never verify a manifest the producer has not written", () => {
  const { root } = fixture();
  const module = fileURLToPath(
    new URL("prepared-generated-sources.ts", import.meta.url),
  );
  const generator = (env: Record<string, string | undefined>) =>
    Bun.spawnSync(
      [
        process.execPath,
        "-e",
        `const { hasPreparedGeneratedSources } = await import(${JSON.stringify(module)});` +
          `process.stdout.write(String(hasPreparedGeneratedSources(${JSON.stringify(root)})));`,
      ],
      { cwd: root, env },
    );
  try {
    state.setEnv(PREPARED_MANIFEST_ENV, preparedManifestPath(root));
    const consumer = generator(process.env);
    expect(consumer.exitCode).not.toBe(0);
    expect(consumer.stderr.toString()).toContain("ENOENT");

    const producer = generator(producerEnvironment(process.env));
    expect(producer.stderr.toString()).toBe("");
    expect(producer.exitCode).toBe(0);
    expect(producer.stdout.toString()).toBe("false");
    expect(producerEnvironment(process.env)).not.toHaveProperty(
      PREPARED_MANIFEST_ENV,
    );
    expect(process.env[PREPARED_MANIFEST_ENV]).toBe(preparedManifestPath(root));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
