import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import * as v from "valibot";

/**
 * The web's words, for the tests that hold the phone to them: where both say
 * the same thing, the phone says it as the web does, in every language.
 */

export const REPO_ROOT = path.resolve(import.meta.dir, "../../../../../..");

export const nodeSchema = v.record(v.string(), v.unknown());

/** The web's catalogue for a locale, read as the web ships it. */
export const webCatalog = (locale: string): unknown => {
  const dir = path.join(REPO_ROOT, "apps/web/src/i18n/namespaces", locale);
  const files = readdirSync(dir).filter((name) => name.endsWith(".json"));
  return Object.fromEntries(
    files.flatMap((file) =>
      Object.entries(
        v.parse(
          nodeSchema,
          JSON.parse(readFileSync(path.join(dir, file), "utf-8")),
        ),
      ),
    ),
  );
};

/** The message at `keys` in a catalogue, or undefined. */
export const at = (catalog: unknown, keys: readonly string[]): unknown => {
  let node = catalog;
  for (const key of keys) {
    const parsed = v.safeParse(nodeSchema, node);
    node = parsed.success ? parsed.output[key] : undefined;
  }
  return node;
};
