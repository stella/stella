import { panic } from "better-result";

import { MOCK_CHAT_REPLY } from "@stll/api-contract/chat-mock-prompts";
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

const LEASE = "Workshop lease.docx";
const SUPPLY = "Timber supply.docx";
const LAW = "Governing law";
const NOTE = "Handover note";
const RENAMED_NOTE = "Partner's note";
// The scripted model answers a text column with what it read and a word.
const GENERATED = /^file \+ \w+$/u;
const translated = (answer: string) => `DE: ${answer}`;

test(
  "two columns arrive once after a lost reply, and undoing a reviewed column keeps the answer reviewed by hand",
  { tag: CORE_WORKFLOW.columnReview },
  async ({ page, request }) => {
    const matter = await createTestWorkspace(request, "column-review");
    const upload = async (name: string, text: string) =>
      await apiUploadDocx(request, matter.id, matter.filePropertyId, {
        name,
        mimeType: DOCX_MIME_TYPE,
        buffer: await docxWithParagraphs([text]),
      });
    const lease = await upload(LEASE, "The lease follows Czech law.");
    const supply = await upload(SUPPLY, "The supply follows Austrian law.");

    const readColumns = async () =>
      await apiGet<ApiOk<"v1/properties/:workspaceId", "get">>(
        request,
        `/properties/${matter.id}`,
      );
    const readAnswers = async (propertyId: string) => {
      const { items } = await apiWrite(request, {
        method: "post",
        path: "v1/entities/:workspaceId/query",
        params: { workspaceId: matter.id },
        body: { fieldMode: "full" },
      });
      const answerOf = (entityId: string) => {
        const row =
          items.find((item) => item.entityId === entityId) ??
          panic("The document left the matter");
        const content = row.fields.find(
          (field) => field.propertyId === propertyId,
        )?.content;
        const metadata = row.cellMetadata.find(
          (cell) => cell.propertyId === propertyId,
        )?.metadata;
        const machine = metadata?.override?.machine.content;
        return {
          value: content?.type === "text" ? content.value : undefined,
          original: machine?.type === "text" ? machine.value : undefined,
          flags: metadata?.manualFlags ?? [],
        };
      };
      return {
        lease: answerOf(lease.entityId),
        supply: answerOf(supply.entityId),
      };
    };
    /** Does the step and waits until the API confirmed what it sends. */
    const saved = async (
      method: string,
      address: string,
      step: () => Promise<void>,
    ) => {
      const [response] = await Promise.all([
        page.waitForResponse(
          (reply) =>
            reply.request().method() === method &&
            new URL(reply.url()).pathname.replace(/\/$/u, "") ===
              `/v1${address}`,
          ready,
        ),
        step(),
      ]);
      expect(response.ok(), `${method} ${address}`).toBe(true);
    };

    const openTable = async () => {
      await page.goto(`/workspaces/${matter.id}/${matter.viewId}`, {
        waitUntil: "commit",
      });
      await openSavedView(page, "Table", ready);
    };
    const row = (name: string) =>
      page.getByRole("row").filter({ hasText: name });
    const columnMenu = async (name: string) =>
      await page
        .getByRole("button", { name, exact: true })
        .first()
        .click(ready);

    await openTable();
    await page
      .getByRole("button", { name: "New column", exact: true })
      .first()
      .click(ready);
    const dialog = page.getByRole("dialog", { name: "Add columns" });
    const names = dialog.getByRole("textbox", {
      name: "Column name",
      exact: true,
    });
    await names.fill(LAW, ready);
    await dialog
      .getByRole("button", { name: "Suggest with AI", exact: true })
      .click(ready);
    await expect(
      dialog.getByText(MOCK_CHAT_REPLY),
      "the drafted instruction stands in the column",
    ).toBeVisible(ready);
    await dialog
      .getByRole("button", { name: "Add another column", exact: true })
      .click(ready);
    await names.nth(1).fill(NOTE, ready);
    await dialog
      .getByRole("button", { name: "Without AI", exact: true })
      .nth(1)
      .click(ready);

    // The API adds both columns, and its reply gets lost.
    const batch = `/properties/${matter.id}/batch`;
    let replyLost = false;
    await page.route(
      ({ pathname }) => pathname.replace(/\/$/u, "") === `/v1${batch}`,
      async (route) => {
        if (replyLost || route.request().method() !== "PUT") {
          await route.fallback();
          return;
        }
        replyLost = true;
        const reply = await route.fetch(ready);
        expect(reply.ok()).toBe(true);
        await route.abort("connectionreset");
      },
    );
    const add = dialog.getByRole("button", {
      name: "Add columns",
      exact: true,
    });
    await add.click(ready);
    await expect(
      page.getByRole("heading", { name: "Couldn't create columns" }),
    ).toBeVisible(ready);
    await expect(names.nth(1), "the typed columns stay").toHaveValue(NOTE);
    // The answers are asked for once the columns are confirmed.
    await saved("POST", `/workspaces/${matter.id}/workflow/start`, async () => {
      await add.click(ready);
    });
    await expect(dialog).toBeHidden(ready);

    // The person leaves while the answers are being written.
    await page.goto("/workspaces", { waitUntil: "commit" });
    await openTable();
    // A new column is answered again over the whole matter; it is up to date
    // only then.
    await expect
      .poll(
        async () => {
          const { running } = await apiGet<
            ApiOk<"v1/workspaces/:workspaceId/workflow", "get">
          >(request, `/workspaces/${matter.id}/workflow`);
          const law = (await readColumns()).find(({ name }) => name === LAW);
          return { running, status: law?.status };
        },
        { ...ready, message: "the new column is up to date" },
      )
      .toEqual({ running: false, status: "fresh" });
    const columns = await readColumns();
    expect(
      columns.map(({ name }) => name).filter((name) => name !== "Documents"),
      "the repeated request adds no second pair",
    ).toEqual(expect.arrayContaining([LAW, NOTE]));
    expect(columns).toHaveLength(3);
    const law =
      columns.find(({ name }) => name === LAW) ?? panic("The column is gone");
    expect(law.tool.type === "ai-model" ? law.tool.prompt : "").toContain(
      MOCK_CHAT_REPLY,
    );
    const generated = await readAnswers(law.id);
    expect(generated.lease.value).toMatch(GENERATED);
    expect(generated.supply.value).toMatch(GENERATED);
    const german = {
      lease: translated(generated.lease.value ?? ""),
      supply: translated(generated.supply.value ?? ""),
    };

    await expect(
      row(LEASE).getByText(generated.lease.value ?? "", { exact: true }),
    ).toBeVisible(ready);
    await page
      .locator('[data-slot="workspace-view-toolbar"]')
      .getByRole("button", { name: "Actions", exact: true })
      .click(ready);
    await page
      .getByRole("menuitem", { name: "Translate answers", exact: true })
      .click(ready);
    await page
      .getByRole("combobox", { name: "Target language" })
      .fill("German", ready);
    await page
      .getByRole("option", { name: "German", exact: true })
      .click(ready);
    await page
      .getByRole("button", { name: "Translate the table", exact: true })
      .click(ready);
    await expect(
      page.getByRole("heading", { name: "Translated 2 answers." }),
    ).toBeVisible(ready);
    const leaseAnswer = row(LEASE).getByText(german.lease, { exact: true });
    await expect(leaseAnswer).toBeVisible(ready);

    const reviewed = (name: string) =>
      row(name).getByRole("button", { name: "Verified", exact: true });
    // The mark of an answer shows once the pointer is over it.
    await leaseAnswer.hover(ready);
    await saved("PATCH", `/fields/${matter.id}/metadata`, async () => {
      await reviewed(LEASE).click(ready);
    });

    const markColumn = `/fields/${matter.id}/metadata-batch`;
    await columnMenu(LAW);
    await saved("PATCH", markColumn, async () => {
      await page
        .getByRole("button", { name: "Mark all as reviewed", exact: true })
        .click(ready);
    });
    // The notice stays while the pointer is on it.
    const marked = page.getByRole("heading", {
      name: "1 cell marked as reviewed",
    });
    await marked.hover(ready);
    await expect(marked, "only the other answer is new").toBeVisible(ready);
    await expect(reviewed(SUPPLY)).toBeVisible(ready);
    expect((await readAnswers(law.id)).supply.flags).toEqual(["verified"]);
    await saved("PATCH", markColumn, async () => {
      await page
        .getByRole("button", { name: "Undo", exact: true })
        .click(ready);
    });
    const kept = {
      lease: {
        value: german.lease,
        original: generated.lease.value,
        flags: ["verified"],
      },
      supply: {
        value: german.supply,
        original: generated.supply.value,
        flags: [],
      },
    };
    expect(
      await readAnswers(law.id),
      "undoing the column keeps the answer reviewed by hand",
    ).toEqual(kept);

    await columnMenu(NOTE);
    await page
      .getByRole("button", { name: "Edit column", exact: true })
      .click(ready);
    const editor = page.getByRole("dialog", { name: "Edit column" });
    await editor
      .getByRole("textbox", { name: "Column name", exact: true })
      .fill(RENAMED_NOTE, ready);
    await editor
      .getByRole("button", { name: "Save changes", exact: true })
      .click(ready);
    await expect(editor).toBeHidden(ready);

    // Away from the table, so that no mark shows only because of the pointer.
    await page.mouse.move(0, 0);
    await page.reload({ waitUntil: "commit" });
    await openSavedView(page, "Table", ready);
    await expect(
      page.getByRole("button", { name: RENAMED_NOTE, exact: true }).first(),
    ).toBeVisible(ready);
    await expect(leaseAnswer).toBeVisible(ready);
    await expect(
      row(SUPPLY).getByText(german.supply, { exact: true }),
    ).toBeVisible(ready);
    await expect(reviewed(LEASE)).toBeVisible(ready);
    await expect(reviewed(SUPPLY)).toHaveCount(0);
    expect((await readColumns()).map(({ name }) => name).toSorted()).toEqual(
      columns
        .map(({ name }) => (name === NOTE ? RENAMED_NOTE : name))
        .toSorted(),
    );
    expect(await readAnswers(law.id)).toEqual(kept);
  },
);
