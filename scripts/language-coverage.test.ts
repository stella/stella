import { expect, test } from "bun:test";
import path from "node:path";
import * as v from "valibot";

import { trackedPaths } from "../packages/scripts/src/git-tracked-paths";

const root = path.resolve(import.meta.dir, "..");

// Each source family names its checks and its dependency owner. Narrow
// exceptions for manifests live below, so a new workspace cannot silently
// inherit an unrelated updater merely by using a familiar extension.
const sources = [
  ["ts tsx mts js mjs cjs", "Bun check, lint and format", "Bun workspaces"],
  ["css astro", "Stylelint and astro check", "Bun workspaces"],
  ["rs", "rustfmt and Clippy", "Cargo and PDF refresh"],
  ["swift podspec", "SwiftLint, SwiftFormat and Xcode", "Expo via Bun"],
  ["kt gradle", "Android module builds (#12842)", "Gradle (#12843)"],
  ["py", "Ruff and ty (#12821)", "uv, upstream pins and DMG (#12844)"],
  ["sql", "Squawk and migration checks", "PostgreSQL container"],
  ["sh", "ShellCheck and shfmt (#12852)", "CI tools"],
  ["ps1", "Windows smoke tests (#12824)", "Windows runner"],
  ["c", "Document worker build", "API container"],
  ["cpp", "Phone bundle start check", "Hermes via React Native"],
  ["nsh", "NSIS packaging", "Desktop toolchain"],
  ["typ", "Invoice rendering tests", "Typst via Bun"],
  ["jq", "Workflow checks", "CI runner"],
  ["yml yaml Dockerfile", "Workflow and image checks", "Actions and Docker"],
] as const;
const formats = new Set(sources.flatMap(([ext]) => ext.split(" ")));
// New data formats also require an explicit classification. This catches
// unfamiliar source extensions without guessing the language from contents.
const data = new Set(
  `
  LICENSE bmp cfb conf csv der doc dockerignore docx editorconfig eml entitlements
  example fixture gitattributes gitignore gitkeep gitmodules gz heic html icc icns
  ico in jpg json lock md mdx node-version npmrc ofd p7s parquet patch pdf pem pgm
  plist png pptx production pst ref rst rtf sha256 sig snap sqlfluff svg swiftformat
  toml tsv ttf txt wasm wav webp woff2 wsdl xcstrings xhtml xlsx xml xsd yjs zip
`
    .trim()
    .split(/\s+/u),
);
const named = new Set([
  "CODEOWNERS",
  "LICENSE",
  "LICENSE_CMAP",
  "LICENSE_DARKLINE",
  "LICENSE_DEJAVU",
  "LICENSE_FOXIT",
  "MAINTAINERS",
  "NOTICE",
  "SHA256SUMS",
  "THIRD_PARTY_NOTICES",
  "VERSION",
  ".ai/shared",
  "packages/template-packs/content",
  "apps/api/docker/collab",
]);

const updates = v.parse(
  v.object({
    updates: v.array(
      v.object({
        "package-ecosystem": v.string(),
        directory: v.optional(v.string()),
        directories: v.optional(v.array(v.string())),
      }),
    ),
  }),
  Bun.YAML.parse(
    await Bun.file(path.join(root, ".github/dependabot.yml")).text(),
  ),
).updates;

const watched = (ecosystem: string, dir: string) =>
  updates.some(
    (update) =>
      update["package-ecosystem"] === ecosystem &&
      [
        ...(update.directories ?? []),
        ...(update.directory ? [update.directory] : []),
      ].some((pattern) => new Bun.Glob(pattern).match(dir)),
  );

function covered(file: string) {
  const name = path.posix.basename(file);
  const dir = path.posix.dirname(`/${file}`);
  const extension = name.slice(name.lastIndexOf(".") + 1);
  if (name === "package.json") {
    return (
      watched("bun", dir) ||
      (/^\/(?:apps|packages)\/[^/]+$/u.test(dir) && watched("bun", "/"))
    );
  }
  if (name === "Cargo.toml" || name === "Cargo.lock") {
    if (
      dir === "/packages/pdf-engine" ||
      dir === "/packages/pdf-engine/editor"
    ) {
      // Both manifests refer to extracted sources unavailable to Dependabot.
      return true;
    }
    const owner = /^\/apps\/desktop\/src-tauri\/crates\/[^/]+$/u.test(dir)
      ? "/apps/desktop/src-tauri"
      : dir;
    return watched("cargo", owner);
  }
  if (name === "bun.lock") {
    return watched("bun", dir);
  }
  if (name === "pyproject.toml" || name === "uv.lock") {
    return watched("uv", dir);
  }
  if (/^requirements.*\.(?:in|txt)$/u.test(name)) {
    return dir === "/apps/desktop/dmg" || watched("pip", dir);
  }
  if (extension === "lock") {
    return file === "packages/deadlines/scripts/export-holidays.py.lock";
  }
  if (extension === "gradle") {
    return (
      /^apps\/mobile\/modules\/(?:keyboard-dictation|document-files|document-scanner|device-privacy)\/android\/build\.gradle$/u.test(
        file,
      ) || watched("gradle", dir)
    );
  }
  if (extension === "podspec") {
    return /^apps\/mobile\/modules\/[^/]+\/ios\//u.test(file);
  }
  if (
    /^(?:composer\.json|deno\.json|package-lock\.json|global\.json|vcpkg\.json|gradle\.properties|.*\.versions\.toml|.*\.gemspec|pipfile|pubspec\.yaml|environment\.yml|renv\.lock|setup\.py|.*\.cabal)$/iu.test(
      name,
    )
  ) {
    return false;
  }
  return (
    formats.has(extension) ||
    data.has(extension) ||
    named.has(file) ||
    named.has(name)
  );
}

test("every tracked format and dependency manifest has a check and update owner", () => {
  expect(trackedPaths(root).filter((file) => !covered(file))).toEqual([]);
});

test("unknown sources and nested manifests require an explicit decision", () => {
  for (const file of [
    "apps/api/new.go",
    "Gemfile",
    "tools/example/package.json",
    "packages/a/private/Cargo.toml",
    "apps/new/requirements.txt",
    "tools/composer.json",
    "apps/web/yarn.lock",
  ]) {
    expect(covered(file), file).toBe(false);
  }
});
