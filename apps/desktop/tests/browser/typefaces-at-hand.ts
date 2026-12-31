import type { BrowserContext } from "@playwright/test";
import { panic } from "better-result";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const TYPEFACE_DIRECTORY = path.resolve(
  import.meta.dirname,
  "../../../../packages/brand/src/fonts",
);

/** The module the dev server makes of the rules that name the files. */
export const isTypefaceRules = (pathname: string) =>
  pathname.endsWith("/packages/brand/src/fonts/fonts.css");

/** Global setup reads the rules once and leaves them here for every worker. */
export const TYPEFACE_RULES_ENV = "STELLA_TEST_TYPEFACE_RULES";

const files = new Map(
  readdirSync(TYPEFACE_DIRECTORY)
    .filter((file) => file.endsWith(".woff2"))
    .map((file) => [file, readFileSync(path.join(TYPEFACE_DIRECTORY, file))]),
);

/**
 * Answers a window's requests for its typefaces from memory. The shipped app
 * has the files at hand and gives them a second; the dev server, which serves
 * every window of the suite, can take longer to come to them. A page's own
 * routes go first, so a test can still keep the files away.
 */
export const keepTypefacesAtHand = async (context: BrowserContext) => {
  const rules =
    process.env[TYPEFACE_RULES_ENV] ??
    panic("The desktop suite's setup did not read the typeface rules");
  await context.route(
    ({ pathname }) => isTypefaceRules(pathname),
    async (route) => {
      await route.fulfill({ body: rules, contentType: "text/javascript" });
    },
  );
  await context.route(
    ({ pathname }) => files.has(path.posix.basename(pathname)),
    async (route) => {
      const { pathname } = new URL(route.request().url());
      const body =
        files.get(path.posix.basename(pathname)) ??
        panic(`No typeface file for ${pathname}`);
      await route.fulfill({ body, contentType: "font/woff2" });
    },
  );
};
