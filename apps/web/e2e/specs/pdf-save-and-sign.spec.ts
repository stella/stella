import type { Page, Request, Response, Route } from "@playwright/test";
import { panic } from "better-result";
import { readFile } from "node:fs/promises";

import { PDF_MIME_TYPE } from "@stll/api-contract/mime-types";
import { toSafeId } from "@stll/api-contract/safe-id";
import init, { PdfDocument } from "@stll/pdf-engine";

import { pageGeometry } from "../../src/lib/pdf/page-geometry.fixture";
import { apiDownloadFileField, apiStatus, apiUploadDocx } from "../helpers/api";
import {
  findFileFieldForProperty,
  readDocumentHistory,
  readEntity,
} from "../helpers/docx";
import { apiJson, respond } from "../helpers/route-mock";
import { openSavedView } from "../helpers/saved-views";
import {
  isNon2xxStatus,
  networkRequestLabel,
} from "../helpers/scenario-diagnostics";
import { expect, test } from "../helpers/test";
import {
  PLAYWRIGHT_EXPECT_TIMEOUT_10_SECONDS_MS,
  PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS,
} from "../helpers/wait-budgets";
import {
  createTestWorkspace,
  deleteTestWorkspace,
  type TestWorkspace,
} from "../helpers/workspace";

const FILE_NAME = "save-and-sign.pdf";
const OTHER_FILE_NAME = "another-file.pdf";
const SIGN_LABEL = "Sign with stella desktop";
const PLACEMENT_LABEL = "Sign PDF";
const HANDOFF_ROUTE = "**/v1/entities/*/pdf-signing-handoffs";
const SESSION_ID = "90123344-5566-7788-9900-aabbccddeeff";
const CANCEL_ROUTE = `**/v1/entities/*/pdf-signing-sessions/${SESSION_ID}/cancel`;

type HandoffBody = {
  entityId: string;
  fieldId: string;
  propertyId: string;
};

type ScenarioDiagnostics = {
  failedRequests: string[];
  non2xxResponses: string[];
};

const requestLabel = (request: Request): string =>
  networkRequestLabel(request.method(), request.url());

const responseLabel = (response: Response): string =>
  `${String(response.status())} ${requestLabel(response.request())}`;

const buildMultiPagePdf = (): Buffer => {
  const pageOne = "BT /F1 18 Tf 72 720 Td (First page) Tj ET";
  const pageTwo = "BT /F1 18 Tf 72 720 Td (Second page) Tj ET";
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 6 0 R >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 7 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    `<< /Length ${String(Buffer.byteLength(pageOne))} >>\nstream\n${pageOne}\nendstream`,
    `<< /Length ${String(Buffer.byteLength(pageTwo))} >>\nstream\n${pageTwo}\nendstream`,
  ];
  let body = "%PDF-1.4\n";
  const offsets: number[] = [];
  for (const [index, object] of objects.entries()) {
    offsets.push(Buffer.byteLength(body));
    body += `${String(index + 1)} 0 obj\n${object}\nendobj\n`;
  }
  const xrefOffset = Buffer.byteLength(body);
  const xrefRows = offsets.map(
    (offset) => `${String(offset).padStart(10, "0")} 00000 n \n`,
  );
  body += `xref\n0 ${String(objects.length + 1)}\n0000000000 65535 f \n${xrefRows.join("")}`;
  body += `trailer\n<< /Size ${String(objects.length + 1)} /Root 1 0 R >>\nstartxref\n${String(xrefOffset)}\n%%EOF\n`;
  return Buffer.from(body, "latin1");
};

const currentDesktop = {
  type: "current" as const,
  desktop: {
    version: "1.0.0",
    protocol: 1,
    deviceName: null,
    lastSeenAt: "2026-01-01T00:00:00.000Z",
  },
};

const holdHandoffs = async (page: Page) => {
  const requests: HandoffBody[] = [];
  const routes: Route[] = [];
  await page.route(HANDOFF_ROUTE, async (route) => {
    requests.push(route.request().postDataJSON() as HandoffBody);
    routes.push(route);
  });
  return { requests, routes };
};

const releaseHandoff = async (route: Route) => {
  await respond(
    route,
    apiJson("v1/entities/:workspaceId/pdf-signing-handoffs", "post", {
      deepLinkUrl: "stella://pdf-sign/open?handoff=e2e",
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      sessionId: toSafeId<"pdfSigningSession">(SESSION_ID),
    }),
  );
};

/** Counts openings of the desktop app, which leave the page's URL as it is. */
const watchSigning = async (page: Page) => {
  const signing = { cancels: 0, launches: 0 };
  page.on("request", (request) => {
    if (request.url().startsWith("stella://")) {
      signing.launches += 1;
    }
  });
  await page.route(CANCEL_ROUTE, async (route) => {
    signing.cancels += 1;
    await respond(
      route,
      apiJson(
        "v1/entities/:workspaceId/pdf-signing-sessions/:sessionId/cancel",
        "post",
        {
          closeReason: "user_cancelled",
          expiresAt: "2026-01-01T00:00:00.000Z",
          finalizedVersionId: null,
          finalizedVersionNumber: null,
          status: "cancelled",
        },
      ),
    );
  });
  return signing;
};

/** The page either opens the app or cancels, so a cancel settles the count. */
const expectSigningCancelled = async (
  page: Page,
  signing: Awaited<ReturnType<typeof watchSigning>>,
) => {
  await expect.poll(() => signing.cancels + signing.launches).toBe(1);
  expect(signing).toEqual({ cancels: 1, launches: 0 });
  await expect(
    page.getByText("Signing cancelled", { exact: true }),
  ).toBeVisible();
};

const viewerSignControl = (page: Page) =>
  page
    .getByRole("button", { name: "Edit pages" })
    .locator("..")
    .getByRole("button", { name: SIGN_LABEL });

const organizerSignControl = (page: Page) =>
  page
    .getByRole("list", { name: "PDF pages" })
    .locator("xpath=ancestor::div[footer]")
    .getByRole("button", { name: SIGN_LABEL });

test.describe("PDF save and sign on the document route", () => {
  let workspace: TestWorkspace | null = null;
  let diagnostics: ScenarioDiagnostics = {
    failedRequests: [],
    non2xxResponses: [],
  };

  test.beforeEach(async ({ page, request }) => {
    diagnostics = { failedRequests: [], non2xxResponses: [] };
    page.on("requestfailed", (failedRequest) => {
      diagnostics.failedRequests.push(
        `${requestLabel(failedRequest)}: ${failedRequest.failure()?.errorText ?? "unknown failure"}`,
      );
    });
    page.on("response", (response) => {
      if (isNon2xxStatus(response.status())) {
        diagnostics.non2xxResponses.push(responseLabel(response));
      }
    });
    workspace = await createTestWorkspace(request, "pdf-save-and-sign");
  });

  test.afterEach(async ({ browserErrors, page, request }, testInfo) => {
    await testInfo.attach("save-and-sign-browser-diagnostics.json", {
      body: Buffer.from(
        JSON.stringify(
          {
            consoleErrors: browserErrors.entries(),
            ...diagnostics,
          },
          null,
          2,
        ),
      ),
      contentType: "application/json",
    });
    if (workspace === null) {
      return;
    }
    await deleteTestWorkspace(request, workspace.id, {
      leave: { page, testInfo },
    });
    workspace = null;
  });

  const openDocument = async (page: Page, request: Page["request"]) => {
    const testWorkspace = workspace;
    if (testWorkspace === null) {
      panic("Test workspace was not created");
    }
    const original = buildMultiPagePdf();
    const uploaded = await apiUploadDocx(
      request,
      testWorkspace.id,
      testWorkspace.filePropertyId,
      { name: FILE_NAME, mimeType: PDF_MIME_TYPE, buffer: original },
    );
    const { cookies } = await request.storageState();
    await page.context().addCookies(cookies);
    await page.route("**/v1/desktop/presence", async (route) => {
      await respond(
        route,
        apiJson("v1/desktop/presence", "get", currentDesktop),
      );
    });
    await expect
      .poll(
        async () =>
          await apiStatus(page.request, `/workspaces/${testWorkspace.id}`),
        { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_10_SECONDS_MS },
      )
      .toBe(200);
    await page.goto(
      `/workspaces/${testWorkspace.id}/${testWorkspace.viewId}/document?entity=${uploaded.entityId}&field=${uploaded.fieldId}`,
      { waitUntil: "domcontentloaded" },
    );
    await expect(page.locator("[data-text-layer]").first()).toBeVisible({
      timeout: PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS,
    });
    await expect(viewerSignControl(page)).toBeVisible({
      timeout: PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS,
    });
    const expectSavedRotation = async () => {
      // A valid rotated file at the receipt URL can still belong to a copy.
      // Resolve the current version from the document we originally uploaded.
      const { entityId } = uploaded;
      const propertyId = testWorkspace.filePropertyId;
      const entity = await readEntity(request, testWorkspace.id, entityId);
      const current =
        findFileFieldForProperty(entity, propertyId) ??
        panic("Missing current PDF field");
      const fieldId = current.id;
      expect(fieldId).not.toBe(uploaded.fieldId);
      const search = new URL(page.url()).searchParams;
      expect(search.get("entity")).toBe(entityId);
      expect(search.get("field")).toBe(fieldId);

      const history = await readDocumentHistory(
        request,
        `/entities/${testWorkspace.id}/entity/${entityId}`,
      );
      expect(history.versions).toMatchObject([
        { id: history.currentVersionId, versionNumber: 2, file: { fieldId } },
        { versionNumber: 1, file: { fieldId: uploaded.fieldId } },
      ]);
      const archived = await apiDownloadFileField(
        request,
        testWorkspace.id,
        uploaded.fieldId,
      );
      expect(archived.equals(original)).toBe(true);
      await init({
        module_or_path: await readFile(
          new URL(import.meta.resolve("@stll/pdf-engine/darkline.wasm")),
        ),
      });
      using pdf = new PdfDocument(
        await apiDownloadFileField(request, testWorkspace.id, fieldId),
      );
      expect(pdf.pageCount).toBe(2);
      expect(pageGeometry(pdf, 0).rotation).toBe(90);
      expect(pageGeometry(pdf, 1).rotation).toBe(0);
      return { entityId, fieldId, propertyId };
    };
    return { originalFieldId: uploaded.fieldId, expectSavedRotation };
  };

  const openOrganizer = async (page: Page) => {
    await page.getByRole("button", { name: "Edit pages" }).click();
    await expect(page.getByRole("list", { name: "PDF pages" })).toBeVisible();
  };

  const rotateFirstPage = async (page: Page) => {
    await page.getByRole("checkbox", { name: "Select page 1" }).click();
    await page.getByRole("button", { name: "Rotate right" }).click();
    await expect(page.getByRole("article", { name: "Page 1" })).toContainText(
      "90°",
    );
  };

  const placeAndConfirm = async (page: Page) => {
    const placement = page.getByRole("group", { name: PLACEMENT_LABEL });
    await expect(placement).toBeVisible();
    await placement.getByRole("button", { name: "Place on last page" }).click();
    await placement.getByRole("button", { name: "Sign with stamp" }).click();
    await expect(placement).toBeHidden();
  };

  test("dirty save-and-sign advances and hands off the saved version", async ({
    page,
    request,
  }) => {
    const { originalFieldId, expectSavedRotation } = await openDocument(
      page,
      request,
    );
    const handoffs = await holdHandoffs(page);

    await openOrganizer(page);
    await rotateFirstPage(page);
    const revealedFields = new Set<string | null>();
    page.on("framenavigated", (frame) => {
      if (frame !== page.mainFrame()) {
        return;
      }
      const search = new URL(frame.url()).searchParams;
      if (!search.has("pdfMode")) {
        revealedFields.add(search.get("field"));
      }
    });
    await organizerSignControl(page).click();

    await expect(page.getByRole("list", { name: "PDF pages" })).toBeHidden();
    await expect(
      page.getByRole("group", { name: PLACEMENT_LABEL }),
    ).toBeVisible();
    await expect(page).not.toHaveURL(
      new RegExp(`field=${originalFieldId}(?:&|$)`, "u"),
    );
    await placeAndConfirm(page);
    await expect.poll(() => handoffs.requests.length).toBe(1);
    const saved = await expectSavedRotation();
    expect(revealedFields).toEqual(new Set([saved.fieldId]));
    expect(handoffs.requests.at(0)).toMatchObject(saved);
  });

  test("saving page edits creates and opens a new current version", async ({
    page,
    request,
  }) => {
    const { originalFieldId, expectSavedRotation } = await openDocument(
      page,
      request,
    );

    await openOrganizer(page);
    await rotateFirstPage(page);
    await page.getByRole("button", { name: "Save version" }).click();

    await expect(
      page.getByText("Version saved", { exact: true }),
    ).toBeVisible();
    await expect(page.getByRole("list", { name: "PDF pages" })).toBeHidden();
    await expect(page).not.toHaveURL(
      new RegExp(`field=${originalFieldId}(?:&|$)`, "u"),
    );
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(page.locator("[data-text-layer]").first()).toBeVisible({
      timeout: PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS,
    });
    await expectSavedRotation();
    await page.getByRole("tab", { name: "Version history" }).click();
    await expect(
      page.getByRole("button", { name: /v2\s+Current/u }),
    ).toBeVisible();
  });

  test("switching versions revokes a held handoff", async ({
    page,
    request,
  }) => {
    const { originalFieldId } = await openDocument(page, request);
    await openOrganizer(page);
    await rotateFirstPage(page);
    await page.getByRole("button", { name: "Save version" }).click();
    await expect(
      page.getByText("Version saved", { exact: true }),
    ).toBeVisible();
    await expect(page.getByRole("list", { name: "PDF pages" })).toBeHidden();

    const handoffs = await holdHandoffs(page);
    await viewerSignControl(page).click();
    await placeAndConfirm(page);
    await expect.poll(() => handoffs.routes.length).toBe(1);

    const signing = await watchSigning(page);
    await page.getByRole("tab", { name: "Version history" }).click();
    // The answer arrives right after the click, while v2 can still be drawn.
    await page.getByRole("button", { name: "v1" }).click();
    await releaseHandoff(handoffs.routes[0] ?? panic("Handoff route missing"));

    await expectSigningCancelled(page, signing);
    await expect(page).toHaveURL(
      new RegExp(`field=${originalFieldId}(?:&|$)`, "u"),
    );
    expect(handoffs.requests).toHaveLength(1);
    await expect(
      page.getByRole("group", { name: PLACEMENT_LABEL }),
    ).toBeHidden();
  });

  test("opening another file in the side panel revokes a held handoff", async ({
    page,
    request,
  }) => {
    const testWorkspace = workspace ?? panic("Test workspace was not created");
    await openDocument(page, request);
    await apiUploadDocx(
      request,
      testWorkspace.id,
      testWorkspace.filePropertyId,
      {
        name: OTHER_FILE_NAME,
        mimeType: PDF_MIME_TYPE,
        buffer: buildMultiPagePdf(),
      },
    );
    await page.goto(`/workspaces/${testWorkspace.id}/${testWorkspace.viewId}`, {
      waitUntil: "domcontentloaded",
    });
    await openSavedView(page, "Table", {
      timeout: PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS,
    });
    const fileButton = (name: string) =>
      page
        .locator('[data-slot="workspace-grid-cell"]')
        .getByRole("button", { exact: true, name });
    await fileButton(FILE_NAME).click();

    const handoffs = await holdHandoffs(page);
    await page
      .locator('[data-slot="inspector-dock"]')
      .getByRole("button", { name: SIGN_LABEL })
      .click();
    await placeAndConfirm(page);
    await expect.poll(() => handoffs.routes.length).toBe(1);

    const signing = await watchSigning(page);
    await fileButton(OTHER_FILE_NAME).click();
    await releaseHandoff(handoffs.routes[0] ?? panic("Handoff route missing"));

    await expectSigningCancelled(page, signing);
  });

  test("clean sign hands off the open version", async ({ page, request }) => {
    const { originalFieldId } = await openDocument(page, request);
    const handoffs = await holdHandoffs(page);

    await viewerSignControl(page).click();
    await placeAndConfirm(page);

    await expect.poll(() => handoffs.requests.length).toBe(1);
    expect(handoffs.requests[0]?.fieldId).toBe(originalFieldId);
  });
});
