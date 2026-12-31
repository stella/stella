import type { APIRequestContext } from "@playwright/test";
import { expect } from "@playwright/test";
import { randomUUID } from "node:crypto";
import path from "node:path";
import * as v from "valibot";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import { apiPut, apiUploadTemplate, E2E_API_ORIGIN } from "../helpers/api";
import { LOADED_MAIN, ROUTE_ERROR_HEADING } from "../helpers/app-shell";
import { createTestCorrespondence } from "../helpers/correspondence";
import {
  E2E_CLEANUP_TARGET_TYPE,
  registerDeferredE2eCleanup,
} from "../helpers/deferred-cleanup";
import { createUploadedDocumentRoute } from "../helpers/document";
import { docxWithParagraphs } from "../helpers/docx-fixture";
import { openMatterInfo } from "../helpers/matter-page";
import { watchApiActivity } from "../helpers/network";
import { findPhoneLayoutProblems } from "../helpers/phone-layout";
import {
  measureSidewaysOverflowAt,
  PHONE_OVERFLOW_WIDTH_PX,
  phoneOverflowFailure,
  readPhoneOverflowBaseline,
} from "../helpers/phone-overflow";
import {
  PHONE_ROUTE_DEFS,
  type SmokeRouteDef,
  type SmokeWorld,
} from "../helpers/smoke-route-defs";
import { test } from "../helpers/storm-watch-fixture";
import { createBrowserErrorCollector } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";
import { createTestWorkspace } from "../helpers/workspace";

// Walks the route smoke table on the narrowest current iPhone (see
// playwright.phone.config.ts) and holds every page to the phone layout rules.
// Each page is then narrowed to a 360 px Android phone, where it must not
// scroll sideways either, unless phone-overflow-baseline.json still lists it.

const NETWORK_QUIET_MS = 500;
const DEFAULT_SETTLE_MS = 1000;

const REPO_ROOT = path.resolve(import.meta.dirname, "../../../..");
const STORAGE_STATE = path.resolve(REPO_ROOT, ".playwright/storage-state.json");

const OVERFLOW_BASELINE = new Set(readPhoneOverflowBaseline());

test.describe("pages fit a phone", () => {
  let apiRequest: APIRequestContext;
  let world: SmokeWorld | null = null;

  test.beforeAll(async ({ playwright }, testInfo) => {
    apiRequest = await playwright.request.newContext({
      storageState: STORAGE_STATE,
    });
    // The correspondence seed only writes into a workspace with this label.
    const workspace = await createTestWorkspace(apiRequest, "route-smoke");
    await registerDeferredE2eCleanup(testInfo.project.outputDir, {
      type: E2E_CLEANUP_TARGET_TYPE.WORKSPACE,
      id: workspace.id,
    });
    // The API mints the contact's id, as route-smoke's contacts get theirs.
    const { id: contactId } = v.parse(
      v.object({ id: v.string() }),
      await apiPut(apiRequest, "/contacts", {
        type: "person",
        displayName: `Phone Layout ${randomUUID().slice(0, 8)}`,
        firstName: "Phone",
        lastName: "Layout",
      }),
    );
    await registerDeferredE2eCleanup(testInfo.project.outputDir, {
      type: E2E_CLEANUP_TARGET_TYPE.CONTACT,
      id: contactId,
    });
    // A list without a row is an empty state: only rows show whether it fits.
    const { id: clauseId } = v.parse(
      v.object({ id: v.string() }),
      await apiPut(apiRequest, "/clauses", {
        title: "Phone layout clause",
        body: [{ text: "Each party keeps the other's information private." }],
      }),
    );
    await registerDeferredE2eCleanup(testInfo.project.outputDir, {
      type: E2E_CLEANUP_TARGET_TYPE.CLAUSE,
      id: clauseId,
    });
    const { id: templateId } = await apiUploadTemplate(apiRequest, {
      name: "Phone layout template",
      file: {
        name: "phone-layout-template.docx",
        mimeType: DOCX_MIME_TYPE,
        buffer: await docxWithParagraphs(["The parties agree as follows."]),
      },
    });
    await registerDeferredE2eCleanup(testInfo.project.outputDir, {
      type: E2E_CLEANUP_TARGET_TYPE.TEMPLATE,
      id: templateId,
    });
    const documentRoute = await createUploadedDocumentRoute({
      fileName: "phone-layout.docx",
      request: apiRequest,
      workspace,
    });
    const sessionResponse = await apiRequest.get(
      `${E2E_API_ORIGIN}/api/auth/get-session`,
    );
    expect(sessionResponse.ok()).toBe(true);
    const {
      session: { activeOrganizationId },
      user: { email },
    } = v.parse(
      v.object({
        session: v.object({ activeOrganizationId: v.string() }),
        user: v.object({ email: v.string() }),
      }),
      await sessionResponse.json(),
    );
    const correspondenceId = await createTestCorrespondence(workspace.id, {
      organizationId: activeOrganizationId,
      email,
    });
    world = { workspace, contactId, documentRoute, correspondenceId };
  });

  test.afterAll(async () => {
    await apiRequest.dispose();
  });

  test("the browser reports a touch screen", async ({ page }) => {
    // Without these the touch rules (hover-only controls, enlarged hit
    // areas) would be checked against a desktop pointer.
    await page.goto("/workspaces", { waitUntil: "domcontentloaded" });
    expect(
      await page.evaluate(() => ({
        coarse: matchMedia("(pointer: coarse)").matches,
        hover: matchMedia("(hover: hover)").matches,
      })),
    ).toEqual({ coarse: true, hover: false });
  });

  const declareRouteTest = (def: SmokeRouteDef) => {
    test(def.template, async ({ page }) => {
      if (world === null) {
        throw new Error("phone-layout world was not initialized in beforeAll");
      }
      // WebKit has no Chromium protocol session, so the byte-measuring
      // collector cannot attach here; settling only needs page events.
      const network = watchApiActivity(page);
      // Kept for the failure message only: a route that renders its error
      // page names the error it caught.
      const browserErrors = createBrowserErrorCollector({
        tolerateColdMountWarning: true,
      });
      const detachErrors = browserErrors.trackPage(page);
      try {
        await page.goto(def.path(world), { waitUntil: "domcontentloaded" });
        await expect(page).not.toHaveURL(/\/auth(?:\/|$)/u);
        await expect(page.locator(LOADED_MAIN).first()).toBeVisible({
          timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
        });
        await network.waitForQuiet({
          idleMs: NETWORK_QUIET_MS,
          minimumObservationMs: DEFAULT_SETTLE_MS,
          timeoutMs: Math.max(def.settleMs ?? DEFAULT_SETTLE_MS, 10_000),
        });
        await expect(
          page.getByRole("heading", { name: ROUTE_ERROR_HEADING }),
          `${def.template} rendered the route error page\n\n${browserErrors.entries().join("\n\n")}`,
        ).toHaveCount(0);
        expect
          .soft(
            await findPhoneLayoutProblems(page),
            `${def.template} breaks the phone layout rules`,
          )
          .toEqual([]);
        // Measured even when a rule above failed, so a baselined route that
        // fits now is reported in the same run.
        const overflow = await measureSidewaysOverflowAt(
          page,
          PHONE_OVERFLOW_WIDTH_PX,
        );
        const overflowFailure = phoneOverflowFailure({
          route: def.template,
          overflow,
          baselined: OVERFLOW_BASELINE.has(def.template),
        });
        expect(overflowFailure, overflowFailure ?? def.template).toBeNull();
      } finally {
        detachErrors();
        network.detach();
      }
    });
  };
  for (const def of PHONE_ROUTE_DEFS) {
    declareRouteTest(def);
  }

  // A sheet is no route of its own, so the walk above never opens one. The
  // matter info sheet is the densest: a label column beside every control.
  test("the matter info sheet", async ({ page }) => {
    if (world === null) {
      throw new Error("phone-layout world was not initialized in beforeAll");
    }
    const network = watchApiActivity(page);
    try {
      await page.goto(`/workspaces/${world.workspace.id}`, {
        waitUntil: "domcontentloaded",
      });
      await openMatterInfo(page, {
        timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
      });
      // The rows load from their own queries: wait for the reference row's
      // numbering hint and the visibility row before measuring.
      await expect(
        page.getByText("Documents in this matter are numbered"),
      ).toBeVisible({ timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS });
      await expect(
        page.getByText("Who can see it", { exact: true }),
      ).toBeVisible();
      await network.waitForQuiet({
        idleMs: NETWORK_QUIET_MS,
        minimumObservationMs: DEFAULT_SETTLE_MS,
        timeoutMs: 10_000,
      });
      expect(
        await findPhoneLayoutProblems(page),
        "the matter info sheet breaks the phone layout rules",
      ).toEqual([]);
    } finally {
      network.detach();
    }
  });
});
