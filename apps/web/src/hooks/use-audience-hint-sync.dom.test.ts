import { GlobalRegistrator } from "@happy-dom/global-registrator";
import {
  afterAll,
  afterEach,
  beforeEach,
  expect,
  jest,
  mock,
  spyOn,
  test,
} from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { restoreRealTimers } from "@stll/property-testing/fake-timers";

import type { ClientAuthStatus } from "@/hooks/use-client-auth-status";
import {
  defaultPresentationPrefs,
  NO_FRAME_HINTS,
} from "@/lib/account/presentation-prefs/preferences";
import type { PresentationPrefs } from "@/lib/account/presentation-prefs/preferences";

GlobalRegistrator.register({ url: "http://localhost:3000/" });

const { cleanup, renderHook, waitFor } = await import("@testing-library/react");
const authStatus = await import("@/hooks/use-client-auth-status");
const { rememberFrameHints } =
  await import("@/lib/account/presentation-prefs/frame-hints");
const { useAudienceHintSync } = await import("@/hooks/use-audience-hint-sync");
const { initializeBrowserPresentationPrefs } =
  await import("@/lib/account/presentation-prefs/provider");
const { createTestPresentationPrefsSync } =
  await import("@/lib/account/presentation-prefs/sync.test-fixtures");

let status: ClientAuthStatus = { status: "checking", isAuthenticated: false };
let writes: Partial<PresentationPrefs>[] = [];

beforeEach(() => {
  writes = [];
  spyOn(authStatus, "useClientAuthStatus").mockImplementation(() => status);
});
afterEach(() => {
  cleanup();
  mock.restore();
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const MEMBER_FRAME = {
  ...defaultPresentationPrefs,
  audienceHint: "member",
  paneOpen: true,
  paneStrip: "gtt",
  sideRail: true,
  matterRows: "Prrrr",
  matterRoom: 132,
} satisfies PresentationPrefs;

// The next document's first paint is the server's, drawn from the cookie: a
// second write for the frame could come after that document was asked for.
test("signing out writes the visitor and the empty frame at once", async () => {
  initializeBrowserPresentationPrefs(
    MEMBER_FRAME,
    createTestPresentationPrefsSync(MEMBER_FRAME, (patch) => {
      writes.push(patch);
    }),
  );
  status = { status: "checking", isAuthenticated: false };
  const { rerender } = renderHook(() => useAudienceHintSync());
  await Promise.resolve();
  expect(writes).toEqual([]);
  status = { status: "anonymous", isAuthenticated: false };
  rerender();
  await waitFor(() => {
    expect(writes).toEqual([{ audienceHint: "visitor", ...NO_FRAME_HINTS }]);
  });
});

test("a browser that holds the visitor keeps no frame", async () => {
  const visitor = {
    ...MEMBER_FRAME,
    ...NO_FRAME_HINTS,
    audienceHint: "visitor",
  } satisfies PresentationPrefs;
  initializeBrowserPresentationPrefs(
    visitor,
    createTestPresentationPrefsSync(visitor, (patch) => {
      writes.push(patch);
    }),
  );
  jest.useFakeTimers();
  rememberFrameHints({ paneOpen: true, paneStrip: "gt" });
  jest.runAllTimers();
  restoreRealTimers();
  await Promise.resolve();
  expect(writes).toEqual([]);
});
