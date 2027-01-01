import type { APIRequestContext, Page } from "@playwright/test";
import { request as playwrightRequest } from "@playwright/test";
import { panic } from "better-result";
import { randomUUID } from "node:crypto";
import * as v from "valibot";

import { CAPABILITY_REQUEST_HEADER } from "@stll/api-contract/capability-request";
import { organizationCreateOutputSchema } from "@stll/api-contract/organization-create";

import messages from "../../src/i18n/langs/en.json" with { type: "json" };
import { E2E_API_ORIGIN } from "./api";
import { e2eEnv } from "./env";
import { deleteTestOrganization, readOrganizations } from "./organization";
import { test as base } from "./own-organization-test";
import { signInWithEmailOtp } from "./sign-in";
import { expect } from "./test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "./wait-budgets";

const TWO_ORGANIZATIONS_TIMEOUT_MS = 240_000;
const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };

type NamedOrganization = { id: string; name: string };

export const createSecondOrganization = async (
  api: APIRequestContext,
): Promise<NamedOrganization> => {
  const slug = `second-${randomUUID().slice(0, 8)}`;
  const name = `Second ${slug}`;
  const created = await api.post(`${E2E_API_ORIGIN}/v1/organizations`, {
    data: { name, slug },
    headers: {
      "Idempotency-Key": slug,
      [CAPABILITY_REQUEST_HEADER]: "organizations.create",
    },
  });
  expect(created.ok(), await created.text()).toBe(true);
  const { organizationId } = v.parse(
    organizationCreateOutputSchema,
    await created.json(),
  );
  return { id: organizationId, name };
};

/** Null leaves the session with no organization open, as after a sign-in. */
export const activateOrganization = async (
  api: APIRequestContext,
  organizationId: string | null,
) => {
  const activated = await api.post(
    `${E2E_API_ORIGIN}/api/auth/organization/set-active`,
    {
      data: { organizationId },
      headers: { origin: new URL(e2eEnv.webOrigin).origin },
    },
  );
  expect(activated.ok(), await activated.text()).toBe(true);
};

export type TwoOrganizations = {
  /** Open in the browser when the test begins. */
  first: NamedOrganization;
  second: NamedOrganization;
  email: string;
  /** The same person in a session of their own, with that organization open:
   *  what it reads is independent of the browser's session. */
  outside: (organization: NamedOrganization) => Promise<APIRequestContext>;
};

/** `test` for one person who owns two organizations nobody else uses. */
export const test = base.extend<{ organizations: TwoOrganizations }>({
  organizations: [
    async ({ ownOrganization }, runFixture) => {
      const outside = await playwrightRequest.newContext({
        storageState: { cookies: [], origins: [] },
        extraHTTPHeaders: { origin: new URL(e2eEnv.webOrigin).origin },
      });
      try {
        await signInWithEmailOtp(outside, ownOrganization.email);
        const second = await createSecondOrganization(outside);
        const { name: firstName } =
          (await readOrganizations(outside)).find(
            ({ id }) => id === ownOrganization.organizationId,
          ) ?? panic("The first organization is not listed");
        try {
          await runFixture({
            first: { id: ownOrganization.organizationId, name: firstName },
            second,
            email: ownOrganization.email,
            outside: async ({ id }) => {
              await activateOrganization(outside, id);
              return outside;
            },
          });
        } finally {
          await activateOrganization(outside, second.id);
          await deleteTestOrganization(outside, second.id);
          // The browser's session is the owner's, which now cleans up.
          await activateOrganization(
            ownOrganization.api,
            ownOrganization.organizationId,
          );
        }
      } finally {
        await outside.dispose();
      }
    },
    { timeout: TWO_ORGANIZATIONS_TIMEOUT_MS },
  ],
  // Named here so that the pages are closed before their organization goes.
  storageState: async ({ ownOrganization, organizations }, runFixture) => {
    expect(organizations.first.id).toBe(ownOrganization.organizationId);
    await runFixture(await ownOrganization.api.storageState());
  },
});

type ChooseOrganizationOptions = { email: string; name: string };

/** Opens the person's menu, behind the navigation on a phone. */
export const openOrganizationMenu = async (page: Page, email: string) => {
  const person = page.getByRole("button", { name: email });
  const navigation = page
    .locator('[data-sidebar="trigger"]')
    .filter({ visible: true })
    .first();
  await expect(person.or(navigation).first()).toBeVisible(ready);
  if (!(await person.isVisible())) {
    await navigation.click(ready);
  }
  await person.click(ready);
};

/** Chooses another organization the way a person does. */
export const chooseOrganization = async (
  page: Page,
  { email, name }: ChooseOrganizationOptions,
) => {
  await openOrganizationMenu(page, email);
  await page.getByRole("menuitemradio", { name }).click(ready);
};

const FORMER_DOCUMENT = "data-former-document";

/** Switches the organization from its open home, and waits for the new
 *  document: until it is there, the former one still shows the same page. */
export const switchOrganization = async (
  page: Page,
  options: ChooseOrganizationOptions,
) => {
  await expectOrganizationHome(page);
  await page.evaluate((attribute) => {
    document.documentElement.setAttribute(attribute, "");
  }, FORMER_DOCUMENT);
  await chooseOrganization(page, options);
  await expect(page.locator(`html[${FORMER_DOCUMENT}]`)).toHaveCount(0, ready);
  await expectOrganizationHome(page);
};

/** The page an organization opens with, once a question can be typed. */
export const expectOrganizationHome = async (page: Page) => {
  await expect(page).toHaveURL(/\/chat\/?$/u, ready);
  await expect(
    page.getByRole("textbox", { name: /type your question/iu }),
  ).toBeEditable(ready);
};

const NOTICE = messages.session.otherOrganization;

/** The notice of a page whose organization is no longer the browser's. */
export const otherOrganizationNotice = (
  page: Page,
  { shown, open }: { shown: string; open: string },
) => ({
  title: page.getByRole("alert").filter({ hasText: NOTICE.title }).first(),
  stillShown: page
    .getByText(NOTICE.stillShown.replace("{organization}", () => shown))
    .first(),
  notSent: page.getByText(NOTICE.notSent, { exact: true }).first(),
  unsaved: page
    .getByText(
      NOTICE.unsavedUntilSwitchBack.replace("{organization}", () => shown),
    )
    .first(),
  switchBack: page.getByRole("button", { name: NOTICE.switchBack }),
  goOn: page.getByRole("button", {
    name: NOTICE.continueIn.replace("{organization}", () => open),
  }),
});
