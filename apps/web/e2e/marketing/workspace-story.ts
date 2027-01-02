import type { Locator, Page } from "@playwright/test";
import { panic } from "better-result";
import { writeFile } from "node:fs/promises";
import path from "node:path";

import { todayFor } from "@stll/time";

import { apiDelete, apiGet, apiWrite } from "../helpers/api";
import { mailMessage } from "../helpers/mail";
import { matterAgenda } from "../helpers/matter-page";
import {
  dropNativeFiles,
  waitForStoredUploads,
} from "../helpers/native-file-drop";
import type { ApiOk } from "../helpers/route-mock";
import type { StoryCaptureId, WORKSPACE_SCENES } from "./captures";

const REVIEW = "Review the liability cap";
const APPROVE = "Approve clause 12";
const ASSIGNEE = "Alice Johnson";
const EMAIL = "Liability.eml";
const ATTACHMENT = "Clause 12.txt";
const PANE = '[data-slot="inspector-dock-pane"]';
const taskDetails = async (page: Page, id: string) =>
  await apiGet<ApiOk<"v1/tasks/:workspaceId/:taskId", "get">>(page.request, id);

type Setup = {
  page: Page;
  meridianId: string;
  scene: StoryCaptureId;
  directory: string;
  files: string;
};

const prepareAgenda = async ({ page, meridianId }: Setup) => {
  const params = { workspaceId: meridianId };
  const today = todayFor("UTC");
  const tasks = await apiGet<ApiOk<"v1/tasks", "get">>(
    page.request,
    `/tasks?matterId=${meridianId}&assignee=any&openOnly=false`,
  );
  if (tasks.nextCursor) {
    panic("Expected only the seeded Meridian agenda");
  }
  for (const [name, status, days] of [
    [REVIEW, "in_progress", 1],
    ["Confirm the delivery schedule", "open", 2],
    ["Check the signing authority", "in_progress", 3],
    ["Send the signed copy to Northstar", "open", 6],
    ["Circulate the final draft", "done", -1],
    ["Approve minutes", "done", -2],
    [APPROVE, "open", null],
  ] as const) {
    const dueDate = days === null ? null : today.add({ days }).toString();
    const existing = tasks.items.find((item) => item.name === name);
    if (!existing) {
      await apiWrite(page.request, {
        method: "put",
        path: "v1/tasks/:workspaceId",
        params,
        body: { name, status, dueDate },
      });
      continue;
    }
    // A previous take may have stopped between assignment and completion.
    if (name === APPROVE) {
      const task = await taskDetails(
        page,
        `/tasks/${meridianId}/${existing.id}`,
      );
      for (const { user } of task.assignees) {
        if (user?.name === ASSIGNEE) {
          await apiDelete(page.request, `/tasks/${meridianId}/assignees`, {
            taskId: existing.id,
            userId: user.id,
          });
        }
      }
    }
    if (existing.status !== status || existing.dueDate !== dueDate) {
      const task = await taskDetails(
        page,
        `/tasks/${meridianId}/${existing.id}`,
      );
      await apiWrite(page.request, {
        method: "patch",
        path: "v1/tasks/:workspaceId",
        params,
        body: {
          taskId: existing.id,
          status,
          dueDate,
          expectedUpdatedAt: task.updatedAt ?? task.createdAt,
        },
      });
    }
  }
  const time = await apiGet<ApiOk<"v1/time-entries/:workspaceId", "get">>(
    page.request,
    `/time-entries/${meridianId}?dateFrom=${today.subtract({ days: 6 }).toString()}`,
  );
  for (const [days, durationMinutes, narrative] of [
    [5, 45, "Review governing law"],
    [4, 100, "Review supplier terms"],
    [3, 65, "Check insurance provisions"],
    [2, 115, "Negotiate liability cap"],
    [1, 75, "Prepare revised agreement"],
  ] as const) {
    const dateWorked = today.subtract({ days }).toString();
    if (
      !time.items.some(
        (entry) =>
          entry.narrative === narrative && entry.dateWorked === dateWorked,
      )
    ) {
      await apiWrite(page.request, {
        method: "put",
        path: "v1/time-entries/:workspaceId",
        params,
        body: { dateWorked, timezoneId: "UTC", durationMinutes, narrative },
      });
    }
  }
};

const emailRow = (page: Page) => page.getByText(EMAIL, { exact: true }).first();

export const prepareWorkspaceData = async (setup: Setup) => {
  const { scene, page, files, directory } = setup;
  if (scene === "workspace-overview" || scene === "workspace-tasks") {
    await prepareAgenda(setup);
  }
  if (scene !== "workspace-correspondence") {
    return;
  }
  await page.goto(files, { waitUntil: "commit" });
  await page
    .getByText("Supplier_Agreement.docx", { exact: true })
    .first()
    .waitFor();
  if (await emailRow(page).isVisible()) {
    return;
  }
  const file = path.join(directory, EMAIL);
  await writeFile(
    file,
    mailMessage({
      from: "julia@meridian.example",
      to: "petra@harbrook.example",
      subject: "Liability cap in clause 12",
      text: "Dear Petra,\n\nWe can accept the revised cap in clause 12. Please check the attached wording before we send the agreement for signature.\n\nBest,\nJulia",
      sentAt: new Date("2026-12-18T12:00:00Z"),
      messageId: "<meridian-supply-2@meridian.example>",
      attachment: {
        fileName: ATTACHMENT,
        mimeType: "text/plain",
        bytes: Buffer.from(
          "Clause 12 • Limitation of liability\n\nThe total liability of either party under this agreement shall not exceed the fees paid during the preceding twelve months.",
        ),
      },
    }),
  );
  const zone =
    (await page
      .locator('[data-slot="workspace-shell-content"]')
      .boundingBox()) ?? panic("Missing Files drop zone");
  const dropEmail = async () => {
    await dropNativeFiles(
      page,
      { x: zone.x + zone.width / 2, y: zone.y + zone.height - 16 },
      { dragOperationsMask: 1, files: [file], items: [] },
    );
    const create = page.getByRole("button", {
      name: "Create new file",
      exact: true,
    });
    if (await create.isVisible()) {
      await create.click();
    }
  };
  await Promise.all([
    waitForStoredUploads(page, { count: 1, timeout: 30_000 }),
    dropEmail(),
  ]);
  await emailRow(page).waitFor();
};

type Scene = {
  id: (typeof WORKSPACE_SCENES)[number];
  path: (views: { templateFillFiles: string; meridianTasks: string }) => string;
  cursor: "visible";
  durationSeconds: number;
  prepare: (page: Page) => Promise<void>;
  replay: (page: Page) => Promise<void>;
};
type Options = {
  meridianId: string;
  agreement: string;
  click: (page: Page, locator: Locator) => Promise<void>;
  hover: (page: Page, locator: Locator) => Promise<void>;
};
export const workspaceScenes = ({
  meridianId,
  agreement,
  click,
  hover,
}: Options): Scene[] => {
  const review = (page: Page) =>
    matterAgenda(page).getByRole("button", { name: REVIEW, exact: true });
  const approve = (page: Page) =>
    page.getByText(APPROVE, { exact: true }).first();
  const contract = (page: Page) =>
    page.getByText(agreement, { exact: true }).first();
  const openFile = async (page: Page, row: Locator) => {
    await hover(page, row);
    await row.dblclick();
  };
  return [
    {
      id: "workspace-overview",
      cursor: "visible",
      durationSeconds: 8,
      path: () => `/workspaces/${meridianId}`,
      prepare: async (page) => await hover(page, review(page)),
      replay: async (page) => {
        await page.waitForTimeout(1000);
        await click(page, review(page));
        await page
          .locator(PANE)
          .getByRole("heading", { name: REVIEW })
          .waitFor();
        await page.waitForTimeout(2350);
        await click(
          page,
          page
            .locator(PANE)
            .getByRole("button", { name: "Close", exact: true }),
        );
        await hover(page, review(page));
      },
    },
    {
      id: "workspace-documents",
      cursor: "visible",
      durationSeconds: 8,
      path: (views) => views.templateFillFiles,
      prepare: async (page) => await hover(page, contract(page)),
      replay: async (page) => {
        await page.waitForTimeout(650);
        await openFile(page, contract(page));
        await page.waitForTimeout(1250);
        await click(page, page.getByRole("tab", { name: "Version history" }));
        await page.waitForTimeout(700);
        await hover(
          page,
          page.getByText("Initial draft", { exact: true }).first(),
        );
        await page.waitForTimeout(850);
        await hover(
          page,
          page.getByText("Negotiated draft", { exact: true }).first(),
        );
      },
    },
    {
      id: "workspace-tasks",
      cursor: "visible",
      durationSeconds: 8,
      path: (views) => views.meridianTasks,
      prepare: async (page) => await hover(page, approve(page)),
      replay: async (page) => {
        const pane = page.locator(PANE);
        await click(page, approve(page));
        await click(
          page,
          pane.getByRole("button", { name: "Add assignee", exact: true }),
        );
        await page
          .getByRole("combobox", { name: "Add assignee" })
          .pressSequentially("Alice", { delay: 65 });
        await click(page, page.getByRole("option", { name: ASSIGNEE }).first());
        await page.waitForTimeout(350);
        await click(page, pane.getByRole("button", { name: "Add a date" }));
        const date = todayFor("UTC").add({ days: 1 }).toString();
        await click(
          page,
          page
            .locator(`[data-slot="date-picker-popup"] [data-date="${date}"]`)
            .first(),
        );
        await page.waitForTimeout(350);
        await click(page, pane.getByRole("combobox", { name: "Status" }));
        await click(page, page.getByText("Done", { exact: true }).last());
        await pane
          .getByRole("combobox", { name: "Status" })
          .filter({ hasText: "Done" })
          .waitFor();
        const tasks = await apiGet<ApiOk<"v1/tasks", "get">>(
          page.request,
          `/tasks?matterId=${meridianId}&assignee=any&openOnly=false`,
        );
        const target =
          tasks.items.find((task) => task.name === APPROVE) ??
          panic("Missing approval task");
        const saved = await taskDetails(
          page,
          `/tasks/${meridianId}/${target.id}`,
        );
        if (
          saved.status !== "done" ||
          saved.dueDate !== date ||
          !saved.assignees.some((a) => a.user?.name === ASSIGNEE)
        ) {
          panic("Approval changes did not persist");
        }
      },
    },
    {
      id: "workspace-correspondence",
      cursor: "visible",
      durationSeconds: 8,
      path: (views) => views.templateFillFiles,
      prepare: async (page) => await hover(page, emailRow(page)),
      replay: async (page) => {
        await page.waitForTimeout(650);
        await openFile(page, emailRow(page));
        await page.waitForTimeout(1500);
        await click(page, page.getByText(ATTACHMENT, { exact: true }).first());
        await page
          .getByText(/The total liability of either party/u)
          .first()
          .waitFor();
      },
    },
  ];
};
