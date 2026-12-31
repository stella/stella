import type { BrowserContext } from "@playwright/test";
import { panic } from "better-result";
import { readFileSync } from "node:fs";
import path from "node:path";

const TYPEFACE_DIRECTORY = path.resolve(
  import.meta.dirname,
  "../../../../packages/brand/src/fonts",
);
const RULES = "fonts.css";

/** Where a window asks for its typefaces: the files, and the module the dev
 *  server makes of the rules that name them. A pattern, not a function, so
 *  the browser itself lets every other request pass. */
export const TYPEFACE_ADDRESS =
  /\/packages\/brand\/src\/fonts\/(?<file>fonts\.css|[^/?]+\.woff2)(?:\?.*)?$/u;

const typefaceFile = (address: string) =>
  TYPEFACE_ADDRESS.exec(address)?.groups?.["file"];

export const isTypefaceRules = (address: string) =>
  typefaceFile(address) === RULES;

/** Global setup reads the rules once and leaves them here for every worker. */
export const TYPEFACE_RULES_ENV = "STELLA_TEST_TYPEFACE_RULES";

const files = new Map<string, Buffer>();

const readTypeface = (file: string) => {
  const body =
    files.get(file) ?? readFileSync(path.join(TYPEFACE_DIRECTORY, file));
  files.set(file, body);
  return body;
};

/**
 * Answers a window's requests for its typefaces from memory. The shipped app
 * has the files at hand and gives them a second; the dev server, which serves
 * every window of the suite, can take longer to come to them. A page's own
 * routes go first, so a test can still keep the files away; one that lets a
 * request pass does so with `fallback`, since `continue` goes to the server.
 */
export const keepTypefacesAtHand = async (context: BrowserContext) => {
  const rules =
    process.env[TYPEFACE_RULES_ENV] ??
    panic("The desktop suite's setup did not read the typeface rules");
  await context.route(TYPEFACE_ADDRESS, async (route) => {
    const file =
      typefaceFile(route.request().url()) ?? panic("Not a typeface's address");
    await route.fulfill(
      file === RULES
        ? { body: rules, contentType: "text/javascript" }
        : { body: readTypeface(file), contentType: "font/woff2" },
    );
  });
};
