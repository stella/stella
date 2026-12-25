import { panic } from "better-result";
import * as v from "valibot";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { ZipArchive } from "@stll/docx-core/zip";
import {
  MARKETING_LOCALE_ACCOUNTS,
  PRIMARY_MARKETING_LOCALE,
} from "@stll/playwright-tools/marketing-locales";

import { apiDownloadFileField, apiGet, apiUploadDocx } from "../helpers/api";
import { findFileFieldForProperty, readEntity } from "../helpers/docx";
import { buildLetterheadDocx } from "../helpers/letterhead";
import { readOrganizations } from "../helpers/organization";
import { test } from "../helpers/own-organization-test";
import { apiAnswer } from "../helpers/people";
import { expectRefused } from "../helpers/refusal";
import type { ApiOk } from "../helpers/route-mock";
import { expect } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";
import { createTestWorkspace } from "../helpers/workspace";
import { CORE_WORKFLOW } from "./workflows";

const { organizationSlug: TAKEN_HANDLE } =
  MARKETING_LOCALE_ACCOUNTS[PRIMARY_MARKETING_LOCALE];
const LETTERHEAD_MARKER = "Lindqvist and Oduya, attorneys";
const DOCUMENT_NAME = "Letter to the landlord";

const createdDocument = v.object({ entityId: v.string() });

test(
  "a firm takes a new handle, names its countries and puts its letterhead on a new document",
  { tag: CORE_WORKFLOW.firmIdentity },
  async ({ browserErrors, colleague, ownOrganization, page, request }) => {
    const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };
    const matter = await createTestWorkspace(request, "Lease of the mill");
    const letterheadFile = await buildLetterheadDocx(LETTERHEAD_MARKER);
    // A matter without files offers only the upload, not the Add menu.
    await apiUploadDocx(request, matter.id, matter.filePropertyId, {
      name: "Survey of the mill.docx",
      mimeType: DOCX_MIME_TYPE,
      buffer: await buildLetterheadDocx("Survey of the mill"),
    });
    const handleSeenBy = async (api: typeof request) =>
      (await readOrganizations(api)).find(
        ({ id }) => id === ownOrganization.organizationId,
      )?.slug;
    const oldHandle =
      (await handleSeenBy(request)) ?? panic("The organization has no handle");
    const newHandle = `${oldHandle}-chambers`;
    const openGeneral = async () => {
      await page.goto("/settings/organization/general", {
        waitUntil: "commit",
      });
    };
    /** Does something on the page and waits until its write was accepted. */
    const saved = async (
      { method, path }: { method: string; path: string },
      act: () => Promise<void>,
    ) => {
      const [response] = await Promise.all([
        page.waitForResponse(
          (answer) =>
            answer.request().method() === method &&
            new URL(answer.url()).pathname.replace(/\/$/u, "") === path,
          ready,
        ),
        act(),
      ]);
      expect(response.ok(), `${method} ${path}`).toBe(true);
      return response;
    };

    // 1. A handle another firm holds is refused; a free one is taken.
    await openGeneral();
    await page
      .getByRole("button", { name: "Change handle", exact: true })
      .click(ready);
    const dialog = page.getByRole("dialog", { name: "Change handle" });
    const handle = dialog.getByRole("textbox", {
      name: "Organization handle",
      exact: true,
    });
    const saveHandle = dialog.getByRole("button", {
      name: "Save changes",
      exact: true,
    });
    await expect(handle).toHaveValue(oldHandle, ready);
    await handle.fill(TAKEN_HANDLE, ready);
    browserErrors.expectCaptured(/status of 409 \(Conflict\)/u);
    await saveHandle.click(ready);
    await expect(
      dialog.getByRole("alert").filter({
        hasText: "This handle is already used by another organization.",
      }),
    ).toBeVisible(ready);
    expect(
      await handleSeenBy(request),
      "a refused handle leaves the old one in place",
    ).toBe(oldHandle);
    await handle.fill(newHandle, ready);
    await saveHandle.click(ready);
    await expect(dialog).toHaveCount(0, ready);

    // 2. The first country leads until another one is made primary.
    const country = (name: string) =>
      page.getByRole("button", { name: new RegExp(`^${name}`, "u") });
    const makePrimary = page.getByRole("button", {
      name: "Make Czechia primary",
      exact: true,
    });
    const search = page.getByRole("textbox", {
      name: "Search countries",
      exact: true,
    });
    const jurisdictionsWrite = {
      method: "POST",
      path: "/v1/organization-settings/practice-jurisdictions",
    };
    const openCountries = async () =>
      await page.getByRole("button", { name: /^Jurisdictions:/u }).click(ready);
    await openCountries();
    for (const name of ["Germany", "Czechia"]) {
      await search.fill(name, ready);
      await saved(
        jurisdictionsWrite,
        async () => await country(name).click(ready),
      );
    }
    await saved(jurisdictionsWrite, async () => await makePrimary.click(ready));

    // The owner comes back later: the page shows what was stored.
    await openGeneral();
    await expect(
      page.getByText(newHandle, { exact: true }),
      "the page shows the handle the firm took",
    ).toBeVisible(ready);
    await openCountries();
    await expect(country("Germany")).toHaveAttribute(
      "aria-pressed",
      "true",
      ready,
    );
    await expect(
      makePrimary,
      "the country the owner made primary leads",
    ).toHaveAttribute("aria-pressed", "true", ready);
    const settings = await apiGet<ApiOk<"v1/organization-settings", "get">>(
      request,
      "/organization-settings",
    );
    expect(
      settings.practiceJurisdictions.toSorted((left, right) =>
        left.countryCode.localeCompare(right.countryCode),
      ),
      "Czechia leads and Germany stays",
    ).toEqual([
      { countryCode: "CZ", isPrimary: true },
      { countryCode: "DE", isPrimary: false },
    ]);
    // A firm without a time zone of its own counts its days by that country.
    expect(settings.timeZone).toBe("Europe/Prague");
    expect(
      await handleSeenBy(colleague.api),
      "a colleague sees the new handle",
    ).toBe(newHandle);

    // 3. The letterhead goes on the next new document without being asked for.
    const letterheadPath = "/v1/organization-settings/letterhead";
    const letterhead = page
      .getByRole("listitem")
      .filter({ hasText: "Organization letterhead" });
    await expect(letterhead.getByRole("status")).toHaveText("None", ready);
    await saved({ method: "POST", path: letterheadPath }, async () => {
      const [chooser] = await Promise.all([
        page.waitForEvent("filechooser", ready),
        letterhead
          .getByRole("button", { name: "Choose file", exact: true })
          .click(ready),
      ]);
      await chooser.setFiles({
        name: "letterhead.docx",
        mimeType: DOCX_MIME_TYPE,
        buffer: letterheadFile,
      });
    });
    await expect(letterhead.getByRole("status")).toHaveText("Active", ready);

    const views = await apiGet<ApiOk<"v1/views/:workspaceId", "get">>(
      request,
      `/views/${matter.id}`,
    );
    const filesView =
      views.find(
        (view) => "layout" in view && view.layout.type === "filesystem",
      ) ?? panic("The matter has no Files view");
    await page.goto(`/workspaces/${matter.id}/${filesView.id}`, {
      waitUntil: "commit",
    });
    await page
      .getByRole("button", { name: "Add", exact: true })
      .first()
      .click(ready);
    await page
      .getByRole("menuitem", { name: "New DOCX document", exact: true })
      .click(ready);
    const composer = page.getByRole("dialog", { name: "New DOCX document" });
    await composer
      .getByRole("textbox", { name: "Name", exact: true })
      .fill(DOCUMENT_NAME, ready);
    const answer = await saved(
      { method: "PUT", path: `/v1/entities/${matter.id}/blank-document` },
      async () =>
        await composer
          .getByRole("button", { name: "Create", exact: true })
          .click(ready),
    );
    const { entityId } = v.parse(createdDocument, await answer.json());
    await expect(composer).toHaveCount(0, ready);

    // A colleague without the right changes none of it.
    const readFirm = async () => ({
      handle: await handleSeenBy(request),
      countries: (
        await apiGet<ApiOk<"v1/organization-settings", "get">>(
          request,
          "/organization-settings",
        )
      ).practiceJurisdictions,
      letterhead: await apiGet<
        ApiOk<"v1/organization-settings/letterhead", "get">
      >(request, "/organization-settings/letterhead"),
    });
    const firm = await readFirm();
    expect(firm.letterhead.configured).toBe(true);
    const { revision } = firm.letterhead;
    expectRefused({
      call: "a colleague's change of the handle",
      answer: await apiAnswer(colleague.api, {
        method: "POST",
        path: "/organizations/slug",
        data: { type: "explicit", slug: `${oldHandle}-annex` },
      }),
      status: 403,
    });
    expectRefused({
      call: "a colleague's change of the countries",
      answer: await apiAnswer(colleague.api, {
        method: "POST",
        path: "/organization-settings/practice-jurisdictions",
        data: { add: ["AT"], remove: ["DE"], primary: "AT" },
      }),
      status: 403,
    });
    expectRefused({
      call: "a colleague's new letterhead",
      answer: await apiAnswer(colleague.api, {
        method: "POST",
        path: "/organization-settings/letterhead",
        multipart: {
          revision,
          file: {
            name: "another-letterhead.docx",
            mimeType: DOCX_MIME_TYPE,
            buffer: await buildLetterheadDocx("Another letterhead"),
          },
        },
      }),
      status: 403,
    });
    expectRefused({
      call: "a colleague's removal of the letterhead",
      answer: await apiAnswer(colleague.api, {
        method: "DELETE",
        path: "/organization-settings/letterhead",
        data: { revision },
      }),
      status: 403,
    });
    expect(
      await readFirm(),
      "the firm keeps what the owner chose after the refusals",
    ).toEqual(firm);

    const readHeaders = async () => {
      const entity = await readEntity(request, matter.id, entityId);
      const file =
        findFileFieldForProperty(entity, matter.filePropertyId) ??
        panic("The new document has no file");
      const archive = await ZipArchive.read(
        await apiDownloadFileField(request, matter.id, file.id),
      );
      const headers = await Promise.all(
        archive
          .entries()
          .filter(({ path }) => /^word\/header\d+\.xml$/u.test(path))
          .map(async (entry) => await entry.text()),
      );
      return headers.join("\n");
    };
    expect(
      await readHeaders(),
      "the new document carries the firm's letterhead",
    ).toContain(LETTERHEAD_MARKER);

    // 4. Removing the letterhead leaves the letter already written as it is.
    await openGeneral();
    await letterhead
      .getByRole("button", { name: "Remove", exact: true })
      .click(ready);
    const question = page.getByRole("alertdialog", {
      name: "Are you sure?",
      exact: true,
    });
    await question
      .getByRole("textbox", {
        name: "Type Organization letterhead to confirm.",
      })
      .fill("Organization letterhead", ready);
    await saved(
      { method: "DELETE", path: letterheadPath },
      async () =>
        await question
          .getByRole("button", { name: "Remove", exact: true })
          .click(ready),
    );
    await page.reload({ waitUntil: "commit" });
    await expect(
      letterhead.getByRole("status"),
      "the removed letterhead is gone after a reload",
    ).toHaveText("None", ready);
    expect(await readHeaders()).toContain(LETTERHEAD_MARKER);

    // 5. The activity log says what changed, from what, to what.
    await page.goto("/settings/organization/audit-logs", {
      waitUntil: "commit",
    });
    await page
      .getByRole("button", { name: "More filters", exact: true })
      .click(ready);
    await page
      .getByRole("textbox", { name: "Item type", exact: true })
      .fill("organization settings", ready);
    const entry = (text: string) =>
      page.getByRole("listitem").getByRole("button").filter({ hasText: text });
    await expect(
      entry(`Slug: ${oldHandle} → ${newHandle}`),
      "the activity log keeps the old and the new handle",
    ).toHaveCount(1, ready);
    await expect(
      entry("Practice Jurisdictions:"),
      "every change of the countries has its own entry",
    ).toHaveCount(3, ready);
  },
);
