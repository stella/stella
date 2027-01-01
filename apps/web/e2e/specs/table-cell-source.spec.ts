import type { APIRequestContext, Page, Route } from "@playwright/test";
import { panic } from "better-result";
import { readFile } from "node:fs/promises";
import path from "node:path";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import { apiGet, apiUploadDocx, apiWrite } from "../helpers/api";
import type { ApiOk } from "../helpers/route-mock";
import { apiJson, respond } from "../helpers/route-mock";
import { openSavedView } from "../helpers/saved-views";
import { expect, test } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";
import {
  createTestWorkspace,
  deleteTestWorkspace,
  type TestWorkspace,
} from "../helpers/workspace";

// The neighbor is the upper row: an open cell and its card cover what is below.
const NEIGHBOR_FILE = "Addendum One.docx";
const OPENED_FILE = "Master Delivery Contract.docx";
const COLUMN_NAME = "Notice period";
// The stand-in ends every answer with a reading of its own.
const GENERATED_ANSWER =
  /^Thirty days written notice required\. Reading \S+\.$/u;
const DRAFT_START = "Sixty days written notice";
const DRAFT_END = " by registered mail.";
const REASON = "Agreed with the supplier by phone";
/** Just over the 650 ms a card waits before it opens. */
const PAST_CARD_DELAY_MS = 1000;

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };

/**
 * Keeps the page's requests to `url` from the server until `release`, or until
 * the test leaves the scope, passed or failed.
 */
const holdRequests = async (page: Page, url: string) => {
  const asked = Promise.withResolvers<undefined>();
  const released = Promise.withResolvers<undefined>();
  const held: Promise<void>[] = [];
  const passOn = async (route: Route) => {
    await released.promise;
    await route.continue();
  };
  const hold = async (route: Route) => {
    asked.resolve(undefined);
    const passed = passOn(route);
    held.push(passed);
    await passed;
  };
  await page.route(url, hold);
  const release = async () => {
    released.resolve(undefined);
    // Removing the route first would take the held requests from `hold`.
    await Promise.all(held);
    await page.unroute(url, hold);
  };
  return { asked: asked.promise, release, [Symbol.asyncDispose]: release };
};

const sourcesUrl = ({ id }: TestWorkspace) =>
  `**/v1/workspaces/${id}/justifications/query`;

/** Two documents in a matter whose AI column has answered both. */
const answerTwoDocuments = async (
  request: APIRequestContext,
  matter: TestWorkspace,
) => {
  const buffer = await readFile(
    path.resolve(import.meta.dirname, "../fixtures/simple.docx"),
  );
  const upload = async (name: string) =>
    await apiUploadDocx(request, matter.id, matter.filePropertyId, {
      name,
      mimeType: DOCX_MIME_TYPE,
      buffer,
    });
  const neighbor = await upload(NEIGHBOR_FILE);
  const opened = await upload(OPENED_FILE);
  const property = await apiWrite(request, {
    method: "put",
    path: "v1/properties/:workspaceId",
    params: { workspaceId: matter.id },
    body: {
      name: COLUMN_NAME,
      contentType: "text",
      toolType: "ai-model",
      prompt: "Extract the termination notice period. journey:table-review",
      dependencies: [
        { dependsOnPropertyId: matter.filePropertyId, condition: null },
      ],
    },
  });
  const readAnswer = async (entityId: string) => {
    const { fields } = await apiGet<
      ApiOk<"v1/entities/:workspaceId/entity/:entityId", "get">
    >(request, `/entities/${matter.id}/entity/${entityId}`);
    const field = fields.find(({ propertyId }) => propertyId === property.id);
    return {
      id: field?.id,
      value: field?.content.type === "text" ? field.content.value : undefined,
    };
  };
  /** The first passage the stored source of an answer quotes. */
  const readQuote = async (entityId: string) => {
    const { id } = await readAnswer(entityId);
    const sources = await apiWrite(request, {
      method: "post",
      path: "v1/workspaces/:workspaceId/justifications/query",
      params: { workspaceId: matter.id },
      body: { entityIds: [entityId] },
    });
    const block = sources
      .find(({ fieldId }) => fieldId === id)
      ?.content.blocks.at(0);
    return block?.kind === "pdf-bates"
      ? (block.statements.at(0)?.text ?? panic("The source quotes nothing"))
      : panic("The answer has no stored source");
  };

  await apiWrite(request, {
    method: "post",
    path: "v1/workspaces/:workspaceId/workflow/start",
    params: { workspaceId: matter.id },
    body: { propertyIds: [property.id] },
  });
  for (const { entityId } of [neighbor, opened]) {
    await expect
      .poll(async () => (await readAnswer(entityId)).value, ready)
      .toMatch(GENERATED_ANSWER);
  }
  return {
    neighborId: neighbor.entityId,
    openedId: opened.entityId,
    propertyId: property.id,
    readAnswer,
    readQuote,
  };
};

/** Who replaced an answer, and why, is shown where the organization has it. */
const showReplacedAnswers = async (page: Page, request: APIRequestContext) => {
  const settings = await apiGet<ApiOk<"v1/organization-settings", "get">>(
    request,
    "/organization-settings",
  );
  await page.route("**/v1/organization-settings", async (route) => {
    await respond(
      route,
      apiJson("v1/organization-settings", "get", {
        ...settings,
        declaredFeatureIds: [...settings.declaredFeatureIds, "table-analysis"],
        capabilities: {
          ...settings.capabilities,
          "table-analysis": { status: "enabled" },
        },
      }),
    );
  });
};

const tableOf = (page: Page, matter: TestWorkspace) => {
  const row = (name: string) => page.getByRole("row").filter({ hasText: name });
  return {
    answer: (name: string, value: string | RegExp = GENERATED_ANSWER) =>
      row(name).getByRole("button", { name: value }),
    card: page.locator("[data-slot='preview-card-content']"),
    editor: row(OPENED_FILE).getByRole("textbox"),
    open: async () => {
      await page.goto(`/workspaces/${matter.id}/${matter.viewId}`, {
        waitUntil: "commit",
      });
      await openSavedView(page, "Table", ready);
    },
    // Only an open cell names the page its answer was read on.
    openCellSource: row(OPENED_FILE).getByRole("button", {
      name: "Page 1",
      exact: true,
    }),
  };
};

test.describe("an AI answer and its source in the table", () => {
  let workspace: TestWorkspace | null = null;

  test.beforeEach(async ({ request }) => {
    workspace = await createTestWorkspace(request, "table-cell-source");
  });

  test.afterEach(async ({ page, request }, testInfo) => {
    if (workspace === null) {
      return;
    }
    await deleteTestWorkspace(request, workspace.id, {
      leave: { page, testInfo },
    });
    workspace = null;
  });

  test("a source opens on hover, and one that arrives late leaves an open draft in place", async ({
    page,
    request,
  }) => {
    const matter = workspace ?? panic("The matter was not created");
    const { neighborId, openedId, readAnswer, readQuote } =
      await answerTwoDocuments(request, matter);
    const neighborAnswer = await readAnswer(neighborId);
    const table = tableOf(page, matter);

    await page.clock.install();
    await table.open();
    await table.answer(OPENED_FILE).hover(ready);
    await expect(table.card).toContainText(await readQuote(openedId));
    await table.answer(OPENED_FILE).click();
    await expect(table.editor).toBeFocused();
    await expect(table.card).toHaveCount(0);

    // Load again, with the answers there and their sources still on the way.
    await page.mouse.move(0, 0);
    await using sources = await holdRequests(page, sourcesUrl(matter));
    await table.open();
    await sources.asked;
    await table.answer(NEIGHBOR_FILE).hover(ready);
    await page.clock.runFor(PAST_CARD_DELAY_MS);
    await expect(
      table.card,
      "an answer without a source has no card",
    ).toHaveCount(0);

    await table.answer(OPENED_FILE).click();
    await expect(table.editor).toBeFocused();
    await page.keyboard.press("ControlOrMeta+A");
    await page.keyboard.type(DRAFT_START);
    await expect(table.editor).toHaveValue(DRAFT_START);
    await expect(table.openCellSource).toHaveCount(0);
    await sources.release();
    await expect(table.openCellSource, "the source has arrived").toBeVisible();
    await expect(table.editor, "the draft stays").toHaveValue(DRAFT_START);
    await expect(table.editor, "the draft keeps the focus").toBeFocused();
    await page.keyboard.type(DRAFT_END);
    await expect(table.editor).toHaveValue(DRAFT_START + DRAFT_END);

    await page.keyboard.press("Enter");
    await expect
      .poll(async () => (await readAnswer(openedId)).value)
      .toBe(DRAFT_START + DRAFT_END);

    await table.answer(NEIGHBOR_FILE).hover();
    await expect(
      table.card,
      "a new hover opens the source that arrived",
    ).toContainText(await readQuote(neighborId));

    await page.mouse.move(0, 0);
    await table.open();
    await expect(
      table.answer(OPENED_FILE, DRAFT_START + DRAFT_END),
      "the draft is stored",
    ).toBeVisible(ready);
    expect(
      await readAnswer(neighborId),
      "the neighbor keeps its answer",
    ).toEqual(neighborAnswer);
  });

  test("a source that comes back stays closed over an editor opened by keyboard", async ({
    page,
    request,
  }) => {
    const matter = workspace ?? panic("The matter was not created");
    const { openedId, propertyId, readAnswer, readQuote } =
      await answerTwoDocuments(request, matter);
    const earlier = await readAnswer(openedId);
    const table = tableOf(page, matter);

    await page.clock.install();
    await table.open();
    // The pointer rests on the cell from here on.
    await table.answer(OPENED_FILE).hover(ready);
    await expect(table.card).toContainText(await readQuote(openedId));

    // A new answer replaces the first, and its source follows later.
    await using answers = await holdRequests(
      page,
      `**/v1/entities/${matter.id}/query-window`,
    );
    await using sources = await holdRequests(page, sourcesUrl(matter));
    await apiWrite(request, {
      method: "post",
      path: "v1/workspaces/:workspaceId/cell-retry",
      params: { workspaceId: matter.id },
      body: { entityId: openedId, propertyId },
    });
    await expect
      .poll(async () => {
        const { id, value } = await readAnswer(openedId);
        return id !== earlier.id && value !== undefined;
      }, ready)
      .toBe(true);
    const { value: reading } = await readAnswer(openedId);
    await answers.release();
    await expect(
      table.answer(OPENED_FILE, reading ?? panic("The rerun has no answer")),
    ).toBeVisible(ready);
    await expect(table.card, "the card goes with its source").toHaveCount(0);

    await table.answer(OPENED_FILE).press("Enter");
    await expect(table.editor).toBeFocused();
    await expect(table.openCellSource).toHaveCount(0);
    await sources.release();
    await expect(table.openCellSource, "the source is back").toBeVisible();
    await page.clock.runFor(PAST_CARD_DELAY_MS);
    await expect(table.card, "nothing covers the editor").toHaveCount(0);
    await expect(table.editor).toBeFocused();
  });

  test("no card opens over an editor, and a closed answer still shows its own", async ({
    page,
    request,
  }) => {
    const matter = workspace ?? panic("The matter was not created");
    await showReplacedAnswers(page, request);
    const { openedId, readAnswer, readQuote } = await answerTwoDocuments(
      request,
      matter,
    );
    const table = tableOf(page, matter);
    const expectOnlyEditor = async (how: string) => {
      await expect(table.editor).toBeFocused();
      // The focus alone would open a card after its delay.
      await page.clock.runFor(PAST_CARD_DELAY_MS);
      await expect(table.card, how).toHaveCount(0);
    };
    /** Opens the table afresh with the card of `value` on screen. */
    const hoverAnswer = async (value: string | RegExp, shows: string) => {
      await page.mouse.move(0, 0);
      await table.open();
      await table.answer(OPENED_FILE, value).hover(ready);
      await expect(table.card).toContainText(shows);
    };

    await page.clock.install();
    const quote = await readQuote(openedId);
    await hoverAnswer(GENERATED_ANSWER, quote);
    await table.answer(OPENED_FILE).press("Enter");
    await expectOnlyEditor("source there, opened by keyboard");

    await hoverAnswer(GENERATED_ANSWER, quote);
    await table.answer(OPENED_FILE).click();
    await expect(table.editor).toBeFocused();
    await page.mouse.move(0, 0);
    await expectOnlyEditor("source there, opened by a click, pointer gone");
    await table.editor.hover();
    await expectOnlyEditor("source there, pointer back");

    const { value: machineAnswer = panic("The document has no answer") } =
      await readAnswer(openedId);
    await page.keyboard.press("ControlOrMeta+A");
    await page.keyboard.type(DRAFT_START);
    await page.keyboard.press("Enter");
    await expect
      .poll(async () => (await readAnswer(openedId)).value)
      .toBe(DRAFT_START);

    // The card of a replaced answer takes the reason while the cell is closed.
    await hoverAnswer(DRAFT_START, machineAnswer);
    const reason = table.card.getByRole("textbox");
    await reason.click();
    await page.keyboard.type(REASON);
    const [saved] = await Promise.all([
      page.waitForResponse(
        (response) =>
          response.request().method() === "PATCH" &&
          new URL(response.url()).pathname ===
            `/v1/fields/${matter.id}/metadata`,
      ),
      page.keyboard.press("Enter"),
    ]);
    expect(saved.ok()).toBe(true);

    await hoverAnswer(DRAFT_START, machineAnswer);
    await expect(reason, "the reason is stored").toHaveValue(REASON);
    await table.answer(OPENED_FILE, DRAFT_START).press("Enter");
    await expectOnlyEditor("replaced answer, opened by keyboard");

    await hoverAnswer(DRAFT_START, machineAnswer);
    await table.answer(OPENED_FILE, DRAFT_START).click();
    await expect(table.editor).toBeFocused();
    await page.mouse.move(0, 0);
    await expectOnlyEditor("replaced answer, opened by a click, pointer gone");
  });

  test("a source that arrives under a resting pointer opens", async ({
    page,
    request,
  }) => {
    const matter = workspace ?? panic("The matter was not created");
    const { openedId, readQuote } = await answerTwoDocuments(request, matter);
    const table = tableOf(page, matter);
    const quote = await readQuote(openedId);

    await page.clock.install();
    await using sources = await holdRequests(page, sourcesUrl(matter));
    await table.open();
    await sources.asked;
    await table.answer(OPENED_FILE).hover(ready);
    await page.clock.runFor(PAST_CARD_DELAY_MS);
    await expect(table.card).toHaveCount(0);

    await sources.release();
    await expect(table.card).toContainText(quote);
    await page.mouse.move(0, 0);
    await expect(table.card, "and closes when it leaves").toHaveCount(0);
  });
});
