import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import * as v from "valibot";

import { NOTIFICATION_KIND_MESSAGE_KEY } from "@stll/api-contract/notifications";
import { UI_LOCALES } from "@stll/locales";

import { CATALOGS } from "./catalogs";

const REPO_ROOT = path.resolve(import.meta.dir, "../../../..");

const nodeSchema = v.record(v.string(), v.unknown());

/** The web's catalogue for a locale, read as the web ships it. */
const webCatalog = (locale: string): unknown => {
  const dir = path.join(REPO_ROOT, "apps/web/src/i18n/namespaces", locale);
  const entries: [string, unknown][] = [];
  for (const file of readdirSync(dir)
    .filter((name) => name.endsWith(".json"))
    .toSorted()) {
    const parsed = v.parse(
      nodeSchema,
      JSON.parse(readFileSync(path.join(dir, file), "utf-8")),
    );
    entries.push(...Object.entries(parsed));
  }
  return Object.fromEntries(entries);
};

/** The message at `keys` in a catalogue, or undefined. */
const at = (catalog: unknown, keys: readonly string[]): unknown => {
  let node = catalog;
  for (const key of keys) {
    const parsed = v.safeParse(nodeSchema, node);
    node = parsed.success ? parsed.output[key] : undefined;
  }
  return node;
};

describe("the phone's notification settings", () => {
  // The phone shows the same page as the web's Notifications settings, so it
  // says what the web says in every language rather than a second wording.
  // Why push is off is the phone's own: the web sends the person to the app,
  // and the app says what to change on this phone.
  test.each(UI_LOCALES)("say what the web says (%s)", (locale) => {
    const web = webCatalog(locale);
    const phone = CATALOGS[locale].notifications;
    const preferences = ["notifications", "preferences"];

    expect(at(web, ["notifications", "title"])).toBe(phone.title);
    expect(Object.keys(phone.preferences.kinds).toSorted()).toEqual(
      Object.values(NOTIFICATION_KIND_MESSAGE_KEY).toSorted(),
    );
    expect(at(web, [...preferences, "kinds"])).toEqual(phone.preferences.kinds);
    expect({
      email: at(web, ["common", "email"]),
      inApp: at(web, [...preferences, "channel", "inApp"]),
      push: at(web, [...preferences, "channel", "push"]),
    }).toEqual(phone.preferences.channel);
  });
});
