// Passive regression fixture for
// `no-direct-cli-transport/no-direct-cli-transport`.

// oxlint-disable-next-line no-direct-cli-transport/no-direct-cli-transport -- fixture: importing api-fetch outside transport owners
import { apiFetch } from "./api-fetch.js";

declare const invokeCapabilityTool: (
  capability: string,
  input: Record<string, unknown>,
) => Promise<unknown>;

export const badDirectRestCall = async (): Promise<void> => {
  // oxlint-disable-next-line no-direct-cli-transport/no-direct-cli-transport -- fixture: direct apiFetch call
  await apiFetch("https://api.example.test/v1/library/imports/inspect");
};

export const badRawFetchCall = async (): Promise<void> => {
  // oxlint-disable-next-line no-direct-cli-transport/no-direct-cli-transport -- fixture: direct fetch call
  await fetch("https://api.example.test/v1/library/imports/commit");
};

export const goodCapabilityCall = async (): Promise<void> => {
  // expect-clean: no-direct-cli-transport/no-direct-cli-transport
  await invokeCapabilityTool("library.search", { query: "test" });
};
