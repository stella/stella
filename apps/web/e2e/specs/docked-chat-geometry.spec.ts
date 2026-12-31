import type { Page } from "@playwright/test";
import path from "node:path";

import messages from "../../src/i18n/langs/en.json" with { type: "json" };
import { E2E_SHARD_COUNT, partitionRoundRobin } from "../execution-profile";
import { pushRouterPath } from "../helpers/decision-reader";
import {
  createDockedChatWorld,
  deleteDockedChatWorld,
  installDockedChatHistory,
  restoreGeometryInspector,
} from "../helpers/docked-chat-fixtures";
import type { DockedChatWorld } from "../helpers/docked-chat-fixtures";
import { readDockedChatHosts } from "../helpers/docked-chat-hosts";
import type { DockedChatHost } from "../helpers/docked-chat-hosts";
import {
  dockedLegalPath,
  installDockedLegalFixtures,
} from "../helpers/docked-chat-legal-fixtures";
import { installDockedChatPageFixtures } from "../helpers/docked-chat-page-fixtures";
import {
  DOCKED_CHAT_CATALOGUE_PACK,
  DOCKED_CHAT_CATALOGUE_TEMPLATE,
} from "../helpers/docked-chat-page-payloads";
import { openSkillText } from "../helpers/skill-page";
import { expect, test as base } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS } from "../helpers/wait-budgets";

const skillRoute = "/knowledge/tools/skills/$skillId";
const newSkillRoute = "/knowledge/tools/skills/new";
const documentRoute = "/workspaces/$workspaceId/$viewId/document";
const catalogueTemplateRoute =
  "/knowledge/templates/catalogue/$packId/$templateId";
const { hosts, providerSources } = readDockedChatHosts();
const viewports = [
  { width: 1280, height: 800 },
  { width: 390, height: 844 },
];
const test = base.extend<Record<never, never>, { world: DockedChatWorld }>({
  world: [
    async ({ playwright }, runFixture) => {
      const request = await playwright.request.newContext({
        storageState: path.resolve(
          import.meta.dirname,
          "../../../../.playwright/storage-state.json",
        ),
      });
      const world = await createDockedChatWorld(request);
      try {
        await runFixture(world);
      } finally {
        await deleteDockedChatWorld(request, world);
        await request.dispose();
      }
    },
    { scope: "worker" },
  ],
});

const routePath = (host: DockedChatHost, world: DockedChatWorld): string => {
  if (host.template.startsWith("/law/")) {
    return dockedLegalPath(host.template);
  }
  if (host.template === "/knowledge/templates") {
    return `/knowledge/templates?template=${world.templateId}`;
  }
  if (host.template.endsWith("/$viewId/document")) {
    return world.document.path;
  }
  const values: Record<string, string> = {
    workspaceId: world.workspace.id,
    viewId: world.workspace.viewId,
    contactId: world.contactId,
    // The file card stays collapsed when its own thread occupies the main view.
    threadId: "019a0000-0000-7000-8000-000000000003",
    code: "abcdmnp239",
    registry: "companies-house",
    companyId: "12345678",
    correspondenceId: world.document.entityId,
    invoiceId: world.document.entityId,
    exportId: world.document.entityId,
    packId: DOCKED_CHAT_CATALOGUE_PACK.id,
    templateId: DOCKED_CHAT_CATALOGUE_TEMPLATE.id,
    entry: "contract-review-anthropic",
    skillId: world.skillId,
    // No guidance is served in the e2e world; the reader shows its not-found page.
    guidanceId: "019a0000-0000-7000-8000-000000000002",
    workId: "019a0000-0000-7000-8000-000000000003",
    editionId: "019a0000-0000-7000-8000-000000000004",
  };
  return host.template.replaceAll(/\$([A-Za-z]+)/gu, (_, parameter: string) => {
    const value = values[parameter];
    if (value === undefined) {
      throw new Error(
        `Add a dock geometry fixture for route parameter ${parameter} (${host.template})`,
      );
    }
    return value;
  });
};

// Compare paints in the browser, including the frame's own translucent layer.
// Thread height and controls vary by surface, but the glass is shared.
const composerPaint = (child: Element) => {
  const column = child.closest('[data-slot="docked-chat-column"]');
  const veil = column?.querySelector('[data-slot="composer-veil"]');
  const bar = column?.querySelector(
    '[data-slot="docked-chat-composer"] [data-slot="composer-frame"]',
  );
  if (!column || !veil || !bar) {
    throw new TypeError("Incomplete docked composer");
  }
  // The inspector inherits the matter tint. Compare the actual colour with
  // a bare shared veil on that ground, outside any composer-specific CSS.
  const sample = document.createElement("div");
  sample.className = "soft-veil";
  column.before(sample);
  const expected = getComputedStyle(sample).backgroundColor;
  sample.remove();
  const paint = (node: Element, pseudo?: string) => {
    const style = getComputedStyle(node, pseudo);
    return {
      background: style.backgroundColor,
      filter: style.backdropFilter,
      mask: style.maskImage,
      display: style.display,
      opacity: style.opacity,
      visibility: style.visibility,
    };
  };
  return {
    column: paint(column),
    veil: {
      ...paint(veil),
      background: getComputedStyle(veil).backgroundColor === expected,
      tint: getComputedStyle(veil).getPropertyValue("--soft-veil-tint"),
    },
    bar: paint(bar),
    surface: paint(bar, "::before"),
  };
};

type Paint = ReturnType<typeof composerPaint>;

/** Compare the painted card with its own registered composer column, never
 * a second reader's bar or an unrelated main chat composer. */
const expectDockGeometry = async (page: Page, reference: Paint) => {
  const thread = page
    .locator('[data-slot="docked-chat-thread"]:visible')
    .filter({
      has: page.getByRole("dialog", { name: messages.chat.aiThread }),
    });
  await expect(thread).toHaveCount(1, {
    timeout: PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS,
  });
  const card = thread.getByRole("dialog", { name: messages.chat.aiThread });
  await expect(card).toContainText("Saved geometry test answer.");
  await expect
    .poll(async () => await card.evaluate(composerPaint))
    .toEqual(reference);
  await expect
    .poll(
      async () =>
        card.evaluate((element) => {
          const slot = element.closest('[data-slot="docked-chat-thread"]');
          const column = slot?.parentElement;
          const composer = column?.querySelector(
            '[data-slot="docked-chat-composer"]',
          );
          if (!(composer instanceof HTMLElement)) {
            throw new TypeError(
              "Thread card is missing its registered composer column",
            );
          }
          const cardRect = element.getBoundingClientRect();
          const composerRect = composer.getBoundingClientRect();
          return {
            inlineStartAligned:
              Math.abs(cardRect.left - composerRect.left) <= 1,
            inlineEndAligned:
              Math.abs(cardRect.right - composerRect.right) <= 1,
            aboveComposer: cardRect.bottom <= composerRect.top,
            directlyAboveComposer: composerRect.top - cardRect.bottom <= 9,
            cardInsideViewport:
              cardRect.left >= 0 &&
              cardRect.top >= 0 &&
              cardRect.right <= innerWidth &&
              cardRect.bottom <= innerHeight,
            composerInsideViewport:
              composerRect.left >= 0 &&
              composerRect.top >= 0 &&
              composerRect.right <= innerWidth &&
              composerRect.bottom <= innerHeight,
          };
        }),
      {
        message:
          "thread card aligns above its composer and stays in the viewport",
      },
    )
    .toEqual({
      inlineStartAligned: true,
      inlineEndAligned: true,
      aboveComposer: true,
      directlyAboveComposer: true,
      cardInsideViewport: true,
      composerInsideViewport: true,
    });
};

const expectSkillReaderGeometry = async (
  page: Page,
  world: DockedChatWorld,
) => {
  await restoreGeometryInspector(page, {
    world,
    presentation: "reader",
  });
  await page.goto(
    skillRoute.replace("$skillId", () => world.skillId),
    {
      waitUntil: "commit",
    },
  );
  await openSkillText(page);
  const viewer = page.locator(
    '[data-slot="skill-editor-instructions"] [data-file-viewer-ai]',
  );
  const input = viewer.getByRole("textbox", {
    name: messages.knowledge.agentSkills.fileInstruction.replace(
      "{name}",
      "SKILL.md",
    ),
  });
  await expect(input).toBeVisible({
    timeout: PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS,
  });
  await input.fill("Shorten the instructions");
  await expect(input).toBeInViewport({ ratio: 1 });
  await expect
    .poll(async () =>
      viewer.evaluate((element) => {
        const bar = element
          .querySelector('[data-slot="docked-chat-composer"]')
          ?.getBoundingClientRect();
        const text = element
          .querySelector(".markdown-hybrid-editor")
          ?.getBoundingClientRect();
        const pane = element.getBoundingClientRect();
        return (
          !!bar &&
          !!text &&
          text.height > 0 &&
          text.bottom <= bar.top &&
          bar.left >= pane.left &&
          bar.right <= pane.right &&
          bar.bottom <= pane.bottom
        );
      }),
    )
    .toBe(true);
  const reference = await input.evaluate(composerPaint);
  expect(reference.veil.background).toBe(true);
  expect(reference.veil.display).not.toBe("none");
  expect(reference.veil.filter).toContain("blur(");
  expect(reference.veil.mask).toContain("linear-gradient");
  await page
    .locator('[data-slot="skill-editor-instructions"]')
    .getByRole("button", {
      name: messages.chat.answerTable.fullscreen,
      exact: true,
    })
    .click();
  await expect(page.locator('[data-full-screen-root="filled"]')).toBeVisible();
  await expect
    .poll(async () => await input.evaluate(composerPaint))
    .toEqual(reference);
  return reference;
};

// Reuse the same reader sample across every discovered host on this worker.
const samples = new Map<number, Paint>();

/** This page opens its own chat in front of the restored document, so the
 * document's reader is brought back the way a reader would do it. */
const showRestoredDocument = async (
  page: Page,
  { fileTab }: DockedChatWorld,
) => {
  // The page has opened its chat once its heading replaces the placeholder.
  await expect(
    page.getByRole("heading", {
      name: messages.knowledge.agentSkills.newSkill,
      exact: true,
      includeHidden: true,
      level: 1,
    }),
  ).toBeAttached({ timeout: PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS });
  // The rail names each tab after its document.
  const railTab = page.getByRole("button", {
    name: fileTab.label,
    exact: true,
  });
  const switcher = page.locator('[data-slot="inspector-tab-switcher"]:visible');
  await expect(railTab.or(switcher).first()).toBeVisible();
  if (await railTab.isVisible()) {
    await railTab.click();
    return;
  }
  await switcher.click();
  await page
    .getByRole("menuitemradio", {
      name: new RegExp(path.parse(fileTab.label).name, "u"),
    })
    .click();
};

// Interleave route families between shard-sized blocks; keep viewports paired
// so neither public-law navigation nor mobile checks collect on one shard.
for (const host of partitionRoundRobin(hosts, E2E_SHARD_COUNT).flat()) {
  for (const viewport of viewports) {
    test.describe(`docked chat geometry ${viewport.width}x${viewport.height}`, () => {
      test.use({ viewport });
      test(`${host.template} keeps the thread inside its composer column`, async ({
        browserErrors,
        page,
        world,
      }, testInfo) => {
        test.slow();
        let reference = samples.get(viewport.width);
        if (!reference) {
          const reader = await page.context().newPage();
          const stopTracking = browserErrors.trackPage(reader);
          try {
            reference = await expectSkillReaderGeometry(reader, world);
            samples.set(viewport.width, reference);
          } finally {
            stopTracking();
            await reader.close();
          }
        }
        // Skill instructions have their own review dialog and no saved chat
        // thread. Exercise the saved conversation in this route's inspector.
        const isMainReader =
          host.template !== skillRoute &&
          host.surfaces.some((surface) => surface !== "inspector");
        await installDockedChatHistory(page);
        await installDockedLegalFixtures(page);
        await installDockedChatPageFixtures(page, {
          workspaceId: world.workspace.id,
          resourceId: world.document.entityId,
        });
        await restoreGeometryInspector(page, {
          world,
          presentation:
            isMainReader && !host.template.startsWith("/law")
              ? "reader"
              : "inspector",
        });
        const destination = routePath(host, world);
        if (host.template.startsWith("/law")) {
          // Public-law shells share the live inspector store but do not
          // restore member persistence on a cold load. Carry the opened
          // document through the router's native browser-history adapter.
          // Legal HTTP fixtures also belong to client loader reads, not SSR.
          await page.goto("/chat", { waitUntil: "commit" });
          await expectDockGeometry(page, reference);
          if (isMainReader) {
            await page
              .getByRole("button", { name: messages.common.close, exact: true })
              .click();
            await expect(
              page.getByText("Saved geometry test answer.", { exact: true }),
            ).not.toBeVisible();
          }
          // Host templates span decision, statute and research shells; the
          // dock geometry below waits for the member chat thread, which only
          // the authenticated workspace mounts.
          await pushRouterPath(page, destination);
          await expect(
            page.locator('nav a[href="/law"]').first(),
          ).toBeAttached();
        } else if (host.template === catalogueTemplateRoute) {
          // The server reads the catalogue itself on a cold load, past the
          // browser's fixtures, so the page is opened from inside the app.
          await page.goto("/chat", { waitUntil: "commit" });
          await expectDockGeometry(page, reference);
          await pushRouterPath(page, destination);
          // On a phone the panel covers the page it stands on.
          await expect(
            page.getByRole("heading", {
              name: DOCKED_CHAT_CATALOGUE_TEMPLATE.title,
              exact: true,
              includeHidden: true,
              level: 1,
            }),
            "the template's page needs a web app with VITE_PUBLIC_KNOWLEDGE_ENABLED=true",
          ).toBeAttached();
        } else {
          await page.goto(destination, { waitUntil: "commit" });
        }
        if (
          isMainReader &&
          viewport.width === 390 &&
          !host.template.startsWith("/law") &&
          !host.template.startsWith("/knowledge/library")
        ) {
          const inspector = page.getByRole("dialog", {
            name: messages.inspector.title,
            exact: true,
          });
          // A document opens with its panel waiting behind it; its own page
          // is there before the panel's absence means anything.
          if (host.template === documentRoute) {
            await expectDockGeometry(page, reference);
          } else {
            await expect(inspector).toBeVisible();
            await inspector
              .getByRole("button", { name: messages.common.close, exact: true })
              .click();
          }
          await expect(inspector).not.toBeVisible();
        }
        if (host.template === newSkillRoute) {
          await showRestoredDocument(page, world);
        }
        // A hydrated saved answer opens the actual card without an AI request.
        await expectDockGeometry(page, reference);
        testInfo.annotations.push({
          type: "provider census",
          description: providerSources.join(", "),
        });
      });
    });
  }
}
