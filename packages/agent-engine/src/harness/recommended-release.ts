import { panic } from "better-result";

import type { AgentHarness } from "@stll/api-contract/agent-harness";

import bundledManifestJson from "./harness-compatibility.json" with { type: "json" };

/**
 * The release the bundled policy recommends for `harness`, read straight
 * from the file so a stand-in CLI starts without the policy's parser. The
 * policy test binds it to the release the desktop installs, so the stand-in
 * CLIs report this version rather than a copy of it.
 */
export const bundledRecommendedVersion = (harness: AgentHarness): string =>
  bundledManifestJson.compatibility.find((policy) => policy.harness === harness)
    ?.recommendedVersion ??
  panic(`harness-compatibility.json recommends no ${harness} release`);
