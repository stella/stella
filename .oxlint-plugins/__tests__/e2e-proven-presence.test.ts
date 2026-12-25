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

const unnamedRefusals = async (body: string) =>
  await lintSingleRule(
    "no-unnamed-refusal",
    `${DECLARATIONS}\nexport const spec = async () => {\n${body}\n};`,
    { plugin: PLUGIN },
  );

test.each([
  "expect(row.ok()).toBe(false);",
  "expect(row.ok(), await row.text()).toEqual(false);",
  "expect(row.ok()).not.toBe(true);",
  "expect((await row).ok()).toBeFalsy();",
  "expect(row.ok()).not.toBeTruthy();",
  "expect(row.status()).toBeGreaterThanOrEqual(400);",
  "expect(row.status).toBeGreaterThan(399);",
])("rejects a refusal that any failure passes: %s", async (body) => {
  expect(await unnamedRefusals(body)).toEqual([3]);
});

test.each([
  "expect(row.ok()).toBe(true);",
  "expect(row.ok()).not.toBe(false);",
  "expect(row.isOpen()).toBe(false);",
  "expect(row.status()).toBe(403);",
  "expect(row.size).toBeGreaterThanOrEqual(4);",
])("accepts a named status and other checks: %s", async (body) => {
  expect(await unnamedRefusals(body)).toEqual([]);
});

const emptyListPasses = async (body: string) =>
  await lintSingleRule(
    "no-empty-list-pass",
    `${DECLARATIONS}\nexport const spec = async () => {\n${body}\n};`,
    { plugin: PLUGIN },
  );

test.each([
  "expect(row.items.every((item: any) => item.open)).toBe(true);",
  "expect(row.items.every((item: any) => item.open)).not.toBe(false);",
  "expect(row.items.every((item: any) => item.open)).toBeTruthy();",
  "expect(row.items.some((item: any) => item.open)).toBe(false);",
  'expect((await apiGet(request, "/tasks")).some(Boolean), "gone").toEqual(false);',
  "expect(row.items.some((item: any) => item.open)).not.toBeTruthy();",
])("rejects a check that an empty list passes: %s", async (body) => {
  expect(await emptyListPasses(body)).toEqual([3]);
});

test.each([
  "expect(row.items.every((item: any) => item.open)).toBe(false);",
  "expect(row.items.some((item: any) => item.open)).toBe(true);",
  "expect(row.items.some((item: any) => item.open)).not.toBe(false);",
  "expect(row.items.map((item: any) => item.open)).toEqual([true]);",
  "expect(row.items.includes(heading)).toBe(false);",
])("accepts a check that an empty list fails: %s", async (body) => {
  expect(await emptyListPasses(body)).toEqual([]);
});

const oneShotReads = async (body: string) =>
  await lintSingleRule(
    "no-one-shot-read",
    `${DECLARATIONS}\nexport const spec = async () => {\n${body}\n};`,
    { plugin: PLUGIN },
  );

test.each([
  "expect(await row.count()).toBe(2);",
  'expect(await row.locator("li").first().textContent(), "the text").toContain("a");',
  'expect(await row.getAttribute("href")).not.toBe("/a");',
])("rejects a page read once: %s", async (body) => {
  expect(await oneShotReads(body)).toEqual([3]);
});

test.each([
  "await expect(row).toHaveCount(2);",
  "await expect(async () => { expect(await row.count()).toBe(2); }).toPass();",
  "await expect.poll(async () => { expect(await row.count()).toBe(2); return true; }).toBe(true);",
  "const shellsNow = await row.count(); expect(shellsNow).toBe(1);",
  "expect(await response.json()).toEqual({});",
])("accepts a read that waits or is a named sample: %s", async (body) => {
  expect(await oneShotReads(body)).toEqual([]);
});
