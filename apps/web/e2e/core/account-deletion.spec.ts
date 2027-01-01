import type { Page } from "@playwright/test";
import { panic } from "better-result";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { USER_FILE_URL_PREFIX } from "@stll/api-contract/user-file-url";

import catalogue from "../../src/i18n/langs/en.json" with { type: "json" };
import { apiDownloadFileField, apiGet, apiPut } from "../helpers/api";
import { readMailedCode } from "../helpers/auth-pages";
import { readChatHistory } from "../helpers/chat-history";
import { createUploadedDocumentRoute } from "../helpers/document";
import { docxWithParagraphs } from "../helpers/docx-fixture";
import {
  readOrganizationMembers,
  readOrganizationSession,
} from "../helpers/member-test";
import { storedObjectStatus } from "../helpers/object-storage";
import { readOrganizations } from "../helpers/organization";
import { test } from "../helpers/own-organization-test";
import { apiAnswer, openBrowserOf } from "../helpers/people";
import { expectRefused } from "../helpers/refusal";
import type { ApiOk } from "../helpers/route-mock";
import { nameSignedInUser, signInWithEmailOtp } from "../helpers/sign-in";
import { expect } from "../helpers/test";
import {
  PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
  PLAYWRIGHT_EXPECT_TIMEOUT_60_SECONDS_MS,
} from "../helpers/wait-budgets";
import { createTestWorkspace } from "../helpers/workspace";
import { watchColleague } from "./evidence";
import { CORE_WORKFLOW } from "./workflows";

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };

const PROFILE_PAGE = "/settings/account/profile";
const OWNER = "Alena Dostálková";
const LEAVER = "Bohdan Lipský";
const HANDED_OVER = "Check the lease deposit";
const LEFT_OPEN = "Call the land registry";
const REPORT = "Lease deposit report.docx";
const PRIVATE_FILE = "Private notes.docx";
const QUESTION = "Which of my notes mention the deposit?";
const PHRASE = catalogue.settings.account.deleteAccountConfirmationPhrase;
const THREAD_ROUTE = /\/chat\/[0-9a-f-]{36}$/u;

const deletionDialog = (page: Page) =>
  page.getByRole("dialog").filter({
    has: page.getByRole("button", { exact: true, name: "Cancel" }),
  });

/**
 * Opens the deletion on the profile page and types the phrase it asks for.
 * Someone with open tasks hands them over first.
 */
const beginDeletion = async (
  page: Page,
  handOver?: (dialog: ReturnType<typeof deletionDialog>) => Promise<void>,
) => {
  // The page has one action named Delete, in its danger zone.
  await page.getByRole("button", { exact: true, name: "Delete" }).click(ready);
  const dialog = deletionDialog(page);
  if (handOver) {
    await handOver(dialog);
    await dialog
      .getByRole("button", { exact: true, name: "Continue" })
      .click(ready);
  }
  const phrase = dialog.getByRole("textbox", {
    exact: true,
    name: catalogue.common.typeWordsToConfirm.replace("{words}", () => PHRASE),
  });
  await expect(phrase).toBeVisible(ready);
  const send = dialog.getByRole("button", {
    exact: true,
    name: catalogue.settings.account.sendOtpCode,
  });
  await expect(send, "nothing goes on without the phrase").toBeDisabled();
  await phrase.fill(PHRASE);
  return { dialog, send };
};

test(
  "a person deletes their account: private data goes, shared work stays and their task moves on",
  { tag: CORE_WORKFLOW.accountDeletion },
  async ({
    browser,
    browserErrors,
    colleague: leaver,
    ownOrganization: { organizationId },
    page,
    request,
  }) => {
    const { user: owner } = await readOrganizationSession(request);
    await nameSignedInUser(request, OWNER);
    await nameSignedInUser(leaver.api, LEAVER);
    const { email } = (await readOrganizationSession(leaver.api)).user;
    const matter = await createTestWorkspace(request, "Lease deposit", {
      memberUserIds: [leaver.userId],
    });
    const assignTask = async (name: string) =>
      (
        await apiPut<ApiOk<"v1/tasks/:workspaceId", "put">>(
          request,
          `/tasks/${matter.id}`,
          { name, assigneeIds: [leaver.userId] },
        )
      ).entityId;
    const handedOver = await assignTask(HANDED_OVER);
    const leftOpen = await assignTask(LEFT_OPEN);
    const assigneesOf = async (taskId: string) =>
      (
        await apiGet<ApiOk<"v1/tasks/:workspaceId/:taskId", "get">>(
          request,
          `/tasks/${matter.id}/${taskId}`,
        )
      ).assignees.map(({ userId }) => userId);
    const report = await createUploadedDocumentRoute({
      fileName: REPORT,
      request: leaver.api,
      workspace: matter,
    });
    const reportField =
      new URLSearchParams(report.path.split("?").at(1)).get("field") ??
      panic("The report has no file");
    const original = await apiDownloadFileField(
      request,
      matter.id,
      reportField,
    );

    // The owner is refused: nobody would be left to run the organization.
    browserErrors.expectCaptured(
      /status of 400 \(Bad Request\).*\/v1\/me\/delete\/send-otp/u,
    );
    await page.goto(PROFILE_PAGE, { waitUntil: "commit" });
    const refused = await beginDeletion(page);
    await refused.send.click(ready);
    await expect(
      refused.dialog.getByText(
        "Transfer ownership or delete organizations you solely own before deleting your account.",
        { exact: true },
      ),
    ).toBeVisible(ready);
    expect((await readOrganizationSession(request)).user.id).toBe(owner.id);

    const theirBrowser = await openBrowserOf({
      api: leaver.api,
      browser,
      browserErrors,
    });
    const stopWatching = watchColleague(theirBrowser.context);
    const theirs = theirBrowser.page;
    try {
      // A private chat with a file only they can see.
      await theirs.goto("/chat", { waitUntil: "commit" });
      await theirs
        .getByRole("button", {
          exact: true,
          name: "Open attachments and tools menu",
        })
        .click(ready);
      const [chooser] = await Promise.all([
        theirs.waitForEvent("filechooser", ready),
        theirs
          .getByRole("menuitem", { exact: true, name: "Attach file" })
          .click(ready),
      ]);
      await chooser.setFiles({
        name: PRIVATE_FILE,
        mimeType: DOCX_MIME_TYPE,
        buffer: await docxWithParagraphs(["The deposit was paid late."]),
      });
      await expect(theirs.getByText(PRIVATE_FILE).first()).toBeVisible(ready);
      await theirs
        .locator('[role="textbox"][contenteditable="true"]')
        .fill(QUESTION, ready);
      await theirs.getByRole("button", { name: "Send message" }).click(ready);
      await expect(theirs).toHaveURL(THREAD_ROUTE, ready);
      const thread = new URL(theirs.url()).pathname;
      const threadId =
        thread.split("/").at(-1) ?? panic("The chat's address names no chat");
      const readPrivateFileId = async () => {
        const { activeTurnId, messages } = await readChatHistory(
          leaver.api,
          thread,
        );
        const [, fileId] =
          new RegExp(`${USER_FILE_URL_PREFIX}([0-9a-f-]{36})`, "u").exec(
            JSON.stringify(messages),
          ) ?? [];
        return activeTurnId === null ? fileId : undefined;
      };
      await expect.poll(readPrivateFileId, ready).toBeTruthy();
      const privateFileId =
        (await readPrivateFileId()) ?? panic("The chat lost its file");
      const privateFileStatus = async () =>
        await storedObjectStatus(
          request,
          `${organizationId}/${privateFileId}.docx`,
        );
      expect(await privateFileStatus()).toBe(200);

      // One of two tasks is handed to the owner.
      const chooseSuccessor = async (
        dialog: ReturnType<typeof deletionDialog>,
      ) => {
        await dialog
          .getByRole("combobox", { exact: true, name: HANDED_OVER })
          .click(ready);
        await theirs
          .getByRole("option")
          .filter({ hasText: OWNER })
          .click(ready);
      };
      const sendCode = async () => {
        const { dialog, send } = await beginDeletion(theirs, chooseSuccessor);
        for (const text of [
          catalogue.settings.account.deleteAccountConfirmDescription,
          catalogue.settings.account.deleteAccountKeptInMatters,
          catalogue.settings.account.deleteAccountWarningExplanation,
        ]) {
          // As it reads on screen, without the marks of its bold part.
          await expect(
            dialog.getByText(text.replace(/<\/?b>/gu, "")),
          ).toBeVisible(ready);
        }
        await send.click(ready);
        const code = dialog.getByRole("textbox", { name: "Verification code" });
        await expect(code).toBeVisible(ready);
        const otp = await readMailedCode(leaver.api, email);
        const confirm = dialog.getByRole("button", {
          exact: true,
          name: "Confirm delete account",
        });
        return { code, confirm, dialog, otp };
      };
      await theirs.goto(PROFILE_PAGE, { waitUntil: "commit" });

      // A wrong code deletes nothing and is used up.
      browserErrors.expectCaptured(
        /status of 400 \(Bad Request\).*\/v1\/me\/delete\/verify/u,
      );
      const first = await sendCode();
      await first.code.fill(first.otp === "000000" ? "000001" : "000000");
      await first.confirm.click(ready);
      await expect(
        first.dialog.getByText("Invalid verification code"),
      ).toBeVisible(ready);
      expect(
        (await readOrganizationSession(leaver.api)).user.id,
        "a wrong code leaves the account",
      ).toBe(leaver.userId);
      await first.dialog
        .getByRole("button", { exact: true, name: "Cancel" })
        .click(ready);
      await expect(first.dialog).toHaveCount(0, ready);

      const second = await sendCode();
      await second.code.fill(second.otp);
      // The page of an account that is gone asks these once more.
      browserErrors.expectCaptured(
        /status of 401 \(Unauthorized\)(?: \(https?:\/\/[^/()\s]+\/v1\/inbox\/count\)$|.*\/(?:v1\/(?:workspaces\/navigation|organization-settings(?:\/ai-availability)?)|api\/auth\/organization\/get-active-member(?:-role)?)(?=[?/)\s]|$))/u,
      );
      await second.confirm.click(ready);
      await expect(
        theirs.getByRole("textbox", { exact: true, name: "Email" }),
        "the deleted account ends on the sign-in page",
      ).toBeVisible(ready);

      // The session is over, and the same address starts from nothing.
      expectRefused({
        call: "the matter after the deletion",
        answer: await apiAnswer(leaver.api, {
          method: "GET",
          path: `/workspaces/${matter.id}`,
        }),
        status: 401,
        hides: [matter.name],
      });
      await signInWithEmailOtp(leaver.api, email);
      expect(await readOrganizations(leaver.api)).toEqual([]);
      expectRefused({
        call: "the private chat after a new sign-in",
        answer: await apiAnswer(leaver.api, {
          method: "GET",
          path: `/chat/threads/${threadId}/messages`,
        }),
        status: 401,
        hides: [QUESTION, PRIVATE_FILE],
      });
      await expect
        .poll(privateFileStatus, {
          timeout: PLAYWRIGHT_EXPECT_TIMEOUT_60_SECONDS_MS,
          message: "the private file leaves the store",
        })
        .toBe(404);
    } finally {
      stopWatching();
      await theirBrowser.close();
    }

    // The matter keeps its work, and the owner has the task.
    expect(
      (await readOrganizationMembers(request)).map(({ user }) => user.id),
    ).toEqual([owner.id]);
    await page.goto(report.path, { waitUntil: "commit" });
    await expect(page.locator(".layout-run-text").first()).toBeVisible(ready);
    expect(
      await apiDownloadFileField(request, matter.id, reportField),
      "the report they added stays",
    ).toEqual(original);
    expect(
      await assigneesOf(handedOver),
      "the task goes to the colleague they chose",
    ).toEqual([owner.id]);
    expect(
      await assigneesOf(leftOpen),
      "the other task stays without an assignee",
    ).toEqual([]);
  },
);
