import { panic } from "better-result";

import { rejectionOf } from "@stll/property-testing/rejection";

import { installContentSecurityPolicyCollector } from "../helpers/content-security-policy";
import { pushRouterPath } from "../helpers/decision-reader";
import {
  DOCKED_CHAT_LEGAL_ROUTES,
  installDockedLegalFixtures,
} from "../helpers/docked-chat-legal-fixtures";
import { dockedChatLegalPayloads } from "../helpers/docked-chat-legal-payloads";
import { createUploadedDocumentRoute } from "../helpers/document";
import { respond, staticBody } from "../helpers/route-mock";
import { expect, test } from "../helpers/test";
import { createTestWorkspace, deleteTestWorkspace } from "../helpers/workspace";

// The reader's first paragraph arrives after a client-side route transition
// that loads the reader chunk and its fixture-backed loader data.
const LEGAL_READER_PAINT_TIMEOUT_MS = 30_000;
// pdf.js loads its worker and renders the first page canvas and text layer.
const PDF_FIRST_PAGE_PAINT_TIMEOUT_MS = 45_000;

test.describe("authenticated content security policy", () => {
  test.use({ locale: "en-US" });

  test("chat hydrates and accepts input with the enforced policy", async ({
    page,
  }) => {
    const policy = await installContentSecurityPolicyCollector(page);
    await page.goto("/chat/new", { waitUntil: "domcontentloaded" });
    const main = page.getByRole("main");
    await expect(main).toBeVisible();
    const composer = main.getByRole("textbox", {
      name: /type your question/iu,
    });
    await composer.fill("CSP hydration check");
    await expect(composer).toHaveText("CSP hydration check");
    await policy.assertClean();
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(main).toBeVisible();
    await composer.fill("CSP reload check");
    await expect(composer).toHaveText("CSP reload check");
    await policy.assertClean();
  });
});

test.describe("public legal reader content security policy", () => {
  test.use({ storageState: { cookies: [], origins: [] }, locale: "en-US" });

  for (const surface of ["decision", "statute"] as const) {
    test(`${surface} reader renders without policy violations`, async ({
      page,
    }) => {
      const policy = await installContentSecurityPolicyCollector(page);
      await installDockedLegalFixtures(page);
      // Browser fixtures intercept client loader reads. /auth is client-rendered:
      // its form proves hydration finished before the history transition.
      await page.goto("/auth", { waitUntil: "domcontentloaded" });
      await expect(page.locator('input[type="email"]')).toBeVisible();
      await policy.assertClean();
      const destination = DOCKED_CHAT_LEGAL_ROUTES[surface].path;
      const firstParagraph =
        dockedChatLegalPayloads[surface].fulltext.split("\n\n").at(0) ??
        panic("Legal reader fixture has no text");
      await pushRouterPath(page, destination);
      await expect(page.getByText(firstParagraph, { exact: true })).toBeVisible(
        {
          timeout: LEGAL_READER_PAINT_TIMEOUT_MS,
        },
      );
      await expect(page).toHaveURL((url) => url.pathname === destination);
      await policy.assertClean();
    });
  }
});

test("PDF viewer paints its first page without policy violations", async ({
  page,
  request,
}, testInfo) => {
  const workspace = await createTestWorkspace(request, "csp-pdf");
  try {
    const document = await createUploadedDocumentRoute({
      fileName: "csp-viewer.pdf",
      fixture: "pdf",
      request,
      workspace,
    });
    const { cookies } = await request.storageState();
    await page.context().addCookies(cookies);
    const policy = await installContentSecurityPolicyCollector(page);
    await page.goto(document.path, { waitUntil: "domcontentloaded" });
    // The viewer appends the canvas and text layer only after both pdf.js
    // rendering promises resolve, so a pending shell cannot satisfy this.
    const firstPage = page.locator("[data-page-id]").first();
    await expect(firstPage.locator("canvas")).toBeVisible({
      timeout: PDF_FIRST_PAGE_PAINT_TIMEOUT_MS,
    });
    await expect(firstPage.locator("[data-text-layer]")).toContainText(
      "Native text page one",
    );
    await policy.assertClean();
  } finally {
    await deleteTestWorkspace(request, workspace.id, {
      leave: { page, testInfo },
    });
  }
});

test("CSP assertions await violation delivery from the document", async ({
  page,
}) => {
  const policy = await installContentSecurityPolicyCollector(page);
  await page.route("**/__csp-collector", async (route) => {
    await respond(
      route,
      staticBody({
        contentType: "text/html",
        headers: { "content-security-policy": "script-src 'nonce-collector'" },
        body: '<script nonce="collector">window.collectorReady = true;</script>',
      }),
    );
  });
  await page.goto("/__csp-collector", { waitUntil: "domcontentloaded" });
  await policy.assertClean();
  await page.evaluate(() => {
    const report = window.__recordContentSecurityPolicyViolation;
    window.__recordContentSecurityPolicyViolation = async (violation) => {
      await new Promise<void>((resolve) => {
        document.addEventListener("release-csp-delivery", () => resolve(), {
          once: true,
        });
      });
      await report(violation);
    };
    document.dispatchEvent(
      new SecurityPolicyViolationEvent("securitypolicyviolation", {
        effectiveDirective: "img-src",
        blockedURI: "https://image.example.test",
      }),
    );
  });
  const result = rejectionOf(policy.assertClean());
  // A browser round trip lets the assertion reach its delivery barrier.
  await page.evaluate(() => true);
  await page.evaluate(() =>
    document.dispatchEvent(new Event("release-csp-delivery")),
  );
  expect(await result).toHaveProperty(
    "message",
    expect.stringContaining("content security policy violations"),
  );
});
