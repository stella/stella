import type { Page } from "@playwright/test";

import type { UiLocale } from "@stll/locales";

import { E2E_API_ORIGIN } from "./api";
import {
  createTemporaryOrganization,
  objectValue,
  stringField,
} from "./temporary-organization";
import { expect } from "./test";

type CreateProfileTestSessionOptions = {
  page: Page;
  label: string;
  webUrl: string;
  locale?: UiLocale;
};

export const createProfileTestSession = async ({
  page,
  label,
  webUrl,
  locale,
}: CreateProfileTestSessionOptions): Promise<{
  cleanup: () => Promise<void>;
}> => {
  const { api, email, organizationId, cleanup, rollBack } =
    await createTemporaryOrganization({ label, webUrl });

  try {
    if (locale !== undefined) {
      const updated = await api.post(`${E2E_API_ORIGIN}/api/auth/update-user`, {
        data: { locale },
      });
      expect(updated.ok(), await updated.text()).toBe(true);
    }

    const storageState = await api.storageState();
    await page.context().clearCookies();
    await page.goto("/auth", { waitUntil: "domcontentloaded" });
    await page.evaluate(() => {
      localStorage.clear();
      sessionStorage.clear();
    });
    await page.context().addCookies(storageState.cookies);

    const importedSession = await page.request.get(
      `${E2E_API_ORIGIN}/api/auth/get-session`,
    );
    expect(importedSession.ok(), await importedSession.text()).toBe(true);
    const imported = objectValue(await importedSession.json());
    expect(stringField(objectValue(imported["user"]), "email")).toBe(email);
    expect(
      stringField(objectValue(imported["session"]), "activeOrganizationId"),
    ).toBe(organizationId);

    return { cleanup };
  } catch (error) {
    return await rollBack(error);
  }
};
