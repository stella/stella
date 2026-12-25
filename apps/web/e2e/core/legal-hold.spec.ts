import type { APIRequestContext, Page } from "@playwright/test";

import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
} from "@stll/api-contract/audit-log";
import { LEGAL_HOLD_ACTIVE } from "@stll/api-contract/legal-holds";

import messages from "../../src/i18n/langs/en.json" with { type: "json" };
import { CORE_WORKFLOW } from "../core/workflows";
import {
  API_REQUEST_TIMEOUT_MS,
  apiDownloadFileField,
  apiGet,
  apiPost,
  apiStatus,
  E2E_API_ORIGIN,
} from "../helpers/api";
import { createUploadedDocumentRoute } from "../helpers/document";
import { e2eEnv } from "../helpers/env";
import { readOrganizationSession } from "../helpers/member-test";
import { newMatterButton } from "../helpers/new-matter-button";
import { test } from "../helpers/own-organization-test";
import { apiAnswer, openBrowserOf } from "../helpers/people";
import type { ApiOk } from "../helpers/route-mock";
import { openSavedView } from "../helpers/saved-views";
import { expect } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";
import { createTestWorkspace } from "../helpers/workspace";
import { watchColleague } from "./evidence";

const DISPUTED = "Millrace delivery note.docx";
const NEIGHBOUR = "Millrace price list.docx";
const HOLD_REASON = "Delivery dispute with the mill, keep everything";
const RELEASE_REASON = "The delivery dispute was settled";
const REFUSAL = messages.errors.apiCodes.legalHoldActive;

test(
  "records under a legal hold cannot be deleted until the owner releases it",
  { tag: CORE_WORKFLOW.legalHold },
  async ({
    browser,
    browserErrors,
    colleague: member,
    ownOrganization,
    page,
    request,
  }) => {
    const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };
    const author = await ownOrganization.addMember("author");
    const { user: authorAccount } = await readOrganizationSession(author);
    const matter = await createTestWorkspace(request, "Millrace delivery", {
      memberUserIds: [member.userId, authorAccount.id],
    });
    const upload = async (from: APIRequestContext, fileName: string) => {
      const { entityId, path } = await createUploadedDocumentRoute({
        fileName,
        request: from,
        workspace: matter,
      });
      const fieldId =
        new URLSearchParams(path.split("?").at(1)).get("field") ?? "";
      const stored = async () =>
        await apiDownloadFileField(request, matter.id, fieldId);
      return { entityId, original: await stored(), stored };
    };
    const disputed = await upload(author, DISPUTED);
    const neighbour = await upload(request, NEIGHBOUR);
    const holds = `/workspaces/${matter.id}/legal-holds`;
    const release = async (holdId: string) =>
      await apiPost(request, `${holds}/${holdId}/release`, {
        reason: RELEASE_REASON,
      });

    const colleague = await openBrowserOf({
      api: member.api,
      browser,
      browserErrors,
    });
    const stopWatching = watchColleague(colleague.context);
    const theirs = colleague.page;
    let activeHoldId: string | null = null;
    try {
      const fileButton = (name: string) =>
        theirs.getByRole("main").getByRole("button", { name, exact: true });
      const openFiles = async () => {
        await theirs.goto(`/workspaces/${matter.id}/${matter.viewId}`, {
          waitUntil: "commit",
        });
        await openSavedView(theirs, "Table", ready);
        await expect(fileButton(NEIGHBOUR)).toBeVisible(ready);
      };
      const askToDelete = async () => {
        await fileButton(DISPUTED).click({ button: "right", ...ready });
        await theirs
          .getByRole("menuitem", { name: "Delete", exact: true })
          .click(ready);
        const dialog = theirs.getByRole("alertdialog", { name: "Delete item" });
        await expect(dialog).toBeVisible(ready);
        return dialog;
      };
      // The request leaves only after the time to undo has passed.
      const deletionAnswer = async (from: Page, path: string) =>
        await from.waitForResponse(
          (response) =>
            response.request().method() === "DELETE" &&
            new URL(response.url()).pathname.replace(/\/$/u, "") === path,
          ready,
        );

      // The hold arrives between the colleague's question and their answer.
      await openFiles();
      const question = await askToDelete();
      const hold = await apiPost<{ id: string }>(request, holds, {
        reason: HOLD_REASON,
      });
      activeHoldId = hold.id;
      browserErrors.expectCaptured(
        /status of 409 \(Conflict\).*\/v1\/entities\//u,
      );
      const [refused] = await Promise.all([
        deletionAnswer(theirs, `/v1/entities/${matter.id}`),
        question
          .getByRole("button", { name: "Delete", exact: true })
          .click(ready),
      ]);
      expect(refused.status()).toBe(409);
      const refusal = await refused.text();
      expect(refusal).toContain(LEGAL_HOLD_ACTIVE);
      expect(refusal).not.toContain(HOLD_REASON);
      await expect(theirs.getByText(REFUSAL).first()).toBeVisible(ready);
      await openFiles();
      await expect(fileButton(DISPUTED)).toBeVisible(ready);
      expect(await disputed.stored()).toEqual(disputed.original);

      // A member can neither place a hold nor lift one.
      for (const [path, reason] of [
        [holds, HOLD_REASON],
        [`${holds}/${hold.id}/release`, RELEASE_REASON],
      ] as const) {
        const answer = await apiAnswer(member.api, {
          method: "POST",
          path,
          data: { reason },
        });
        expect(answer.status, path).toBe(403);
        expect(answer.body).not.toContain(HOLD_REASON);
      }

      // The hold also stops its owner, on the matter and on everything above.
      const deleteMatter = async () => {
        await page.goto(`/workspaces/${matter.id}/${matter.viewId}`, {
          waitUntil: "commit",
        });
        await page
          .getByRole("button", { name: "Matter info", exact: true })
          .click(ready);
        await page
          .getByRole("button", { name: "Delete matter", exact: true })
          .click(ready);
        const dialog = page.getByRole("alertdialog", { name: "Delete matter" });
        await dialog
          .getByRole("textbox", { name: "Type the name to confirm" })
          .fill(matter.name);
        const [answer] = await Promise.all([
          deletionAnswer(page, `/v1/workspaces/${matter.id}`),
          dialog
            .getByRole("button", { name: "Delete", exact: true })
            .click(ready),
        ]);
        return answer;
      };
      browserErrors.expectCaptured(
        /status of 409 \(Conflict\).*\/v1\/workspaces\//u,
      );
      expect((await deleteMatter()).status()).toBe(409);
      await expect(page.getByText(REFUSAL).first()).toBeVisible(ready);
      const organizationDeletion = await request.post(
        `${E2E_API_ORIGIN}/api/auth/organization/delete`,
        {
          data: { organizationId: ownOrganization.organizationId },
          headers: { origin: e2eEnv.webOrigin },
          timeout: API_REQUEST_TIMEOUT_MS,
        },
      );
      const organizationRefusal = await organizationDeletion.text();
      expect(organizationDeletion.status(), organizationRefusal).toBe(409);
      expect(organizationRefusal).toContain(LEGAL_HOLD_ACTIVE);
      expect(await disputed.stored()).toEqual(disputed.original);

      // Its author may leave for good; what they wrote stays.
      await ownOrganization.deleteAccount(author);
      expect(
        await apiStatus(
          request,
          `/entities/${matter.id}/entity/${disputed.entityId}`,
        ),
      ).toBe(200);
      expect(await disputed.stored()).toEqual(disputed.original);

      await release(hold.id);
      activeHoldId = null;
      const trail = await apiGet<ApiOk<"v1/audit-logs", "get">>(
        request,
        `/audit-logs?resourceType=${AUDIT_RESOURCE_TYPE.LEGAL_HOLD}&resourceId=${hold.id}`,
      );
      expect(trail.items.map(({ action }) => action).toSorted()).toEqual(
        [
          AUDIT_ACTION.LEGAL_HOLD_PLACED,
          AUDIT_ACTION.LEGAL_HOLD_RELEASED,
        ].toSorted(),
      );

      const [deleted] = await Promise.all([
        deletionAnswer(theirs, `/v1/entities/${matter.id}`),
        askToDelete().then(
          async (dialog) =>
            await dialog
              .getByRole("button", { name: "Delete", exact: true })
              .click(ready),
        ),
      ]);
      expect(deleted.ok()).toBe(true);
      await openFiles();
      await expect(fileButton(DISPUTED)).toHaveCount(0);
      expect(
        await apiStatus(
          request,
          `/entities/${matter.id}/entity/${disputed.entityId}`,
        ),
      ).toBe(404);
      const tree = await apiPost<
        ApiOk<"v1/entities/:workspaceId/filesystem-tree", "post">
      >(request, `/entities/${matter.id}/filesystem-tree`, {});
      expect(tree.items.map(({ entityId }) => entityId)).toEqual([
        neighbour.entityId,
      ]);
      expect(await neighbour.stored()).toEqual(neighbour.original);

      expect((await deleteMatter()).ok()).toBe(true);
      await expect(page).toHaveURL(/\/workspaces\/?$/u, ready);
      const { workspaces } = await apiGet<ApiOk<"v1/workspaces", "get">>(
        request,
        "/workspaces",
      );
      expect(workspaces.map(({ id }) => id)).not.toContain(matter.id);
      expect(await apiStatus(request, `/workspaces/${matter.id}`)).toBe(404);
      await page.reload({ waitUntil: "commit" });
      await expect(newMatterButton(page)).toBeVisible(ready);
      await expect(page.getByText(matter.name)).toHaveCount(0);
    } finally {
      // The organization itself cannot be removed while a hold is active.
      if (activeHoldId !== null) {
        await release(activeHoldId);
      }
      stopWatching();
      await colleague.close();
    }
  },
);
