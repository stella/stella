import { panic } from "better-result";

import { MATTER_VISIBILITY } from "@stll/api-contract/matter-visibility";

import { CORE_WORKFLOW } from "../core/workflows";
import { apiGet, apiWrite } from "../helpers/api";
import { searchTitles } from "../helpers/global-search";
import {
  readOrganizationMembers,
  readOrganizationSession,
} from "../helpers/member-test";
import { test } from "../helpers/own-organization-test";
import { apiAnswer, openBrowserOf, postAuth } from "../helpers/people";
import { expectRefused } from "../helpers/refusal";
import type { ApiOk } from "../helpers/route-mock";
import { nameSignedInUser } from "../helpers/sign-in";
import { expect } from "../helpers/test";
import { typedConfirmation } from "../helpers/typed-confirmation";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";
import { createTestWorkspace } from "../helpers/workspace";
import { watchColleague } from "./evidence";

const DEPUTY = "Ludmila Horská";
const SAVED_TYPE = "Escrow letter";
const WAITING_TYPE = "Comfort letter";
const SENT_BY_API = "Letter of wishes";
const SHARED_WORD = "Osprey";
const NOT_ALLOWED = "You do not have permission to do this.";
const NOT_FOUND = "This page is not available";
// What the role menu says each role may do.
const ROLES = {
  admin: "Manages members, invitations, and organization settings.",
  member: "Works in matters: clients, files, tasks, billable time.",
} as const;
// A job rebuilds the names search reads every minute.
const SEARCHABLE_TIMEOUT_MS = 90_000;

test(
  "an admin made a member loses the firm's settings and gets them back with the role",
  { tag: CORE_WORKFLOW.roleLowered },
  async ({ browser, browserErrors, ownOrganization, page, request }) => {
    const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };
    const deputyApi = await ownOrganization.addMember("deputy", "admin");
    const { user: deputy } = await readOrganizationSession(deputyApi);
    await nameSignedInUser(deputyApi, DEPUTY);

    // One matter admins may open unasked, one the deputy is assigned to.
    const forAdmins = await createTestWorkspace(request, "Osprey partners");
    await apiWrite(request, {
      method: "post",
      path: "v1/workspaces/:workspaceId",
      params: { workspaceId: forAdmins.id },
      body: {
        visibility: MATTER_VISIBILITY.adminsAndAssigned,
        confirmWidening: true,
      },
    });
    const assigned = await createTestWorkspace(request, "Osprey tenancy", {
      memberUserIds: [deputy.id],
    });

    const deputyMember = async () => {
      const members = await readOrganizationMembers(request);
      return members.find(({ user }) => user.id === deputy.id);
    };
    const typeLabels = async () =>
      (
        await apiGet<ApiOk<"v1/document-types", "get">>(
          request,
          "/document-types",
        )
      ).items.map(({ label }) => label);

    const browserOfDeputy = await openBrowserOf({
      api: deputyApi,
      browser,
      browserErrors,
    });
    const stopWatching = watchColleague(browserOfDeputy.context);
    const theirs = browserOfDeputy.page;
    try {
      const newType = theirs.getByRole("textbox", {
        name: "Add a document type (e.g. Employment Agreement)",
        exact: true,
      });
      const typeNames = async () =>
        await theirs
          .getByRole("textbox", { name: "Document type name", exact: true })
          .evaluateAll((inputs) =>
            inputs.map((input) =>
              input instanceof HTMLInputElement ? input.value : "",
            ),
          );
      const settingsLink = (name: string) =>
        theirs
          .getByRole("navigation", { name: "Settings", exact: true })
          .getByRole("link", { name, exact: true });
      const openTypes = async () =>
        await theirs.goto("/settings/organization/document-types", {
          waitUntil: "commit",
        });
      const add = async () => {
        const [answer] = await Promise.all([
          theirs.waitForResponse(
            (response) =>
              response.request().method() === "POST" &&
              new URL(response.url()).pathname.replace(/\/$/u, "") ===
                "/v1/document-types",
            ready,
          ),
          theirs.getByRole("button", { name: "Add", exact: true }).click(ready),
        ]);
        return answer.status();
      };

      // As an admin: the matter for admins, and a new document type.
      await theirs.goto("/workspaces", { waitUntil: "commit" });
      const theirMatters = theirs.getByRole("main");
      await expect(theirMatters.getByText(forAdmins.name).first()).toBeVisible(
        ready,
      );
      await expect
        .poll(async () => await searchTitles(deputyApi, SHARED_WORD), {
          timeout: SEARCHABLE_TIMEOUT_MS,
        })
        .toEqual([forAdmins.name, assigned.name].toSorted());
      await openTypes();
      await expect(settingsLink("Members")).toBeVisible(ready);
      await newType.fill(SAVED_TYPE);
      expect(await add()).toBe(200);
      await expect(newType).toHaveValue("", ready);
      expect(await typeLabels()).toContain(SAVED_TYPE);
      // The next one is typed and not yet added.
      await newType.fill(WAITING_TYPE);

      const changeRole = async (from: string, to: keyof typeof ROLES) => {
        await page.goto("/settings/organization/members", {
          waitUntil: "commit",
        });
        await page
          .getByRole("button")
          .filter({ hasText: deputy.email })
          .click(ready);
        const role = page
          .getByRole("listitem")
          .filter({ hasText: deputy.email })
          .getByRole("combobox", { name: "Role", exact: true });
        await expect(role).toHaveText(from, ready);
        await role.click(ready);
        await page
          .getByRole("option")
          .filter({ hasText: ROLES[to] })
          .click(ready);
        const { confirm, dialog, field } = typedConfirmation({
          action: "Change role",
          field: "member",
          page,
          text: DEPUTY,
        });
        if (to === "member") {
          // Losing the administration is what the name is typed for.
          await expect(confirm).toBeDisabled(ready);
          await field.fill(DEPUTY);
        } else {
          await expect(confirm).toBeEnabled(ready);
          await expect(field).toHaveCount(0);
        }
        await confirm.click(ready);
        await expect(dialog).toBeHidden(ready);
        await expect(role).toHaveText(to === "admin" ? "Admin" : "Member", {
          ...ready,
        });
        expect((await deputyMember())?.role).toBe(to);
      };
      await changeRole("Admin", "member");

      // Their page is still open on the settings; the save is refused.
      browserErrors.expectCaptured(/status of 403 \(Forbidden\)/u);
      expect(await add(), "a save after the role was lowered is refused").toBe(
        403,
      );
      await expect(theirs.getByText(NOT_ALLOWED).first()).toBeVisible(ready);
      await expect(newType).toHaveValue(WAITING_TYPE);
      expect(await typeLabels()).not.toContain(WAITING_TYPE);

      // The address of the settings leads to their own account.
      await openTypes();
      await expect(theirs).toHaveURL(/\/settings\/account\/profile$/u, ready);
      await expect(settingsLink("Profile")).toBeVisible(ready);
      await expect(settingsLink("Members")).toHaveCount(0);

      // They keep the matter they work on and lose the one for admins.
      await theirs.goto("/workspaces", { waitUntil: "commit" });
      await expect(theirMatters.getByText(assigned.name).first()).toBeVisible(
        ready,
      );
      await expect(theirs.getByText(forAdmins.name)).toHaveCount(0);
      await theirs.goto(`/workspaces/${forAdmins.id}`, { waitUntil: "commit" });
      await expect(
        theirs.getByRole("heading", { name: NOT_FOUND, exact: true }),
      ).toBeVisible(ready);
      await expect(theirs.getByText(forAdmins.name)).toHaveCount(0);
      expect(await searchTitles(deputyApi, SHARED_WORD)).toEqual([
        assigned.name,
      ]);

      // The API refuses the same, and nobody raises their own role.
      const refusals = [
        {
          method: "POST",
          path: "/document-types",
          data: { label: SENT_BY_API },
          status: 403,
        },
        { method: "GET", path: "/audit-logs", status: 403 },
        { method: "GET", path: `/workspaces/${forAdmins.id}`, status: 404 },
      ] as const;
      for (const { status, ...call } of refusals) {
        const answer = await apiAnswer(deputyApi, call);
        expectRefused({
          call: `${call.method} ${call.path}`,
          answer,
          status,
          hides: [forAdmins.name],
        });
      }
      const lowered =
        (await deputyMember()) ?? panic("The deputy left the organization");
      expect(lowered.role).toBe("member");
      const raised = await postAuth(
        deputyApi,
        "organization/update-member-role",
        { memberId: lowered.id, role: "admin" },
      );
      expectRefused({
        call: "raising their own role",
        answer: raised,
        status: 403,
      });
      const invited = await postAuth(deputyApi, "organization/invite-member", {
        email: `guest-${deputy.email}`,
        role: "admin",
      });
      expectRefused({
        call: "inviting an admin",
        answer: invited,
        status: 403,
      });
      expect((await deputyMember())?.role).toBe("member");
      expect(await typeLabels()).not.toContain(SENT_BY_API);

      // With the role back, the same job works again.
      await changeRole("Member", "admin");
      await openTypes();
      await expect(newType).toBeVisible(ready);
      await newType.fill(WAITING_TYPE);
      expect(await add()).toBe(200);
      await expect(newType).toHaveValue("", ready);
      await theirs.reload({ waitUntil: "commit" });
      await expect
        .poll(typeNames, ready)
        .toEqual(expect.arrayContaining([SAVED_TYPE, WAITING_TYPE]));
      const stored = await typeLabels();
      expect(stored.filter((label) => label === WAITING_TYPE)).toHaveLength(1);
      expect(stored).not.toContain(SENT_BY_API);
      await theirs.goto("/workspaces", { waitUntil: "commit" });
      await expect(theirMatters.getByText(forAdmins.name).first()).toBeVisible(
        ready,
      );

      await page.reload({ waitUntil: "commit" });
      await page
        .getByRole("button")
        .filter({ hasText: deputy.email })
        .click(ready);
      await expect(
        page
          .getByRole("listitem")
          .filter({ hasText: deputy.email })
          .getByRole("combobox", { name: "Role", exact: true }),
      ).toHaveText("Admin", ready);
    } finally {
      stopWatching();
      await browserOfDeputy.close();
    }
  },
);
