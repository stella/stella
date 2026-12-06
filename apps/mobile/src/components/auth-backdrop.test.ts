import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

import { AUTH_GRADIENT_START, authGradientEndAt } from "./auth-backdrop";

const WEB_STYLES = readFileSync(
  path.join(import.meta.dir, "../../../web/src/styles/app.css"),
  "utf-8",
);
const UI_THEME = readFileSync(
  path.join(import.meta.dir, "../../../../packages/ui/src/styles/theme.css"),
  "utf-8",
);

/** The sign-in tint the web's theme gives the root matched by `selector`. */
const webTint = (selector: string) =>
  new RegExp(
    `^${RegExp.escape(selector)} \\{[^}]*?--auth-gradient-end: (#[\\da-f]{6});`,
    "mu",
  ).exec(UI_THEME)?.[1];

describe("the sign-in backdrop", () => {
  test("ends in the shared sign-in theme colour", () => {
    expect(WEB_STYLES).toContain("var(--auth-gradient-end)");
  });

  test("starts turning where the web's does", () => {
    expect(WEB_STYLES).toContain(
      `var(--background) ${AUTH_GRADIENT_START * 100}%`,
    );
  });

  test("ends in the sky the web shows at the same local hour", () => {
    expect(authGradientEndAt(12, "light")).toBe(webTint(":root"));
    expect(authGradientEndAt(12, "dark")).toBe(webTint(".dark"));
    expect(authGradientEndAt(6, "light")).toBe(
      webTint(':root[data-sky="dawn"]'),
    );
    expect(authGradientEndAt(18, "dark")).toBe(
      webTint('.dark[data-sky="golden"]'),
    );
    expect(authGradientEndAt(2, "light")).toBe(
      webTint(':root[data-sky="dusk"]'),
    );
  });
});
