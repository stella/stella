import { expect, test } from "bun:test";

import { lintSingleRule } from "./lint-single-rule";

const PLUGIN = "e2e-proven-presence";
const DECLARATIONS =
  "declare const page: any, heading: any, row: any, expect: any, apiGet: any, request: any;";

const absences = async (body: string) =>
  await lintSingleRule(
    "no-absence-before-render",
    `${DECLARATIONS}\nexport const spec = async () => {\n${body}\n};`,
    { plugin: PLUGIN },
  );

test.each([
  'await page.reload({ waitUntil: "commit" });\nawait expect(row).toHaveCount(0);',
  'await page.goto("/time", { timeout: 9, waitUntil: "commit" });\nawait expect(row).toBeHidden(ready);',
  'await page.goBack({ waitUntil: "commit" });\nawait expect(row).not.toBeVisible();',
  'await page.reload({ waitUntil: "commit" });\nawait expect(row).not.toContainText("Draft", ready);',
])("rejects an absence check on a page that drew nothing: %s", async (body) => {
  expect(await absences(body)).toEqual([4]);
});

test("looks past steps that draw nothing and reports each absence", async () => {
  expect(
    await absences(
      [
        'await page.reload({ waitUntil: "commit" });',
        'const gone = page.getByText("Draft");',
        'const stored = await apiGet(request, "/tasks");',
        "expect(stored).toEqual([]);",
        "await expect(gone).toHaveCount(0);",
        "await expect(row).toBeHidden();",
      ].join("\n"),
    ),
  ).toEqual([7, 8]);
});

test.each([
  'await page.reload({ waitUntil: "commit" });\nawait expect(heading).toBeVisible();\nawait expect(row).toHaveCount(0);',
  'await page.reload({ waitUntil: "commit" });\nawait heading.waitFor();\nawait expect(row).toBeHidden();',
  'await page.reload({ waitUntil: "commit" });\nawait expect(row).toHaveCount(2);\nawait expect(row).not.toBeVisible();',
  'await page.reload({ waitUntil: "commit" });\nawait expect(page).not.toHaveURL("/auth");',
  "await page.reload();\nawait expect(row).toHaveCount(0);",
  "await row.click();\nawait expect(row).toBeHidden();",
])("accepts an absence check after something was seen: %s", async (body) => {
  expect(await absences(body)).toEqual([]);
});

const guardedAssertions = async (body: string) =>
  await lintSingleRule(
    "no-assertion-behind-visibility",
    `${DECLARATIONS}\nexport const spec = async () => {\n${body}\n};`,
    { plugin: PLUGIN },
  );

test.each([
  'if (await row.isVisible()) { await expect(row).toHaveText("Paid"); }',
  "if (!(await row.isVisible())) { await row.click(); } else { await expect(heading).toBeVisible(); }",
])(
  "rejects an assertion that only runs when an element is already visible: %s",
  async (body) => {
    expect(await guardedAssertions(body)).toEqual([3]);
  },
);

test.each([
  "if (await row.isVisible()) { await row.click(); }\nawait expect(heading).toBeVisible();",
  'if (await row.isEnabled()) { await expect(row).toHaveText("Paid"); }',
])("accepts a next step chosen by what is visible: %s", async (body) => {
  expect(await guardedAssertions(body)).toEqual([]);
});
