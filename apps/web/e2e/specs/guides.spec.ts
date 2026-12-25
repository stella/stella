import type { APIRequestContext, Page } from "@playwright/test";

import { sleep } from "@stll/concurrency/sleep";

import { getStorageKey } from "../../src/consts";
import { GUIDE_ANCHORS } from "../../src/features/guides/guide-anchors";
import messages from "../../src/i18n/langs/en.json" with { type: "json" };
import { apiGet } from "../helpers/api";
import type { ApiOk } from "../helpers/route-mock";
import { apiError, apiJson, respond } from "../helpers/route-mock";
import { expect, test } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";
import {
  createTestWorkspace,
  deleteTestWorkspace,
  type TestWorkspace,
} from "../helpers/workspace";

const HELP_BUTTON_NAME = "Help and feedback";
const GUIDE_POPOVER_SELECTOR = ".stella-guide-popover";
const GUIDE_NEXT_BUTTON_SELECTOR = ".driver-popover-next-btn";
const GUIDE_PREVIOUS_BUTTON_SELECTOR = ".driver-popover-prev-btn";
const GUIDE_TEST_TIMEOUT_MS = 90_000;
const GUIDE_NAVIGATION_TIMEOUT_MS = 45_000;

// Cold dev routes need time to compile the guide engine and product surface.
test.describe.configure({ timeout: GUIDE_TEST_TIMEOUT_MS });

const enableGuidesTestFeatures = async (page: Page) => {
  await page.addInitScript(
    ({ devStorageKey, i18nStorageKey }) => {
      localStorage.setItem(
        devStorageKey,
        JSON.stringify({
          state: { workflowsPreview: true },
          version: 0,
        }),
      );
      localStorage.setItem(
        i18nStorageKey,
        JSON.stringify({ state: { lang: "en" }, version: 0 }),
      );
    },
    {
      devStorageKey: getStorageKey("dev"),
      i18nStorageKey: getStorageKey("i18n"),
    },
  );
};

type GuideWorkspaceOptions = {
  page: Page;
  request: APIRequestContext;
  workspaceId: string;
};

const selectGuideWorkspace = async ({
  page,
  request,
  workspaceId,
}: GuideWorkspaceOptions) => {
  const navigation = await apiGet<ApiOk<"v1/workspaces/navigation", "get">>(
    request,
    "/workspaces/navigation?statusScope=active",
  );
  const workspaces = navigation.workspaces.filter(
    ({ id }) => id === workspaceId,
  );
  expect(workspaces).toHaveLength(1);
  // Keep the outside-matter entry point deterministic while parallel tests
  // create and delete their own matters in the same organization.
  await page.route(/\/v1\/workspaces\/navigation(?:\?|$)/u, async (route) => {
    await respond(
      route,
      apiJson("v1/workspaces/navigation", "get", {
        ...navigation,
        items: workspaces,
        workspaces,
      }),
    );
  });
};

const guidePopover = (page: Page) => page.locator(GUIDE_POPOVER_SELECTOR);

const expectGuideStep = async (
  page: Page,
  anchor: string,
  progress: `${number} of ${number}`,
) => {
  const target = page.locator(`[data-guide-anchor="${anchor}"]`);
  await expect(target).toHaveCount(1);
  await expect(guidePopover(page)).toBeVisible();
  await expect(
    guidePopover(page).locator(".driver-popover-progress-text"),
  ).toHaveText(progress);
};

const advanceToGuideStep = async (
  page: Page,
  anchor: string,
  progress: `${number} of ${number}`,
) => {
  await guidePopover(page).locator(GUIDE_NEXT_BUTTON_SELECTOR).click();
  await expectGuideStep(page, anchor, progress);
};

const expectGuidePopoverBesideTarget = async (page: Page, anchor: string) => {
  const overlapsTarget = await page
    .locator(`[data-guide-anchor="${anchor}"]`)
    .evaluate((target, popoverSelector) => {
      const popover = document.querySelector(popoverSelector);
      if (!(popover instanceof HTMLElement)) {
        return true;
      }
      const targetRect = target.getBoundingClientRect();
      const popoverRect = popover.getBoundingClientRect();
      return (
        targetRect.left < popoverRect.right &&
        targetRect.right > popoverRect.left &&
        targetRect.top < popoverRect.bottom &&
        targetRect.bottom > popoverRect.top
      );
    }, GUIDE_POPOVER_SELECTOR);
  expect(overlapsTarget).toBe(false);
};

const finishGuide = async (page: Page) => {
  await guidePopover(page).locator(GUIDE_NEXT_BUTTON_SELECTOR).click();
  await expect(guidePopover(page)).toHaveCount(0);
};

const startGuide = async (page: Page, title: string) => {
  const helpButton = page.getByRole("button", { name: HELP_BUTTON_NAME });
  await expect(helpButton).toBeVisible({
    timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
  });
  await helpButton.click();
  const drawer = page.getByRole("dialog", { name: HELP_BUTTON_NAME });
  const card = drawer.locator("li").filter({ hasText: title });
  const start = card.getByRole("button", { name: /^(?:Start again|Start)$/u });
  await expect(start).toBeEnabled({
    timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
  });
  await start.click();
  await expect(drawer).toHaveCount(0);
};

test("Help keeps guides scrollable above one support footer", async ({
  page,
}) => {
  await enableGuidesTestFeatures(page);
  await page.goto("/chat", {
    timeout: GUIDE_NAVIGATION_TIMEOUT_MS,
    waitUntil: "commit",
  });

  await page.getByRole("button", { name: HELP_BUTTON_NAME }).click();
  const drawer = page.getByRole("dialog", { name: HELP_BUTTON_NAME });
  await expect(drawer).toBeVisible();
  await expect(drawer.getByRole("tablist")).toHaveCount(0);
  for (const name of [
    "Discord",
    "GitHub",
    "Personal support",
    "Documentation",
  ]) {
    await expect(drawer.getByRole("link", { name })).toBeVisible();
  }
  const resourceLinks = ["Discord", "GitHub", "Documentation"].map((name) =>
    drawer.getByRole("link", { name }),
  );
  const resourceBoxes = await Promise.all(
    resourceLinks.map(async (link) => link.boundingBox()),
  );
  const personalSupportBox = await drawer
    .getByRole("link", { name: "Personal support" })
    .boundingBox();
  const footerBox = await drawer
    .locator('[data-slot="sheet-footer"]')
    .boundingBox();
  expect(resourceBoxes.every((box) => box?.y === resourceBoxes.at(0)?.y)).toBe(
    true,
  );
  expect(
    personalSupportBox &&
      resourceBoxes.every(
        (box) => box && personalSupportBox.y >= box.y + box.height,
      ),
  ).toBe(true);
  expect(
    personalSupportBox &&
      footerBox &&
      Math.abs(
        personalSupportBox.x +
          personalSupportBox.width / 2 -
          (footerBox.x + footerBox.width / 2),
      ) < 1,
  ).toBe(true);
  await expect(page.getByRole("button", { name: "Feedback" })).toHaveCount(0);
});

test("Chat guide resolves every live anchor exactly once", async ({ page }) => {
  await enableGuidesTestFeatures(page);
  await page.goto("/chat", {
    timeout: GUIDE_NAVIGATION_TIMEOUT_MS,
    waitUntil: "commit",
  });

  await startGuide(page, "Start with chat");
  await expectGuideStep(page, GUIDE_ANCHORS.chatComposer, "1 of 6");
  const leaveButton = guidePopover(page).getByRole("button", {
    name: "Leave guide",
  });
  const leaveBox = await leaveButton.boundingBox();
  expect(
    await leaveButton.evaluate((button) => ({
      marker: getComputedStyle(button, "::before").content,
      overflow: getComputedStyle(button).overflow,
    })),
  ).toEqual({ marker: '"×"', overflow: "hidden" });
  const navigationBox = await guidePopover(page)
    .locator(".driver-popover-footer")
    .boundingBox();
  expect(
    leaveBox &&
      navigationBox &&
      leaveBox.height >= 44 &&
      leaveBox.y + leaveBox.height < navigationBox.y,
  ).toBe(true);
  await advanceToGuideStep(page, GUIDE_ANCHORS.chatToolsButton, "2 of 6");
  await advanceToGuideStep(page, GUIDE_ANCHORS.chatMenuAttach, "3 of 6");
  await advanceToGuideStep(page, GUIDE_ANCHORS.chatMenuContext, "4 of 6");
  await advanceToGuideStep(page, GUIDE_ANCHORS.chatAnonymize, "5 of 6");
  await expectGuidePopoverBesideTarget(page, GUIDE_ANCHORS.chatAnonymize);
  await advanceToGuideStep(page, GUIDE_ANCHORS.chatSend, "6 of 6");
  await finishGuide(page);
});

test("Chat power guide ends inside the menu and closes it", async ({
  page,
}) => {
  await enableGuidesTestFeatures(page);
  await page.goto("/chat", {
    timeout: GUIDE_NAVIGATION_TIMEOUT_MS,
    waitUntil: "commit",
  });

  await startGuide(page, "Do more in chat");
  await expectGuideStep(page, GUIDE_ANCHORS.chatToolsButton, "1 of 4");
  await advanceToGuideStep(page, GUIDE_ANCHORS.chatMenuModels, "2 of 4");
  await advanceToGuideStep(page, GUIDE_ANCHORS.chatMenuSkills, "3 of 4");
  await advanceToGuideStep(page, GUIDE_ANCHORS.chatMenuMcp, "4 of 4");
  await finishGuide(page);
  await expect(
    page.locator(`[data-guide-anchor="${GUIDE_ANCHORS.chatMenuMcp}"]`),
  ).toHaveCount(0);
});

test("Guide checklist stays stable until matter availability resolves", async ({
  page,
  request,
}) => {
  let workspace: TestWorkspace | null = null;
  try {
    workspace = await createTestWorkspace(request, "guides-loading");
    await selectGuideWorkspace({ page, request, workspaceId: workspace.id });
    await enableGuidesTestFeatures(page);

    // The first drawer open waits for its permission-and-limit policy instead
    // of rendering a partial checklist whose cards and denominator then jump.
    await page.route(
      /\/v1\/(?:workspaces|entities|properties)\//u,
      async (route) => {
        await sleep(750);
        await route.fallback();
      },
    );
    await page.goto("/chat", {
      timeout: GUIDE_NAVIGATION_TIMEOUT_MS,
      waitUntil: "commit",
    });
    const helpButton = page.getByRole("button", { name: HELP_BUTTON_NAME });
    await expect(helpButton).toBeVisible({
      timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
    });
    await helpButton.click();
    const drawer = page.getByRole("dialog", { name: HELP_BUTTON_NAME });
    await expect(drawer.locator('[aria-busy="true"]')).toBeVisible();
    await expect(
      drawer.locator("li").filter({ hasText: "Work with documents" }),
    ).toBeVisible({ timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS });
  } finally {
    if (workspace) {
      await deleteTestWorkspace(request, workspace.id);
    }
  }
});

test("Documents guide spotlights one actionable upload target", async ({
  page,
  request,
}) => {
  let workspace: TestWorkspace | null = null;
  try {
    workspace = await createTestWorkspace(request, "guides-documents");
    await enableGuidesTestFeatures(page);
    await page.goto(`/workspaces/${workspace.id}/${workspace.viewId}`, {
      timeout: GUIDE_NAVIGATION_TIMEOUT_MS,
      waitUntil: "commit",
    });

    await startGuide(page, "Work with documents");
    await expectGuideStep(page, GUIDE_ANCHORS.documentsUpload, "1 of 2");
    await expect(
      page.locator(`[data-guide-anchor="${GUIDE_ANCHORS.documentsUpload}"]`),
    ).toHaveRole("button");
    await advanceToGuideStep(page, GUIDE_ANCHORS.documentsList, "2 of 2");
    await finishGuide(page);
  } finally {
    if (workspace) {
      await deleteTestWorkspace(request, workspace.id);
    }
  }
});

test("Tabular guide closes the column composer after its final step", async ({
  page,
  request,
}) => {
  const workspace = await createTestWorkspace(request, "guides-table");
  try {
    await selectGuideWorkspace({ page, request, workspaceId: workspace.id });
    await enableGuidesTestFeatures(page);
    await page.goto("/chat", {
      timeout: GUIDE_NAVIGATION_TIMEOUT_MS,
      waitUntil: "commit",
    });

    // Start outside a matter to exercise the guide's dynamic table-route
    // resolver against this test's authorized matter.
    await startGuide(page, "Review in a table");
    await expectGuideStep(page, GUIDE_ANCHORS.tabularReviewTable, "1 of 3");
    await advanceToGuideStep(
      page,
      GUIDE_ANCHORS.tabularReviewAddColumn,
      "2 of 3",
    );
    await advanceToGuideStep(
      page,
      GUIDE_ANCHORS.tabularReviewAnswerType,
      "3 of 3",
    );
    await finishGuide(page);
    await expect(
      page.locator(
        `[data-guide-anchor="${GUIDE_ANCHORS.tabularReviewAnswerType}"]`,
      ),
    ).toHaveCount(0);
  } finally {
    await deleteTestWorkspace(request, workspace.id);
  }
});

test("Playbooks guide reverses and replays its local editor transition", async ({
  page,
}) => {
  await enableGuidesTestFeatures(page);
  await page.goto("/chat", {
    timeout: GUIDE_NAVIGATION_TIMEOUT_MS,
    waitUntil: "commit",
  });

  await startGuide(page, "Create a playbook");
  await expectGuideStep(page, GUIDE_ANCHORS.playbooksOverview, "1 of 4");
  await advanceToGuideStep(page, GUIDE_ANCHORS.playbooksCreate, "2 of 4");
  await advanceToGuideStep(page, GUIDE_ANCHORS.playbooksBasics, "3 of 4");

  await guidePopover(page).locator(GUIDE_PREVIOUS_BUTTON_SELECTOR).click();
  await expectGuideStep(page, GUIDE_ANCHORS.playbooksCreate, "2 of 4");
  await advanceToGuideStep(page, GUIDE_ANCHORS.playbooksBasics, "3 of 4");
  await advanceToGuideStep(page, GUIDE_ANCHORS.playbooksAddPosition, "4 of 4");
  await finishGuide(page);

  // Finishing leaves the reversible local editor visible. Replaying from that
  // pathname starts at its first visible editor step without discarding work;
  // Back cannot reverse a transition owned by an earlier run.
  await startGuide(page, "Create a playbook");
  await expectGuideStep(page, GUIDE_ANCHORS.playbooksBasics, "3 of 4");
  await expect(
    guidePopover(page).locator(GUIDE_PREVIOUS_BUTTON_SELECTOR),
  ).toBeDisabled();
});

test("Workflows guide reaches trigger, chained steps, and review gate", async ({
  page,
}) => {
  await enableGuidesTestFeatures(page);
  await page.goto("/chat", {
    timeout: GUIDE_NAVIGATION_TIMEOUT_MS,
    waitUntil: "commit",
  });

  await startGuide(page, "Automate a workflow");
  await expectGuideStep(page, GUIDE_ANCHORS.workflowsOverview, "1 of 5");
  await advanceToGuideStep(page, GUIDE_ANCHORS.workflowsCreate, "2 of 5");
  await advanceToGuideStep(page, GUIDE_ANCHORS.workflowsTrigger, "3 of 5");
  await advanceToGuideStep(page, GUIDE_ANCHORS.workflowsSteps, "4 of 5");
  await advanceToGuideStep(page, GUIDE_ANCHORS.workflowsReviewGate, "5 of 5");
  await finishGuide(page);
});

test("Replaying a workflow guide preserves the existing draft", async ({
  page,
}) => {
  await enableGuidesTestFeatures(page);
  await page.goto("/knowledge/workflows", {
    timeout: GUIDE_NAVIGATION_TIMEOUT_MS,
    waitUntil: "commit",
  });
  await page
    .locator(`[data-guide-anchor="${GUIDE_ANCHORS.workflowsCreate}"]`)
    .click();
  const name = page.locator("#flow-name");
  const description = page.locator("#flow-description");
  await name.fill("Review supplier agreement");
  await description.fill("Check termination and renewal provisions");

  await startGuide(page, "Automate a workflow");
  await expectGuideStep(page, GUIDE_ANCHORS.workflowsTrigger, "3 of 5");
  await expect(
    guidePopover(page).locator(GUIDE_PREVIOUS_BUTTON_SELECTOR),
  ).toBeDisabled();
  await advanceToGuideStep(page, GUIDE_ANCHORS.workflowsSteps, "4 of 5");
  await guidePopover(page).locator(GUIDE_PREVIOUS_BUTTON_SELECTOR).click();
  await expectGuideStep(page, GUIDE_ANCHORS.workflowsTrigger, "3 of 5");
  await expect(
    guidePopover(page).locator(GUIDE_PREVIOUS_BUTTON_SELECTOR),
  ).toBeDisabled();
  await expect(name).toHaveValue("Review supplier agreement");
  await expect(description).toHaveValue(
    "Check termination and renewal provisions",
  );
});

for (const availability of [
  {
    path: /\/v1\/entities\/[^/]+\/summaries\/count(?:\?|$)/u,
    logged: /status of 503.*\/v1\/entities\/[^/]+\/summaries\/count/u,
    title: "Work with documents",
    name: "document count",
  },
  {
    path: /\/v1\/properties\/[^/?]+(?:\?|$)/u,
    logged: /status of 503.*\/v1\/properties\//u,
    title: "Review in a table",
    name: "property count",
  },
  {
    path: /\/v1\/views\/[^/?]+(?:\?|$)/u,
    logged: /status of 503.*\/v1\/views\//u,
    title: "Work with documents",
    name: "matter views",
  },
]) {
  test(`Guide availability recovers after a failed ${availability.name} query`, async ({
    page,
    request,
    browserErrors,
  }) => {
    const workspace = await createTestWorkspace(request, "guides-recovery");
    try {
      await selectGuideWorkspace({ page, request, workspaceId: workspace.id });
      await enableGuidesTestFeatures(page);
      await page.goto("/chat", {
        timeout: GUIDE_NAVIGATION_TIMEOUT_MS,
        waitUntil: "commit",
      });
      await expect(
        page.getByRole("button", { name: HELP_BUTTON_NAME }),
      ).toBeVisible({ timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS });
      browserErrors.expectCaptured(availability.logged);
      await page.route(availability.path, async (route) => {
        await respond(
          route,
          apiError(503, { message: "Guide availability test failure" }),
        );
      });
      await page.getByRole("button", { name: HELP_BUTTON_NAME }).click();
      const drawer = page.getByRole("dialog", { name: HELP_BUTTON_NAME });
      await expect(drawer.getByRole("alert")).toContainText(
        messages.errors.actionFailed,
        { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS },
      );
      await expect(
        drawer.locator("li").filter({ hasText: availability.title }),
      ).toHaveCount(0);
      await page.unroute(availability.path);
      await drawer.getByRole("button", { name: "Retry", exact: true }).click();
      await expect(drawer.getByRole("alert")).toHaveCount(0);
      await expect(
        drawer.locator("li").filter({ hasText: availability.title }),
      ).toBeVisible();
    } finally {
      await deleteTestWorkspace(request, workspace.id);
    }
  });
}
