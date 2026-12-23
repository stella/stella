import { expect, test } from "bun:test";

const WEB_BRANDING = "../../web/public/branding/";
const DESKTOP_BRAND = "../src/shared/brand/";

const readText = async (path: string) =>
  await Bun.file(new URL(path, import.meta.url)).text();

/** The desktop app bundles its own copies, so they are held to the web's. */
test.each([
  "onboarding-gradient-light.svg",
  "onboarding-gradient-dark.svg",
  "apps/microsoft-word.svg",
  "apps/microsoft-outlook.svg",
  "apps/google-chrome.svg",
])("%s matches the web app's", async (asset) => {
  const name = asset.replace("apps/", "");
  expect(await readText(`${DESKTOP_BRAND}${name}`)).toBe(
    await readText(`${WEB_BRANDING}${asset}`),
  );
});
