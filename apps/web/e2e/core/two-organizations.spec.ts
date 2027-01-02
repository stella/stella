import type { APIRequestContext, Page } from "@playwright/test";
import { panic } from "better-result";
import path from "node:path";
import * as v from "valibot";

import { ORGANIZATION_LEAVE_REFUSAL_CODE } from "@stll/api-contract/error";
import { MARKDOWN_MIME_TYPE } from "@stll/api-contract/mime-types";
import {
  PAGE_MEMBER_CHANGED_CODE,
  PAGE_ORGANIZATION_HEADER,
} from "@stll/api-contract/page-member";
import { devices } from "@stll/playwright-tools/devices";

import messages from "../../src/i18n/langs/en.json" with { type: "json" };
import {
  apiDownloadFileField,
  apiGet,
  apiPost,
  apiStatus,
  apiUploadDocx,
  E2E_API_ORIGIN,
} from "../helpers/api";
import { expectSavedTextTurns } from "../helpers/chat-history";
import { openedThread, retryOf } from "../helpers/chat-page";
import { readDocumentHistory } from "../helpers/docx";
import { readOrganizationSession } from "../helpers/member-test";
import {
  matterReadsSentAsPost,
  watchChatListRefresh,
  watchOwnSwitches,
} from "../helpers/repeated-session-refusal";
import type { ApiOk } from "../helpers/route-mock";
import { openSavedView } from "../helpers/saved-views";
import { expect } from "../helpers/test";
import {
  activateOrganization,
  chooseOrganization,
  expectOrganizationHome,
  otherOrganizationNotice,
  switchOrganization,
  test,
  type TwoOrganizations,
} from "../helpers/two-organizations-test";
import {
  PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
  PLAYWRIGHT_EXPECT_TIMEOUT_60_SECONDS_MS,
} from "../helpers/wait-budgets";
import { createTestWorkspace, type TestWorkspace } from "../helpers/workspace";
import { CORE_WORKFLOW } from "./workflows";

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };
const transfer = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_60_SECONDS_MS };
const DOCX_PATH = path.resolve(import.meta.dirname, "../fixtures/simple.docx");
const TYPED = "Quote every statute with its date";
/** What the console says about the write the page sends for the organization
 * that is no longer open. */
const REFUSED_SETTINGS =
  /status of 412 \(Precondition Failed\).*\/v1\/organization-settings\/?\)$/u;
const REFUSED_UPLOAD =
  /status of 412 \(Precondition Failed\).*\/v1\/uploads\/[^/]+\/[^/]+\/finalize\/?\)$/u;

/**
 * An upload that ends makes the page read the matter's lists again. The server
 * refuses these reads too while another organization is open; the page reads
 * everything anew once its own is open again.
 */
const refusedListReads = ({ id }: TestWorkspace) =>
  new RegExp(
    String.raw`status of 412 \(Precondition Failed\).*/v1/(?:entities/${id}/(?:filesystem-tree|folders|files|summaries/count)|workspaces/${id}/activity)/?\)$`,
    "u",
  );

const instructionsOf = async (api: APIRequestContext) =>
  (
    await apiGet<ApiOk<"v1/organization-settings", "get">>(
      api,
      "/organization-settings",
    )
  ).aiInstructions;

const isWriteToApi = (method: string, url: string) =>
  url.startsWith(E2E_API_ORIGIN) &&
  !["GET", "HEAD", "OPTIONS"].includes(method);

/** Which member the writes of a page name, in the order they leave. */
const watchNamedMembers = (page: Page) => {
  const named: { organization: string | undefined; path: string }[] = [];
  page.on("request", (request) => {
    if (isWriteToApi(request.method(), request.url())) {
      named.push({
        organization: request.headers()[PAGE_ORGANIZATION_HEADER],
        path: new URL(request.url()).pathname,
      });
    }
  });
  return named;
};

type TwoTabsOptions = { page: Page; organizations: TwoOrganizations };

/**
 * A form is open in one tab while the other tab opens another organization.
 * The form stays, its save is refused, and after switching back it is stored.
 */
const typeWhileAnotherTabSwitches = async ({
  page,
  organizations: { email, first, outside, second },
}: TwoTabsOptions) => {
  const named = watchNamedMembers(page);
  await page.goto("/settings/organization/models", { waitUntil: "commit" });
  const openInstructions = async (status: string) => {
    await page
      .getByRole("button", {
        name: `${messages.organization.aiInstructions.title} ${status}`,
        exact: true,
      })
      .click(ready);
  };
  await openInstructions(messages.common.none);
  const text = page.getByRole("region", {
    name: messages.markdownEditor.rawLabel,
  });
  // Typing reaches its EditContext; the field itself is not contenteditable.
  await text.locator(".md-editor").click(ready);
  await page.keyboard.type(TYPED);
  await expect(text).toContainText(TYPED);

  const other = await page.context().newPage();
  await other.goto("/chat", { waitUntil: "commit" });
  await switchOrganization(other, { email, name: second.name });
  const { session } = await readOrganizationSession(page.request);
  expect(session.activeOrganizationId).toBe(second.id);

  // The other tab's note arrives first: the page says so and stays as it is.
  const notice = otherOrganizationNotice(page, {
    shown: first.name,
    open: second.name,
  });
  await expect(notice.title).toBeVisible(ready);
  await expect(notice.stillShown).toBeVisible(ready);
  await expect(notice.goOn).toBeVisible();
  await expect(text).toContainText(TYPED);

  const saveInstructions = async () => {
    const [answer] = await Promise.all([
      page.waitForResponse(
        (response) =>
          response.request().method() === "POST" &&
          new URL(response.url()).pathname === "/v1/organization-settings",
        ready,
      ),
      page
        .getByRole("region", {
          name: messages.organization.aiInstructions.title,
        })
        .getByRole("button", { name: messages.common.save, exact: true })
        .click(ready),
    ]);
    return answer;
  };
  const refused = await saveInstructions();
  expect(refused.status()).toBe(412);
  expect(await refused.json()).toMatchObject({
    code: PAGE_MEMBER_CHANGED_CODE,
  });
  await expect(notice.unsaved).toBeVisible(ready);
  await expect(text).toContainText(TYPED);
  expect(await instructionsOf(await outside(first))).toBe("");
  expect(await instructionsOf(await outside(second))).toBe("");

  await notice.switchBack.click(ready);
  await expect(notice.title).toBeHidden(ready);
  await expect(text).toContainText(TYPED);
  expect((await saveInstructions()).status()).toBe(200);
  expect(await instructionsOf(await outside(first))).toBe(TYPED);
  expect(await instructionsOf(await outside(second))).toBe("");
  // Whatever the page sent named its own organization, never the open one.
  expect(named.length).toBeGreaterThan(1);
  expect(named.filter(({ organization }) => organization !== first.id)).toEqual(
    [],
  );

  // Now the other tab is the one that shows another organization.
  const others = otherOrganizationNotice(other, {
    shown: second.name,
    open: first.name,
  });
  await expect(others.stillShown).toBeVisible(ready);
  const composer = other.getByRole("textbox", { name: /type your question/iu });
  await composer.fill(TYPED);
  const send = other.getByRole("button", {
    name: messages.chat.sendPrompt,
    exact: true,
  });
  for (const width of [1280, 390, 1440]) {
    await other.setViewportSize({ width, height: width === 390 ? 844 : 720 });
    const toolbar = other.locator(
      '[data-slot="workspace-shell-top-bar"] > header',
    );
    const banner = other.locator(
      '[data-slot="workspace-shell-top-bar"] [role="alert"]',
    );
    await expect
      .poll(async () => {
        const bar = await toolbar.boundingBox();
        const row = await banner.boundingBox();
        if (!bar || !row || row.y !== bar.y + bar.height) {
          return false;
        }
        const [secondary, primary] = await Promise.all([
          others.goOn.boundingBox(),
          others.switchBack.boundingBox(),
        ]);
        if (!secondary || !primary) {
          return false;
        }
        // This journey is in English. A wrapped row puts its primary action above.
        if (
          primary.y === secondary.y
            ? primary.x < secondary.x + secondary.width
            : primary.y + primary.height > secondary.y
        ) {
          return false;
        }
        if (width === 390) {
          const message = await others.stillShown.boundingBox();
          return (
            !!message &&
            [secondary, primary].every(
              (box) =>
                box.y >= message.y + message.height &&
                box.x >= 0 &&
                box.x + box.width <= width,
            )
          );
        }
        const logo = await other
          .locator('[data-slot="sidebar-header"]:visible')
          .first()
          .boundingBox();
        const rail = await other
          .locator('[data-slot="inspector-rail-cell"]:visible')
          .first()
          .boundingBox();
        return (
          row.height === bar.height &&
          !!logo &&
          !!rail &&
          logo.y + logo.height === row.y &&
          rail.y + rail.height === row.y
        );
      })
      .toBe(true);
    // Exercise pointer hit testing without submitting in another organization.
    await send.click({ ...ready, trial: true });
    await expect(others.stillShown).toBeVisible();
  }
  // Continuing would leave the draft behind. It must take a second decision.
  await others.goOn.click(ready);
  const question = other.getByRole("alertdialog", {
    name: messages.common.leaveUnsavedTitle,
  });
  await expect(question).toContainText(
    messages.common.leaveUnsavedDescription,
    ready,
  );
  await question
    .getByRole("button", {
      name: messages.common.leaveUnsavedAction,
      exact: true,
    })
    .click(ready);
  await expectOrganizationHome(other);
  await expect(others.title).toBeHidden(ready);
  await other.close();

  await page.reload({ waitUntil: "commit" });
  await openInstructions(messages.settings.organization.aiPage.instructionsSet);
  await expect(text).toContainText(TYPED, ready);
};

test(
  "a form keeps its text and its organization while another tab switches",
  { tag: CORE_WORKFLOW.twoTabs },
  async ({ browserErrors, organizations, page }) => {
    browserErrors.expectCaptured(REFUSED_SETTINGS);
    await typeWhileAnotherTabSwitches({ page, organizations });
    await test.step("a chat keeps the question for its own organization", async () => {
      const { first, second, email, outside } = organizations;
      await page.goto("about:blank", { waitUntil: "domcontentloaded" });
      await activateOrganization(page.request, second.id);
      const original = "What does this agreement cover?";
      await page.goto("/chat", { waitUntil: "commit" });
      const composer = page.locator('[role="textbox"][contenteditable="true"]');
      // The first draft loads both lists. A later draft may use the cache.
      const readList = async (list: "connections" | "connectors") => {
        const response = await page.waitForResponse(
          (answer) =>
            answer.request().method() === "GET" &&
            answer.url() === `${E2E_API_ORIGIN}/v1/mcp/${list}`,
          ready,
        );
        expect(response.status()).toBe(200);
        expect(response.request().headers()[PAGE_ORGANIZATION_HEADER]).toBe(
          second.id,
        );
        expect(await response.finished()).toBeNull();
      };
      await Promise.all([
        readList("connections"),
        readList("connectors"),
        composer.fill(original, ready),
      ]);
      await page.getByRole("button", { name: "Send message" }).click(ready);
      const thread = await openedThread(page);
      await expect(retryOf(page, original)).toBeVisible(ready);
      const question = "Which notice period applies?";
      await composer.fill(question, ready);
      const other = await page.context().newPage();
      await other.goto("/chat", { waitUntil: "commit" });
      await switchOrganization(other, { email, name: first.name });
      await other.close();
      const notice = otherOrganizationNotice(page, {
        shown: second.name,
        open: first.name,
      });
      await expect(notice.stillShown).toBeVisible(ready);
      browserErrors.expectCaptured(
        /status of 412 \(Precondition Failed\).*\/v1\/chat\)$/u,
      );
      // The composer checks the stored turn before returning the question.
      browserErrors.expectCaptured(
        new RegExp(
          String.raw`status of 412 \(Precondition Failed\).*/v1/chat/threads/${thread.slice(6)}/messages\)$`,
          "u",
        ),
      );
      using list = watchChatListRefresh(page, second.id);
      const [answer] = await Promise.all([
        page.waitForResponse(
          (response) =>
            response.request().method() === "POST" &&
            response.url() === `${E2E_API_ORIGIN}/v1/chat`,
          ready,
        ),
        composer.press("Enter", ready),
      ]);
      expect(answer.request().headers()[PAGE_ORGANIZATION_HEADER]).toBe(
        second.id,
      );
      expect(answer.status()).toBe(412);
      expect(await answer.json()).toMatchObject({
        code: PAGE_MEMBER_CHANGED_CODE,
      });
      await expect(notice.notSent).toBeVisible(ready);
      await expect(composer).toHaveText(question, ready);
      await expect(notice.title).toBeVisible(ready);
      await notice.switchBack.click(ready);
      await expect(notice.title).toBeHidden(ready);
      await expect(notice.switchBack).toBeHidden(ready);
      await expect(composer).toHaveText(question, ready);
      expect(
        (await readOrganizationSession(page.request)).session
          .activeOrganizationId,
      ).toBe(second.id);
      await expectSavedTextTurns(await outside(second), thread, [original]);
      expect(
        (
          await apiGet<ApiOk<"v1/chat/threads", "get">>(
            await outside(first),
            "/chat/threads",
          )
        ).global,
      ).toEqual([]);
      await composer.press("Enter", ready);
      await expect(retryOf(page, question)).toBeVisible(ready);
      await expectSavedTextTurns(await outside(second), thread, [
        original,
        question,
      ]);
      list.check();
    });
  },
);

test.describe("on a phone", () => {
  const { viewport, userAgent, deviceScaleFactor, isMobile, hasTouch } =
    devices["iPhone 13"];
  test.use({ viewport, userAgent, deviceScaleFactor, isMobile, hasTouch });

  test(
    "a form keeps its text and its organization while another tab switches",
    { tag: CORE_WORKFLOW.twoTabsPhone },
    async ({ browserErrors, organizations, page }) => {
      browserErrors.expectCaptured(REFUSED_SETTINGS);
      await typeWhileAnotherTabSwitches({ page, organizations });
    },
  );
});

const filesIn = async (api: APIRequestContext, { id }: TestWorkspace) => {
  const tree = await apiPost<
    ApiOk<"v1/entities/:workspaceId/filesystem-tree", "post">
  >(api, `/entities/${id}/filesystem-tree`, {});
  return tree.items.flatMap(({ fields }) =>
    fields.flatMap(({ content }) =>
      content.type === "file" ? [content.fileName] : [],
    ),
  );
};

/** Holds the file's bytes on their way to the storage until released. */
const holdUpload = async (page: Page) => {
  const started = Promise.withResolvers<undefined>();
  const released = Promise.withResolvers<undefined>();
  await page.route(
    (url) => !url.href.startsWith(E2E_API_ORIGIN),
    async (route) => {
      if (route.request().method() === "PUT") {
        started.resolve(undefined);
        await released.promise;
      }
      await route.continue();
    },
  );
  return {
    started: started.promise,
    release: () => released.resolve(undefined),
  };
};

/**
 * An upload that ends makes the page read its matter once more. When the switch
 * is already on its way, that read may reach the server just before or just
 * after it, and a refusal then goes to a page that is being replaced and drops
 * it. From the switch on these reads stay unsent, so neither order matters.
 */
const holdReadsOfLeftPage = async (page: Page, { id }: TestWorkspace) => {
  let isLeaving = false;
  page.on("request", (request) => {
    isLeaving ||= request.url().endsWith("/organization/set-active");
  });
  await page.route(
    (url) =>
      url.href.startsWith(E2E_API_ORIGIN) &&
      new RegExp(`^/v1/(?:workspaces|entities)/${id}/`, "u").test(url.pathname),
    async (route) => {
      if (!isLeaving) {
        await route.fallback();
      }
    },
  );
};

const startUpload = async (page: Page, { id, viewId }: TestWorkspace) => {
  await page.goto(`/workspaces/${id}/${viewId}`, { waitUntil: "commit" });
  await openSavedView(page, "Files", ready);
  const [chooser] = await Promise.all([
    page.waitForEvent("filechooser", ready),
    page
      .getByRole("button", { name: "Upload your first documents" })
      .click(ready),
  ]);
  await chooser.setFiles(DOCX_PATH);
};

test(
  "switching waits for a running upload and can be cancelled",
  { tag: CORE_WORKFLOW.switchDuringUpload },
  async ({
    organizations: { email, first, outside, second },
    page,
    request,
  }) => {
    const matter = await createTestWorkspace(request, "upload-then-switch");
    const switching = watchOwnSwitches(page, [first.id]);
    await holdReadsOfLeftPage(page, matter);
    const upload = await holdUpload(page);
    await startUpload(page, matter);
    await upload.started;

    const wait = page.getByRole("alertdialog", {
      name: messages.common.switchingOrganization,
    });
    const openIn = async () =>
      (await readOrganizationSession(page.request)).session
        .activeOrganizationId;
    await chooseOrganization(page, { email, name: second.name });
    await expect(wait).toContainText(messages.common.uploading, ready);
    await wait
      .getByRole("button", { name: messages.common.cancel, exact: true })
      .click(ready);
    await expect(wait).toBeHidden(ready);
    expect(await openIn()).toBe(first.id);
    await expect(page).toHaveURL(new RegExp(`/workspaces/${matter.id}`, "u"));

    await chooseOrganization(page, { email, name: second.name });
    await expect(wait).toBeVisible(ready);
    expect(await openIn()).toBe(first.id);
    upload.release();
    await expectOrganizationHome(page);
    expect(await openIn()).toBe(second.id);
    expect(switching.started()).toBe(1);
    expect(switching.switched()).toBe(1);
    await switching.checkRefusals(matterReadsSentAsPost(matter.id));
    expect(switching.unexpected).toEqual([]);

    const theirs = await outside(first);
    await expect
      .poll(async () => await filesIn(theirs, matter), transfer)
      .toEqual([path.basename(DOCX_PATH)]);
  },
);

test(
  "an upload another tab's switch interrupts is stored after switching back",
  { tag: CORE_WORKFLOW.switchElsewhereDuringUpload },
  async ({
    browserErrors,
    organizations: { email, first, outside, second },
    page,
    request,
  }) => {
    browserErrors.expectCaptured(REFUSED_UPLOAD);
    const matter = await createTestWorkspace(request, "upload-elsewhere");
    browserErrors.expectCaptured(refusedListReads(matter));
    const upload = await holdUpload(page);
    await startUpload(page, matter);
    await upload.started;

    const other = await page.context().newPage();
    await other.goto("/chat", { waitUntil: "commit" });
    await switchOrganization(other, { email, name: second.name });
    const notice = otherOrganizationNotice(page, {
      shown: first.name,
      open: second.name,
    });
    await expect(notice.title).toBeVisible(ready);

    const finalizing = `/v1/uploads/${matter.id}/[^/]+/finalize/?$`;
    const finalizeAnswer = async () =>
      await page.waitForResponse(
        (response) =>
          response.request().method() === "POST" &&
          new RegExp(finalizing, "u").test(response.url()),
        transfer,
      );
    const finalized = finalizeAnswer();
    upload.release();
    const refused = await finalized;
    expect(refused.status()).toBe(412);
    expect(await filesIn(await outside(first), matter)).toEqual([]);
    expect(
      await apiStatus(await outside(second), `/workspaces/${matter.id}`),
    ).not.toBe(200);

    await notice.switchBack.click(ready);
    await expect(notice.title).toBeHidden(ready);
    // The file is listed before the page hears that it is stored.
    const [stored] = await Promise.all([
      finalizeAnswer(),
      page.getByRole("button", { name: /^Retry 1 file$/u }).click(ready),
    ]);
    expect(stored.status()).toBe(200);
    const theirs = await outside(first);
    await expect
      .poll(async () => await filesIn(theirs, matter), transfer)
      .toEqual([path.basename(DOCX_PATH)]);
  },
);

test(
  "unsaved Markdown text stays with whoever stays, and a saved one lets them switch",
  { tag: CORE_WORKFLOW.switchWithMarkdownText },
  async ({
    organizations: { email, first, outside, second },
    page,
    request,
  }) => {
    const name = "Research notes.md";
    const matter = await createTestWorkspace(request, "markdown-then-switch");
    const { entityId } = await apiUploadDocx(
      request,
      matter.id,
      matter.filePropertyId,
      {
        name,
        mimeType: MARKDOWN_MIME_TYPE,
        buffer: Buffer.from("Quoted statutes.\n", "utf-8"),
      },
    );
    const openIn = async () =>
      (await readOrganizationSession(page.request)).session
        .activeOrganizationId;
    const switching = watchOwnSwitches(page, [first.id]);

    await page.goto(`/workspaces/${matter.id}/${matter.viewId}`, {
      waitUntil: "commit",
    });
    await openSavedView(page, "Table", ready);
    await page
      .getByRole("button", { exact: true, name })
      .filter({ hasText: name })
      .click(ready);
    const pane = page.locator('[data-slot="inspector-dock-pane"]:visible');
    const text = pane.getByRole("region", {
      name: messages.markdownEditor.rawLabel,
    });
    await text.locator(".md-editor").click(ready);
    await page.keyboard.type(TYPED);
    await expect(text).toContainText(TYPED);

    const question = page.getByRole("alertdialog", {
      name: messages.common.leaveUnsavedTitle,
    });
    await chooseOrganization(page, { email, name: second.name });
    await expect(question).toContainText(
      messages.common.leaveUnsavedDescription,
      ready,
    );
    await question
      .getByRole("button", { name: messages.common.goBackToEditing })
      .click(ready);
    await expect(question).toBeHidden(ready);
    expect(await openIn()).toBe(first.id);
    await expect(text).toContainText(TYPED);

    const [saved] = await Promise.all([
      page.waitForResponse(
        (response) =>
          response.request().method() === "POST" &&
          new URL(response.url()).pathname ===
            `/v1/entities/${matter.id}/upload-version`,
        ready,
      ),
      pane
        .getByRole("button", { name: messages.common.save, exact: true })
        .click(ready),
    ]);
    expect(saved.status()).toBe(200);
    await expect(
      pane.getByRole("button", { name: messages.common.save, exact: true }),
    ).toBeHidden(ready);

    // Nothing is left to ask about, so the switch goes straight through.
    expect(switching.started()).toBe(0);
    await chooseOrganization(page, { email, name: second.name });
    await expectOrganizationHome(page);
    expect(await openIn()).toBe(second.id);
    expect(switching.started()).toBe(1);
    expect(switching.switched()).toBe(1);
    await switching.checkRefusals(matterReadsSentAsPost(matter.id));
    expect(switching.unexpected).toEqual([]);

    const theirs = await outside(first);
    const { versions } = await readDocumentHistory(
      theirs,
      `/entities/${matter.id}/entity/${entityId}`,
    );
    expect(versions).toHaveLength(2);
    const stored = versions.at(0)?.file ?? panic("The saved version is listed");
    const bytes = await apiDownloadFileField(theirs, matter.id, stored.fieldId);
    expect(bytes.toString("utf-8")).toContain(TYPED);
  },
);

const historyCount = async (api: APIRequestContext) =>
  (await apiGet<ApiOk<"v1/search-history", "get">>(api, "/search-history"))
    .items.length;

test(
  "a page from before the header is answered by the organization it confirms",
  { tag: CORE_WORKFLOW.formerPage },
  async ({ organizations: { email, first, outside, second }, page }) => {
    for (const organization of [first, second]) {
      await apiPost(await outside(organization), "/search-history", {
        kind: "search",
        query: "former page",
        country: "CZE",
      });
    }
    const switching = watchOwnSwitches(page, [first.id]);
    await page.goto("/chat", { waitUntil: "commit" });
    await switchOrganization(page, { email, name: second.name });
    expect(switching.started()).toBe(1);
    expect(switching.switched()).toBe(1);
    await switching.checkRefusals(new Set());
    expect(switching.unexpected).toEqual([]);
    const { session, user } = await readOrganizationSession(page.request);
    expect(session.activeOrganizationId).toBe(second.id);

    // Sent as the former page sends them: the organization it shows is an
    // input, and no header names it.
    const leave = async (shown: string) => {
      const answer = await page.request.post(
        `${E2E_API_ORIGIN}/v1/organizations/leave`,
        { data: { expectedOrganizationId: shown } },
      );
      return {
        status: answer.status(),
        ...v.parse(v.object({ code: v.string() }), await answer.json()),
      };
    };
    const clear = async (shown: string) =>
      (
        await page.request.delete(`${E2E_API_ORIGIN}/v1/search-history`, {
          params: { expectedOrganizationId: shown, expectedUserId: user.id },
        })
      ).status();

    expect(await leave(first.id)).toEqual({
      status: 409,
      code: ORGANIZATION_LEAVE_REFUSAL_CODE.organizationChanged,
    });
    expect(await clear(first.id)).toBe(409);
    expect(await historyCount(await outside(first))).toBe(1);
    expect(await historyCount(await outside(second))).toBe(1);

    // Confirming the open one acts on it: its only owner cannot leave it.
    expect((await leave(second.id)).code).toBe(
      ORGANIZATION_LEAVE_REFUSAL_CODE.onlyOwner,
    );
    expect(await clear(second.id)).toBe(200);
    expect(await historyCount(await outside(first))).toBe(1);
    expect(await historyCount(await outside(second))).toBe(0);
    await activateOrganization(page.request, first.id);
  },
);
