import { request as playwrightRequest } from "@playwright/test";
import { panic } from "better-result";
import { readFile } from "node:fs/promises";
import path from "node:path";
import * as v from "valibot";

import { CORE_WORKFLOW } from "../core/workflows";
import { apiGet, E2E_API_ORIGIN } from "../helpers/api";
import type { ApiOk } from "../helpers/route-mock";
import { signInWithEmailOtp } from "../helpers/sign-in";
import { createdTaskId } from "../helpers/task-creation";
import { expect, test } from "../helpers/test";
import { createTestWorkspace, deleteTestWorkspace } from "../helpers/workspace";

test(
  "Lists renders and saves an item for a granted caller",
  { tag: CORE_WORKFLOW.listItem },
  async ({ page, request }) => {
    const fixture = v.parse(
      v.object({ organizationId: v.string(), email: v.string() }),
      JSON.parse(
        await readFile(
          path.resolve(
            import.meta.dirname,
            "../../../../.playwright/feature-access.json",
          ),
          "utf-8",
        ),
      ),
    );
    const sharedOrganizations = await request.get(
      `${E2E_API_ORIGIN}/api/auth/organization/list`,
    );
    expect(sharedOrganizations.ok(), await sharedOrganizations.text()).toBe(
      true,
    );
    const organizationListSchema = v.array(v.object({ id: v.string() }));
    expect(
      v.parse(organizationListSchema, await sharedOrganizations.json()),
    ).not.toContainEqual({ id: fixture.organizationId });
    const api = await playwrightRequest.newContext({
      extraHTTPHeaders: {
        origin: new URL(
          test.info().project.use.baseURL ?? "http://localhost:3000",
        ).origin,
      },
    });
    try {
      await signInWithEmailOtp(api, fixture.email);
      const organizations = await api.get(
        `${E2E_API_ORIGIN}/api/auth/organization/list`,
      );
      expect(organizations.ok(), await organizations.text()).toBe(true);
      expect(
        v.parse(organizationListSchema, await organizations.json()),
      ).toEqual([{ id: fixture.organizationId }]);
      const active = await api.post(
        `${E2E_API_ORIGIN}/api/auth/organization/set-active`,
        {
          data: { organizationId: fixture.organizationId },
        },
      );
      expect(active.ok(), await active.text()).toBe(true);
      const members = await api.get(
        `${E2E_API_ORIGIN}/api/auth/organization/list-members`,
        { params: { organizationId: fixture.organizationId } },
      );
      expect(members.ok(), await members.text()).toBe(true);
      expect(
        v.parse(
          v.object({
            total: v.number(),
            members: v.array(
              v.object({ user: v.object({ email: v.string() }) }),
            ),
          }),
          await members.json(),
        ),
      ).toEqual({ total: 1, members: [{ user: { email: fixture.email } }] });
      const workspace = await createTestWorkspace(api, "lists-journey");
      try {
        const state = await api.storageState();
        await page.context().clearCookies();
        await page.context().addCookies(state.cookies);
        const route = `/workspaces/${workspace.id}/lists`;
        await page.goto(route, { waitUntil: "commit" });
        const listsPage = page.getByRole("main");
        await expect(
          listsPage.getByRole("heading", { name: "Lists", exact: true }),
        ).toBeVisible();
        await expect(page).toHaveURL(new RegExp(`${route}$`, "u"));
        await listsPage
          .getByRole("button", { name: "Requirements to check", exact: true })
          .click();
        await expect(
          listsPage.getByRole("heading", { name: "Requirements", exact: true }),
        ).toBeVisible();
        await listsPage
          .getByRole("button", { name: "Actions", exact: true })
          .click();
        await page.getByRole("menuitem", { name: "Rename" }).click();
        const listName = listsPage.getByRole("textbox", {
          name: "Name",
          exact: true,
        });
        await listName.fill("Review checklist");
        await listName.press("Enter");
        await expect(
          listsPage.getByRole("heading", {
            name: "Review checklist",
            exact: true,
          }),
        ).toBeVisible();
        const newItem = listsPage.getByRole("textbox", {
          name: "Add an entry",
          exact: true,
        });
        await newItem.fill("Confirm signing date");
        const entityId = await createdTaskId(
          page,
          workspace.id,
          async () => await newItem.press("Enter"),
        );
        const savedItem = listsPage
          .getByRole("listitem")
          .filter({ hasText: "Confirm signing date" });
        await expect(savedItem).toBeVisible();
        await page.reload({ waitUntil: "commit" });
        await expect(savedItem).toBeVisible();
        await expect(page).toHaveURL(new RegExp(`${route}\\?list=`, "u"));
        const listId =
          new URL(page.url()).searchParams.get("list") ??
          panic("Reload did not restore the selected list");
        const lists = await apiGet<ApiOk<"v1/lists/:workspaceId", "get">>(
          api,
          `/lists/${workspace.id}`,
        );
        expect(lists.nextCursor).toBeNull();
        expect(
          lists.items.map(({ id, name, purpose }) => ({ id, name, purpose })),
        ).toEqual([
          { id: listId, name: "Review checklist", purpose: "requirements" },
        ]);
        const stored = await apiGet<
          ApiOk<"v1/lists/:workspaceId/:listId/items", "get">
        >(api, `/lists/${workspace.id}/${listId}/items`);
        expect(stored.nextCursor).toBeNull();
        expect(stored.items.map(({ id, name }) => ({ id, name }))).toEqual([
          { id: entityId, name: "Confirm signing date" },
        ]);
        const activeListIds = async () =>
          (
            await apiGet<ApiOk<"v1/lists/:workspaceId", "get">>(
              api,
              `/lists/${workspace.id}`,
            )
          ).items.map(({ id }) => id);
        await listsPage
          .getByRole("button", { name: "Actions", exact: true })
          .click();
        await page.getByRole("menuitem", { name: "Archive" }).click();
        const undo = page.getByRole("button", { name: "Undo", exact: true });
        await expect(undo).toBeVisible();
        expect(await activeListIds()).toEqual([]);
        await undo.click();
        await expect(savedItem).toBeVisible();
        expect(await activeListIds()).toEqual([listId]);

        await listsPage
          .getByRole("button", { name: "New list", exact: true })
          .click();
        await listsPage
          .getByRole("button", { name: "What happened and when", exact: true })
          .click();
        await expect(
          listsPage.getByRole("heading", { name: "Timeline", exact: true }),
        ).toBeVisible();
        const timelineId =
          new URL(page.url()).searchParams.get("list") ??
          panic("The new timeline was not opened");
        const event = (name: string) =>
          listsPage.getByRole("listitem").filter({ hasText: name });
        const pickDay = async (day: string) =>
          await page
            .getByRole("gridcell")
            .getByText(day, { exact: true })
            .first()
            .click();
        // Entered out of order: the later event first, with its day.
        await newItem.fill("Final notice sent");
        await listsPage
          .getByRole("button", { name: "Add a date", exact: true })
          .click();
        await pickDay("20");
        await page.keyboard.press("Escape");
        await expect(page.getByRole("gridcell")).toHaveCount(0);
        await newItem.press("Enter");
        await expect(event("Final notice sent")).toBeVisible();
        await newItem.fill("Agreement signed");
        await newItem.press("Enter");
        await event("Agreement signed")
          .getByRole("button", { name: "Add a date", exact: true })
          .click();
        await pickDay("10");
        await page.keyboard.press("Escape");
        await expect(page.getByRole("gridcell")).toHaveCount(0);
        const events = listsPage
          .getByRole("listitem")
          .filter({ hasText: /Final notice sent|Agreement signed/u });
        await expect(events).toHaveText([
          /Agreement signed/u,
          /Final notice sent/u,
        ]);
        await event("Agreement signed")
          .getByRole("button", { name: "Mark as checked", exact: true })
          .click();
        await expect(listsPage.getByText("1 of 2 checked")).toBeVisible();

        await page.reload({ waitUntil: "commit" });
        await expect(events).toHaveText([
          /Agreement signed/u,
          /Final notice sent/u,
        ]);
        const timeline = await apiGet<
          ApiOk<"v1/lists/:workspaceId/:listId/items", "get">
        >(api, `/lists/${workspace.id}/${timelineId}/items?order=date`);
        expect(
          timeline.items.map(({ name, factDetails, verified }) => ({
            name,
            day: factDetails?.occurredOn?.slice(-2),
            checked: verified !== null,
          })),
        ).toEqual([
          { name: "Agreement signed", day: "10", checked: true },
          { name: "Final notice sent", day: "20", checked: false },
        ]);
      } finally {
        await deleteTestWorkspace(api, workspace.id);
      }
    } finally {
      await api.dispose();
    }
  },
);
