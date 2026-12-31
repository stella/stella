import type { Page } from "@playwright/test";
import { Result } from "better-result";

import messages from "../../src/i18n/langs/en.json" with { type: "json" };
import { apiGet, apiPut } from "../helpers/api";
import { e2eEnv } from "../helpers/env";
import { deleteTestOrganization } from "../helpers/organization";
import { EXPECTS_DEV_RUNTIME } from "../helpers/runtime-mode";
import {
  createTemporaryOrganization,
  type TemporaryOrganization,
} from "../helpers/temporary-organization";
import { expect, test as base } from "../helpers/test";
import {
  activateOrganization,
  createSecondOrganization,
} from "../helpers/two-organizations-test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };
const TEXT = "Call after the filing deadline";
const SAME_DOCUMENT = "data-same-document";
/** Deleting an organization waits up to two minutes for the audit export. */
const PERSON_TIMEOUT_MS = 480_000;

/** One person with two organizations for all tests of a worker. */
const test = base.extend<object, { person: TemporaryOrganization }>({
  person: [
    async ({ browserName }, runFixture) => {
      const person = await createTemporaryOrganization({
        label: `contact-fields-${browserName}`,
        webUrl: e2eEnv.webOrigin,
      });
      const second = await createSecondOrganization(person.api).catch(
        async (error: unknown) => await person.rollBack(error),
      );
      const removeSecond = async () => {
        await activateOrganization(person.api, second.id);
        await deleteTestOrganization(person.api, second.id);
      };
      // Deleting an organization exports the one that is open.
      const openFirst = async () =>
        await activateOrganization(person.api, person.organizationId);
      try {
        await runFixture(person);
      } finally {
        // Each step runs whatever the one before it answered, and the report
        // begins with the first failure.
        const failures: string[] = [];
        for (const step of [removeSecond, openFirst, person.cleanup]) {
          const done = await Result.tryPromise(step);
          if (Result.isError(done)) {
            const { cause } = done.error;
            // The person's own cleanup keeps the server's answer as its cause.
            failures.push(
              cause instanceof Error && cause.cause instanceof Error
                ? `${cause.message}: ${cause.cause.message}`
                : String(cause),
            );
          }
        }
        expect(failures, "removing the person's organizations").toEqual([]);
      }
    },
    { scope: "worker", timeout: PERSON_TIMEOUT_MS },
  ],
  storageState: async ({ person }, runFixture) => {
    await activateOrganization(person.api, person.organizationId);
    await runFixture(await person.api.storageState());
  },
});

const FIELDS = [
  {
    name: "note",
    open: async (page: Page) => {
      await page.getByRole("button", { name: "Add a note" }).click(ready);
      return page.getByRole("textbox", { name: "Notes" });
    },
  },
  {
    name: "custom field",
    open: async (page: Page) =>
      page.getByRole("textbox", { name: messages.contacts.customFields.value }),
  },
];

for (const { name, open } of FIELDS) {
  test(`a contact's ${name} keeps its text until an organization is chosen`, async ({
    browserErrors,
    page,
    person,
  }) => {
    browserErrors.expectCaptured(/status of 401 \(Unauthorized\)/u);
    if (EXPECTS_DEV_RUNTIME) {
      browserErrors.expectCaptured(/Please sign in again\./u);
    }
    const { id } = await apiPut<{ id: string }>(person.api, "/contacts", {
      type: "person",
      firstName: "Marta",
      lastName: "Vrbová",
      displayName: "Marta Vrbová",
      metadata: {
        version: 1,
        customFields: [{ id: "reference", label: "Reference", value: "" }],
      },
    });
    await page.goto(`/contacts/${id}`, { waitUntil: "commit" });
    const field = await open(page);
    await field.fill(TEXT, ready);
    await page.evaluate((attribute) => {
      document.documentElement.setAttribute(attribute, "");
    }, SAME_DOCUMENT);

    await activateOrganization(page.request, null);
    await field.blur();
    await expect(
      page.getByText(messages.session.noOrganization.title).first(),
    ).toBeVisible(ready);
    await expect(field).toHaveValue(TEXT);

    const choice = await page.context().newPage();
    await choice.goto("/auth/organization", { waitUntil: "commit" });
    await choice
      .getByRole("button", { name: person.organizationName })
      .click(ready);
    await expect(choice).not.toHaveURL(/\/auth/u, ready);
    await page.bringToFront();

    await expect(page.locator(`html[${SAME_DOCUMENT}]`)).toHaveCount(1);
    await expect(field).toHaveValue(TEXT);
    await field.click(ready);
    await field.blur();
    await expect
      .poll(
        async () => JSON.stringify(await apiGet(person.api, `/contacts/${id}`)),
        ready,
      )
      .toContain(TEXT);
  });
}
