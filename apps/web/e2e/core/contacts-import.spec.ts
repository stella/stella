import { readFile } from "node:fs/promises";

import { CORE_WORKFLOW } from "../core/workflows";
import { apiGet, E2E_API_ORIGIN } from "../helpers/api";
import { test } from "../helpers/own-organization-test";
import type { ApiOk } from "../helpers/route-mock";
import { expect } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";
import { readDownload } from "./evidence";

const CSV_ROWS = [
  "type,display_name,first_name,last_name,organization_name,primary_email,registration_number",
  "organization,Moravská strojírna s.r.o.,,,Moravská strojírna s.r.o.,kancelar@moravskastrojirna.example,28194011",
  "person,Klára Dvořáková,Klára,Dvořáková,,klara.dvorakova@pravni-kancelar.example,",
  "organization,Moravská strojírna s.r.o.,,,Moravská strojírna s.r.o.,kancelar@moravskastrojirna.example,28194011",
  "person,Petr Svoboda,Petr,Svoboda,,not-an-email,",
].join("\n");

test(
  "importing a CSV flags duplicates and bad rows, survives a lost reply without doubles, and exports matching counts",
  { tag: CORE_WORKFLOW.contactsImport },
  async ({ page, request }) => {
    const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };
    await page.goto("/contacts/import", { waitUntil: "commit" });

    const [chooser] = await Promise.all([
      page.waitForEvent("filechooser", ready),
      page
        .getByRole("button", { name: /Drop your contacts file here/u })
        .click(ready),
    ]);
    await chooser.setFiles({
      name: "contacts-batch.csv",
      mimeType: "text/csv",
      buffer: Buffer.from(CSV_ROWS, "utf-8"),
    });

    await expect(
      page.getByRole("heading", { name: "Map fields", exact: true }),
    ).toBeVisible(ready);
    await page
      .getByRole("button", { name: "Review import", exact: true })
      .click(ready);

    await expect(
      page.getByText("2 contacts are ready. 2 errors must be fixed.", {
        exact: true,
      }),
    ).toBeVisible(ready);
    await expect(
      page.getByText("Duplicate of an earlier row in this file", {
        exact: true,
      }),
    ).toBeVisible(ready);
    await expect(
      page.getByText("The e-mail address is invalid.", { exact: false }),
    ).toBeVisible(ready);

    // Removing the original frees the later copy, but only after another
    // validation has checked the surviving contacts.
    const resume = Promise.withResolvers<null>();
    const validate = (url: URL) =>
      url.pathname.replace(/\/$/u, "") === "/v1/contacts/import/validate";
    await page.route(validate, async (route) => {
      if (route.request().method() === "POST") {
        await resume.promise;
      }
      await route.fallback();
    });
    try {
      await Promise.all([
        page.waitForRequest(
          (call) => call.method() === "POST" && validate(new URL(call.url())),
          ready,
        ),
        page
          .locator("#import-row-2")
          .getByRole("button", { name: "Remove", exact: true })
          .click(ready),
      ]);
      await expect(
        page.getByRole("button", { name: "Import 1 contact", exact: true }),
      ).toBeDisabled(ready);
    } finally {
      resume.resolve(null);
    }
    await expect(
      page.getByText("Duplicate of an earlier row in this file", {
        exact: true,
      }),
    ).toHaveCount(0, ready);

    // Commit through the real endpoint, then drop only the first reply.
    // The retry must reuse the same importRequestId and create no doubles.
    let droppedOnce = false;
    await page.route(
      (url) => url.pathname.replace(/\/$/u, "") === "/v1/contacts/import",
      async (route) => {
        if (route.request().method() !== "PUT" || droppedOnce) {
          await route.fallback();
          return;
        }
        droppedOnce = true;
        const committed = await route.fetch(ready);
        expect(committed.ok()).toBe(true);
        await route.abort("connectionreset");
      },
    );

    const importButton = page.getByRole("button", {
      name: "Import 2 contacts",
      exact: true,
    });
    await importButton.click(ready);
    await expect(
      page.getByText("Couldn't import contacts.", { exact: true }),
    ).toBeVisible(ready);
    expect(droppedOnce).toBe(true);

    // Retry the same batch: the server replays the receipt instead of duplicating.
    await importButton.click(ready);
    await expect(
      page.getByRole("heading", { name: "Done", exact: true }),
    ).toBeVisible(ready);
    await expect(
      page.getByText("Import complete: 2 created; 0 skipped", { exact: true }),
    ).toBeVisible(ready);

    const readContacts = async () =>
      await apiGet<ApiOk<"v1/contacts", "get">>(request, "/contacts");
    const afterImport = await readContacts();
    expect(
      afterImport.items.map(({ displayName }) => displayName).toSorted(),
    ).toEqual(["Klára Dvořáková", "Moravská strojírna s.r.o."]);

    await page
      .getByRole("link", { name: "Open contacts", exact: true })
      .click(ready);
    await page.waitForURL("**/contacts", ready);
    await page.reload({ waitUntil: "commit" });
    const main = page.getByRole("main");
    await expect(
      main.getByRole("link", {
        name: "Moravská strojírna s.r.o.",
        exact: true,
      }),
    ).toBeVisible(ready);
    await expect(
      main.getByRole("link", { name: "Klára Dvořáková", exact: true }),
    ).toBeVisible(ready);
    await expect(main.getByText("Petr Svoboda")).toHaveCount(0);

    const afterReload = await readContacts();
    expect(
      afterReload.items,
      "retrying after a lost reply must not create duplicate contacts",
    ).toHaveLength(2);

    // Export through the browser and verify the downloaded CSV matches the imported rows.
    const [browserDownload] = await Promise.all([
      page.waitForEvent("download", ready),
      page
        .getByRole("button", { name: "Export CSV", exact: true })
        .click(ready),
    ]);
    const exportedFromBrowser = await readFile(
      await browserDownload.path(),
      "utf-8",
    );
    const exportedLines = exportedFromBrowser.trim().split(/\r?\n/u);
    expect(exportedLines).toHaveLength(3);
    expect(exportedFromBrowser).toContain("Moravská strojírna s.r.o.");
    expect(exportedFromBrowser).toContain("Klára Dvořáková");
    expect(exportedFromBrowser).not.toContain("Petr Svoboda");

    const exportedBytes = await readDownload(
      async () =>
        await request.get(`${E2E_API_ORIGIN}/v1/contacts/export?format=csv`),
    );
    const exportedText = exportedBytes.toString("utf-8").trim();
    const lines = exportedText.split(/\r?\n/u);
    expect(lines).toHaveLength(3);
    expect(exportedText).toContain("Moravská strojírna s.r.o.");
    expect(exportedText).toContain("Klára Dvořáková");
    expect(exportedText).not.toContain("Petr Svoboda");
  },
);
