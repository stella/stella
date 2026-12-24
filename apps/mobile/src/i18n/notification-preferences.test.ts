import { describe, expect, test } from "bun:test";

import { NOTIFICATION_KIND_MESSAGE_KEY } from "@stll/api-contract/notifications";
import { UI_LOCALES } from "@stll/locales";

import { CATALOGS } from "./catalogs";
import { at, webCatalog } from "./tests/helpers/web-catalog";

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
