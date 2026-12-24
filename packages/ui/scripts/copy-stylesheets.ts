// Copies the package's stylesheets into the build at their path under `src`, so
// a relative `@import` in the exported theme resolves there as it does here.
// Fixtures stay out, as they do in scripts/build-ui-library.ts.

import path from "node:path";

const PACKAGE_ROOT = path.resolve(import.meta.dirname, "..");
const SOURCE_ROOT = path.join(PACKAGE_ROOT, "src");
const FIXTURE_PATH = /(?:^|\/)fixtures\//u;

export const copyStylesheets = async (outputRoot: string): Promise<void> => {
  const stylesheets = [
    ...new Bun.Glob("**/*.css").scanSync({ cwd: SOURCE_ROOT, onlyFiles: true }),
  ].filter((file) => !FIXTURE_PATH.test(file));
  await Promise.all(
    stylesheets.map(async (file) => {
      await Bun.write(
        path.join(outputRoot, file),
        Bun.file(path.join(SOURCE_ROOT, file)),
      );
    }),
  );
};

if (import.meta.main) {
  await copyStylesheets(path.join(PACKAGE_ROOT, "dist"));
}
