import { panic } from "better-result";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

// Reading the directory, rather than a list repeated here, is what makes a
// forgotten catalogue or a stray one show.
const LANGS_DIR = path.join(import.meta.dirname, "../src/i18n/langs");

type MessageTree = { readonly [key: string]: string | MessageTree };

const isMessageTree = (value: unknown): value is MessageTree =>
  typeof value === "object" && value !== null;

const messagesOf = (tree: unknown, prefix: string): [string, string][] =>
  isMessageTree(tree)
    ? Object.entries(tree).flatMap(([key, value]) => {
        const name = `${prefix}${key}`;
        return typeof value === "string"
          ? [[name, value] satisfies [string, string]]
          : messagesOf(value, `${name}.`);
      })
    : [];

/** The desktop app's catalogues by locale: message paths, such as
 *  `tray.settings`, mapped to their text. */
export const CATALOGS: ReadonlyMap<
  string,
  ReadonlyMap<string, string>
> = new Map(
  readdirSync(LANGS_DIR)
    .filter((file) => file.endsWith(".json"))
    .map((file) => {
      const tree: unknown = JSON.parse(
        readFileSync(path.join(LANGS_DIR, file), "utf-8"),
      );
      return [path.basename(file, ".json"), new Map(messagesOf(tree, ""))];
    }),
);

export const catalogOf = (locale: string): ReadonlyMap<string, string> =>
  CATALOGS.get(locale) ?? panic(`${locale} has no catalogue.`);

export const messageIn = (locale: string, key: string): string =>
  catalogOf(locale).get(key) ?? panic(`${locale} has no text for ${key}.`);

/** The longest text any language has for one message. */
export const longestMessage = (key: string): string => {
  let longest = "";
  for (const locale of CATALOGS.keys()) {
    const text = messageIn(locale, key);
    if (text.length > longest.length) {
      longest = text;
    }
  }
  return longest;
};
