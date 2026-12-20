import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

// Directory listings discover TypeScript sources and package manifests only.
export const CI_MARKDOWN_READER_INPUTS_READDIR_PUBLIC_SITE_LINK_SCOPE = [];

const ROOT = path.resolve(import.meta.dirname, "..");

// A package whose `src` holds no TypeScript has nothing to lint: a glob for
// it would match no file.
const hasTypeScriptSource = (directory: string): boolean => {
  const source = path.join(ROOT, "packages", directory, "src");
  return (
    existsSync(source) &&
    readdirSync(source, { recursive: true }).some(
      (file) => typeof file === "string" && /\.tsx?$/u.test(file),
    )
  );
};

const isPrivatePackage = (directory: string): boolean => {
  const manifest = path.join(ROOT, "packages", directory, "package.json");
  if (!existsSync(manifest) || !hasTypeScriptSource(directory)) {
    return false;
  }
  const parsed: unknown = JSON.parse(readFileSync(manifest, "utf-8"));
  return (
    typeof parsed === "object" &&
    parsed !== null &&
    "private" in parsed &&
    parsed.private === true
  );
};

// Product source that can import the public-site owner
// (`@stll/api-contract/public-site`, a private package): every app but the
// site itself, and every private package. A published package depends only on
// published packages, so it cannot import the owner and is out of scope.
const publicSiteLinkFiles = () => {
  const files = ["apps/*/src/**/*.{ts,tsx}"];
  for (const directory of readdirSync(path.join(ROOT, "packages"))) {
    if (isPrivatePackage(directory)) {
      files.push(`packages/${directory}/src/**/*.{ts,tsx}`);
    }
  }
  return files;
};

export const PUBLIC_SITE_LINK_FILES = publicSiteLinkFiles();

export const PUBLIC_SITE_LINK_EXCLUDES = [
  "apps/landing/**",
  "**/*.{test,spec}.{ts,tsx}",
  "**/__tests__/**",
  "**/*.fixtures.ts",
  "**/fixtures/**",
];
