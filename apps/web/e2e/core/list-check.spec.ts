import { request as playwrightRequest } from "@playwright/test";
import { panic } from "better-result";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import * as v from "valibot";

import { LIST_ITEM_TYPE } from "@stll/api-contract/entity-options";
import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { ZipArchive } from "@stll/docx-core/zip";
import { Temporal } from "@stll/time";

import { CORE_WORKFLOW } from "../core/workflows";
import {
  apiGet,
  apiPut,
  apiUploadDocx,
  apiUploadDocxVersion,
  E2E_API_ORIGIN,
} from "../helpers/api";
import type { ApiOk } from "../helpers/route-mock";
import { signInWithEmailOtp } from "../helpers/sign-in";
import { expect, test } from "../helpers/test";
import {
  PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
  PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS,
} from "../helpers/wait-budgets";
import { createTestWorkspace, deleteTestWorkspace } from "../helpers/workspace";

type VerificationRun = ApiOk<
  "v1/lists/:workspaceId/verifications/:runId",
  "get"
>;

const CONTENT_TYPES_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`;

const ROOT_RELS_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`;

const buildDocx = async (paragraph: string): Promise<Buffer> => {
  const zip = new ZipArchive();
  zip.set("[Content_Types].xml", CONTENT_TYPES_XML);
  zip.set("_rels/.rels", ROOT_RELS_XML);
  zip.set(
    "word/document.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:r><w:t>${paragraph}</w:t></w:r></w:p>
  </w:body>
</w:document>`,
  );
  return Buffer.from(await zip.generate());
};

const FACT_DATE = Temporal.Now.plainDateISO("UTC")
  .subtract({ months: 1 })
  .toString();
const FACT_STATEMENT = `Kamenolom Morava paid 450,000 CZK under the quarry lease on ${FACT_DATE}.`;
const INITIAL_CLAIM =
  "Kamenolom Morava paid 450,000 CZK under the quarry lease.";
const REPLACED_CLAIM =
  "Kamenolom Morava did not pay 450,000 CZK under the quarry lease.";
const OVERRIDE_REASON =
  "Bank statement reflects a partial instalment pending settlement.";

test(
  "checking a document against a facts list persists a reviewer override and re-checks after the source is replaced",
  { tag: CORE_WORKFLOW.listCheck },
  async ({ page }, testInfo) => {
    // timeout: two background verification runs execute scripted-model passes
    test.setTimeout(90_000);
    const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };
    const jobReady = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS };

    const fixture = v.parse(
      v.object({ organizationId: v.string(), email: v.string() }),
      JSON.parse(
        await readFile(
          path.resolve(
            import.meta.dirname,
            "../../../../.playwright/feature-access.json",
          ),
          "utf-8",
        ),
      ),
    );
    const api = await playwrightRequest.newContext({
      extraHTTPHeaders: {
        origin: new URL(
          test.info().project.use.baseURL ?? "http://localhost:3000",
        ).origin,
      },
    });
    try {
      await signInWithEmailOtp(api, fixture.email);
      const active = await api.post(
        `${E2E_API_ORIGIN}/api/auth/organization/set-active`,
        {
          data: { organizationId: fixture.organizationId },
        },
      );
      expect(active.ok(), await active.text()).toBe(true);

      const workspace = await createTestWorkspace(api, "list-check-journey");
      try {
        const list = await apiPut<ApiOk<"v1/lists/:workspaceId", "put">>(
          api,
          `/lists/${workspace.id}`,
          { name: "Quarry lease facts" },
        );
        await apiPut(api, `/tasks/${workspace.id}`, {
          listId: list.id,
          listItemType: LIST_ITEM_TYPE.FACT,
          name: FACT_STATEMENT,
        });
        const uploaded = await apiUploadDocx(
          api,
          workspace.id,
          workspace.filePropertyId,
          {
            name: "claim-statement.docx",
            mimeType: DOCX_MIME_TYPE,
            buffer: await buildDocx(INITIAL_CLAIM),
          },
        );
        const avtViewId = randomUUID();
        await apiPut(api, `/views/${workspace.id}`, {
          id: avtViewId,
          name: "Verification",
          layout: {
            version: 1,
            type: "avt",
            filters: [],
            sorts: [],
            hiddenProperties: [],
            calculations: [],
            listId: list.id,
          },
        });

        const state = await api.storageState();
        await page.context().clearCookies();
        await page.context().addCookies(state.cookies);

        const viewUrl = `/workspaces/${workspace.id}/${avtViewId}`;
        await page.goto(viewUrl, { waitUntil: "commit" });
        const docRow = page
          .getByRole("main")
          .getByRole("listitem")
          .filter({ hasText: "claim-statement.docx" });
        await expect(docRow).toBeVisible(ready);

        const [firstStart] = await Promise.all([
          page.waitForResponse(
            (response) =>
              response.request().method() === "POST" &&
              new URL(response.url()).pathname.replace(/\/$/u, "") ===
                `/v1/lists/${workspace.id}/verifications`,
            ready,
          ),
          docRow
            .getByRole("button", { name: "Verify", exact: true })
            .click(ready),
        ]);
        expect(firstStart.ok()).toBe(true);
        const { runId } = v.parse(
          v.object({ runId: v.string() }),
          await firstStart.json(),
        );

        await expect(
          page.getByText(INITIAL_CLAIM, { exact: false }).first(),
        ).toBeVisible(jobReady);
        await expect(
          page.getByText("Supported", { exact: true }).first(),
        ).toBeVisible(jobReady);

        const readRun = async (id: string) =>
          await apiGet<VerificationRun>(
            api,
            `/lists/${workspace.id}/verifications/${id}`,
          );
        const completed = await readRun(runId);
        expect(completed.status).toBe("completed");
        expect(completed.evidence.facts).toHaveLength(1);
        expect(completed.claims.at(0)?.verdict.state).toBe("supported");

        // Override the claim verdict and verify the override survives reload.
        await page
          .locator("span", { hasText: /^Override verdict$/u })
          .locator("xpath=..")
          .getByRole("combobox")
          .click(ready);
        await page
          .getByRole("option", { name: "Contradicted", exact: true })
          .click(ready);
        const reasonInput = page.getByRole("textbox", {
          name: "Why is the verdict “Contradicted”?",
          exact: true,
        });
        await reasonInput.fill(OVERRIDE_REASON);
        const [reviewSaved] = await Promise.all([
          page.waitForResponse(
            (response) =>
              response.request().method() === "POST" &&
              new URL(response.url()).pathname.replace(/\/$/u, "") ===
                `/v1/lists/${workspace.id}/claim-reviews`,
            ready,
          ),
          page.getByRole("button", { name: "Save", exact: true }).click(ready),
        ]);
        expect(reviewSaved.ok()).toBe(true);
        await expect(
          page.getByText("Overridden to Contradicted", { exact: false }),
        ).toBeVisible(ready);

        await page.reload({ waitUntil: "commit" });
        await expect(
          page.getByText("Overridden to Contradicted", { exact: false }),
        ).toBeVisible(ready);
        const afterReload = await readRun(runId);
        expect(
          afterReload.claims.some(
            (claim) => claim.review?.override === "contradicted",
          ),
          "overridden claim verdict must persist after reload",
        ).toBe(true);

        // Replace the source document with a new version and verify again.
        await apiUploadDocxVersion(api, {
          workspaceId: workspace.id,
          entityId: uploaded.entityId,
          expectedFieldId: uploaded.fieldId,
          file: {
            name: "claim-statement.docx",
            mimeType: DOCX_MIME_TYPE,
            buffer: await buildDocx(REPLACED_CLAIM),
          },
        });
        await page.goto(viewUrl, { waitUntil: "commit" });
        await expect(docRow).toBeVisible(ready);
        const [secondStart] = await Promise.all([
          page.waitForResponse(
            (response) =>
              response.request().method() === "POST" &&
              new URL(response.url()).pathname.replace(/\/$/u, "") ===
                `/v1/lists/${workspace.id}/verifications`,
            ready,
          ),
          docRow
            .getByRole("button", { name: "Verify", exact: true })
            .click(ready),
        ]);
        expect(secondStart.ok()).toBe(true);
        const { runId: secondRunId } = v.parse(
          v.object({ runId: v.string() }),
          await secondStart.json(),
        );
        expect(secondRunId).not.toBe(runId);

        await expect(
          page.getByText(REPLACED_CLAIM, { exact: false }).first(),
        ).toBeVisible(jobReady);
        await expect(
          page.getByText("Contradicted", { exact: true }).first(),
        ).toBeVisible(jobReady);
        const secondRun = await readRun(secondRunId);
        expect(secondRun.status).toBe("completed");
        const secondClaim =
          secondRun.claims.at(0) ??
          panic("Replaced document verification produced no claims");
        expect(secondClaim.verdict.state).toBe("contradicted");
      } finally {
        await deleteTestWorkspace(api, workspace.id, {
          leave: { page, testInfo },
        });
      }
    } finally {
      await api.dispose();
    }
  },
);
