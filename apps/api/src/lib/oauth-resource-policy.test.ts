import { panic } from "better-result";
import { describe, expect, test } from "bun:test";

import { mobileClientMetadataUrl } from "@stll/api-contract/mobile-client";
import { outlookClientMetadataUrl } from "@stll/api-contract/outlook-client";
import { RUNTIME_MODE } from "@stll/runtime-mode";
import { createTestState } from "@stll/test-state";

import { env } from "@/api/env";
import {
  getAllowedClientResourceIdentifiers,
  getApiOAuthResourceIdentifier,
  getBetterAuthOAuthResources,
  getDefaultClientResourceIdentifiers,
  isApiResourceClient,
  isMobileAppClient,
} from "@/api/lib/oauth-resource-policy";
import { setRuntimeModeForTesting } from "@/api/runtime-mode";

const testState = createTestState({ file: import.meta.path, config: env });

const inMode = <T>(
  mode: (typeof RUNTIME_MODE)[keyof typeof RUNTIME_MODE],
  read: () => T,
): T => {
  const restore = setRuntimeModeForTesting({ mode });
  try {
    return read();
  } finally {
    restore();
  }
};

/** stella's own apps have a client document only on an https origin. */
const ownAppsOnHttps = () => {
  const origin = "https://stella.example.test";
  testState.setConfig("PUBLIC_URL", origin);
  return {
    mobile: mobileClientMetadataUrl(origin) ?? panic("No phone app client"),
    outlook: outlookClientMetadataUrl(origin) ?? panic("No add-in client"),
  };
};

describe("which resources a client registration reaches", () => {
  test("every registration receives the MCP audiences and never the REST API", () => {
    const api = getApiOAuthResourceIdentifier();
    expect(getDefaultClientResourceIdentifiers()).toEqual(
      getBetterAuthOAuthResources()
        .map(({ identifier }) => identifier)
        .filter((identifier) => identifier !== api),
    );
  });

  test("outside local development the REST API answers no client but stella's own apps", () => {
    const { mobile, outlook } = ownAppsOnHttps();
    expect(
      [mobile, outlook, "https://client.example.test/metadata.json"].map(
        (clientId) =>
          inMode(RUNTIME_MODE.strict, () => isApiResourceClient(clientId)),
      ),
    ).toEqual([true, true, false]);
  });

  test("only the phone app's own client counts as the phone app, outside local development", () => {
    const { mobile, outlook } = ownAppsOnHttps();
    expect(
      [mobile, outlook, "https://client.example.test/metadata.json"].map(
        (clientId) =>
          inMode(RUNTIME_MODE.strict, () => isMobileAppClient(clientId)),
      ),
    ).toEqual([true, false, false]);
  });

  test("a local server has no document client, so the app registered there counts as its own", () => {
    testState.setConfig("PUBLIC_URL", "http://localhost:3001");
    expect(
      [isApiResourceClient, isMobileAppClient].map((isOwnClient) =>
        inMode(RUNTIME_MODE.open, () => isOwnClient("registered-client")),
      ),
    ).toEqual([true, true]);
  });

  test("a registration may ask for the REST API only on a local development server", () => {
    const api = getApiOAuthResourceIdentifier();
    expect(
      inMode(RUNTIME_MODE.strict, getAllowedClientResourceIdentifiers),
    ).toEqual(getDefaultClientResourceIdentifiers());
    expect(
      inMode(RUNTIME_MODE.open, getAllowedClientResourceIdentifiers),
    ).toEqual([...getDefaultClientResourceIdentifiers(), api]);
  });
});
