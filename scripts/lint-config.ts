import type { LibraryOptions } from "@stll/oxlint-config";

// Bun reads the same config shape as the shared library presets. The application
// also composes presets and supplies plugin-specific settings.
export type LintScope = NonNullable<LibraryOptions["overrides"]>[number];
export type LintRules = NonNullable<LibraryOptions["rules"]>;
export type LintPlugin = NonNullable<LibraryOptions["jsPlugins"]>[number];
export type LintConfig = Omit<LibraryOptions, "react"> & {
  extends?: LintConfig[];
  env?: LintScope["env"];
  categories?: Record<string, LintRules[string]>;
  settings?: Record<string, unknown> & { tailwindcss?: unknown };
};
