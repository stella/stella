import type { Locator, Page, Response } from "@playwright/test";
import { randomUUID } from "node:crypto";

import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
} from "@stll/api-contract/audit-log";

import { GUIDE_ANCHORS } from "../../src/features/guides/guide-anchors";
import messages from "../../src/i18n/langs/en.json" with { type: "json" };
import { CORE_WORKFLOW } from "../core/workflows";
import { apiDelete, apiGet, apiPost, apiStatus } from "../helpers/api";
import { readOrganizationSession, test } from "../helpers/member-test";
import { apiJson, type ApiOk, respond } from "../helpers/route-mock";
import { openSkillText } from "../helpers/skill-page";
import { newWatchedContext } from "../helpers/storm-watch-fixture";
import { expect } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";

const WEB_BASE_URL = process.env["E2E_WEB_URL"] ?? "http://localhost:3000";
const AGENT_SKILLS_TEST_TIMEOUT_MS = 180_000;

const SKILL_URL_PATTERN =
  /\/knowledge\/tools\/skills\/(?<skillId>[0-9a-f-]{36})$/u;

type SkillPayload = ApiOk<"v1/skills/:skillId", "get">;
type SkillGrants = ApiOk<"v1/skills/access/list", "get">;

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

// The recipient a new team skill is shared with, in the gallery and in the
// skill's list of who has access.
const EVERYONE = "Everyone in the firm";

type CreateFromBlueprintOptions = {
  blueprint: string;
  page: Page;
  scope: "team" | "private";
};

// Opens the new-skill page from the Tools catalogue and its blueprint gallery.
const openBlueprintGallery = async (page: Page): Promise<Locator> => {
  await page.goto("/knowledge/tools?kind=skill", { waitUntil: "commit" });
  const newSkill = page
    .locator('[data-slot="tools-toolbar"]')
    .getByRole("button", { name: "New skill", exact: true });
  await expect(newSkill).toBeVisible({
    timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
  });
  await newSkill.click();
  await page.getByRole("button", { name: "Start from a template" }).click();
  const gallery = page.getByRole("dialog", {
    name: "How should your skill work?",
  });
  await expect(gallery).toBeVisible();
  return gallery;
};

// Creates a skill in the blueprint gallery and lands in the new draft's
// editor. Team scope is picked in the gallery; private is its default.
const createSkillFromBlueprint = async ({
  blueprint,
  page,
  scope,
}: CreateFromBlueprintOptions): Promise<string> => {
  const gallery = await openBlueprintGallery(page);
  const visibility = gallery.getByRole("combobox", { name: "Visibility" });
  if (scope === "team") {
    await visibility.click();
    await page.getByRole("option", { name: EVERYONE }).click();
    await expect(visibility).toContainText(EVERYONE);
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
  await page
    .locator('[data-slot="skill-overview"]')
    .getByRole("tab", { exact: true, name: "Settings" })
    .click();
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

const showAccess = async (page: Page) => {
  await page
    .getByRole("button", { name: "Who has access", exact: true })
    .click();
  await expect(page.getByRole("dialog", { name: /^Share /u })).toBeVisible();
};

const saveAccess = async (
  page: Page,
  skillId: string,
  change: "grant" | "remove" = "grant",
) => {
  const dialog = page.getByRole("dialog", { name: /^Share /u });
  const save = dialog.getByRole("button", { name: "Save", exact: true });
  if (change === "grant") {
    const review = dialog.getByRole("button", { name: "Review", exact: true });
    await expect(review).toHaveCount(5);
    for (let index = 0; index < 5; index += 1) {
      await review.first().click();
      await dialog
        .getByRole("button", { name: "Share as it is", exact: true })
        .nth(index)
        .click();
    }
  } else {
    await expect(
      dialog.getByRole("button", { name: "Review", exact: true }),
    ).toHaveCount(0);
  }
  await expect(save).toBeEnabled();
  const changed = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      new URL(response.url()).pathname.endsWith(`/v1/skills/${skillId}/share`),
  );
  await save.click();
  expect((await changed).ok()).toBe(true);
  await expect(page.getByRole("dialog", { name: /^Share /u })).toHaveCount(0);
};

test(
  "a team skill is authored, used in chat, read by members, shared with one of them, and removed",
  { tag: CORE_WORKFLOW.teamSkill },
  async ({
    browser,
    browserErrors,
    member: { api: memberApi, userId: memberId },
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
      //    publishes it, which also switches it on.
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
      const publish = page.getByRole("button", {
        name: "Publish",
        exact: true,
      });
      const enabledSkill = page.getByRole("switch", {
        name: messages.knowledge.agentSkills.settingsPage.useInChat,
      });
      await openSkillText(page);
      await page
        .getByRole("button", { name: "Description", exact: true })
        .click();
      await expect(description).toBeEditable({
        timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
      });
      await commitSkillField({
        field: description,
        page,
        skillId: teamSkillId,
        value: teamSkillDescription,
      });
      await openSkillSettings(page);
      await commitSkillField({
        field: name,
        page,
        skillId: teamSkillId,
        value: teamSkillName,
      });
      await publish.click();
      await expect(publish).toHaveCount(0);
      // The owner administers the skill: everyone reads it, and the owner may
      // change that.
      await showAccess(page);
      const everyone = page.getByRole("button", {
        name: EVERYONE,
        exact: true,
      });
      await expect(everyone).toContainText("Can see");
      await everyone.click();
      await expect(
        page.getByRole("menuitem", { name: "Remove", exact: true }),
      ).toBeVisible();
      await page.keyboard.press("Escape");
      await page.getByRole("button", { name: "Cancel", exact: true }).click();
      await expect(enabledSkill).toBeChecked();

      const expectedSkill = {
        id: createdTeamSkillId,
        name: teamSkillName,
        description: teamSkillDescription,
        enabled: true,
        scope: "team",
      };
      const skillPath = `/skills/${createdTeamSkillId}`;
      const teamSkillPage = `/knowledge/tools/skills/${createdTeamSkillId}`;
      const saved = await apiGet<SkillPayload>(request, skillPath);
      expect(saved).toMatchObject(expectedSkill);

      await page.reload({ waitUntil: "commit" });
      await openSkillText(page);
      await page
        .getByRole("button", { name: "Description", exact: true })
        .click();
      await expect(description).toHaveValue(teamSkillDescription, {
        timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
      });
      await openSkillSettings(page);
      await expect(name).toHaveValue(teamSkillName);
      await expect(enabledSkill).toBeChecked();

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
      const retry = transcript.getByRole("button", {
        name: messages.common.regenerate,
      });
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
        const openTeamSkillAsMember = async () => {
          const memberRoleLoaded = memberPage.waitForResponse(
            (response) =>
              (response.url().includes("/v1/me/two-factor-requirement") ||
                response
                  .url()
                  .includes("/organization/get-active-member-role")) &&
              response.ok(),
          );
          await memberPage.goto(teamSkillPage, { waitUntil: "commit" });
          await memberRoleLoaded;
          await openSkillText(memberPage);
        };
        await openTeamSkillAsMember();
        const memberName = memberPage.getByRole("textbox", {
          name: "Name",
          exact: true,
        });
        const memberDescription = memberPage.getByRole("textbox", {
          name: "Description",
          exact: true,
        });
        await expect(
          memberPage.getByText(teamSkillDescription, { exact: true }),
        ).toBeVisible({
          timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
        });
        await expect(memberDescription).toHaveCount(0);
        await expect(
          memberPage.getByRole("tab", { name: "Text", selected: true }),
        ).toBeVisible();
        expect(await apiGet<SkillPayload>(memberApi, skillPath)).toMatchObject(
          expectedSkill,
        );
        await openSkillSettings(memberPage);
        // Whoever cannot edit reads the settings as text, with the list of who
        // has access but nothing to change it with.
        await showAccess(memberPage);
        const memberAccess = memberPage
          .getByRole("listitem")
          .filter({ hasText: EVERYONE });
        await expect(memberAccess).toContainText("Can see");
        await expect(memberAccess.getByRole("combobox")).toHaveCount(0);
        await expect(memberAccess.getByRole("button")).toHaveCount(0);
        await expect(
          memberPage.getByRole("combobox", { name: "Add people or groups" }),
        ).toHaveCount(0);
        await memberPage
          .getByRole("button", { name: "Cancel", exact: true })
          .click();
        await expect(
          memberPage
            .getByRole("listitem")
            .filter({ has: memberPage.getByText("Name", { exact: true }) })
            .getByText(teamSkillName, { exact: true }),
        ).toHaveText(teamSkillName);
        await expect(memberName).toHaveCount(0);
        await expect(
          memberPage.getByRole("switch", {
            name: messages.knowledge.agentSkills.settingsPage.useInChat,
          }),
        ).toHaveCount(0);

        // 4. The owner adds the member, lets them edit, and takes that back.
        //    Each time the reopened page, the stored grants and what the
        //    member may do agree, and everyone else's access stays as it was.
        const { user: colleague } = await readOrganizationSession(memberApi);
        const everyoneTier = page.getByRole("button", {
          name: EVERYONE,
          exact: true,
        });
        const memberTier = page.getByRole("button", {
          name: colleague.name,
          exact: true,
        });
        const openAccess = async () => {
          await page.goto(teamSkillPage, { waitUntil: "commit" });
          await openSkillText(page);
          await page
            .getByRole("button", { name: "Description", exact: true })
            .click();
          await expect(description).toHaveValue(teamSkillDescription, {
            timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
          });
          await openSkillSettings(page);
          await showAccess(page);
          await expect(everyoneTier).toContainText("Can see");
        };
        const storedAccess = async () => {
          const { grants } = await apiGet<SkillGrants>(
            request,
            `/skills/access/list?skillId=${createdTeamSkillId}`,
          );
          return {
            everyone: grants
              .filter(({ granteeType }) => granteeType === "organization")
              .map(({ tier }) => tier),
            member: grants
              .filter(({ granteeUserId }) => granteeUserId === memberId)
              .map(({ tier }) => tier),
          };
        };

        await openAccess();
        await page
          .getByRole("combobox", { name: "Add people or groups" })
          .fill(colleague.email);
        await page
          .getByRole("option", {
            name: new RegExp(escapeRegExp(colleague.email), "u"),
          })
          .click();
        await expect(memberTier).toContainText("Can see");
        expect(await storedAccess()).toEqual({
          everyone: ["view"],
          member: [],
        });
        await saveAccess(page, createdTeamSkillId);
        await openAccess();
        await expect(memberTier).toContainText("Can see");
        expect(await storedAccess()).toEqual({
          everyone: ["view"],
          member: ["view"],
        });
        await memberTier.click();
        await page.getByRole("menuitemradio", { name: /Can edit/u }).click();
        await saveAccess(page, createdTeamSkillId);

        await openAccess();
        await expect(memberTier).toContainText("Can edit");
        expect(await storedAccess()).toEqual({
          everyone: ["view"],
          member: ["edit"],
        });
        await openTeamSkillAsMember();
        await memberPage
          .getByRole("button", { name: "Description", exact: true })
          .click();
        await expect(memberDescription).toBeEditable({
          timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
        });
        expect(await apiGet<SkillPayload>(memberApi, skillPath)).toMatchObject({
          ...expectedSkill,
          editAccess: "content",
        });

        await memberTier.click();
        await page
          .getByRole("menuitem", { name: "Remove", exact: true })
          .click();
        await saveAccess(page, createdTeamSkillId, "remove");
        await openAccess();
        await expect(memberTier).toHaveCount(0);
        expect(await storedAccess()).toEqual({
          everyone: ["view"],
          member: [],
        });
        await openTeamSkillAsMember();
        await expect(
          memberPage.getByText(teamSkillDescription, { exact: true }),
        ).toBeVisible({
          timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
        });
        await expect(memberDescription).toHaveCount(0);
        await expect(
          memberPage.getByRole("tab", { name: "Text", selected: true }),
        ).toBeVisible();
        expect(await apiGet<SkillPayload>(memberApi, skillPath)).toMatchObject({
          ...expectedSkill,
          editAccess: "none",
        });

        // 5. The member starts a private skill from a blueprint; the gallery
        //    defaults to private visibility, and the draft is listed for them.
        const memberGallery = await openBlueprintGallery(memberPage);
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
        await openSkillSettings(memberPage);
        await expect(privateName).toBeEditable({
          timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
        });
        await expect(
          memberPage.getByRole("button", { name: "Share", exact: true }),
        ).toHaveCount(0);
        // A private skill is marked as the member's own and has no access list;
        // unbound, it is used in all matters.
        await expect(
          memberPage.getByText("Only me", { exact: true }),
        ).toBeVisible();
        await expect(
          memberPage.getByText("Who has access", { exact: true }),
        ).toHaveCount(0);
        await expect(
          memberPage
            .getByRole("listitem")
            .filter({ has: memberPage.getByText("Used in", { exact: true }) })
            .getByText("All matters", { exact: true }),
        ).toContainText("All matters");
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

      // 6. The owner removes the team skill from the catalogue, confirming first.
      await page.goto("/knowledge/tools?kind=skill", { waitUntil: "commit" });
      const teamSkillRow = page.getByRole("group", {
        name: new RegExp(escapeRegExp(teamSkillName), "u"),
      });
      await expect(teamSkillRow).toBeVisible({
        timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
      });
      await teamSkillRow.getByRole("button", { name: "Actions" }).click();
      await page.getByRole("menuitem", { name: "Remove" }).click();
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

for (const publish of [false, true]) {
  test(`two admins changing the same person must reconcile before saving ${publish ? "with a new publication" : "with the same publication"}`, async ({
    page,
    request,
    browserErrors,
    member: { api: memberApi, userId },
  }) => {
    const { user: colleague } = await readOrganizationSession(memberApi);
    const { id } = await apiPost<{ id: string }>(request, "/skills", {
      name: `Lease notice ${randomUUID().slice(0, 8)}`,
      description: "Check notice dates.",
      body: "Read the notice period.",
      scope: "private",
    });
    const skill = `/skills/${id}`;
    const target = {
      granteeType: "user",
      granteeGroupId: null,
      granteeUserId: userId,
    };
    try {
      const { copyVersion } = await apiGet<SkillPayload>(
        request,
        `${skill}?state=draft`,
      );
      await apiPost(request, `${skill}/publish`, {
        expectedCopyVersion: copyVersion,
      });
      const { reviewId } = await apiGet<
        ApiOk<"v1/skills/:skillId/share", "get">
      >(request, `${skill}/share`);
      await apiPost(request, `${skill}/share`, {
        reviewId,
        acknowledged: [],
        changes: [{ ...target, previous: null, tier: "admin" }],
      });
      await page.goto(`/knowledge/tools/skills/${id}`, { waitUntil: "commit" });
      await openSkillSettings(page);
      await showAccess(page);
      const dialog = page.getByRole("dialog", { name: /^Share /u });
      await dialog
        .getByRole("button", { name: colleague.name, exact: true })
        .click();
      await page.getByRole("menuitemradio", { name: /Can see/u }).click();
      const save = dialog.getByRole("button", { name: "Save", exact: true });
      const stored = async () =>
        (
          await apiGet<SkillGrants>(
            request,
            `/skills/access/list?skillId=${id}`,
          )
        ).grants.find((g) => g.granteeUserId === userId)?.tier;
      if (publish) {
        await dialog.getByRole("combobox").fill("Everyone");
        await page
          .getByRole("option", { name: /Everyone in the firm/u })
          .click();
        await expect(save).toBeEnabled();
      }
      // The second admin saves first, while the first admin's request is in flight.
      await page.route(
        `**/v1/skills/${id}/share`,
        async (route) => {
          expect(route.request().method()).toBe("POST");
          if (publish) {
            const version = async () =>
              (await apiGet<SkillPayload>(memberApi, `${skill}?state=draft`))
                .copyVersion;
            await apiPost(memberApi, `${skill}/resources`, {
              path: "references/dates.md",
              content: "Check the end date.",
              expectedCopyVersion: await version(),
            });
            await apiPost(memberApi, `${skill}/publish`, {
              expectedCopyVersion: await version(),
            });
          }
          await apiPost(memberApi, `${skill}/share`, {
            reviewId: null,
            acknowledged: [],
            changes: [{ ...target, previous: "admin", tier: "edit" }],
          });
          await route.continue();
        },
        { times: 1 },
      );
      browserErrors.expectCaptured(
        /Failed to load resource:.*409.*skills\/[^/]+\/share/u,
      );
      await save.click();
      await expect(dialog.getByRole("alert")).toContainText(colleague.name);
      await expect(dialog.getByRole("alert")).toContainText(
        "access was changed elsewhere from Admin to Can edit. You chose Can see.",
      );
      await expect(dialog.getByRole("alert")).toContainText("Can see");
      await expect(save).toHaveCount(0);
      await expect(
        dialog.getByRole("button", { name: "Leave Can edit" }),
      ).toBeVisible();
      expect(await stored()).toBe("edit");
      await dialog.getByRole("button", { name: "Change to Can see" }).click();
      expect(await stored()).toBe("edit");
      if (publish) {
        await expect(dialog.getByRole("alert")).toHaveText(
          "This skill changed while this window was open. Confirm to share it as it is now.",
        );
        await expect(save).toBeDisabled();
        await dialog
          .getByRole("button", { name: "Confirm", exact: true })
          .click();
        await expect(save).toBeEnabled();
        expect(await stored()).toBe("edit");
      } else {
        await expect(dialog.getByRole("alert")).toHaveCount(0);
      }
      await save.click();
      await expect(dialog).toHaveCount(0);
      expect(await stored()).toBe("view");
    } finally {
      await apiDelete(request, skill);
    }
  });
}

test("reviewing a file preserves the chosen recipient until the author shares", async ({
  browserErrors,
  page,
  request,
  member: { api: memberApi },
}) => {
  const { user: colleague } = await readOrganizationSession(memberApi);
  const { id } = await apiPost<{ id: string }>(request, "/skills", {
    name: `Lease terms ${randomUUID().slice(0, 8)}`,
    description: "Check the end date.",
    body: "Apply references/terms.md to the lease.",
    scope: "private",
  });
  const skill = `/skills/${id}`;
  const file = "references/terms.md";
  try {
    const draft = async () =>
      await apiGet<SkillPayload>(request, `${skill}?state=draft`);
    await apiPost(request, `${skill}/resources`, {
      path: file,
      content: "Read the dates. <!-- sample note -->",
      expectedCopyVersion: (await draft()).copyVersion,
    });
    await apiPost(request, `${skill}/publish`, {
      expectedCopyVersion: (await draft()).copyVersion,
    });
    // Keep an earlier review open while a new version is published.
    const previous = await apiGet<ApiOk<"v1/skills/:skillId/share", "get">>(
      request,
      `${skill}/share`,
    );
    const changedFile = "references/dates.md";
    await apiPost(request, `${skill}/resources`, {
      path: changedFile,
      content: "Check notice. <!-- sample note -->",
      expectedCopyVersion: (await draft()).copyVersion,
    });
    await apiPost(request, `${skill}/publish`, {
      expectedCopyVersion: (await draft()).copyVersion,
    });
    const previewRoute = `**/v1/skills/${id}/share`;
    await page.route(previewRoute, async (route) => {
      expect(route.request().method()).toBe("GET");
      await respond(
        route,
        apiJson("v1/skills/:skillId/share", "get", previous),
      );
    });
    await page.goto(`/knowledge/tools/skills/${id}`, { waitUntil: "commit" });
    const share = { name: "Share", exact: true };
    const dialog = page.getByRole("dialog", { name: /^Share /u });
    const openShare = async () => {
      await openSkillSettings(page);
      await page.getByRole("button", share).click();
      await expect(dialog).toContainText(file);
    };
    await openShare();
    const people = dialog.getByRole("combobox", {
      name: "Add people or groups",
    });
    await people.fill(colleague.email);
    await expect(
      page.getByRole("option", {
        name: new RegExp(escapeRegExp(colleague.email), "u"),
      }),
    ).toBeVisible();
    await people.press("ArrowDown");
    await people.press("Enter");
    const level = dialog.getByRole("button", {
      name: colleague.name,
      exact: true,
    });
    await expect(level).toContainText("Can see");
    await level.click();
    await page.getByRole("menuitemradio", { name: /Can edit/u }).click();
    await expect(
      page.getByRole("menuitemradio", { name: /Can edit/u }),
    ).toHaveCount(0);
    await expect(level).toContainText("Can edit");
    await expect(dialog.getByRole("button", share)).toBeDisabled();
    const review = dialog.getByRole("button", { name: "Review", exact: true });
    await review.click();
    await dialog.getByRole("button", { name: "Edit the skill first" }).click();
    await expect
      .poll(() => new URL(page.url()).searchParams.get("file"))
      .toBe(file);
    expect(await apiStatus(memberApi, skill)).toBe(404);
    await openShare();
    await expect(level).toContainText("Can edit");
    await review.click();
    await dialog
      .getByRole("button", { name: "Share as it is", exact: true })
      .click();
    await page.unroute(previewRoute);
    browserErrors.expectCaptured(
      /Failed to load resource:.*409.*skills\/[^/]+\/share/u,
    );
    await dialog.getByRole("button", share).click();
    await expect(dialog.getByRole("alert")).toHaveText(
      "Access could not be changed. Review the files again. Something changed.",
    );
    await expect(
      dialog.getByText("Review 2 files first").filter({ visible: true }),
    ).toBeVisible();
    await expect(dialog.getByRole("button", share)).toBeDisabled();
    await expect(level).toContainText("Can edit");
    expect(await apiStatus(memberApi, skill)).toBe(404);
    for (const path of [file, changedFile]) {
      const row = dialog.getByRole("listitem").filter({ hasText: path });
      await row.getByRole("button", { name: "Review", exact: true }).click();
      await row
        .getByRole("button", { name: "Share as it is", exact: true })
        .click();
    }
    await dialog.getByRole("button", share).click();
    await expect(dialog).toHaveCount(0);
    expect(await apiGet<SkillPayload>(memberApi, skill)).toMatchObject({
      id,
      scope: "team",
      editAccess: "content",
      resources: expect.arrayContaining([
        expect.objectContaining({
          path: file,
          content: "Read the dates. <!-- sample note -->",
        }),
      ]),
    });
  } finally {
    await apiDelete(request, skill);
  }
});

test("a member shares a published skill with everyone and is named in the audit log", async ({
  browser,
  browserErrors,
  member: { api: memberApi, userId },
  request,
}) => {
  const context = await newWatchedContext(browser, {
    baseURL: WEB_BASE_URL,
    storageState: await memberApi.storageState(),
  });
  const page = await context.newPage();
  const detach = browserErrors.trackPage(page);
  const { id } = await apiPost<{ id: string }>(memberApi, "/skills", {
    scope: "private",
    name: `Notice dates ${randomUUID().slice(0, 8)}`,
    description: "Check the end date.",
    body: "Check the notice period.",
  });
  const path = `/skills/${id}`;
  try {
    const { copyVersion } = await apiGet<SkillPayload>(
      memberApi,
      `${path}?state=draft`,
    );
    await apiPost(memberApi, `${path}/publish`, {
      expectedCopyVersion: copyVersion,
    });
    await page.goto(`/knowledge/tools/skills/${id}`, { waitUntil: "commit" });
    await openSkillSettings(page);
    const share = { name: "Share", exact: true };
    await page.getByRole("button", share).click();
    const dialog = page.getByRole("dialog", { name: /^Share /u });
    const field = dialog.getByRole("combobox", {
      name: "Add people or groups",
    });
    await field.fill("Everyone");
    await page.getByRole("option", { name: /Everyone in the firm/u }).click();
    await expect(
      dialog.getByRole("button", { name: "Everyone in the firm" }),
    ).toContainText("Can see");
    expect(await apiStatus(request, path)).toBe(404);
    await dialog.getByRole("button", share).click();
    await expect(dialog).toHaveCount(0);
    expect(await apiGet<SkillPayload>(request, path)).toMatchObject({
      scope: "team",
      id,
    });
    const filter = new URLSearchParams({
      resourceId: id,
      action: AUDIT_ACTION.UPDATE,
      resourceType: AUDIT_RESOURCE_TYPE.AGENT_SKILL,
      userId,
    });
    await expect
      .poll(
        async () =>
          (
            await apiGet<ApiOk<"v1/audit-logs", "get">>(
              request,
              `/audit-logs?${filter}`,
            )
          ).items,
      )
      .toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            userId,
            changes: expect.objectContaining({
              scope: { old: "private", new: "team" },
            }),
          }),
        ]),
      );
  } finally {
    detach();
    await context.close();
    await apiDelete(memberApi, path);
  }
});
