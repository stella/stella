import type { Page } from "@playwright/test";
import { panic } from "better-result";
import { readFile } from "node:fs/promises";
import path from "node:path";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { ZipArchive } from "@stll/docx-core/zip";

import { apiGet, apiUploadDocx, apiUploadDocxVersion } from "../helpers/api";
import { enterMailedCode, requestCode } from "../helpers/auth-pages";
import { closeNotice } from "../helpers/notice";
import { test } from "../helpers/own-organization-test";
import { openBrowserOf } from "../helpers/people";
import type { ApiOk } from "../helpers/route-mock";
import { openSavedView } from "../helpers/saved-views";
import { expect } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS } from "../helpers/wait-budgets";
import { createTestWorkspace } from "../helpers/workspace";
import { watchColleague } from "./evidence";
import { CORE_WORKFLOW } from "./workflows";

type Entity = ApiOk<"v1/entities/:workspaceId/entity/:entityId", "get">;
type CodeMatch = ApiOk<"v1/verify/:code", "get">;

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS };
const FILE = { name: "Engagement terms.docx", mimeType: DOCX_MIME_TYPE };
const FIRST_TEXT = "Stella E2E test document.";
const SECOND_TEXT = "E2E page fit document.";
const UNKNOWN = "No document with this reference";

const fixture = async (name: string) =>
  await readFile(path.resolve(import.meta.dirname, `../fixtures/${name}`));

/** The link behind the reference in the footer of a downloaded copy. */
const printedLink = async (copy: Buffer) => {
  const archive = await ZipArchive.read(copy);
  const links =
    (await archive.entry("word/_rels/footer1.xml.rels")?.text()) ??
    panic("The copy has no footer links");
  return (
    /Target="(?<link>[^"]*\/verify\/[^"]+)"/u.exec(links)?.groups?.["link"] ??
    panic("The footer names no address to check the document")
  );
};

const documentText = async (page: Page) =>
  (await page.locator(".layout-run-text:visible").allTextContents())
    .join("")
    .replace(/\s+/gu, " ");

test(
  "the reference printed in a copy leads back to its document, also after a newer version",
  { tag: CORE_WORKFLOW.documentCode },
  async ({
    browser,
    browserErrors,
    colleague,
    ownOrganization: { email },
    page,
    request,
  }) => {
    const matter = await createTestWorkspace(request, "document-code");
    const { entityId, fieldId } = await apiUploadDocx(
      request,
      matter.id,
      matter.filePropertyId,
      {
        ...FILE,
        buffer: await fixture("simple.docx"),
      },
    );
    const { currentVersionReference } = await apiGet<Entity>(
      request,
      `/entities/${matter.id}/entity/${entityId}`,
    );
    const reference =
      currentVersionReference ?? panic("The document has no reference");

    await page.goto(`/workspaces/${matter.id}/${matter.viewId}`, {
      waitUntil: "commit",
    });
    await openSavedView(page, "Table", ready);
    await page
      .getByRole("button", { exact: true, name: FILE.name })
      .filter({ hasText: FILE.name })
      .click(ready);
    const downloadWithReference = async () => {
      await page
        .locator('[data-slot="inspector-dock-pane"]:visible')
        .getByRole("button", { name: "Download as…", exact: true })
        .click(ready);
      const withReference = page.getByRole("menuitemcheckbox", {
        name: "Include reference number",
        exact: true,
      });
      await expect(withReference).toBeVisible(ready);
      if ((await withReference.getAttribute("aria-checked")) !== "true") {
        await withReference.click(ready);
      }
      await page
        .getByRole("menuitem", { name: "Download", exact: true })
        .click(ready);
    };
    // The first copy never arrives: the person is told so and asks again.
    let dropped = 0;
    await page.route(
      ({ pathname }) => pathname.startsWith(`/v1/files/${matter.id}/stamped/`),
      async (route) => {
        if (dropped > 0) {
          await route.fallback();
          return;
        }
        dropped += 1;
        await route.abort("connectionreset");
      },
    );
    await downloadWithReference();
    await closeNotice(
      page,
      page.getByRole("heading", { name: "Download failed", exact: true }),
      ready,
    );
    expect(dropped).toBe(1);
    await downloadWithReference();
    // The copy keeps the file's properties, so its reader is asked first.
    await expect(
      page.getByText("Before sharing, review this copy."),
    ).toBeVisible(ready);
    const [download] = await Promise.all([
      page.waitForEvent("download", ready),
      page
        .locator('[data-slot="toast-action"]')
        .filter({ hasText: "Download" })
        .click(ready),
    ]);
    const link = await printedLink(await readFile(await download.path()));
    const code = link.slice(link.lastIndexOf("/") + 1);

    const openedBy = (tab: Page) =>
      tab
        .locator('[data-slot="toast-title"]')
        .filter({ hasText: `Opened via reference ${reference}` });

    // Another device, signed out, and left once at the sign-in.
    const device = await openBrowserOf({ api: null, browser, browserErrors });
    const stopWatching = watchColleague(device.context);
    const reader = device.page;
    try {
      await reader.goto(link, { waitUntil: "commit" });
      const emailField = reader.getByRole("textbox", {
        name: "Email",
        exact: true,
      });
      await expect(emailField).toBeVisible(ready);
      await expect(reader.getByText(FILE.name)).toHaveCount(0);
      await reader.reload({ waitUntil: "commit" });
      await expect(emailField).toBeVisible(ready);
      await requestCode(reader, email);
      await enterMailedCode(reader, email);
      await expect(
        openedBy(reader),
        "signing in leads to the document of the reference",
      ).toBeVisible(ready);
      await expect
        .poll(async () => await documentText(reader), ready)
        .toContain(FIRST_TEXT);
      expect(new URL(reader.url()).searchParams.get("entity")).toBe(entityId);

      // The copy on paper stays as it was when the document gets a version.
      await apiUploadDocxVersion(request, {
        workspaceId: matter.id,
        entityId,
        expectedFieldId: fieldId,
        file: { ...FILE, buffer: await fixture("template-fit.docx") },
      });
      await reader.goto(link, { waitUntil: "commit" });
      await expect(openedBy(reader)).toBeVisible(ready);
      await expect(
        reader.getByText(
          "This reference points to version 1; the current version is 2.",
        ),
        "the person learns that the copy is out of date",
      ).toBeVisible(ready);
      await reader
        .locator('[data-slot="toast-action"]')
        .filter({ hasText: "Version history" })
        .click(ready);
      await expect(
        reader.getByRole("button", { name: /^v2\s+Current/u }),
        "the notice opens the versions",
      ).toBeVisible(ready);
      await expect(reader.getByRole("button", { name: /^v1\b/u })).toBeVisible(
        ready,
      );
      await expect
        .poll(async () => await documentText(reader), ready)
        .toContain(SECOND_TEXT);
    } finally {
      stopWatching();
      await device.close();
    }

    // Outside the matter, the code says no more than one never printed.
    const outside = await openBrowserOf({
      api: colleague.api,
      browser,
      browserErrors,
    });
    try {
      const unprinted = `${code.slice(0, -1)}${code.endsWith("a") ? "b" : "a"}`;
      for (const asked of [unprinted, code]) {
        await outside.page.goto(`/verify/${asked}`, { waitUntil: "commit" });
        await expect(
          outside.page.getByRole("heading", { name: UNKNOWN, exact: true }),
          "a reference names nothing outside the matter",
        ).toBeVisible(ready);
        await expect(outside.page.getByText(matter.name)).toHaveCount(0);
      }
    } finally {
      await outside.close();
    }

    const match = await apiGet<CodeMatch>(request, `/verify/${code}`);
    expect(match).toMatchObject({
      entityId,
      workspaceId: matter.id,
      stamp: reference,
      versionNumber: 1,
      currentVersionNumber: 2,
    });
  },
);
