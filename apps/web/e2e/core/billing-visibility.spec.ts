import { panic } from "better-result";

import { apiGet, apiPut, apiWrite } from "../helpers/api";
import {
  BILLING_CURRENCY,
  createApprovedTime,
  createBilledClient,
  createBilledMatter,
  createSeller,
  createSentInvoice,
  setUpBilling,
} from "../helpers/billing";
import {
  readOrganizationMembers,
  readOrganizationSession,
} from "../helpers/member-test";
import { test } from "../helpers/own-organization-test";
import { apiAnswer, openBrowserOf } from "../helpers/people";
import { expectRefused } from "../helpers/refusal";
import type { ApiOk } from "../helpers/route-mock";
import { nameSignedInUser } from "../helpers/sign-in";
import { expect } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";
import { CORE_WORKFLOW } from "./workflows";

const ASSOCIATE = "Radim Hložek";
const TOTAL = "CZK 4,356.00";
const FIRST_GROUP = "Tenancy team";
const TAKEN_GROUP = "Mergers team";
const RENAMED_GROUP = "Tenancy and leases";

test(
  "a member sees invoices only while the owner allows it, and joins and leaves a knowhow group",
  { tag: CORE_WORKFLOW.billingVisibility },
  async ({ browser, browserErrors, colleague: member, page, request }) => {
    const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };
    await nameSignedInUser(member.api, ASSOCIATE);
    const { user: associate } = await readOrganizationSession(member.api);
    await setUpBilling(request);
    // Each person turns the preview on for themselves; without it the invoice
    // address answers 404 to everybody. With it, 403 is the missing right.
    await apiPut(
      member.api,
      "/organization-settings/feature-enrolments/time-billing",
      {},
    );
    await createSeller(request);
    const client = await createBilledClient(request);
    const matter = await createBilledMatter(request, {
      label: "Leasehold review",
      clientId: client.id,
      memberUserIds: [member.userId],
    });
    const time = await createApprovedTime(request, matter.id, {
      narrative: "Reviewed the leasehold deed",
      durationMinutes: 60,
    });
    const invoice = await createSentInvoice(request, matter.id, [time.id]);
    await apiWrite(request, {
      method: "post",
      path: "v1/organization-settings/groups",
      body: { name: TAKEN_GROUP },
    });
    const storedGroups = async () =>
      await apiGet<ApiOk<"v1/organization-settings/groups", "get">>(
        request,
        "/organization-settings/groups",
      );
    const groups = async () =>
      (await storedGroups()).groups
        .map(({ name, userIds }) => ({ name, userIds }))
        .toSorted((left, right) => left.name.localeCompare(right.name));
    const untouched = { name: TAKEN_GROUP, userIds: [] };

    const invoiceAnswer = async () =>
      await apiAnswer(member.api, {
        method: "GET",
        path: `/invoices/${matter.id}/${invoice.id}`,
      });
    const expectInvoiceRefused = async () =>
      expectRefused({
        call: "GET the invoice",
        answer: await invoiceAnswer(),
        status: 403,
        hides: [BILLING_CURRENCY],
      });

    const colleague = await openBrowserOf({
      api: member.api,
      browser,
      browserErrors,
    });
    const theirs = colleague.page;
    try {
      const invoicePath = `/workspaces/${matter.id}/invoices/${invoice.id}`;
      const theirInvoice = theirs.getByRole("heading", {
        name: /^\d{4}-0001$/u,
      });
      /** Without the right the address leads to the matter instead. */
      const expectSentToMatter = async () => {
        await theirs.goto(invoicePath, { waitUntil: "commit" });
        await expect(theirs).toHaveURL(
          (url) =>
            url.pathname.startsWith(`/workspaces/${matter.id}`) &&
            !url.pathname.includes("/invoices"),
          ready,
        );
        await expect(theirs.getByText(matter.name).first()).toBeVisible(ready);
        await expect(theirInvoice).toHaveCount(0);
      };
      await expectSentToMatter();
      await expectInvoiceRefused();

      // 1. The owner lets the member see amounts and invoices.
      const memberRow = page
        .getByRole("listitem")
        .filter({ hasText: associate.email });
      const expandMember = async () =>
        await memberRow
          .getByRole("button", { expanded: false })
          .filter({ hasText: associate.email })
          .click(ready);
      const visibility = memberRow.getByRole("switch", {
        name: "Sees billing",
        exact: true,
      });
      const openMembers = async () => {
        await page.goto("/settings/organization/members", {
          waitUntil: "commit",
        });
        await expandMember();
        await expect(visibility).toBeVisible(ready);
      };
      const switchVisibility = async () => {
        const [stored] = await Promise.all([
          page.waitForResponse(
            (response) =>
              response.request().method() === "PUT" &&
              /\/v1\/organization-settings\/members\/[^/]+\/billing\/?$/u.test(
                new URL(response.url()).pathname,
              ),
            ready,
          ),
          visibility.click(ready),
        ]);
        expect(stored.ok()).toBe(true);
      };
      await openMembers();
      await expect(visibility).not.toBeChecked();
      await switchVisibility();
      await page.reload({ waitUntil: "commit" });
      await expandMember();
      await expect(
        visibility,
        "the visibility the owner gave is stored",
      ).toBeChecked(ready);

      const seen = await apiGet<
        ApiOk<"v1/invoices/:workspaceId/:invoiceId", "get">
      >(member.api, `/invoices/${matter.id}/${invoice.id}`);
      expect(seen.totalAmount).toBe(435_600);
      await theirs.goto(invoicePath, { waitUntil: "commit" });
      await expect(theirInvoice).toBeVisible(ready);
      await expect(theirs.getByText(TOTAL).first()).toBeVisible(ready);

      // 2. A new knowhow group; a name that is taken is refused.
      const groupName = page.getByRole("textbox", {
        name: "Group name",
        exact: true,
      });
      const save = page.getByRole("button", { name: "Save", exact: true });
      await page
        .getByRole("button", { name: "New group", exact: true })
        .click(ready);
      await groupName.fill(TAKEN_GROUP, ready);
      browserErrors.expectCaptured(/status of 409 \(Conflict\)/u);
      await save.click(ready);
      await expect(
        page.getByRole("alert").filter({
          hasText: "A group with this name already exists.",
        }),
      ).toBeVisible(ready);
      expect(await groups()).toEqual([untouched]);
      await groupName.fill(FIRST_GROUP, ready);
      await save.click(ready);
      await expect(groupName).toHaveCount(0, ready);

      const groupTitle = (name: string) =>
        page.getByText(name, { exact: true });
      const chooseAction = async (name: string, action: string) => {
        await groupTitle(name).click({ ...ready, button: "right" });
        await page
          .getByRole("menuitem", { name: action, exact: true })
          .click(ready);
      };
      const associateChoice = page.getByRole("checkbox", {
        name: new RegExp(ASSOCIATE, "u"),
      });
      await chooseAction(FIRST_GROUP, "Members");
      await expect(associateChoice).not.toBeChecked(ready);
      const [joined] = await Promise.all([
        page.waitForResponse(
          (response) =>
            response.request().method() === "PUT" &&
            /\/v1\/organization-settings\/groups\/[^/]+\/members\/[^/]+\/?$/u.test(
              new URL(response.url()).pathname,
            ),
          ready,
        ),
        associateChoice.click(ready),
      ]);
      expect(joined.ok()).toBe(true);
      await expect
        .poll(groups, {
          ...ready,
          message: "the group holds the person the owner chose",
        })
        .toEqual([untouched, { name: FIRST_GROUP, userIds: [member.userId] }]);

      // The owner comes back later: the group and its member are still there.
      await page.reload({ waitUntil: "commit" });
      await expect(page.getByText("1 member", { exact: true })).toBeVisible(
        ready,
      );
      await chooseAction(FIRST_GROUP, "Members");
      await expect(associateChoice).toBeChecked(ready);

      // A group can receive and give up a level on all skills.
      const groupId =
        (await storedGroups()).groups.find(
          (group) => group.name === FIRST_GROUP,
        )?.id ?? panic("The newly created group is missing");
      const grants = async () =>
        (
          await apiGet<ApiOk<"v1/skills/access/list", "get">>(
            request,
            `/skills/access/list?groupId=${groupId}`,
          )
        ).grants;
      await chooseAction(FIRST_GROUP, "Skills");
      const addSkills = page.getByRole("button", {
        name: "Add skills",
        exact: true,
      });
      await addSkills.press("Enter");
      const chooseSkills = page.getByRole("combobox", {
        name: "Choose skills",
      });
      await expect(chooseSkills).toBeFocused(ready);
      await page
        .getByRole("button", { name: "Cancel", exact: true })
        .press("Enter");
      await expect(addSkills).toBeFocused(ready);
      await addSkills.press("Enter");
      await expect(chooseSkills).toBeFocused(ready);
      await chooseSkills.fill("All skills", ready);
      await page
        .getByRole("option", { name: "All skills", exact: true })
        .click(ready);
      await page.getByRole("button", { name: "Add", exact: true }).click(ready);
      const grantMenu = page.getByRole("button", {
        name: "All skills",
        exact: true,
      });
      await expect(grantMenu).toBeVisible(ready);
      await page.reload({ waitUntil: "commit" });
      await chooseAction(FIRST_GROUP, "Skills");
      await expect(grantMenu).toBeVisible(ready);
      expect(await grants()).toMatchObject([
        {
          granteeType: "group",
          granteeGroupId: groupId,
          skillId: null,
          tier: "view",
        },
      ]);
      const viewport = page.viewportSize();
      await page.setViewportSize({ width: 390, height: 844 });
      await expect(grantMenu).toBeVisible(ready);
      const name = page.getByText("All skills", { exact: true });
      await expect(name).toBeVisible(ready);
      expect(
        await name.evaluate((element) => {
          const range = document.createRange();
          range.selectNodeContents(element);
          const box = range.getBoundingClientRect();
          const face = element.closest('[data-slot="truncated-text"]');
          return {
            lines: new Set(
              Array.from(range.getClientRects(), (rect) => rect.top),
            ).size,
            fits:
              box.width > 0 &&
              box.left >= 0 &&
              box.right <= window.innerWidth &&
              face !== null &&
              face.scrollWidth <= face.clientWidth,
            overflow: document.documentElement.scrollWidth > window.innerWidth,
          };
        }),
      ).toEqual({ lines: 1, fits: true, overflow: false });
      await grantMenu.press("Enter");
      const remove = page.getByRole("menuitem", {
        name: "Remove",
        exact: true,
      });
      await expect(remove).toBeVisible(ready);
      await page.keyboard.press("End");
      await expect(remove).toBeFocused(ready);
      await page.keyboard.press("Enter");
      await expect(grantMenu).toHaveCount(0, ready);
      if (viewport) {
        await page.setViewportSize(viewport);
      }
      await page.reload({ waitUntil: "commit" });
      await chooseAction(FIRST_GROUP, "Skills");
      await addSkills.click(ready);
      await expect(chooseSkills).toBeVisible(ready);
      await expect(grantMenu).toHaveCount(0, ready);

      expect(await grants()).toEqual([]);

      // 3. The group gets a new name, loses its member and is deleted.
      await chooseAction(FIRST_GROUP, "Rename");
      await groupName.fill(RENAMED_GROUP, ready);
      await save.click(ready);
      await expect(groupTitle(RENAMED_GROUP)).toBeVisible(ready);
      await chooseAction(RENAMED_GROUP, "Members");
      await associateChoice.click(ready);
      await expect
        .poll(groups, ready)
        .toEqual([untouched, { name: RENAMED_GROUP, userIds: [] }]);
      await chooseAction(RENAMED_GROUP, "Delete");
      const question = page.getByRole("alertdialog", {
        name: "Delete",
        exact: true,
      });
      await question
        .getByRole("textbox", { name: "Type the name to confirm" })
        .fill(RENAMED_GROUP, ready);
      await question
        .getByRole("button", { name: "Delete", exact: true })
        .click(ready);
      await expect(question).toHaveCount(0, ready);
      expect(await groups()).toEqual([untouched]);
      await page.reload({ waitUntil: "commit" });
      await expect(groupTitle(TAKEN_GROUP)).toBeVisible(ready);
      await expect(groupTitle(RENAMED_GROUP)).toHaveCount(0);

      // 4. The owner takes the visibility back. The invoice is closed first: an
      // open one may or may not be asked for again before its page is left.
      await theirs.goto("/workspaces", { waitUntil: "commit" });
      await expect(theirs.getByText(matter.name).first()).toBeVisible(ready);
      await expandMember();
      await switchVisibility();
      const members = await readOrganizationMembers(request);
      expect(members.find(({ user }) => user.id === associate.id)?.role).toBe(
        "member",
      );
      await page.reload({ waitUntil: "commit" });
      await expandMember();
      await expect(visibility).toBeVisible(ready);
      await expect(visibility).not.toBeChecked();
      await expectInvoiceRefused();
      await expectSentToMatter();
    } finally {
      await colleague.close();
    }
  },
);
