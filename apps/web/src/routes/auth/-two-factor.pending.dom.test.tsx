import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, describe, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register();
const { cleanup, render } = await import("@testing-library/react");
const { TwoFactorRouteShell } = await import("./-two-factor.pending");

afterEach(() => {
  cleanup();
});

afterAll(async () => {
  await unregisterDomEnvironment();
});

describe("TwoFactorRouteShell", () => {
  test("exposes the title as a level-1 heading for assistive technology", () => {
    const { getByRole } = render(
      <TwoFactorRouteShell
        alternate={<span />}
        description="Enter the 6-digit code from your authenticator app."
        title="Verify your identity"
        verification={<span />}
      />,
    );

    expect(
      getByRole("heading", { level: 1, name: "Verify your identity" }),
    ).toBeTruthy();
  });
});
