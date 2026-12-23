import type { Page } from "@playwright/test";
import { readFile } from "node:fs/promises";

import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
} from "@stll/api-contract/audit-log";
import { ZipArchive } from "@stll/docx-core/zip";

import { CORE_WORKFLOW } from "../core/workflows";
import { API_REQUEST_TIMEOUT_MS, apiGet } from "../helpers/api";
import { enterMailedCode, requestCode } from "../helpers/auth-pages";
import { createUploadedDocumentRoute } from "../helpers/document";
import { readOrganizationSession } from "../helpers/member-test";
import { readOrganizations } from "../helpers/organization";
import { test } from "../helpers/own-organization-test";
import { apiAnswer, openBrowserOf } from "../helpers/people";
import { expect } from "../helpers/test";
import {
  PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
  PLAYWRIGHT_EXPECT_TIMEOUT_60_SECONDS_MS,
} from "../helpers/wait-budgets";
import { createTestWorkspace } from "../helpers/workspace";

const SECURITY_PAGE = "/settings/account/security";
const ORGANIZATION_PAGE = "/settings/organization/general";
const AGREEMENT = "Sluice repair agreement.docx";

/** The files of an archive, downloaded the way a person does. */
const downloadArchive = async (page: Page, timeout: number) => {
  const [download] = await Promise.all([
    page.waitForEvent("download", { timeout }),
    page
      .getByRole("link", { name: "Download", exact: true })
      .click({ timeout }),
  ]);
  const archive = await ZipArchive.read(await readFile(await download.path()));
  return async (name: string) => {
    const text = await archive.entry(name)?.text();
    expect(text, name).toBeDefined();
    return text ?? "";
  };
};

test(
  "an owner takes the data out, deletes the organization and nothing of it is left",
  { tag: CORE_WORKFLOW.dataExportDelete },
  async ({
    browser,
    browserErrors,
    colleague,
    ownOrganization: { email, organizationId },
    page,
    request,
  }) => {
    const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };
    // Both archives are written by a background worker.
    const prepared = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_60_SECONDS_MS };
    const { user } = await readOrganizationSession(request);
    const matter = await createTestWorkspace(request, "Sluice repair", {
      memberUserIds: [colleague.userId],
    });
    const { entityId, path } = await createUploadedDocumentRoute({
      fileName: AGREEMENT,
      request,
      workspace: matter,
    });
    const fieldId =
      new URLSearchParams(path.split("?").at(1)).get("field") ?? "";
    const { presignedUrl } = await apiGet<{ presignedUrl: string }>(
      request,
      `/files/${matter.id}/url/${fieldId}?purpose=download`,
    );
    const storedFileStatus = async () =>
      (
        await request.get(presignedUrl, { timeout: API_REQUEST_TIMEOUT_MS })
      ).status();
    expect(await storedFileStatus()).toBe(200);

    // Their own data: asked for, left alone through a reload, downloaded.
    await page.goto(SECURITY_PAGE, { waitUntil: "commit" });
    await page
      .getByRole("button", { name: "Prepare export", exact: true })
      .click(ready);
    await expect(
      page
        .getByText("Preparing your export. You can close this page.")
        .or(page.getByRole("link", { name: "Download", exact: true }))
        .first(),
    ).toBeVisible(ready);
    await page.reload({ waitUntil: "commit" });
    const personal = await downloadArchive(page, prepared.timeout);
    expect(await personal("user.json")).toContain(email);
    expect(await personal("member.json")).toContain(organizationId);

    // The activity log of the organization.
    await page.goto(ORGANIZATION_PAGE, { waitUntil: "commit" });
    await page
      .getByRole("button", { name: "Export activity log", exact: true })
      .click(ready);
    const activity = await downloadArchive(page, prepared.timeout);
    const entries = (await activity("audit-logs.csv")).split("\n");
    const created = entries.filter((entry) =>
      entry.includes(
        `${AUDIT_ACTION.CREATE},${AUDIT_RESOURCE_TYPE.WORKSPACE},${matter.id},`,
      ),
    );
    expect(created).toHaveLength(1);
    expect(created.at(0)).toContain(user.id);
    expect(created.at(0)).toContain(matter.name);
    expect(entries.join("\n")).toContain(entityId);
    expect(JSON.parse(await activity("manifest.json"))).toMatchObject({
      auditRowCount: entries.length - 1,
      matterWithheldRowCount: 0,
      organizationId,
    });
    await expect(
      page.getByText(
        "The activity log archive is ready. You can now delete the organization.",
      ),
    ).toBeVisible(ready);

    // Deleted only once its name is typed.
    const organization = (await readOrganizations(request)).find(
      ({ id }) => id === organizationId,
    );
    const name = organization?.name ?? "";
    expect(name).not.toBe("");
    await page
      .getByRole("button", { name: "Delete organization", exact: true })
      .click(ready);
    const dialog = page.getByRole("alertdialog", {
      name: "Delete organization",
    });
    const confirmation = dialog.getByRole("textbox", {
      name: `Type ${name} to confirm.`,
    });
    const confirm = dialog.getByRole("button", {
      name: "Delete organization",
      exact: true,
    });
    await confirmation.fill(name.slice(0, -1));
    await expect(confirm).toBeDisabled();
    await confirmation.fill(name);
    await confirm.click(ready);
    await expect(
      page.getByText("The organization has been deleted.").first(),
    ).toBeVisible(ready);
    // Whoever has no organization is asked to name one.
    const nameYourTeam = { name: "Name your team", exact: true };
    await expect(page.getByRole("heading", nameYourTeam)).toBeVisible(ready);

    expect(await readOrganizations(request)).toEqual([]);

    // Nobody reaches what was in it, and the file itself is erased. An expired
    // link would answer 403, so only 404 says the file is gone.
    for (const api of [request, colleague.api]) {
      for (const kept of [
        `/workspaces/${matter.id}`,
        `/entities/${matter.id}/entity/${entityId}`,
        `/files/${matter.id}/url/${fieldId}?purpose=download`,
      ]) {
        const answer = await apiAnswer(api, { method: "GET", path: kept });
        expect([401, 403, 404], `${kept}: ${answer.body}`).toContain(
          answer.status,
        );
        expect(answer.body).not.toContain(matter.name);
        expect(answer.body).not.toContain(AGREEMENT);
      }
    }
    expect(await readOrganizations(colleague.api)).toEqual([]);
    await expect.poll(storedFileStatus, prepared).toBe(404);

    // A new sign-in finds no trace of it either.
    const elsewhere = await openBrowserOf({
      api: null,
      browser,
      browserErrors,
    });
    try {
      const signIn = await elsewhere.openTab();
      await signIn.goto("/auth", { waitUntil: "commit" });
      await requestCode(signIn, email);
      await enterMailedCode(signIn, email);
      await expect(signIn.getByRole("heading", nameYourTeam)).toBeVisible(
        ready,
      );
      for (const gone of [name, matter.name]) {
        await expect(signIn.getByText(gone)).toHaveCount(0);
      }
    } finally {
      await elsewhere.close();
    }

    await page.goto(`/workspaces/${matter.id}/${matter.viewId}`, {
      waitUntil: "commit",
    });
    await expect(page.getByRole("heading", nameYourTeam)).toBeVisible(ready);
    await expect(page.getByText(matter.name)).toHaveCount(0);
  },
);
