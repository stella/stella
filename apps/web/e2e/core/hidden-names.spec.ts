import { panic } from "better-result";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import { CORE_WORKFLOW } from "../core/workflows";
import { apiGet, apiUploadDocx } from "../helpers/api";
import { docxWithParagraphs } from "../helpers/docx-fixture";
import { closeNotice } from "../helpers/notice";
import { test } from "../helpers/own-organization-test";
import type { ApiOk } from "../helpers/route-mock";
import { expect } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";
import { createTestWorkspace } from "../helpers/workspace";

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };
const CODE_NAME = "Quiet Harbour";
const MAILBOX = "registry@norfield.example";
const LETTERS = ["Engagement letter", "Side letter"] as const;

test(
  "a code name is hidden and a public address stays readable in every document of the matter, until both are taken back",
  { tag: CORE_WORKFLOW.hiddenNames },
  async ({ page, request }) => {
    const matter = await createTestWorkspace(request, "anonymization");
    const documents: { entityId: string; fieldId: string }[] = [];
    for (const name of LETTERS) {
      documents.push(
        await apiUploadDocx(request, matter.id, matter.filePropertyId, {
          name: `${name}.docx`,
          mimeType: DOCX_MIME_TYPE,
          buffer: await docxWithParagraphs([
            `${name} about ${CODE_NAME}.`,
            `Send every notice to ${MAILBOX}.`,
          ]),
        }),
      );
    }
    const first = documents.at(0) ?? panic("The first letter was not saved");
    const second = documents.at(1) ?? panic("The second letter was not saved");
    const matterPath = `/workspaces/${matter.id}`;
    const readRules = async () => {
      const terms = await apiGet<
        ApiOk<"v1/workspaces/:workspaceId/anonymization-terms", "get">
      >(request, `${matterPath}/anonymization-terms`);
      const exceptions = await apiGet<
        ApiOk<"v1/workspaces/:workspaceId/anonymization-allowlist", "get">
      >(request, `${matterPath}/anonymization-allowlist`);
      return {
        hidden: terms.entries.map(({ canonical }) => canonical),
        readable: exceptions.entries.map(({ canonical }) => canonical),
      };
    };
    expect(await readRules()).toEqual({ hidden: [], readable: [] });

    const row = (value: string) =>
      page.locator(`[data-anonymization-canonical="${value}"]`);
    const detected = page.getByRole("button", { name: /^Email address/u });
    const openText = async (letter: typeof first) => {
      const search = new URLSearchParams({
        entity: letter.entityId,
        field: letter.fieldId,
      });
      await page.goto(
        `${matterPath}/${matter.viewId}/document?${search.toString()}`,
        { waitUntil: "commit" },
      );
    };
    const openRules = async () => {
      await page
        .getByRole("tab", { name: "Anonymization", exact: true })
        .click(ready);
      await expect(
        page.getByText(/^\d+ match(?:es)? highlighted in this document\.$/u),
      ).toBeVisible(ready);
    };
    const openLetter = async (letter: typeof first) => {
      await openText(letter);
      await openRules();
    };

    // The reply to the added term is lost; adding it again keeps one term.
    let replyLost = false;
    await page.route(
      ({ pathname }) =>
        pathname.replace(/\/$/u, "") === `/v1${matterPath}/anonymization-terms`,
      async (route) => {
        if (replyLost || route.request().method() !== "PUT") {
          await route.fallback();
          return;
        }
        replyLost = true;
        const saved = await route.fetch(ready);
        expect(saved.ok()).toBe(true);
        await route.abort("connectionreset");
      },
    );
    await openLetter(first);
    await page
      .getByRole("textbox", { name: "Term to anonymize", exact: true })
      .fill(CODE_NAME, ready);
    const add = page.getByRole("button", { name: "Add", exact: true });
    await add.click(ready);
    await closeNotice(
      page,
      page.getByRole("heading", { name: /^Network error\./u }),
      ready,
    );
    await add.click(ready);
    await expect(
      row(CODE_NAME),
      "the added code name is hidden in the letter",
    ).toBeVisible(ready);

    await detected.click(ready);
    await row(MAILBOX)
      .getByRole("button", { name: "Ignore scope", exact: true })
      .click(ready);
    await page
      .getByRole("menuitem", { name: "Ignore in this matter", exact: true })
      .click(ready);
    const takeBack = row(MAILBOX).getByRole("button", {
      name: "Remove matter exception",
      exact: true,
    });
    await expect(takeBack).toBeVisible(ready);
    expect(await readRules()).toEqual({
      hidden: [CODE_NAME],
      readable: [MAILBOX],
    });

    // The other letter follows the same rules.
    await openLetter(second);
    await expect(
      row(CODE_NAME).getByRole("group", {
        name: "Matched 1 time in this document.",
      }),
      "the code name is hidden in the other letter",
    ).toBeVisible(ready);
    await detected.click(ready);
    await expect(
      takeBack,
      "the address stays readable in the other letter",
    ).toBeVisible(ready);

    await takeBack.click(ready);
    await expect(
      row(MAILBOX).getByRole("button", { name: "Ignore scope", exact: true }),
    ).toBeVisible(ready);
    await row(CODE_NAME)
      .getByRole("button", { name: "Delete term", exact: true })
      .click(ready);
    await page
      .getByRole("alertdialog")
      .getByRole("button", { name: "Delete term", exact: true })
      .click(ready);
    await expect(row(CODE_NAME)).toHaveCount(0, ready);
    // The pane beside the text stays on the letter it showed last.
    await openText(first);
    await page
      .getByRole("navigation", { name: "Inspector", exact: true })
      .getByRole("button", { name: `${LETTERS[0]}.docx`, exact: true })
      .click(ready);
    await openRules();
    await detected.click(ready);
    await expect(
      row(MAILBOX).getByRole("button", { name: "Ignore scope", exact: true }),
      "the address is hidden again",
    ).toBeVisible(ready);
    await expect(row(CODE_NAME)).toHaveCount(0);
    expect(await readRules()).toEqual({ hidden: [], readable: [] });
  },
);
