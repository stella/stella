// Vendored from ultracite 7.12.0 (MIT).
import type { LintConfig } from "../lint-config.ts";

// oxlint.config.ts re-applies `env` at the root.
declare const config: LintConfig & { env: NonNullable<LintConfig["env"]> };

export default config;
