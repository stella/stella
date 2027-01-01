import type { Page } from "@playwright/test";

import { chooseSignOut } from "../helpers/auth-pages";
import { createUploadedDocumentRoute } from "../helpers/document";
import { readOrganizationSession } from "../helpers/member-test";
import { test } from "../helpers/shared-person-test";
import { expect } from "../helpers/test";
import {
  otherOrganizationNotice,
  switchOrganization,
  test as twoOrganizationsTest,
} from "../helpers/two-organizations-test";
import {
  TYPED_TEXT,
  TYPED_TEXT_PLACES,
  typeIntoNewContact,
} from "../helpers/typed-text";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";
import { createTestWorkspace } from "../helpers/workspace";

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };

/** All that one tab may tell another: that it holds something. */
const OPEN_WORK_LOCK = "stella-open-work";

/** Playwright tells every page that it has the focus, so a test says itself
 *  which one a person would be in. */
const setFocused = async (page: Page, isFocused: boolean) =>
  await page.evaluate((focused) => {
    Document.prototype.hasFocus = () => focused;
    globalThis.dispatchEvent(new Event(focused ? "focus" : "blur"));
  }, isFocused);

/** Another tab, or a second window beside the first, comes to the front. */
const openOther = async (page: Page, beside: "tab" | "window" = "tab") => {
  await setFocused(page, false);
  if (beside === "tab") {
    const other = await page.context().newPage();
    await other.bringToFront();
    return other;
  }
  const [other] = await Promise.all([
    page.context().waitForEvent("page"),
    page.evaluate(() => {
      window.open("/contacts", "_blank", "popup,width=900,height=700");
    }),
  ]);
  return other;
};

const lockNames = async (page: Page) =>
  await page.evaluate(async () => {
    const { held = [], pending = [] } = await navigator.locks.query();
    return [...held, ...pending].map(({ name }) => name ?? "");
  });

const question = (page: Page) => page.getByRole("alertdialog");
const signInField = (page: Page) =>
  page.getByRole("textbox", { name: "Email", exact: true });

const expectQuestion = async (page: Page) => {
  await expect(question(page)).toBeVisible(ready);
  await expect(question(page)).not.toContainText(TYPED_TEXT);
};

const expectSignedOutUnasked = async (page: Page) => {
  await expect(signInField(page).or(question(page))).toBeVisible(ready);
  await expect(question(page)).toBeHidden();
};

for (const { place, type } of TYPED_TEXT_PLACES) {
  test(`signing out asks while another tab holds the text of ${place}`, async ({
    person: { email },
    page,
    request,
  }) => {
    const expectText = await type(page, request);
    const other = await openOther(page);
    await chooseSignOut({ email, from: "/contacts", page: other });
    await expectQuestion(other);
    await question(other).getByRole("button", { name: "Back" }).click();
    await expect(question(other)).toBeHidden();
    await expectText();
    const { user } = await readOrganizationSession(page.context().request);
    expect(user.email).toBe(email);
  });
}

test("text here and in another tab is one question, and signing out goes on after it", async ({
  person: { email },
  page,
}) => {
  await typeIntoNewContact(page);
  const other = await openOther(page);
  await other.goto("/chat/new", { waitUntil: "commit" });
  const field = other.getByRole("textbox", { name: /type your question/iu });
  await field.click(ready);
  await field.pressSequentially(TYPED_TEXT);
  await chooseSignOut({ email, page: other });
  await expectQuestion(other);
  await expect(question(other)).toContainText("here and in another tab");
  await question(other).getByRole("button", { name: "Sign out" }).click();
  await expectSignedOutUnasked(other);
});

test("a window that stays in view beside this one counts", async ({
  person: { email },
  page,
}) => {
  const expectText = await typeIntoNewContact(page);
  const other = await openOther(page, "window");
  expect(await page.evaluate(() => document.visibilityState)).toBe("visible");
  await chooseSignOut({ email, from: "/contacts", page: other });
  await expectQuestion(other);
  await expectText();
});

test("a tab the browser has frozen counts", async ({
  browserName,
  person: { email },
  page,
}) => {
  test.skip(browserName !== "chromium", "Only Chromium freezes on command");
  await typeIntoNewContact(page);
  const other = await openOther(page);
  const client = await page.context().newCDPSession(page);
  await client.send("Page.setWebLifecycleState", { state: "frozen" });
  await chooseSignOut({ email, from: "/contacts", page: other });
  await expectQuestion(other);
});

test("text that arrives in a tab behind counts", async ({
  person: { email },
  page,
}) => {
  await page.goto("/chat/new", { waitUntil: "commit" });
  const field = page.getByRole("textbox", { name: /type your question/iu });
  await field.click(ready);
  const other = await openOther(page);
  await field.pressSequentially(TYPED_TEXT);
  await expect(field).toHaveText(TYPED_TEXT);
  await chooseSignOut({ email, from: "/contacts", page: other });
  await expectQuestion(other);
});

test("text in a tab that opened behind counts", async ({
  person: { email },
  page,
}) => {
  await page.addInitScript(() => {
    Document.prototype.hasFocus = () => false;
  });
  await typeIntoNewContact(page);
  const other = await page.context().newPage();
  await chooseSignOut({ email, from: "/contacts", page: other });
  await expectQuestion(other);
});

test("a tab tells only that it holds something, and no longer once it is stored", async ({
  person: { email },
  page,
}) => {
  await page.goto("/contacts", { waitUntil: "commit" });
  const other = await openOther(page);
  await other.goto("/contacts", { waitUntil: "commit" });
  await expect(other.getByRole("button", { name: email })).toBeVisible(ready);
  const added = async () =>
    (await lockNames(other)).filter((name) => name === OPEN_WORK_LOCK);
  expect(await added()).toEqual([]);

  // The page starts anew, with the focus.
  await page.bringToFront();
  await typeIntoNewContact(page);
  await setFocused(page, false);
  await other.bringToFront();
  await expect.poll(added, ready).toEqual([OPEN_WORK_LOCK]);
  expect(JSON.stringify(await lockNames(other))).not.toContain(TYPED_TEXT);

  await page.bringToFront();
  await setFocused(page, true);
  await expect.poll(added, ready).toEqual([]);
  await page
    .getByRole("dialog", { name: "New contact" })
    .getByRole("button", { name: "Save", exact: true })
    .click();
  await expect(page.getByText("Contact created", { exact: true })).toBeVisible(
    ready,
  );
  await setFocused(page, false);
  await other.bringToFront();
  await expect.poll(added, ready).toEqual([]);
  await chooseSignOut({ email, from: "/contacts", page: other });
  await expectSignedOutUnasked(other);
});

test("stays as today: a Word document that is open and unchanged does not ask", async ({
  person: { email },
  page,
  request,
}) => {
  const matter = await createTestWorkspace(request, "Lease review");
  const { path } = await createUploadedDocumentRoute({
    fileName: "Annex.docx",
    request,
    workspace: matter,
  });
  await page.goto(path, { waitUntil: "commit" });
  await page.locator(".layout-paragraph").first().click(ready);
  await expect(
    page.locator('[aria-label="Document content"][contenteditable="true"]'),
  ).toBeVisible(ready);
  const other = await openOther(page);
  await chooseSignOut({ email, from: "/contacts", page: other });
  await expectSignedOutUnasked(other);
});

for (const { reading, breakLocks } of [
  {
    reading: "fails",
    breakLocks: () => {
      LockManager.prototype.query = async () =>
        await Promise.reject(new DOMException("No access", "SecurityError"));
    },
  },
  {
    reading: "never answers",
    breakLocks: () => {
      LockManager.prototype.query = async () =>
        await Promise.withResolvers<LockManagerSnapshot>().promise;
    },
  },
  {
    reading: "is not offered by the browser",
    breakLocks: () => {
      Reflect.deleteProperty(Navigator.prototype, "locks");
    },
  },
] as const) {
  test(`stays as today: signing out goes on unasked when the reading ${reading}`, async ({
    person: { email },
    page,
  }) => {
    await page.context().addInitScript(breakLocks);
    await typeIntoNewContact(page);
    const other = await openOther(page);
    await chooseSignOut({ email, from: "/contacts", page: other });
    await expectSignedOutUnasked(other);
  });
}

twoOrganizationsTest(
  "stays as today: another organization in a second tab leaves this tab its text",
  async ({ organizations: { email, first, second }, page }) => {
    const expectText = await typeIntoNewContact(page);
    const other = await openOther(page);
    await other.goto("/chat", { waitUntil: "commit" });
    await switchOrganization(other, { email, name: second.name });
    await expect(
      otherOrganizationNotice(page, { shown: first.name, open: second.name })
        .title,
    ).toBeVisible(ready);
    await expectText();
    await switchOrganization(other, { email, name: first.name });
    await expectText();
  },
);
