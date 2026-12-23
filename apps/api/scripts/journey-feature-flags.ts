// Prints one `FEATURE_…=true` line for every feature that a deployment turns
// on by a flag, so the journeys can use what is off by default. Registered
// features come from the registry; the rest gate a surface without grants.
import type { DeploymentFeatureFlag } from "@/api/lib/deployment-feature";
import { FEATURE_REGISTRY } from "@/api/lib/feature-access/registry";
import { requireLocalDevOpen } from "@/api/runtime-mode";

requireLocalDevOpen("Journey feature flags");

const UNREGISTERED_FEATURE_FLAGS = [
  "FEATURE_PUBLIC_TOOLS",
  "FEATURE_SHAREPOINT",
  "FEATURE_SHAREPOINT_SYNC",
  "FEATURE_TEMPLATE_PACKS",
] as const satisfies readonly DeploymentFeatureFlag[];

const flags = new Set<DeploymentFeatureFlag>(UNREGISTERED_FEATURE_FLAGS);
for (const definition of Object.values(FEATURE_REGISTRY)) {
  if ("deploymentFeature" in definition) {
    flags.add(definition.deploymentFeature);
  }
}
process.stdout.write(
  [...flags]
    .toSorted()
    .map((flag) => `${flag}=true\n`)
    .join(""),
);
