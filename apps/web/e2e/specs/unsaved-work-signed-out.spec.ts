import type { APIRequestContext, Page } from "@playwright/test";

import { apiGet, apiPut } from "../helpers/api";
import { test } from "../helpers/shared-person-test";
import { expect } from "../helpers/test";
import { TYPED_TEXT, TYPED_TEXT_PLACES } from "../helpers/typed-text";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };

/** A request without a sign-in: the browser names it, and a development build
 *  adds its error. */
const REFUSED =
  /the server responded with a status of 401|Error: Please sign in again\./u;

const signedOutNotice = (page: Page) =>
  page
    .getByText("You have been signed out. Your text stays here.", {
      exact: true,
    })
    .first();
const menuEntry = (page: Page, name: string) =>
  page.getByRole("link", { name, exact: true }).first();

/** The page still shows its member; the browser has no sign-in any more. */
const endSignIn = async (page: Page) => {
  // What the page still loads would be refused.
  await page.waitForLoadState("networkidle");
  await page.context().clearCookies();
};

const expectPageStays = async (
  page: Page,
  address: string,
  expectText: () => Promise<unknown>,
) => {
  await expect(signedOutNotice(page)).toBeVisible(ready);
  await expectText();
  expect(page.url()).toBe(address);
};

const typeNote = async (page: Page, request: APIRequestContext) => {
  const { id } = await apiPut<{ id: string }>(request, "/contacts", {
    type: "person",
    firstName: "Marta",
    lastName: "Example",
    displayName: "Marta Example",
  });
  await page.goto(`/contacts/${id}`, { waitUntil: "commit" });
  await page.getByRole("button", { name: "Add a note" }).click(ready);
  const field = page.getByRole("textbox", { name: "Notes" });
  await field.fill(TYPED_TEXT);
  return {
    id,
    expectText: async () => await expect(field).toHaveValue(TYPED_TEXT, ready),
  };
};

for (const { place, type } of TYPED_TEXT_PLACES) {
  // A dialog covers the menu. A new chat goes on loading after the page is
  // quiet, which the server then refuses.
  if (place !== "a skill") {
    continue;
  }
  test(`a signed-out page keeps the text of ${place} when a menu entry is chosen`, async ({
    page,
    request,
  }) => {
    const expectText = await type(page, request);
    const address = page.url();
    await endSignIn(page);
    await menuEntry(page, "Matters").click(ready);
    await expectPageStays(page, address, expectText);
  });
}

test("once the person is signed in again, the next choice stores the text and goes on", async ({
  browserErrors,
  page,
  person,
  request,
}) => {
  // The note saves as it loses the focus, without a sign-in.
  browserErrors.expectCaptured(REFUSED);
  const { id, expectText } = await typeNote(page, request);
  const address = page.url();
  await endSignIn(page);
  await menuEntry(page, "Matters").click(ready);
  await expectPageStays(page, address, expectText);

  // The page hears nothing of it.
  const { cookies } = await person.api.storageState();
  await page.context().addCookies(cookies);
  await menuEntry(page, "Matters").click(ready);
  await expect(page).toHaveURL(/\/workspaces$/u, ready);
  await expect
    .poll(
      async () =>
        (await apiGet<{ notes: string | null }>(person.api, `/contacts/${id}`))
          .notes,
      ready,
    )
    .toBe(TYPED_TEXT);
});

test("stays as today: a signed-out page without unsaved work leads to the sign-in page", async ({
  browserErrors,
  page,
}) => {
  browserErrors.expectCaptured(REFUSED);
  await page.goto("/contacts", { waitUntil: "commit" });
  await expect(
    page.getByRole("button", { name: "New contact", exact: true }),
  ).toBeVisible(ready);
  await endSignIn(page);
  await menuEntry(page, "Matters").click(ready);
  await expect(
    page.getByRole("textbox", { name: "Email", exact: true }),
  ).toBeVisible(ready);
});
