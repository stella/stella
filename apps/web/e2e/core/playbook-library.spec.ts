import { panic } from "better-result";
import { randomUUID } from "node:crypto";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import { apiGet, apiUploadDocx, apiWrite } from "../helpers/api";
import { docxWithParagraphs } from "../helpers/docx-fixture";
import { test } from "../helpers/own-organization-test";
import type { ApiOk } from "../helpers/route-mock";
import { openSavedView } from "../helpers/saved-views";
import { expect } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS } from "../helpers/wait-budgets";
import { createTestWorkspace } from "../helpers/workspace";
import { CORE_WORKFLOW } from "./workflows";

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS };

const STARTER = "Non-Disclosure Agreement";
const STARTER_DESCRIPTION = "Reviews an NDA for mutual obligations";
const RENAMED = "Confidentiality, our wording";
const DOCUMENT = "Workshop services.docx";
const ISSUE = "Governing law";
const GRADED_ISSUE = `${ISSUE} (verdict)`;

test(
  "a ready-made playbook is added once, takes its approved text back, and only the saved review runs over the matter",
  { tag: CORE_WORKFLOW.playbookLibrary },
  async ({ page, request }) => {
    // timeout: a library edit and a graded table are finished in turn
    test.setTimeout(120_000);
    const matter = await createTestWorkspace(request, "playbook-library");
    const { entityId, fieldId } = await apiUploadDocx(
      request,
      matter.id,
      matter.filePropertyId,
      {
        name: DOCUMENT,
        mimeType: DOCX_MIME_TYPE,
        buffer: await docxWithParagraphs([
          "This agreement is governed by the laws of the Czech Republic.",
        ]),
      },
    );
    // A colleague has reviewed the document against positions of its own.
    const { runId } = await apiWrite(request, {
      method: "post",
      path: "v1/workspaces/:workspaceId/document-reviews/runs",
      params: { workspaceId: matter.id },
      body: {
        target: { entityId, fileFieldId: fieldId },
        playbookId: null,
        references: [],
        perspective: { type: "neutral" },
        skipped: [],
        positions: [
          {
            mode: "graded",
            sourceId: randomUUID(),
            issue: ISSUE,
            severity: "high",
            ask: {
              mode: "manual",
              question: "Which law governs?",
              content: { version: 1, type: "text" },
            },
            standard: {
              source: "tiers",
              tiers: {
                acceptable: {
                  rules: [{ id: randomUUID(), text: "Governed by Czech law." }],
                },
                fallback: { entries: [] },
                notAcceptable: { rules: [] },
              },
            },
            enabled: true,
          },
        ],
      },
    });
    await expect
      .poll(
        async () =>
          (
            await apiGet<
              ApiOk<
                "v1/workspaces/:workspaceId/document-reviews/runs/:runId",
                "get"
              >
            >(
              request,
              `/workspaces/${matter.id}/document-reviews/runs/${runId}`,
            )
          ).run.status,
        { ...ready, message: "the review is finished" },
      )
      .toBe("completed");

    const readPlaybooks = async () =>
      (await apiGet<ApiOk<"v1/playbooks", "get">>(request, "/playbooks")).items;
    const readPlaybook = async (id: string) =>
      await apiGet<ApiOk<"v1/playbooks/:playbookId", "get">>(
        request,
        `/playbooks/${id}`,
      );

    // The API adds the playbook, and its reply gets lost.
    let replyLost = false;
    await page.route(
      ({ pathname }) =>
        pathname.replace(/\/$/u, "") === "/v1/playbooks/from-starter",
      async (route) => {
        if (replyLost || route.request().method() !== "POST") {
          await route.fallback();
          return;
        }
        replyLost = true;
        const reply = await route.fetch(ready);
        expect(reply.ok()).toBe(true);
        await route.abort("connectionreset");
      },
    );
    await page.goto("/knowledge/playbooks", { waitUntil: "commit" });
    const starter = page
      .getByRole("button")
      .filter({ hasText: STARTER_DESCRIPTION });
    await starter.click(ready);
    await expect(
      page.getByRole("heading", { name: /^Network error\./u }),
    ).toBeVisible(ready);
    await starter.click(ready);
    const name = page.getByRole("textbox", { name: "Name", exact: true });
    await expect(name).toHaveValue(STARTER, ready);
    const [added, ...others] = await readPlaybooks();
    expect(others, "the repeated start opens the same playbook").toEqual([]);
    const { id: playbookId } = added ?? panic("The playbook is not saved");
    const original = await readPlaybook(playbookId);
    expect(original.name).toBe(STARTER);

    await page
      .getByRole("button", { name: "Approve", exact: true })
      .click(ready);
    await expect(
      page.getByRole("heading", { name: "Playbook approved" }),
    ).toBeVisible(ready);
    await name.fill(RENAMED, ready);
    await page.getByRole("button", { name: "Save", exact: true }).click(ready);
    // Saving returns to the library.
    await page.getByRole("button", { name: RENAMED, exact: true }).click(ready);
    await expect(name).toHaveValue(RENAMED, ready);

    await page
      .getByRole("heading", { name: RENAMED, exact: true })
      .locator("..")
      .getByRole("button", { name: "Actions", exact: true })
      .click(ready);
    await page
      .getByRole("menuitem", { name: "Version history", exact: true })
      .click(ready);
    const history = page.getByRole("dialog", { name: "Version history" });
    await expect(history).toContainText(`Version 1 · ${STARTER}`, ready);
    await history
      .getByRole("button", { name: "Restore", exact: true })
      .click(ready);
    await page
      .getByRole("alertdialog", { name: "Restore" })
      .getByRole("button", { name: "Restore", exact: true })
      .click(ready);
    await expect(
      page.getByRole("heading", { name: "Version restored" }),
    ).toBeVisible(ready);
    await expect(name, "the approved name is back in the editor").toHaveValue(
      STARTER,
      ready,
    );
    const expectRestored = async () => {
      const restored = await readPlaybook(playbookId);
      expect(
        {
          name: restored.name,
          positions: restored.positions,
          status: restored.status,
        },
        "the approved text is saved as a new draft",
      ).toEqual({
        name: STARTER,
        positions: original.positions,
        status: "draft",
      });
    };
    await expectRestored();

    await page.goto(`/workspaces/${matter.id}/${matter.viewId}`, {
      waitUntil: "commit",
    });
    await openSavedView(page, "Table", ready);
    await page
      .getByRole("button", { name: DOCUMENT, exact: true })
      .first()
      .click(ready);
    const pane = page.locator('[data-slot="inspector-dock-pane"]');
    await pane
      .locator('[data-slot="inspector-facet-bar"]:visible')
      .getByRole("tab", { name: /Review/u })
      .click(ready);
    await pane
      .getByRole("button", { name: "Actions", exact: true })
      .click(ready);
    await page
      .getByRole("menuitem", { name: "Save as playbook", exact: true })
      .click(ready);
    await expect(
      page.getByRole("heading", { name: "Saved as a playbook" }),
    ).toBeVisible(ready);
    const saved = (await readPlaybooks()).filter(({ id }) => id !== playbookId);
    expect(saved, "the review is saved as one playbook").toHaveLength(1);

    // The ready-made playbook is for another type of document.
    await page
      .getByRole("button", { name: "Run playbook", exact: true })
      .click(ready);
    await page.getByRole("menuitem", { name: /^Auto run/u }).click(ready);
    await expect(
      page.getByRole("heading", { name: "Running 1 playbook", exact: true }),
      "only the playbook that fits the matter runs",
    ).toBeVisible(ready);

    const readColumns = async () =>
      (
        await apiGet<ApiOk<"v1/properties/:workspaceId", "get">>(
          request,
          `/properties/${matter.id}`,
        )
      ).filter(({ id }) => id !== matter.filePropertyId);
    // The person leaves while the columns are being answered.
    await page.goto("/knowledge/playbooks", { waitUntil: "commit" });
    await expect(
      page.getByRole("button", { name: STARTER, exact: true }),
    ).toBeVisible(ready);
    await expect
      .poll(
        async () => {
          const { running } = await apiGet<
            ApiOk<"v1/workspaces/:workspaceId/workflow", "get">
          >(request, `/workspaces/${matter.id}/workflow`);
          const columns = await readColumns();
          return {
            running,
            columns: columns
              .map((column) => `${column.name}: ${column.status}`)
              .toSorted(),
          };
        },
        { ...ready, message: "the playbook's columns are answered" },
      )
      .toEqual({
        running: false,
        columns: [`${ISSUE}: fresh`, `${GRADED_ISSUE}: fresh`].toSorted(),
      });
    const columns = await readColumns();
    const columnId = (issue: string) =>
      columns.find((column) => column.name === issue)?.id ??
      panic("The column is gone");
    const readAnswers = async () => {
      const { items } = await apiWrite(request, {
        method: "post",
        path: "v1/entities/:workspaceId/query",
        params: { workspaceId: matter.id },
        body: { fieldMode: "full" },
      });
      const row =
        items.find((item) => item.entityId === entityId) ??
        panic("The document left the matter");
      const contentOf = (issue: string) =>
        row.fields.find((field) => field.propertyId === columnId(issue))
          ?.content;
      const answer = contentOf(ISSUE);
      const grade = contentOf(GRADED_ISSUE);
      return {
        answer: answer?.type === "text" ? answer.value : undefined,
        grade: grade?.type === "single-select" ? grade.value : undefined,
      };
    };
    const answers = await readAnswers();
    // The scripted model answers a text column with what it read and a word.
    expect(answers.answer).toMatch(/^file \+ \w+$/u);
    expect(answers.grade, "the answer is graded").toBe("deviation");

    await page.goto(`/workspaces/${matter.id}/${matter.viewId}`, {
      waitUntil: "commit",
    });
    await openSavedView(page, "Table", ready);
    const row = page.getByRole("row").filter({ hasText: DOCUMENT });
    await expect(
      row.getByText(answers.answer ?? "", { exact: true }),
    ).toBeVisible(ready);
    // The grade is a mark beside the answer.
    await expect(
      row.getByLabel("Deviation", { exact: true }).first(),
    ).toBeVisible(ready);
    await expectRestored();
    expect(await readAnswers()).toEqual(answers);
  },
);
