import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

// The workspace packages a registry consumer can install: every `packages/*`
// manifest without `private: true`. Such a package cannot depend on a private
// one (`@stll/api-contract` among them), so a guard that answers "import it
// from the private owner" exempts these and counts nothing it cannot fix.
// Apps deploy rather than publish, so they are never listed.
const ROOT = path.resolve(import.meta.dirname, "..");

const isPrivateManifest = (manifest: unknown): boolean =>
  typeof manifest === "object" &&
  manifest !== null &&
  "private" in manifest &&
  manifest.private === true;

export const PUBLISHED_PACKAGE_DIRS: readonly string[] = readdirSync(
  path.join(ROOT, "packages"),
  { withFileTypes: true },
).flatMap(({ name }) => {
  const manifest = path.join(ROOT, "packages", name, "package.json");
  return existsSync(manifest) &&
    !isPrivateManifest(JSON.parse(readFileSync(manifest, "utf-8")))
    ? [`packages/${name}`]
    : [];
});

export const isPublishedPackageFile = (file: string): boolean =>
  PUBLISHED_PACKAGE_DIRS.some((dir) => file.startsWith(`${dir}/`));
