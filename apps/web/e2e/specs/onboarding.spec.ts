import type { Locator } from "@playwright/test";
import { randomUUID } from "node:crypto";
import * as v from "valibot";

import { devices } from "@stll/playwright-tools/devices";
import {
  findCoveredWords,
  findHiddenField,
  findSetupFaults,
  readMainActionPlace,
} from "@stll/ui/setup-screen-checks";

import arAuth from "../../src/i18n/namespaces/ar/auth.json" with { type: "json" };
import arCore from "../../src/i18n/namespaces/ar/core.json" with { type: "json" };
import deAuth from "../../src/i18n/namespaces/de/auth.json" with { type: "json" };
import deCore from "../../src/i18n/namespaces/de/core.json" with { type: "json" };
import enAuth from "../../src/i18n/namespaces/en/auth.json" with { type: "json" };
import enCore from "../../src/i18n/namespaces/en/core.json" with { type: "json" };
import { apiGet, E2E_API_ORIGIN } from "../helpers/api";
import { readEnrolledFeatures } from "../helpers/feature-enrolments";
import { openSetupScreen, signInAsNewAccount } from "../helpers/new-account";
import { apiJson, respond } from "../helpers/route-mock";
import { expect, test } from "../helpers/test";

/**
 * A new account sets its team up, on the real wizard and API: every step
 * keeps what `conventions-ux` asks of a setup screen, the one main action
 * stays in place and answers when something is missing, and what was entered
 * is read back from the API afterwards.
 */
const LAYOUT = '[data-slot="onboarding-layout"]';
/** What a phone's keyboard leaves of the 844 px. */
const HEIGHT_OVER_KEYBOARD = 508;
/** Boxes that differ by less look the same height. */
const HEIGHT_EPSILON_PX = 0.5;

const LANGUAGES = [
  {
    caseLaw: enCore.search.kinds.caseLaw,
    locale: "en",
    skip: enCore.common.skip,
    words: enAuth.onboarding,
  },
  {
    caseLaw: deCore.search.kinds.caseLaw,
    locale: "de",
    skip: deCore.common.skip,
    words: deAuth.onboarding,
  },
  {
    caseLaw: arCore.search.kinds.caseLaw,
    locale: "ar",
    skip: arCore.common.skip,
    words: arAuth.onboarding,
  },
] as const;

/** The desktop app runs on the one and not on the other, which decides what
 *  the last step leads with. */
const DEVICES = [
  {
    name: "computer",
    runsDesktopApp: true,
    use: {
      userAgent: devices["Desktop Chrome"].userAgent,
      viewport: { width: 1440, height: 900 },
    },
  },
  {
    name: "phone",
    runsDesktopApp: false,
    use: {
      hasTouch: true,
      userAgent: devices["iPhone 13"].userAgent,
      viewport: { width: 390, height: 844 },
    },
  },
] as const;

const RUNS = LANGUAGES.flatMap((language) =>
  DEVICES.map((device) => ({ ...language, device })),
);

const organizationSchema = v.object({
  invitations: v.array(v.object({ email: v.string(), status: v.string() })),
  name: v.string(),
});

const settingsSchema = v.object({
  practiceJurisdictions: v.array(
    v.object({ countryCode: v.string(), isPrimary: v.boolean() }),
  ),
});

for (const { caseLaw, device, locale, skip, words } of RUNS) {
  test.describe(`onboarding on a ${device.name} in ${locale}`, () => {
    test.use(device.use);

    test("sets a team up in five steps that look and act alike", async ({
      baseURL,
      browserErrors,
      page,
    }) => {
      if (baseURL === undefined) {
        throw new TypeError("Onboarding requires a web base URL");
      }
      const account = randomUUID().slice(0, 8);
      await signInAsNewAccount(page, {
        baseURL,
        email: `onboarding-${account}@stella.dev`,
        locale,
      });
      await openSetupScreen(page, "/onboarding");

      const layout = page.locator(LAYOUT);
      const picture = layout.locator("[data-setup-scene]");
      const main = layout.locator("[data-step-action=primary]");
      const places = new Set<string>();
      const expectStep = async (title: string, scene: string) => {
        await expect(
          layout.getByRole("heading", { level: 1, name: title }),
        ).toBeVisible();
        await expect(picture).toHaveAttribute("data-setup-scene", scene);
        await expect
          .poll(async () => await findSetupFaults(layout))
          .toEqual([]);
        await expect
          .poll(async () => await findCoveredWords(layout))
          .toEqual([]);
        places.add(await readMainActionPlace(layout));
      };
      const expectRoomToType = async (field: Locator, results?: Locator) => {
        if (device.name !== "phone") {
          return;
        }
        const { height, width } = device.use.viewport;
        await page.setViewportSize({ height: HEIGHT_OVER_KEYBOARD, width });
        // The browser brings a field into view as it gets the focus.
        await field.blur();
        await field.focus();
        await expect
          .poll(async () => await findHiddenField(layout))
          .toEqual([]);
        if (results !== undefined) {
          const first = await results.first().boundingBox();
          const actions = await main.boundingBox();
          expect((first?.y ?? Infinity) + (first?.height ?? 0)).toBeLessThan(
            actions?.y ?? 0,
          );
        }
        await page.setViewportSize({ height, width });
      };

      await expectStep(words.orgTitle, "team");
      const name = layout.getByRole("textbox");
      await main.click();
      await expect(name).toBeFocused();
      const teamName = `Harbrook ${account}`;
      await name.fill(teamName);
      await expect(picture.getByText(teamName)).toBeVisible();
      await expectRoomToType(name);
      await main.click();

      await expectStep(words.jurisdictionTitle, "countries");
      await expectRoomToType(
        layout.getByRole("textbox"),
        layout.locator("button[aria-pressed]"),
      );
      await layout.getByRole("textbox").fill("CZ");
      const czechia = layout.locator("button[aria-pressed]").first();
      await expect(czechia).toContainText("CZ");
      if ((await czechia.getAttribute("aria-pressed")) === "false") {
        await czechia.click();
      }
      await expect(
        picture.getByText(caseLaw, { exact: true }).first(),
      ).toBeVisible();
      await main.click();

      const choice = (value: "key" | "subscription") =>
        layout.locator(`input[type="radio"][value="${value}"]`);
      const key = layout.locator('input[type="password"]');
      const expectForward = async (label: string) => {
        await expect(main).toHaveText(label);
        await expect(
          layout.locator("[data-step-action=secondary]"),
        ).toHaveCount(0);
      };
      // A text field grows under a finger; the menu beside it keeps up.
      const expectOneHeight = async () => {
        const boxes = layout.locator(
          '[data-slot="choice-card"] :is([data-slot="select-trigger"], [data-slot="input-control"])',
        );
        await expect(boxes).toHaveCount(2);
        const heights = await boxes.evaluateAll((elements) =>
          elements.map((element) => element.getBoundingClientRect().height),
        );
        expect(
          Math.max(...heights) - Math.min(...heights),
          `the provider and its key: ${heights.join(" and ")}`,
        ).toBeLessThanOrEqual(HEIGHT_EPSILON_PX);
      };
      expect(
        await page.evaluate(() => matchMedia("(pointer: coarse)").matches),
      ).toBe(device.name === "phone");
      // Nothing is chosen for the person, so nothing asks for more.
      await expectStep(words.aiTitle, "unanswered");
      await expect(choice("subscription")).not.toBeChecked();
      await expect(choice("key")).not.toBeChecked();
      await expect(key).toHaveCount(0);
      await expectForward(skip);

      await choice("key").check();
      await expectStep(words.aiTitle, "provider");
      await expectOneHeight();
      await expectRoomToType(key);
      await expectForward(skip);
      const answer = picture.locator("[data-setup-focus]");
      await expect(answer).toHaveAttribute("data-setup-focus", "hidden");
      await page.route(
        (url) => url.pathname === "/v1/ai-config/validate-provider",
        async (route) => {
          await respond(
            route,
            apiJson("v1/ai-config/validate-provider", "post", {
              error: "The key was refused.",
              valid: false,
            }),
          );
        },
      );
      await key.fill("not-a-key");
      await expect(answer).toHaveAttribute("data-setup-focus", "shown");
      await expectForward(words.continue);
      await expectStep(words.aiTitle, "provider");
      await main.click();
      await expect(key).toHaveAttribute("aria-invalid", "true");
      await expect(layout.getByRole("alert")).toContainText(
        "The key was refused.",
      );
      await expectOneHeight();
      await expect(answer).toHaveAttribute("data-setup-focus", "hidden");
      await expectForward(skip);
      if (device.runsDesktopApp) {
        await choice("subscription").check();
        await expectStep(words.aiTitle, "subscription");
        await expect(key).toHaveCount(0);
        await expectForward(words.continue);
      }
      await main.click();

      await expectStep(words.inviteTitle, "invite");
      await expectForward(skip);
      const colleague = `colleague-${account}@example.com`;
      await layout.getByRole("textbox").fill(colleague);
      await expectRoomToType(layout.getByRole("textbox"));
      await expectForward(words.continue);
      await main.click();

      await expectStep(words.appsTitle, "desktop");
      expect([...places], "the main action moved between steps").toHaveLength(
        1,
      );

      const organization = v.parse(
        organizationSchema,
        await (
          await page.request.get(
            `${E2E_API_ORIGIN}/api/auth/organization/get-full-organization`,
          )
        ).json(),
      );
      expect(organization.name).toBe(teamName);
      expect(organization.invitations).toEqual([
        { email: colleague, status: "pending" },
      ]);
      const settings = v.parse(
        settingsSchema,
        await apiGet(page.request, "/organization-settings"),
      );
      expect(settings.practiceJurisdictions).toContainEqual(
        expect.objectContaining({ countryCode: "CZ" }),
      );
      // Only who chose their own subscription has it turned on.
      expect(await readEnrolledFeatures(page.request)).toEqual(
        device.runsDesktopApp ? ["local-agents"] : [],
      );

      const openStella = device.runsDesktopApp
        ? layout.locator("[data-step-action=secondary]")
        : main;
      await openStella.click();
      await expect(page).not.toHaveURL(/\/onboarding/u);
      browserErrors.assertEmpty("onboarding");
    });
  });
}
