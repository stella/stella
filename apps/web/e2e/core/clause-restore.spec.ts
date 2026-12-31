import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import {
  apiDownloadFileField,
  apiGet,
  apiUploadTemplate,
  apiWrite,
} from "../helpers/api";
import { plainDocumentText, readDocumentXml } from "../helpers/docx";
import { docxWithParagraphs } from "../helpers/docx-fixture";
import { test } from "../helpers/own-organization-test";
import type { ApiOk } from "../helpers/route-mock";
import { expect } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS } from "../helpers/wait-budgets";
import { createTestWorkspace } from "../helpers/workspace";
import { CORE_WORKFLOW } from "./workflows";

type Clause = ApiOk<"v1/clauses/:clauseId", "get">;
type TemplateClauses = ApiOk<"v1/templates/:templateId/clauses", "get">;

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS };

const CONFIDENTIALITY = {
  title: "Confidentiality of drafts",
  earlier: "Drafts stay confidential for two years.",
  later: "Drafts stay confidential for ninety days.",
};
const LIABILITY = {
  title: "Limit of liability",
  earlier: "Liability ends at the price paid.",
  later: "Liability ends at twice the price paid.",
};
const TEMPLATE = "Consultancy agreement";

test(
  "an earlier clause wording is restored through a failed request and reaches a template with the other changed clause",
  { tag: CORE_WORKFLOW.clauseRestore },
  async ({ page, request }) => {
    const matter = await createTestWorkspace(request, "clause-restore");
    const createClause = async (title: string, text: string) => {
      const { id } = await apiWrite(request, {
        method: "put",
        path: "v1/clauses",
        body: { title, body: [{ text }] },
      });
      return id;
    };
    const publish = async (clauseId: string, text: string) =>
      await apiWrite(request, {
        method: "post",
        path: "v1/clauses/:clauseId",
        params: { clauseId },
        body: {
          body: [{ text }],
          snapshotVersion: true,
          expectedUpdatedAt: (
            await apiGet<Clause>(request, `/clauses/${clauseId}`)
          ).updatedAt,
        },
      });
    const confidentiality = await createClause(
      CONFIDENTIALITY.title,
      CONFIDENTIALITY.earlier,
    );
    await publish(confidentiality, CONFIDENTIALITY.later);
    const liability = await createClause(LIABILITY.title, LIABILITY.earlier);

    const template = await apiUploadTemplate(request, {
      name: TEMPLATE,
      file: {
        name: "consultancy-agreement.docx",
        mimeType: DOCX_MIME_TYPE,
        // The editor opens in the first paragraph. On a clause slot it would
        // show that slot in place of the overview with the count.
        buffer: await docxWithParagraphs([
          "The parties agree as follows.",
          '{{ clause("Confidentiality") }}',
          '{{ clause("Liability") }}',
        ]),
      },
    });
    for (const link of [
      { clauseId: confidentiality, slotName: "Confidentiality" },
      { clauseId: liability, slotName: "Liability" },
    ]) {
      await apiWrite(request, {
        method: "put",
        path: "v1/templates/:templateId/clauses",
        params: { templateId: template.id },
        body: link,
      });
    }
    await publish(liability, LIABILITY.later);

    const clausePage = `/knowledge/clauses?clause=${confidentiality}`;
    await page.goto(clausePage, { waitUntil: "commit" });
    const wording = page.locator('[contenteditable="true"]').first();
    await expect(wording).toContainText(CONFIDENTIALITY.later, ready);
    await page.getByRole("tab", { name: "History", exact: true }).click(ready);
    await page
      .getByRole("listitem")
      .filter({ has: page.getByText("Version 1", { exact: true }) })
      .getByRole("button", { name: "Restore this version", exact: true })
      .click(ready);
    const confirm = page.getByRole("alertdialog", {
      name: "Restore this version",
    });
    const restore = confirm.getByRole("button", {
      name: "Restore this version",
      exact: true,
    });

    // The connection drops before the request reaches the API.
    let dropped = 0;
    await page.route(
      /\/v1\/clauses\/[^/]+\/versions\/[^/]+\/restore\/?$/u,
      async (route) => {
        if (dropped > 0) {
          await route.fallback();
          return;
        }
        dropped += 1;
        await route.abort("connectionreset");
      },
    );
    await restore.click(ready);
    await expect(
      page.getByRole("heading", { name: "Failed to save", exact: true }),
    ).toBeVisible(ready);
    expect(dropped).toBe(1);
    await expect(restore).toBeEnabled(ready);
    await restore.click(ready);
    await expect(
      page.getByRole("heading", { name: "Version restored", exact: true }),
    ).toBeVisible(ready);
    await expect(confirm).toBeHidden(ready);

    const stored = await apiGet<Clause>(request, `/clauses/${confidentiality}`);
    expect(
      stored.body.map(({ text }) => text),
      "the earlier wording stands again",
    ).toEqual([CONFIDENTIALITY.earlier]);
    expect(
      stored.versions.map(({ version }) => version),
      "restoring adds one version and keeps the others",
    ).toEqual([3, 2, 1]);
    await page.reload({ waitUntil: "commit" });
    await expect(wording).toContainText(CONFIDENTIALITY.earlier, ready);

    await page.goto(`/knowledge/templates?template=${template.id}`, {
      waitUntil: "commit",
    });
    const outdated = page.getByRole("button", {
      name: "2 need update",
      exact: true,
    });
    await outdated.click(ready);
    await page
      .getByRole("button", { name: "Sync all outdated", exact: true })
      .click(ready);
    await expect(
      page.getByRole("heading", { name: "2 clauses synced", exact: true }),
    ).toBeVisible(ready);
    await expect(outdated).toBeHidden(ready);

    await page.reload({ waitUntil: "commit" });
    await expect(
      page.getByTestId("folio-editor").locator("[data-page-number]").first(),
    ).toBeVisible(ready);
    await expect(page.getByText(/\b2 clauses$/u)).toBeVisible(ready);
    await expect(outdated).toHaveCount(0);
    const { links } = await apiGet<TemplateClauses>(
      request,
      `/templates/${template.id}/clauses`,
    );
    expect(links.map(({ isOutdated }) => isOutdated)).toEqual([false, false]);

    const filled = await apiWrite(request, {
      method: "post",
      path: "v1/templates/:templateId/fill-to/:workspaceId",
      params: { templateId: template.id, workspaceId: matter.id },
      body: { values: {}, name: "Consultancy agreement.docx" },
    });
    const text = plainDocumentText(
      await readDocumentXml(
        await apiDownloadFileField(request, matter.id, filled.fieldId),
      ),
    );
    expect(text).toContain(CONFIDENTIALITY.earlier);
    expect(text).toContain(LIABILITY.later);
    expect(text).not.toContain(CONFIDENTIALITY.later);
    expect(text).not.toContain(LIABILITY.earlier);
  },
);
