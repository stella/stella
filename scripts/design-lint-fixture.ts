import { symlink } from "node:fs/promises";
import path from "node:path";

// The config must discover the fixture root from its own modules. Re-exporting
// the checkout's config would anchor all overrides to the checkout instead.
export const installDesignLintFixture = async (directory: string) => {
  const root = path.resolve(import.meta.dirname, "..");
  for (const file of [
    "lint/design/oxlint.config.ts",
    "lint/scopes.ts",
    "scripts/lint-command.ts",
  ]) {
    await Bun.write(
      path.join(directory, file),
      Bun.file(path.join(root, file)),
    );
  }
  for (const file of [
    ".oxlint-plugins",
    "node_modules",
    "oxlint.config.ts",
    "scripts/design-lint-policy.ts",
    "scripts/oxlint-presets",
  ]) {
    await symlink(path.join(root, file), path.join(directory, file));
  }
};
