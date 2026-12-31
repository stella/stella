import { expect, test } from "@playwright/test";
import type { Locator, Page } from "@playwright/test";

import ar from "../../src/i18n/langs/ar.json" with { type: "json" };
import cs from "../../src/i18n/langs/cs.json" with { type: "json" };
import en from "../../src/i18n/langs/en.json" with { type: "json" };
import { installTauriIpc, tauriInvocations } from "./tauri-ipc";

const CATALOGS = { ar, cs, en };
const words = en.dialog;

type Token = { label: string; pinEntry: "keyboard"; pinRetries: "normal" };
const certificate = (
  id: string,
  label: string,
  token: Token | null = null,
) => ({
  id,
  label,
  issuer: "Practice certificate authority",
  expiresOn: "2027-10-09",
  token,
});
const FIRST = certificate("first", "Alex Morgan");
const SECOND = certificate("second", "Linden Law seal");
const CARD = certificate("card", "Alex Morgan, qualified");
const PIN_CARD = certificate("pin-card", "Robin Vale", {
  label: "Practice card",
  pinEntry: "keyboard",
  pinRetries: "normal",
});

type Listing = {
  cardScan: "failed" | "read";
  driverNotices: [];
  identities: ReturnType<typeof certificate>[];
  state: "noIdentities" | "ready";
  stateMessageKey: null;
};

const listingOf = (...identities: Listing["identities"]): Listing => ({
  cardScan: "read",
  driverNotices: [],
  identities,
  state: identities.length === 0 ? "noIdentities" : "ready",
  stateMessageKey: null,
});

type OpenOptions = {
  listed: Listing;
  locale?: keyof typeof CATALOGS;
  refresh?: () => Promise<Listing>;
  search?: () => Promise<Listing>;
  versionNumber?: string;
  workspaceName?: string;
};

const openDialog = async (
  page: Page,
  {
    listed,
    locale = "en",
    refresh,
    search = async () => await Promise.resolve(listed),
    versionNumber = "2",
    workspaceName = "Riverside lease",
  }: OpenOptions,
) => {
  await page.setViewportSize({ width: 420, height: 500 });
  // The app lists what a search found from then on.
  let latest = listed;
  await page.exposeFunction("refreshStore", async () =>
    refresh ? await refresh() : latest,
  );
  await page.exposeFunction("searchCards", async () => {
    latest = await search();
    return latest;
  });
  await page.exposeFunction(
    "resizeDialog",
    async ({ width, height }: { width: number; height: number }) => {
      await page.setViewportSize({ width, height });
      return { maxWidth: 720, maxHeight: 704 };
    },
  );
  await installTauriIpc(page, {
    windowLabel: "pdf-sign",
    unhandled: "resolveUndefined",
    arg: null,
    handlers: () => {
      const ask = (name: string, argument?: unknown) => {
        const answer: (argument?: unknown) => unknown = Reflect.get(
          window,
          name,
        );
        return answer(argument);
      };
      return {
        fit_static_dialog: (size) => ask("resizeDialog", size),
        pdf_sign_identities: () => ask("refreshStore"),
        pdf_sign_rescan_cards: () => ask("searchCards"),
        pdf_sign_respond: () => ({
          status: "failed",
          code: "signing_failed",
          messageKey: "pdfSignErrors.signingFailed",
        }),
      };
    },
  });
  const params = new URLSearchParams({
    lang: locale,
    dir: locale === "ar" ? "rtl" : "ltr",
    strings: JSON.stringify(CATALOGS[locale].dialog),
    documentName: "Commercial lease.pdf",
    workspaceName,
    apiOrigin: "https://api.matters.example.test",
    versionNumber,
    state: JSON.stringify(listed.state),
    identities: JSON.stringify(listed.identities),
    driverNotices: "[]",
  });
  await page.goto(`/pdf-sign-dialog.html#${params}`);
  await expect(page.locator(".dialog[data-fitted]")).toBeVisible();
  return {
    /** The refresh finds other certificates, as after a card was pulled. */
    relist: async (listing: Listing) => {
      latest = listing;
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    },
  };
};

const field = (page: Page) =>
  page.getByRole("button", { name: words.pdfSignCertificate });
const details = (page: Page) =>
  page.getByRole("button", { name: words.pdfSignDetails });
const sign = (page: Page) =>
  page.getByRole("button", { name: words.pdfSignSign, exact: true });
const callsTo = async (page: Page, command: string) =>
  (await tauriInvocations(page)).filter((call) => call.command === command);

for (const { locale, line } of [
  { locale: "en", line: "Version 12 · Riverside lease" },
  { locale: "cs", line: "Verze 12 · Riverside lease" },
  { locale: "ar", line: "الإصدار 12 · Riverside lease" },
] as const) {
  test(`${locale} names the version beside the matter`, async ({ page }) => {
    await openDialog(page, {
      listed: listingOf(FIRST),
      locale,
      versionNumber: "12",
    });
    await expect(page.locator(".document-matter")).toHaveText(line);
  });
}

for (const versionNumber of ["", "0", "-1", "1.5", "null"]) {
  test(`version "${versionNumber}" is left out`, async ({ page }) => {
    await openDialog(page, { listed: listingOf(FIRST), versionNumber });
    await expect(page.locator(".document-matter")).toHaveText(
      "Riverside lease",
    );
  });
}

test("the details open below the field and move nothing above them", async ({
  page,
}) => {
  await openDialog(page, { listed: listingOf(FIRST) });
  const tops = async () => [
    (await field(page).boundingBox())?.y,
    (await details(page).boundingBox())?.y,
  ];
  const closed = await tops();
  await expect(page.getByText(words.pdfSignServer)).toBeHidden();
  await expect(details(page)).toHaveAttribute("aria-expanded", "false");
  await details(page).click();
  await expect(page.getByText(words.pdfSignServer)).toBeVisible();
  await expect(details(page)).toHaveAttribute("aria-expanded", "true");
  await expect(details(page)).toBeFocused();
  await expect(sign(page)).toBeInViewport({ ratio: 1 });
  expect(await tops()).toEqual(closed);
  expect((await details(page).boundingBox())?.width).toBe(28);
  await page.keyboard.press("Enter");
  await expect(page.getByText(words.pdfSignServer)).toBeHidden();
});

test("without a certificate the search and the details stay at hand", async ({
  page,
}) => {
  const found = Promise.withResolvers<Listing>();
  await openDialog(page, {
    listed: listingOf(),
    search: async () => await found.promise,
  });
  await expect(page.getByText(words.pdfSignNoIdentities)).toBeVisible();
  await details(page).click();
  await expect(page.getByText(words.pdfSignServer)).toBeVisible();
  await page.getByRole("button", { name: words.pdfSignRescanCards }).click();
  await expect(page.getByRole("status")).toHaveText(words.pdfSignSearching);
  await expect(page.getByText(words.pdfSignNoIdentities)).toBeVisible();
  found.resolve(listingOf(CARD));
  await expect(field(page)).toContainText(CARD.label);
  await expect(field(page)).toBeFocused();
  await expect(sign(page)).toBeEnabled();
});

test("the arrow keys pass over the search and never start it", async ({
  page,
}) => {
  const found = Promise.withResolvers<Listing>();
  await openDialog(page, {
    listed: listingOf(FIRST, SECOND),
    search: async () => await found.promise,
  });
  await field(page).focus();
  for (let press = 0; press < 5; press += 1) {
    await page.keyboard.press("ArrowDown");
  }
  await page.keyboard.press("End");
  const search = page.getByRole("menuitem", {
    name: words.pdfSignRescanCards,
  });
  await expect(search).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expect(field(page)).toContainText(FIRST.label);
  expect(await callsTo(page, "pdf_sign_rescan_cards")).toEqual([]);

  // A search asked for: the field says it, Sign waits, the choice stays.
  await field(page).click();
  await page.getByRole("menuitemradio", { name: SECOND.label }).click();
  await expect(field(page)).toContainText(SECOND.label);
  await field(page).click();
  await search.click();
  await expect(field(page)).toContainText(words.pdfSignSearching);
  await expect(sign(page)).toBeDisabled();
  await field(page).press("Enter");
  await expect(page.getByRole("menu")).toHaveCount(0);

  found.resolve(listingOf(CARD, FIRST, SECOND));
  await expect(
    page.getByRole("menuitemradio", { name: CARD.label }),
  ).toBeVisible();
  await expect(
    page.getByRole("menuitemradio", { name: SECOND.label }),
  ).toBeChecked();
  expect(await callsTo(page, "pdf_sign_rescan_cards")).toHaveLength(1);
  await page.keyboard.press("Escape");
  await expect(field(page)).toContainText(SECOND.label);
  await sign(page).click();
  await expect
    .poll(async () => await callsTo(page, "pdf_sign_respond"))
    .toMatchObject([
      { args: { response: { action: "sign", identityId: SECOND.id } } },
    ]);
  // Signing hides the certificate; the details stay within reach.
  await expect(field(page)).toHaveCount(0);
  await expect(details(page)).toBeVisible();
});

test("a search keeps the certificate offered first, and only it reads the cards", async ({
  page,
}) => {
  await page.clock.install();
  const { relist } = await openDialog(page, {
    listed: listingOf(FIRST, SECOND),
    search: async () => await Promise.resolve(listingOf(CARD, FIRST, SECOND)),
  });
  const refreshes = async () =>
    (await callsTo(page, "pdf_sign_identities")).length;
  // Both refreshes: every three seconds, and when the window gets the focus.
  await page.clock.runFor(3100);
  await expect.poll(refreshes).toBeGreaterThan(0);
  const timed = await refreshes();
  await relist(listingOf(FIRST, SECOND));
  await expect.poll(refreshes).toBeGreaterThan(timed);
  expect(await callsTo(page, "pdf_sign_rescan_cards")).toEqual([]);

  await field(page).click();
  await page.getByRole("menuitem", { name: words.pdfSignRescanCards }).click();
  await expect(
    page.getByRole("menuitemradio", { name: CARD.label }),
  ).toBeVisible();
  await expect(
    page.getByRole("menuitemradio", { name: FIRST.label, exact: true }),
  ).toBeChecked();
  expect(await callsTo(page, "pdf_sign_rescan_cards")).toHaveLength(1);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expect(field(page)).toHaveText(FIRST.label);

  // Nor does a later refresh move it to the one listed first.
  await relist(listingOf(CARD, FIRST));
  await field(page).click();
  await expect(
    page.getByRole("menuitemradio", { name: SECOND.label }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("menuitemradio", { name: FIRST.label, exact: true }),
  ).toBeChecked();
});

test("a refresh that ends during a search does not end the search", async ({
  page,
}) => {
  const refreshed = Promise.withResolvers<Listing>();
  const found = Promise.withResolvers<Listing>();
  await openDialog(page, {
    listed: listingOf(FIRST),
    refresh: async () => await refreshed.promise,
    search: async () => await found.promise,
  });
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect
    .poll(async () => await callsTo(page, "pdf_sign_identities"))
    .toHaveLength(1);
  await field(page).click();
  await page.getByRole("menuitem", { name: words.pdfSignRescanCards }).click();
  await expect(field(page)).toContainText(words.pdfSignSearching);
  expect(await callsTo(page, "pdf_sign_rescan_cards")).toEqual([]);

  refreshed.resolve(listingOf(CARD, FIRST));
  await expect
    .poll(async () => await callsTo(page, "pdf_sign_rescan_cards"))
    .toHaveLength(1);
  await expect(page.getByRole("status")).toHaveText(words.pdfSignSearching);
  await expect(field(page)).toContainText(words.pdfSignSearching);
  await expect(sign(page)).toBeDisabled();

  // What the refresh brought meanwhile is new to the user as well.
  found.resolve(listingOf(CARD, FIRST));
  await expect(
    page.getByRole("menuitemradio", { name: CARD.label }),
  ).toBeVisible();
  await expect(
    page.getByRole("menuitemradio", { name: FIRST.label, exact: true }),
  ).toBeChecked();
  await expect(page.locator("#searchNote")).toBeEmpty();
});

test("a Latin name starts where an Arabic window's lines start", async ({
  page,
}) => {
  await openDialog(page, { listed: listingOf(FIRST), locale: "ar" });
  const trigger = page.getByRole("button", {
    name: ar.dialog.pdfSignCertificate,
  });
  // The letters, not their box, which fills the line either way.
  const startGap = async (control: Locator) => {
    const box = await control.boundingBox();
    const lettersEnd = await control.getByText(FIRST.label).evaluate((node) => {
      const letters = document.createRange();
      letters.selectNodeContents(node);
      return letters.getBoundingClientRect().right;
    });
    return box ? box.x + box.width - lettersEnd : Number.NaN;
  };
  expect(await startGap(trigger)).toBeLessThan(24);
  await trigger.click();
  expect(await startGap(page.getByRole("menuitemradio"))).toBeLessThan(48);
});

for (const { name, search, note } of [
  {
    name: "finds nothing new",
    search: async () => await Promise.resolve(listingOf(FIRST)),
    note: words.pdfSignNothingNew,
  },
  {
    name: "fails",
    search: async () => await Promise.reject(new TypeError("No helper")),
    note: words.pdfSignSearchFailed,
  },
  {
    name: "cannot read the cards",
    search: async () =>
      await Promise.resolve({
        ...listingOf(FIRST),
        cardScan: "failed" as const,
      }),
    note: words.pdfSignSearchFailed,
  },
]) {
  test(`a search that ${name} says so`, async ({ page }) => {
    await openDialog(page, { listed: listingOf(FIRST), search });
    await field(page).click();
    await page
      .getByRole("menuitem", { name: words.pdfSignRescanCards })
      .click();
    await expect(page.getByRole("status")).toHaveText(note);
    await expect(page.getByRole("status")).toBeInViewport({ ratio: 1 });
    await expect(page.getByRole("menu")).toHaveCount(0);
    await expect(field(page)).toContainText(FIRST.label);
    await expect(sign(page)).toBeEnabled();
  });
}

test("a failed search says so while the chosen certificate is gone", async ({
  page,
}) => {
  const { relist } = await openDialog(page, {
    listed: listingOf(CARD, FIRST),
    search: async () =>
      await Promise.resolve({ ...listingOf(FIRST), cardScan: "failed" }),
  });
  await relist(listingOf(FIRST));
  await expect(page.getByRole("status")).toHaveText(words.pdfSignChoiceGone);

  await field(page).click();
  await page.getByRole("menuitem", { name: words.pdfSignRescanCards }).click();
  await expect(page.getByRole("status")).toHaveText(words.pdfSignSearchFailed);
  await expect(field(page)).toContainText(words.pdfSignChoose);
  await expect(sign(page)).toBeDisabled();

  // Until the listing changes.
  await relist(listingOf(FIRST, SECOND));
  await expect(page.getByRole("status")).toHaveText(words.pdfSignChoiceGone);
});

test("a search that no longer finds the chosen certificate says so", async ({
  page,
}) => {
  await openDialog(page, {
    listed: listingOf(CARD, FIRST),
    search: async () => await Promise.resolve(listingOf(FIRST)),
  });
  // Again, with it gone already.
  for (const shown of [CARD.label, words.pdfSignChoose]) {
    await expect(field(page)).toContainText(shown);
    await field(page).click();
    await page
      .getByRole("menuitem", { name: words.pdfSignRescanCards })
      .click();
    await expect(page.getByRole("status")).toHaveText(words.pdfSignChoiceGone);
    await expect(field(page)).toContainText(words.pdfSignChoose);
    await expect(sign(page)).toBeDisabled();
  }
});

for (const { name, picks } of [
  { name: "picked", picks: true },
  { name: "only offered", picks: false },
]) {
  test(`a certificate ${name} that goes away is not replaced by another`, async ({
    page,
  }) => {
    const { relist } = await openDialog(page, {
      listed: picks ? listingOf(FIRST, PIN_CARD) : listingOf(PIN_CARD, FIRST),
    });
    const pin = page.getByLabel(words.pdfSignPin, { exact: true });
    if (picks) {
      await field(page).click();
      await page.getByRole("menuitemradio", { name: PIN_CARD.label }).click();
    } else {
      await expect(field(page)).toContainText(PIN_CARD.label);
    }
    await pin.fill("1234");
    await expect(sign(page)).toBeEnabled();

    const showsNoChoice = async () => {
      await expect(page.getByRole("status")).toHaveText(
        words.pdfSignChoiceGone,
      );
      await expect(page.getByRole("status")).toBeInViewport({ ratio: 1 });
      await expect(field(page)).toContainText(words.pdfSignChoose);
      await expect(sign(page)).toBeDisabled();
      await expect(pin).toBeHidden();
    };
    await relist(listingOf(FIRST, SECOND));
    await showsNoChoice();
    // Nor by one that comes later.
    await relist(listingOf(CARD, FIRST, SECOND));
    await expect
      .poll(async () => await callsTo(page, "pdf_sign_identities"))
      .not.toHaveLength(1);
    await showsNoChoice();

    // Back again, it is the one shown, without the PIN typed before.
    await relist(listingOf(CARD, FIRST, PIN_CARD));
    await expect(field(page)).toContainText(PIN_CARD.label);
    await expect(page.getByRole("status")).toBeEmpty();
    await expect(pin).toHaveValue("");
    await expect(sign(page)).toBeDisabled();

    // Gone with every other one, and back alone.
    await pin.fill("1234");
    await relist(listingOf());
    await expect(page.getByText(words.pdfSignNoIdentities)).toBeVisible();
    await relist(listingOf(PIN_CARD));
    await expect(field(page)).toContainText(PIN_CARD.label);
    await expect(pin).toHaveValue("");
    await expect(sign(page)).toBeDisabled();

    // Gone, and only another one is there.
    await relist(listingOf());
    await expect(page.getByText(words.pdfSignNoIdentities)).toBeVisible();
    await relist(listingOf(FIRST));
    await showsNoChoice();
    await field(page).click();
    await page.getByRole("menuitemradio", { name: FIRST.label }).click();
    await expect(page.getByRole("status")).toBeEmpty();
    await sign(page).click();
    await expect
      .poll(async () => await callsTo(page, "pdf_sign_respond"))
      .toMatchObject([
        { args: { response: { action: "sign", identityId: FIRST.id } } },
      ]);
  });
}

test("a long certificate name keeps the field to one line", async ({
  page,
}) => {
  await openDialog(page, {
    listed: listingOf(
      certificate("long", "Alexandria Morgan ".repeat(8)),
      FIRST,
    ),
  });
  const longName = await field(page).boundingBox();
  await field(page).click();
  await page.getByRole("menuitemradio", { name: FIRST.label }).click();
  await expect(field(page)).toContainText(FIRST.label);
  expect(await field(page).boundingBox()).toMatchObject({
    height: longName?.height,
    width: longName?.width,
  });
  await expect(field(page).locator("span").first()).toHaveCSS(
    "text-overflow",
    "ellipsis",
  );
});

test.describe("under a finger", () => {
  test.use({ hasTouch: true, isMobile: true });

  test("the details button is 44 px", async ({ page }) => {
    await openDialog(page, { listed: listingOf(FIRST) });
    expect(
      await page.evaluate(() => matchMedia("(pointer: coarse)").matches),
    ).toBe(true);
    const box = await details(page).boundingBox();
    expect(box?.height).toBeCloseTo(44, 1);
    expect(box?.width).toBeCloseTo(44, 1);
  });
});

test("a long list stays inside the small window", async ({ page }) => {
  await openDialog(page, {
    listed: listingOf(
      ...Array.from({ length: 12 }, (_, index) =>
        certificate(`id-${index}`, `Certificate ${index}`),
      ),
    ),
  });
  await field(page).click();
  const menu = page.getByRole("menu");
  await expect(menu).toBeInViewport({ ratio: 1 });
  await page.keyboard.press("End");
  await expect(
    page.getByRole("menuitem", { name: words.pdfSignRescanCards }),
  ).toBeInViewport({ ratio: 1 });
});
