import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { defaultPresentationPrefs } from "@/lib/account/presentation-prefs/preferences";

GlobalRegistrator.register({ url: "http://localhost:3000/" });

const originalFetch = globalThis.fetch;
let answer: () => Response = () => Response.json({});
globalThis.fetch = Object.assign(
  async () => {
    await Promise.resolve();
    return answer();
  },
  { preconnect: () => undefined },
);

const { leaveOpenWork } = await import("@/hooks/settle-open-work");
const { changeActiveOrganization } =
  await import("@/lib/account/session-change");
const { getBrowserPresentationPrefs, initializeBrowserPresentationPrefs } =
  await import("@/lib/account/presentation-prefs/provider");
const { createTestPresentationPrefsSync } =
  await import("@/lib/account/presentation-prefs/sync.test-fixtures");

afterAll(async () => {
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

const FRAME = {
  paneOpen: true,
  paneStrip: "gtt",
  matterRows: "Prrrr",
  matterRoom: 132,
  sideRail: true,
};
const NO_FRAME = {
  paneOpen: false,
  paneStrip: "",
  matterRows: "rrr",
  matterRoom: 0,
  sideRail: false,
};

// The next document's first paint is drawn from the cookie before its session
// is read, so the frame has to be gone before that document is asked for.
test.each([
  {
    server: "opens the organization",
    respond: () => Response.json({ id: "organization-2" }),
    kept: NO_FRAME,
  },
  {
    server: "refuses",
    respond: () => Response.json({ message: "no" }, { status: 403 }),
    kept: FRAME,
  },
])("the frame's hints when the server $server", async ({ respond, kept }) => {
  const prefs = { ...defaultPresentationPrefs, ...FRAME };
  initializeBrowserPresentationPrefs(
    prefs,
    createTestPresentationPrefsSync(prefs),
  );
  answer = respond;
  await leaveOpenWork(
    async (left) => await changeActiveOrganization(left, "organization-2"),
  );
  expect(getBrowserPresentationPrefs()).toEqual({ ...prefs, ...kept });
});
