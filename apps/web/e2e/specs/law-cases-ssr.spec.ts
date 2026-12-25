import { assertSsrDocument } from "@stll/ssr-testkit";

import { expect, test } from "../helpers/test";

const SSR_RESPONSE_TIMEOUT_MS = 20_000;

for (const query of ["27 Cdo 59/2022", "fiktivní", ""]) {
  test(`case search serves a complete server document for ${query || "browse"}`, async ({
    request,
  }) => {
    const response = await request.get("/law/cases", {
      params: { country: "cze", ...(query && { q: query }) },
      headers: { Accept: "text/html" },
      timeout: SSR_RESPONSE_TIMEOUT_MS,
    });
    const html = await response.text();
    assertSsrDocument({
      status: response.status(),
      contentType: response.headers()["content-type"] ?? null,
      html,
      requiredContent: ["<main", "</body></html>"],
    });
    // A terminated failed shell is still incomplete: the route must have
    // rendered its search input, beyond the outer pending boundary.
    expect(html).toContain(`value="${query}"`);
  });
}

for (const path of ["/law/cases/research", "/law/cases/research/old-table"]) {
  test(`the retired research address ${path} sends an HTTP redirect`, async ({
    request,
    baseURL,
  }) => {
    const response = await request.get(path, {
      maxRedirects: 0,
      timeout: SSR_RESPONSE_TIMEOUT_MS,
    });
    const location = response.headers()["location"];
    expect(response.status()).toBe(307);
    expect(location).toBeDefined();
    expect(new URL(location ?? "", baseURL).pathname).toBe("/law/cases");
  });
}

for (const path of [
  "/law/cze/none",
  "/law/cze/cases",
  "/law/cze/cases/none",
  "/law/svk/cases",
  "/law/pol/cases",
  "/law/eu/cases",
  "/law/zzz",
  "/law/zzz/cases",
  "/law/cze/courts/none",
  "/law/cases/none",
  "/knowledge/tools/none/none/none",
]) {
  test(`the unmatched public path ${path} is a not-found document`, async ({
    request,
  }) => {
    const response = await request.get(path, {
      headers: { Accept: "text/html" },
      maxRedirects: 0,
      timeout: SSR_RESPONSE_TIMEOUT_MS,
    });
    expect(response.status()).toBe(404);
    expect(response.headers()["x-robots-tag"]).toBe("noindex");
    expect(await response.text()).toContain("</html>");
  });
}

test("an unmatched public path keeps its not-found page after hydration", async ({
  page,
}) => {
  const errors: Error[] = [];
  page.on("pageerror", (error) => errors.push(error));
  const response = await page.goto("/law/cze/cases", {
    waitUntil: "domcontentloaded",
  });
  expect(response?.status()).toBe(404);
  const heading = page.getByRole("heading", {
    name: "We could not find what you requested.",
  });
  await expect(heading).toBeVisible();
  await expect
    .poll(
      async () =>
        await heading.evaluate((element) =>
          Object.keys(element).some((key) => key.startsWith("__reactFiber$")),
        ),
    )
    .toBe(true);
  await expect(heading).toBeVisible();
  expect(errors).toEqual([]);
});
