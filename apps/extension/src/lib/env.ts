declare const __STELLA_BUILD_MODE__: string | undefined;
declare const __STELLA_EXTENSION_ORIGINS__: string | undefined;

const readRawStellaOrigins = (): string | undefined => {
  if (typeof __STELLA_EXTENSION_ORIGINS__ === "string") {
    return __STELLA_EXTENSION_ORIGINS__;
  }
  if (typeof process !== "undefined") {
    return process.env["STELLA_EXTENSION_ORIGINS"];
  }
  return undefined;
};

/**
 * Build-time `STELLA_EXTENSION_ORIGINS`; parsed and validated in
 * trusted-origin.ts. Outside a Bun bundle (tests, manifest checks), reads
 * the process environment directly.
 */
export const rawStellaOrigins: string | undefined = readRawStellaOrigins();

/**
 * Extension build mode: `production` for release builds, `staging` for
 * `build:staging`, `development` for `dev` and `build:dev`, `e2e` for the
 * Playwright build. Unset outside a build so tests and scripts never trust
 * loopback or staging origins by accident.
 */
export const buildMode: string | undefined =
  typeof __STELLA_BUILD_MODE__ === "string" ? __STELLA_BUILD_MODE__ : undefined;
