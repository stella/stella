import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

import ar from "../../src/i18n/langs/ar.json" with { type: "json" };
import cs from "../../src/i18n/langs/cs.json" with { type: "json" };
import en from "../../src/i18n/langs/en.json" with { type: "json" };
import { installTauriIpc, tauriInvocations } from "./tauri-ipc";

const loadSwitch = async (
  page: Page,
  locale: "cs" | "en" | "ar",
  overrides: Record<string, string> = {},
) => {
  const strings = { cs, en, ar }[locale].dialog;
  await page.setViewportSize({ width: 640, height: 320 });
  await page.exposeFunction(
    "resizeDialog",
    async ({ width, height }: { width: number; height: number }) => {
      await page.setViewportSize({ width, height });
      return { maxWidth: 720, maxHeight: 704 };
    },
  );
  await page.addInitScript(() => {
    Object.defineProperties(screen, {
      availHeight: { value: 768 },
      availWidth: { value: 1440 },
    });
  });
  await installTauriIpc(page, {
    windowLabel: "selfhost-connect-dialog",
    unhandled: "resolveUndefined",
    arg: null,
    handlers: () => ({
      fit_static_dialog: (size) => {
        const resize: (size: Record<string, unknown>) => unknown = Reflect.get(
          window,
          "resizeDialog",
        );
        return resize(size);
      },
      self_host_connect_dialog_respond: () => null,
    }),
  });
  const params = new URLSearchParams({
    mode: "switch",
    currentEmail: "alex@example.test",
    currentName: locale === "ar" ? "أحمد منصور" : "Alex Morgan",
    currentOrganization: locale === "ar" ? "ليندن للمحاماة" : "Linden Law",
    accountEmail: "sam@example.test",
    accountName: locale === "ar" ? "سارة رشيد" : "Sam Reed",
    organizationName: locale === "ar" ? "أستر للمحاماة" : "Aster Legal",
    days: "30",
    lang: locale,
    dir: locale === "ar" ? "rtl" : "ltr",
    strings: JSON.stringify(strings),
    ...overrides,
  });
  await page.goto(`/selfhost-connect-dialog.html#${params}`);
  return params;
};

const openSwitch = async (
  page: Page,
  locale: "cs" | "en" | "ar",
  overrides: Record<string, string> = {},
) => {
  const params = await loadSwitch(page, locale, overrides);
  const strings = { cs, en, ar }[locale].dialog;
  await expect(page.locator(".dialog[data-fitted]")).toBeVisible();
  await expect(page.getByRole("heading")).toHaveText(strings.switchTitle);
  await expect(
    page.getByRole("button", { name: strings.cancel }),
  ).toBeFocused();
  expect(page.viewportSize()?.width).toBe(640);
  return params;
};
const answers = async (page: Page) =>
  (await tauriInvocations(page))
    .filter(({ command }) => command === "self_host_connect_dialog_respond")
    .map(({ args }) => args["approved"]);

for (const locale of ["en", "cs", "ar"] as const) {
  test(`${locale} switch names both accounts and starts on Cancel`, async ({
    page,
  }) => {
    const params = await openSwitch(page, locale);
    for (const key of [
      "currentEmail",
      "currentOrganization",
      "accountEmail",
      "organizationName",
    ]) {
      await expect(
        page.getByText(params.get(key) ?? "", { exact: true }).first(),
      ).toBeVisible();
    }
    await expect(page.locator('[data-slot="avatar"]')).toHaveCount(2);
    await page.keyboard.press("Enter");
    await expect.poll(async () => answers(page)).toEqual([false]);
  });
}

test("a profile without names uses the email, and history off has no notice", async ({
  page,
}) => {
  await openSwitch(page, "en", {
    currentName: "",
    currentOrganization: "",
    accountName: "",
    days: "0",
  });
  await expect(page.locator('[data-slot="avatar"] svg')).toHaveCount(2);
  await expect(page.locator('[data-slot="dotted-detail"]')).toHaveCount(0);
  await expect(page.getByText("alex@example.test")).toBeVisible();
  await expect(page.getByText("Aster Legal")).toBeVisible();
  await page
    .getByRole("button", { name: en.dialog.switchConfirm, exact: true })
    .click();
  await expect.poll(async () => answers(page)).toEqual([true]);
});

for (const days of ["7", "30", "90"]) {
  test(`details show ${days} days without switching`, async ({ page }) => {
    await openSwitch(page, "en", { days });
    await page.getByRole("button", { name: "transcripts" }).hover();
    await expect(
      page.getByText(en.dialog.switchRetention.replace("{days}", () => days)),
    ).toBeVisible();
    const detail = page.locator('[data-slot="dotted-detail-card"]');
    const card = await detail.boundingBox();
    const cancel = await page
      .getByRole("button", { name: en.dialog.cancel })
      .boundingBox();
    const next = await page.getByText("Aster Legal").boundingBox();
    expect(card && cancel && card.x + card.width <= cancel.x).toBe(true);
    expect(card && next && card.y >= next.y + next.height).toBe(true);
    expect(await answers(page)).toEqual([]);
  });
}

test("long email addresses stay on one line and keep both ends", async ({
  page,
}) => {
  const params = await openSwitch(page, "en", {
    currentEmail:
      "alexandra.novakova@international-commercial-arbitration.example.test",
    accountEmail:
      "samuel.kowalski@commercial-dispute-resolution-and-law.example.test",
  });
  for (const key of ["currentEmail", "accountEmail"]) {
    const address = page.getByTitle(params.get(key) ?? "");
    await expect(address).toBeVisible();
    expect(
      await address.evaluate(
        (el) =>
          el.clientHeight <= Number.parseFloat(getComputedStyle(el).lineHeight),
      ),
    ).toBe(true);
    await expect(address.locator("[data-overflow]")).toHaveCount(1);
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(
    640,
  );
});

test("an unavailable confirmation cancels the switch", async ({ page }) => {
  await page.route("**/SwitchAccountDialog.tsx*", async (route) => {
    await route.abort();
  });
  await loadSwitch(page, "en");
  await expect.poll(async () => answers(page)).toEqual([false]);
});
