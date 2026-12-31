import type { Page } from "@playwright/test";
import { randomUUID } from "node:crypto";

import messages from "../../src/i18n/langs/en.json" with { type: "json" };
import { CORE_WORKFLOW } from "../core/workflows";
import { apiDownloadFileField, apiGet, apiPut } from "../helpers/api";
import { enterMailedCode, requestCode } from "../helpers/auth-pages";
import { createUploadedDocumentRoute } from "../helpers/document";
import { readDocumentHistory } from "../helpers/docx";
import { matterAgenda } from "../helpers/matter-page";
import {
  readOrganizationMembers,
  readOrganizationSession,
} from "../helpers/member-test";
import { test } from "../helpers/own-organization-test";
import {
  apiAnswer,
  expectUnknown,
  openBrowserOf,
  postAuth,
} from "../helpers/people";
import { expectRefused } from "../helpers/refusal";
import type { ApiOk } from "../helpers/route-mock";
import { nameSignedInUser, signInWithEmailOtp } from "../helpers/sign-in";
import { expect } from "../helpers/test";
import { typedConfirmation } from "../helpers/typed-confirmation";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";
import { createTestWorkspace } from "../helpers/workspace";

const OWNER = "Alena Dostálková";
const COLLEAGUE = "Bohdan Lipský";
const ASSIGNED = "Draft the handover letter";
const RENAMED = "Draft the handover letter for the tenant";
const UNSAVED = "Never saved wording";
const REPORT = "Heron inspection report.docx";

test(
  "a removed member loses access, their document stays and their open task moves to a colleague",
  { tag: CORE_WORKFLOW.memberRemoved },
  async ({
    browser,
    browserErrors,
    colleague: member,
    ownOrganization,
    page,
    request,
  }) => {
    const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };
    const { user: owner } = await readOrganizationSession(request);
    await nameSignedInUser(request, OWNER);
    await nameSignedInUser(member.api, COLLEAGUE);
    const matter = await createTestWorkspace(request, "Heron handover", {
      memberUserIds: [member.userId],
    });
    const task = await apiPut<ApiOk<"v1/tasks/:workspaceId", "put">>(
      request,
      `/tasks/${matter.id}`,
      { name: ASSIGNED, assigneeIds: [member.userId] },
    );
    const report = await createUploadedDocumentRoute({
      fileName: REPORT,
      request: member.api,
      workspace: matter,
    });
    const reportField =
      new URLSearchParams(report.path.split("?").at(1)).get("field") ?? "";
    const original = await apiDownloadFileField(
      request,
      matter.id,
      reportField,
    );
    const membersBefore = await readOrganizationMembers(request);
    const email =
      membersBefore.find(({ user }) => user.id === member.userId)?.user.email ??
      "";
    expect(email).toContain("@");

    const readTask = async () =>
      await apiGet<ApiOk<"v1/tasks/:workspaceId/:taskId", "get">>(
        request,
        `/tasks/${matter.id}/${task.entityId}`,
      );
    // The assignment itself: the person's own record is hidden from colleagues
    // once they left, so it cannot tell an assigned task from a free one.
    const assigneeIds = async () =>
      (await readTask()).assignees.map(({ userId }) => userId);
    expect(await assigneeIds()).toEqual([member.userId]);

    const paneOf = (from: Page) =>
      from.locator('[data-slot="inspector-dock-pane"]');
    const openTask = async (from: Page, name: string) => {
      await from.goto(`/workspaces/${matter.id}`, { waitUntil: "commit" });
      await matterAgenda(from)
        // The row's button also names the assignee and the due date.
        .getByRole("button")
        .filter({ has: from.getByText(name, { exact: true }) })
        .click(ready);
      await expect(
        paneOf(from).locator('[data-slot="inspector-title"]'),
      ).toContainText(name, ready);
    };

    const colleague = await openBrowserOf({
      api: member.api,
      browser,
      browserErrors,
    });
    const theirs = colleague.page;
    try {
      const nameField = paneOf(theirs).getByRole("textbox", {
        name: "Name",
        exact: true,
      });
      const startRename = async (from: string, to: string) => {
        await paneOf(theirs)
          .locator('[data-slot="inspector-title"]')
          .getByRole("button", { name: from })
          .click(ready);
        await expect(nameField).toHaveValue(from, ready);
        await nameField.fill(to);
      };
      await openTask(theirs, ASSIGNED);
      await startRename(ASSIGNED, RENAMED);
      await nameField.press("Enter");
      await expect
        .poll(async () => (await readTask()).name, ready)
        .toBe(RENAMED);
      // They are typing again when the owner removes them.
      await startRename(RENAMED, UNSAVED);

      await page.goto("/settings/organization/members", {
        waitUntil: "commit",
      });
      const memberRow = page.getByRole("listitem").filter({ hasText: email });
      await memberRow
        .getByRole("button")
        .filter({ hasText: email })
        .click(ready);
      await memberRow
        .getByRole("button", { name: "More actions", exact: true })
        .click(ready);
      await page
        .getByRole("menuitem", { name: "Remove member", exact: true })
        .click(ready);
      const question = typedConfirmation({
        action: "Remove member",
        field: "member",
        page,
        text: COLLEAGUE,
      });
      await expect(question.dialog).toContainText(email, ready);
      await expect(question.confirm).toBeDisabled(ready);
      await question.field.fill(COLLEAGUE);
      await question.confirm.click(ready);
      await expect(page.getByText("Member removed").first()).toBeVisible(ready);
      await expect(memberRow).toHaveCount(0, ready);
      const remaining = await readOrganizationMembers(request);
      expect(remaining).toHaveLength(membersBefore.length - 1);
      expect(remaining.map(({ user }) => user.id)).not.toContain(member.userId);

      // Their session ended with it, so what they save now is refused.
      browserErrors.expectCaptured(/status of 401 \(Unauthorized\)/u);
      await nameField.press("Enter");
      await expect(
        theirs.getByText(messages.session.expiredDescription).first(),
      ).toBeVisible(ready);
      expect((await readTask()).name).toBe(RENAMED);
      const refused = await apiAnswer(member.api, {
        method: "GET",
        path: `/workspaces/${matter.id}`,
      });
      expectRefused({
        call: "the matter after the removal",
        answer: refused,
        status: 401,
        hides: [matter.name],
      });

      // Signing in again opens their account, without the organization.
      await theirs.reload({ waitUntil: "commit" });
      await expect(
        theirs.getByRole("textbox", { name: "Email", exact: true }),
      ).toBeVisible(ready);
      await requestCode(theirs, email);
      await enterMailedCode(theirs, email);
      await expect(
        theirs.getByRole("heading", { name: "Name your team", exact: true }),
      ).toBeVisible(ready);
      for (const name of [matter.name, RENAMED, REPORT]) {
        await expect(theirs.getByText(name)).toHaveCount(0);
      }
      await signInWithEmailOtp(member.api, email);
      await expectUnknown({
        api: member.api,
        hidden: {
          matter: matter.id,
          item: task.entityId,
          file: report.entityId,
          field: reportField,
        },
        missing: {
          matter: randomUUID(),
          item: randomUUID(),
          file: randomUUID(),
          field: randomUUID(),
        },
        status: 401,
        calls: ({ matter: id, item, file, field }) => [
          { method: "GET", path: `/workspaces/${id}` },
          { method: "GET", path: `/tasks/${id}/${item}` },
          { method: "GET", path: `/entities/${id}/entity/${file}` },
          { method: "GET", path: `/files/${id}/url/${field}?purpose=download` },
        ],
      });
      const rejoined = await postAuth(member.api, "organization/set-active", {
        organizationId: ownOrganization.organizationId,
      });
      expectRefused({
        call: "opening the organization again",
        answer: rejoined,
        status: 403,
      });

      // The document they added stays as it was.
      expect(
        await apiDownloadFileField(request, matter.id, reportField),
      ).toEqual(original);
      const { versions } = await readDocumentHistory(
        request,
        `/entities/${matter.id}/entity/${report.entityId}`,
      );
      expect(versions).toHaveLength(1);

      // The open task waits for somebody, and the owner takes it over.
      expect(
        await assigneeIds(),
        "the open task has no assignee after the removal",
      ).toEqual([]);
      await openTask(page, RENAMED);
      const pane = paneOf(page);
      await expect(pane.getByText(COLLEAGUE)).toHaveCount(0);
      await pane
        .getByRole("button", { name: "Add assignee", exact: true })
        .click(ready);
      await page
        .getByRole("combobox", { name: "Add assignee", exact: true })
        .click(ready);
      const candidate = page.getByRole("option").filter({ hasText: OWNER });
      await expect(candidate).toBeVisible(ready);
      await expect(
        page.getByRole("option").filter({ hasText: COLLEAGUE }),
      ).toHaveCount(0);
      const [assigned] = await Promise.all([
        page.waitForResponse(
          (response) =>
            response.request().method() === "POST" &&
            new URL(response.url()).pathname.replace(/\/$/u, "") ===
              `/v1/tasks/${matter.id}/assignees`,
          ready,
        ),
        candidate.click(ready),
      ]);
      expect(assigned.ok()).toBe(true);
      await expect(pane.getByText(OWNER).first()).toBeVisible(ready);
      expect(await assigneeIds()).toEqual([owner.id]);
      await openTask(page, RENAMED);
      await expect(pane.getByText(OWNER).first()).toBeVisible(ready);
    } finally {
      await colleague.close();
    }
  },
);
