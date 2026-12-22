import type { Locator, Page, Response } from "@playwright/test";
import { randomUUID } from "node:crypto";

import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
} from "@stll/api-contract/audit-log";

import { GUIDE_ANCHORS } from "../../src/features/guides/guide-anchors";
import { CORE_WORKFLOW } from "../core/workflows";
import { apiDelete, apiGet, apiStatus } from "../helpers/api";
import { test } from "../helpers/member-test";
import type { ApiOk } from "../helpers/route-mock";
import { newWatchedContext } from "../helpers/storm-watch-fixture";
import { expect } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";

const WEB_BASE_URL = process.env["E2E_WEB_URL"] ?? "http://localhost:3000";
const AGENT_SKILLS_TEST_TIMEOUT_MS = 180_000;

const SKILL_URL_PATTERN =
  /\/knowledge\/tools\/skills\/(?<skillId>[0-9a-f-]{36})$/u;

type SkillPayload = ApiOk<"v1/skills/:skillId", "get">;

const escapeRegExp = (text: string) =>
  text.replaceAll(/[.*+?^${}()|[\]\\]/gu, "\\$&");

const skillIdFromUrl = (page: Page): string => {
  const { pathname } = new URL(page.url());
  const skillId = SKILL_URL_PATTERN.exec(pathname)?.groups?.["skillId"];
  if (skillId === undefined) {
    throw new Error(`Not on a skill editor page: ${page.url()}`);
  }
  return skillId;
};

const isSkillPatch = (skillId: string) => (response: Response) =>
  response.request().method() === "PATCH" &&
  new URL(response.url()).pathname.endsWith(`/v1/skills/${skillId}`);

type CreateFromBlueprintOptions = {
  blueprint: string;
  page: Page;
  scope: "team" | "private";
};

// Opens the blueprint gallery from the new-skill page and lands in the new
// draft's editor. Team scope is picked in the gallery; private is its default.
const createSkillFromBlueprint = async ({
  blueprint,
  page,
  scope,
}: CreateFromBlueprintOptions): Promise<string> => {
  await page.goto("/knowledge/tools?kind=skill", { waitUntil: "commit" });
  const addCustom = page.getByRole("button", { name: "Add custom" });
  await expect(addCustom).toBeVisible({
    timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
  });
  await addCustom.click();
  await page.getByRole("menuitem", { name: "Add skill" }).click();
  await page.getByRole("button", { name: "Start from a template" }).click();

  const gallery = page.getByRole("dialog", {
    name: "How should your skill work?",
  });
  await expect(gallery).toBeVisible();
  const visibility = gallery.getByRole("combobox", { name: "Visibility" });
  if (scope === "team") {
    await visibility.click();
    await page.getByRole("option", { name: "Everyone in the team" }).click();
    await expect(visibility).toContainText("Everyone in the team");
  }
  await gallery
    .getByRole("button", { name: new RegExp(blueprint, "u") })
    .click();

  await expect(page).toHaveURL(SKILL_URL_PATTERN, {
    timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
  });
  return skillIdFromUrl(page);
};

type CommitFieldOptions = {
  field: Locator;
  page: Page;
  skillId: string;
  value: string;
};

// The editor saves a metadata field on blur.
const openSkillSettings = async (page: Page) => {
  await page.getByRole("combobox", { name: "Configure" }).click();
  await page.getByRole("option", { name: "How it runs" }).click();
};

const commitSkillField = async ({
  field,
  page,
  skillId,
  value,
}: CommitFieldOptions) => {
  await field.fill(value);
  const saved = page.waitForResponse(isSkillPatch(skillId));
  await field.blur();
  expect((await saved).ok()).toBe(true);
};

test(
  "a team skill is authored, used in chat, read by members, and removed",
  { tag: CORE_WORKFLOW.teamSkill },
  async ({
    browser,
    browserErrors,
    member: { api: memberApi },
    page,
    request,
  }) => {
    test.setTimeout(AGENT_SKILLS_TEST_TIMEOUT_MS);

    const token = randomUUID().replaceAll("-", "").slice(0, 10);
    const teamSkillName = `Clause review ${token}`;
    const teamSkillDescription = `Checks clauses against house rules ${token}.`;
    const privateSkillName = `Research notes ${token}`;
    let teamSkillId: string | null = null;
    let privateSkillId: string | null = null;

    try {
      // 1. The owner starts a team skill from a blueprint, describes it, and
      //    enables it with the editor's one enable control.
      const createdTeamSkillId = await createSkillFromBlueprint({
        blueprint: "Check against rules",
        page,
        scope: "team",
      });
      teamSkillId = createdTeamSkillId;
      const name = page.getByRole("textbox", { name: "Name", exact: true });
      const description = page.getByRole("textbox", {
        name: "Description",
        exact: true,
      });
      const enableSkill = page.getByRole("button", { name: "Enable skill" });
      const disableSkill = page.getByRole("button", { name: "Disable skill" });
      await expect(name).toBeEditable({
        timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
      });
      // The description sits in the instructions card, so it is committed
      // before the settings view replaces that card.
      await commitSkillField({
        field: name,
        page,
        skillId: teamSkillId,
        value: teamSkillName,
      });
      await commitSkillField({
        field: description,
        page,
        skillId: teamSkillId,
        value: teamSkillDescription,
      });
      await openSkillSettings(page);
      await expect(page.getByText("Everyone in the team")).toBeVisible();

      const enabled = page.waitForResponse(isSkillPatch(teamSkillId));
      await enableSkill.click();
      expect((await enabled).ok()).toBe(true);
      await expect(disableSkill).toBeVisible();
      await expect(enableSkill).toHaveCount(0);

      const expectedSkill = {
        id: createdTeamSkillId,
        name: teamSkillName,
        description: teamSkillDescription,
        enabled: true,
        scope: "team",
      };
      const skillPath = `/skills/${createdTeamSkillId}`;
      const saved = await apiGet<SkillPayload>(request, skillPath);
      expect(saved).toMatchObject(expectedSkill);

      await page.reload({ waitUntil: "commit" });
      await expect(name).toHaveValue(teamSkillName, {
        timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
      });
      await expect(description).toHaveValue(teamSkillDescription);
      await openSkillSettings(page);
      await expect(disableSkill).toBeVisible();

      // 2. The owner picks the skill from the composer's slash menu. The sent
      //    message carries the skill chip, and the turn loads the skill's
      //    instructions server-side: the mock model never calls load-skill, so
      //    the audit trail's skill read can only come from that preload.
      const access = {
        action: AUDIT_ACTION.ACCESS,
        resourceType: AUDIT_RESOURCE_TYPE.AGENT_SKILL,
        resourceId: createdTeamSkillId,
      };
      const skillReads = async () =>
        await apiGet<ApiOk<"v1/audit-logs", "get">>(
          request,
          `/audit-logs?${new URLSearchParams(access)}`,
        );
      expect((await skillReads()).items).toEqual([]);

      await page.goto("/chat", { waitUntil: "commit" });
      const composer = page.getByRole("textbox", {
        name: /type your question/iu,
      });
      await expect(composer).toBeVisible({
        timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
      });
      await composer.click();
      await composer.pressSequentially(`/${token}`);
      // "/" opens the composer menu's Skills submenu; the typed text filters it.
      await page
        .getByRole("menuitem", {
          name: new RegExp(escapeRegExp(teamSkillName), "u"),
        })
        .click();
      await expect(composer).toContainText(teamSkillName);
      await composer.pressSequentially(" Review the indemnity clause.");
      // Inspector chats stay open across pages, so the build chat from before
      // has a composer and a transcript of its own here.
      await page
        .locator(`[data-guide-anchor="${GUIDE_ANCHORS.chatComposer}"]`)
        .getByRole("button", { name: "Send message" })
        .click();
      await expect(page).toHaveURL(/\/chat\/[0-9a-f-]+$/u, {
        timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
      });

      const transcript = page
        .getByRole("log")
        .filter({ hasText: "Review the indemnity clause." });
      const retry = transcript.getByRole("button", { name: "Retry" });
      const resend = transcript.getByRole("button", { name: "Resend" });
      await expect(transcript.getByText(teamSkillName)).toBeVisible({
        timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
      });
      await expect(
        transcript.getByText("Review the indemnity clause."),
      ).toBeVisible();
      await expect(transcript.getByText(/stella-skill-ref/u)).toHaveCount(0);
      await expect(retry).toBeVisible({
        timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
      });
      await expect(resend).toHaveCount(0);
      await expect
        .poll(skillReads)
        .toMatchObject({ items: [access], nextCursor: null });

      // A skill chip leads to the Tools catalogue with that skill's detail open.
      await page.goto(
        `/knowledge/tools?kind=skill&slug=${encodeURIComponent(saved.slug)}`,
        { waitUntil: "commit" },
      );
      await expect(
        page.getByRole("heading", { name: teamSkillName, exact: true }),
      ).toBeVisible({ timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS });

      // 3. A member opens the team skill read-only: no enable control, and no
      //    field accepts edits.
      const memberContext = await newWatchedContext(browser, {
        baseURL: WEB_BASE_URL,
        storageState: await memberApi.storageState(),
      });
      const memberPage = await memberContext.newPage();
      const detachMemberErrors = browserErrors.trackPage(memberPage);
      try {
        // Edit access reads as none until the member role loads (either
        // piggybacked onto two-factor-requirement or from the role endpoint), so
        // wait for it before asserting the controls stay absent.
        const memberRoleLoaded = memberPage.waitForResponse(
          (response) =>
            (response.url().includes("/v1/me/two-factor-requirement") ||
              response
                .url()
                .includes("/organization/get-active-member-role")) &&
            response.ok(),
        );
        await memberPage.goto(`/knowledge/tools/skills/${teamSkillId}`, {
          waitUntil: "commit",
        });
        await memberRoleLoaded;
        const memberName = memberPage.getByRole("textbox", {
          name: "Name",
          exact: true,
        });
        await expect(memberName).toHaveValue(teamSkillName, {
          timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
        });
        await expect(memberName).not.toBeEditable();
        const memberDescription = memberPage.getByRole("textbox", {
          name: "Description",
          exact: true,
        });
        await expect(memberDescription).toHaveValue(teamSkillDescription);
        await expect(memberDescription).not.toBeEditable();
        expect(await apiGet<SkillPayload>(memberApi, skillPath)).toMatchObject(
          expectedSkill,
        );
        await openSkillSettings(memberPage);
        await expect(
          memberPage.getByText("Everyone in the team"),
        ).toBeVisible();
        await expect(
          memberPage.getByRole("button", { name: /^(Enable|Disable) skill$/u }),
        ).toHaveCount(0);

        // 4. The member starts a private skill from a blueprint; the gallery
        //    defaults to private visibility, and the draft is listed for them.
        await memberPage.goto("/knowledge/tools?kind=skill", {
          waitUntil: "commit",
        });
        const memberAddCustom = memberPage.getByRole("button", {
          name: "Add custom",
        });
        await expect(memberAddCustom).toBeVisible({
          timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
        });
        await memberAddCustom.click();
        await memberPage.getByRole("menuitem", { name: "Add skill" }).click();
        const memberGallery = memberPage.getByRole("dialog", {
          name: "How should your skill work?",
        });
        const answerFromSources = memberGallery.getByRole("button", {
          name: /Answer from sources/u,
        });
        await expect(answerFromSources).toBeVisible();
        await expect(
          memberGallery.getByRole("combobox", { name: "Visibility" }),
        ).toContainText("Only me");
        await answerFromSources.click();
        await expect(memberPage).toHaveURL(SKILL_URL_PATTERN, {
          timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
        });
        privateSkillId = skillIdFromUrl(memberPage);

        const privateName = memberPage.getByRole("textbox", {
          name: "Name",
          exact: true,
        });
        await expect(privateName).toBeEditable({
          timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
        });
        await openSkillSettings(memberPage);
        // The visibility badge and the availability summary both say "Only me"
        // for a private, unbound skill; assert the summary itself.
        await expect(
          memberPage
            .getByText("Available in", { exact: true })
            .locator("xpath=following-sibling::div[1]"),
        ).toContainText("Only me");
        await commitSkillField({
          field: privateName,
          page: memberPage,
          skillId: privateSkillId,
          value: privateSkillName,
        });

        await memberPage.goto("/knowledge/tools?kind=skill", {
          waitUntil: "commit",
        });
        await expect(
          memberPage.getByRole("button", {
            name: new RegExp(escapeRegExp(privateSkillName), "u"),
          }),
        ).toBeVisible({ timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS });
      } finally {
        detachMemberErrors();
        await memberContext.close();
      }

      // 5. The owner removes the team skill from the catalogue, confirming first.
      await page.goto("/knowledge/tools?kind=skill", { waitUntil: "commit" });
      const teamSkillRow = page.getByRole("group", {
        name: new RegExp(escapeRegExp(teamSkillName), "u"),
      });
      await expect(teamSkillRow).toBeVisible({
        timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
      });
      await teamSkillRow.getByRole("button", { name: "Remove" }).click();
      const confirmation = page.getByRole("alertdialog");
      await expect(confirmation).toContainText(teamSkillName);
      await confirmation.getByRole("button", { name: "Remove" }).click();
      await expect(teamSkillRow).toHaveCount(0);
      await expect
        .poll(
          async () => await apiStatus(request, `/skills/${createdTeamSkillId}`),
        )
        .toBe(404);
      teamSkillId = null;
    } finally {
      if (privateSkillId !== null) {
        await apiDelete(memberApi, `/skills/${privateSkillId}`);
      }
      if (teamSkillId !== null) {
        await apiDelete(request, `/skills/${teamSkillId}`);
      }
    }
  },
);
