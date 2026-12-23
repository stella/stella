// Passive regression fixture for `e2e-proven-presence/no-absence-before-render`
// and `e2e-proven-presence/no-assertion-behind-visibility`.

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
declare const expect: (locator: Locator) => Matchers;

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
