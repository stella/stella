// Passive regression fixture for the rules of `e2e-proven-presence`:
// `no-absence-before-render`, `no-assertion-behind-visibility`,
// `no-unnamed-refusal` and `no-empty-list-pass`.

type Locator = { isVisible: () => Promise<boolean> };
type Matchers = {
  toBeVisible: () => Promise<void>;
  toHaveCount: (count: number) => Promise<void>;
};
declare const page: {
  reload: (options: { waitUntil: "commit" }) => Promise<void>;
};
declare const heading: Locator;
declare const row: Locator;
declare const links: { isOutdated: boolean }[];
declare const response: { ok: () => boolean; status: () => number };
declare const expect: {
  (locator: Locator): Matchers;
  (value: boolean | number): {
    toBe: (expected: boolean | number) => void;
    toBeGreaterThanOrEqual: (expected: number) => void;
  };
};

export const absentOnAnEmptyPage = async (): Promise<void> => {
  await page.reload({ waitUntil: "commit" });
  // MUST flag: nothing has been drawn yet.
  // oxlint-disable-next-line e2e-proven-presence/no-absence-before-render -- fixture: the page is still empty here
  await expect(row).toHaveCount(0);
};

export const absentOnTheLoadedPage = async (): Promise<void> => {
  await page.reload({ waitUntil: "commit" });
  await expect(heading).toBeVisible();
  // expect-clean: e2e-proven-presence/no-absence-before-render
  await expect(row).toHaveCount(0);
};

export const skippedAssertion = async (): Promise<void> => {
  // MUST flag: a late row skips the assertion.
  // oxlint-disable-next-line e2e-proven-presence/no-assertion-behind-visibility -- fixture: the assertion may never run
  if (await row.isVisible()) {
    await expect(row).toHaveCount(1);
  }
};

export const assertedAlways = async (): Promise<void> => {
  // expect-clean: e2e-proven-presence/no-assertion-behind-visibility
  await expect(row).toHaveCount(1);
};

export const refusedByAnything = (): void => {
  // MUST flag: a failing server answers like this too.
  // oxlint-disable-next-line e2e-proven-presence/no-unnamed-refusal -- fixture: any failure passes
  expect(response.ok()).toBe(false);
  // oxlint-disable-next-line e2e-proven-presence/no-unnamed-refusal -- fixture: any failure passes
  expect(response.status()).toBeGreaterThanOrEqual(400);
};

export const refusedByName = (): void => {
  // expect-clean: e2e-proven-presence/no-unnamed-refusal
  expect(response.status()).toBe(403);
  expect(response.ok()).toBe(true);
};

export const passedByAnEmptyList = (): void => {
  // MUST flag: no link at all is "every link is current".
  // oxlint-disable-next-line e2e-proven-presence/no-empty-list-pass -- fixture: an empty list passes
  expect(links.every(({ isOutdated }) => !isOutdated)).toBe(true);
  // oxlint-disable-next-line e2e-proven-presence/no-empty-list-pass -- fixture: an empty list passes
  expect(links.some(({ isOutdated }) => isOutdated)).toBe(false);
};

export const refusedByAnEmptyList = (): void => {
  // expect-clean: e2e-proven-presence/no-empty-list-pass
  expect(links.length).toBe(1);
  expect(links.some(({ isOutdated }) => !isOutdated)).toBe(true);
};

export const readOnce = async (): Promise<void> => {
  // MUST flag: the row may appear a moment later.
  // oxlint-disable-next-line e2e-proven-presence/no-one-shot-read -- fixture: the page is read once
  expect(await row.count()).toBe(1);
};

export const askedAgain = async (): Promise<void> => {
  // expect-clean: e2e-proven-presence/no-one-shot-read
  await expect(row).toHaveCount(1);
};
